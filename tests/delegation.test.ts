import assert from "node:assert/strict";
import test from "node:test";
import { DelegationBroker } from "../packages/core/src/delegation-broker.js";
import { RevocationCoordinator } from "../packages/core/src/revocation-coordinator.js";
import type { Manifest, ToolDefinition } from "../packages/spec/src/types.js";
import { validateManifest } from "../packages/spec/src/validate.js";
import { createPluginManifest, expectCode } from "./helpers.js";

function makeBroker(clock: () => number) {
  const revocations = new RevocationCoordinator({ clock });
  let sequence = 0;
  return {
    revocations,
    broker: new DelegationBroker({
      revocations,
      clock,
      idFactory: () => `id-${++sequence}`
    })
  };
}

function providerManifest(mode: ToolDefinition["delegationMode"]): Manifest {
  const manifest = createPluginManifest({
    id: "org.test.plugins.provider",
    provides: {
      tools: [
        {
          id: "org.test.plugins.provider.fetch",
          capabilityApi: "1.0",
          permission: "files.read",
          interaction: "interactive",
          sideEffect: "read",
          idempotent: true,
          delegationMode: mode
        }
      ],
      resources: [],
      events: []
    },
    acceptsDelegations: [
      {
        action: "files.read",
        resource: "workspace/**",
        reason: "读取用户文件"
      }
    ]
  });
  validateManifest(manifest);
  return manifest;
}

test("用户可直接向 Provider 授予两跳以内的委托并保持 audience/instance 绑定", () => {
  let now = 1_700_000_000_000;
  const { broker } = makeBroker(() => now);
  const grant = broker.createGrant({
    issuer: { kind: "user", id: "user-1" },
    subject: { kind: "provider", packageId: "org.test.plugins.provider", instanceId: "provider-1" },
    audiencePackageId: "org.test.plugins.provider",
    action: "files.read",
    resource: "workspace/**",
    constraints: { maxBytes: 100 },
    expiresAt: now + 10_000,
    maxChainHops: 1
  });
  const result = broker.authorize(grant.grantId, {
    audiencePackageId: "org.test.plugins.provider",
    instanceId: "provider-1",
    action: "files.read",
    resource: "workspace/notes/a.txt",
    constraints: { maxBytes: 50 }
  });
  assert.equal(result.rootUserId, "user-1");
  assert.equal(result.chainDepth, 1);

  assert.throws(
    () =>
      broker.authorize(grant.grantId, {
        audiencePackageId: "org.test.plugins.other",
        instanceId: "provider-1",
        action: "files.read",
        resource: "workspace/notes/a.txt"
      }),
    (error) => expectCode(error, "DELEGATION_AUDIENCE_MISMATCH")
  );
  assert.throws(
    () =>
      broker.authorize(grant.grantId, {
        audiencePackageId: "org.test.plugins.provider",
        instanceId: "provider-1",
        action: "files.read",
        resource: "workspace/notes/a.txt",
        constraints: { maxBytes: 500 }
      }),
    (error) => expectCode(error, "DELEGATION_ESCALATION")
  );
});

test("委托只允许最多两跳且每跳必须收窄，父级撤销传播到子委托", () => {
  let now = 1_700_000_000_000;
  const { broker, revocations } = makeBroker(() => now);
  const parent = broker.createGrant({
    issuer: { kind: "user", id: "user-1" },
    subject: { kind: "plugin", packageId: "org.test.plugins.parent" },
    audiencePackageId: "org.test.plugins.parent",
    action: "files.read",
    resource: "workspace/**",
    constraints: { maxBytes: 500 },
    expiresAt: now + 20_000,
    remainingUses: 4,
    delegable: true,
    maxChainHops: 2
  });
  const child = broker.createGrant({
    issuer: { kind: "plugin", id: "org.test.plugins.parent" },
    subject: { kind: "provider", packageId: "org.test.plugins.provider" },
    audiencePackageId: "org.test.plugins.provider",
    action: "files.read",
    resource: "workspace/notes/**",
    constraints: { maxBytes: 100 },
    expiresAt: now + 10_000,
    remainingUses: 2,
    parentGrantId: parent.grantId,
    maxChainHops: 2
  });

  assert.throws(
    () =>
      broker.createGrant({
        issuer: { kind: "plugin", id: "org.test.plugins.provider" },
        subject: { kind: "provider", packageId: "org.test.plugins.third" },
        audiencePackageId: "org.test.plugins.third",
        action: "files.read",
        resource: "workspace/notes/**",
        expiresAt: now + 5_000,
        parentGrantId: child.grantId,
        maxChainHops: 2
      }),
    (error) => expectCode(error, "DELEGATION_CHAIN_TOO_DEEP")
  );

  assert.throws(
    () =>
      broker.createGrant({
        issuer: { kind: "plugin", id: "org.test.plugins.parent" },
        subject: { kind: "provider", packageId: "org.test.plugins.provider" },
        audiencePackageId: "org.test.plugins.provider",
        action: "files.read",
        resource: "workspace/**",
        expiresAt: now + 10_000,
        parentGrantId: parent.grantId,
        maxChainHops: 2
      }),
    (error) => expectCode(error, "DELEGATION_ESCALATION")
  );

  assert.equal(broker.revokeGrant(parent.grantId), 2);
  assert.throws(
    () =>
      broker.authorize(child.grantId, {
        audiencePackageId: "org.test.plugins.provider",
        action: "files.read",
        resource: "workspace/notes/a.txt"
      }),
    (error) => expectCode(error, "DELEGATION_REVOKED")
  );
  void revocations;
});

test("委托过期和撤销纪元变化后不能被重新使用", async () => {
  let now = 1_700_000_000_000;
  const { broker, revocations } = makeBroker(() => now);
  const grant = broker.createGrant({
    issuer: { kind: "user", id: "user-1" },
    subject: { kind: "provider", packageId: "org.test.plugins.provider" },
    audiencePackageId: "org.test.plugins.provider",
    action: "files.read",
    resource: "workspace/**",
    expiresAt: now + 100,
    maxChainHops: 1
  });
  now += 101;
  assert.throws(
    () =>
      broker.authorize(grant.grantId, {
        audiencePackageId: "org.test.plugins.provider",
        action: "files.read",
        resource: "workspace/a"
      }),
    (error) => expectCode(error, "DELEGATION_EXPIRED")
  );

  now = 1_700_000_001_000;
  const second = broker.createGrant({
    issuer: { kind: "user", id: "user-2" },
    subject: { kind: "provider", packageId: "org.test.plugins.provider" },
    audiencePackageId: "org.test.plugins.provider",
    action: "files.read",
    resource: "workspace/**",
    expiresAt: now + 100,
    maxChainHops: 1
  });
  await revocations.revoke({ scope: "package", id: "org.test.plugins.provider", reason: "test" });
  assert.throws(
    () =>
      broker.authorize(second.grantId, {
        audiencePackageId: "org.test.plugins.provider",
        action: "files.read",
        resource: "workspace/a"
      }),
    (error) => expectCode(error, "DELEGATION_REVOKED")
  );
});

test("Provider 自有权限不能替代用户委托", () => {
  const { broker } = makeBroker(() => 1_700_000_000_000);
  const required = providerManifest("required");
  const toolRequired = required.provides!.tools![0]!;
  assert.throws(
    () => broker.assertProviderDelegationMode(required, toolRequired, false),
    (error) => expectCode(error, "DELEGATION_REQUIRED")
  );

  const forbidden = providerManifest("forbidden");
  const toolForbidden = forbidden.provides!.tools![0]!;
  assert.throws(
    () => broker.assertProviderDelegationMode(forbidden, toolForbidden, true),
    (error) => expectCode(error, "DELEGATION_NOT_DECLARED")
  );

  const optional = providerManifest("optional");
  broker.assertProviderDelegationMode(optional, optional.provides!.tools![0]!, false);
  broker.assertProviderDelegationMode(optional, optional.provides!.tools![0]!, true);
});
