import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionBroker } from "../packages/core/src/permissions.js";
import {
  RevocationCoordinator,
  type RevocationTarget
} from "../packages/core/src/revocation-coordinator.js";
import { SessionCapabilityBroker } from "../packages/core/src/session-capability.js";
import { expectCode } from "./helpers.js";

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-revocation-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function createPermissions(): PermissionBroker {
  const permissions = new PermissionBroker({ defaultGrantTtlMs: 60_000 });
  permissions.grant("org.test.plugins.app", {
    action: "notes.write",
    resource: "workspace/**",
    reason: "test"
  });
  return permissions;
}

test("撤销协调器持久化纪元并按停新、排空、终止顺序执行", async () => {
  await withTempDirectory(async (directory) => {
    const stateFile = join(directory, "revocation.json");
    const order: string[] = [];
    const target: RevocationTarget = {
      matches: (request) => request.scope === "plugin-instance" && request.id === "instance-1",
      stopNewWork: (epoch) => {
        order.push(`stop:${epoch}`);
      },
      drain: () => {
        order.push("drain");
      },
      terminate: () => {
        order.push("terminate");
      }
    };
    const coordinator = new RevocationCoordinator({ stateFile });
    coordinator.registerTarget(target);
    const report = await coordinator.revoke({
      scope: "plugin-instance",
      id: "instance-1",
      reason: "malicious"
    });
    assert.equal(report.status, "revoked");
    assert.equal(report.matchedTargets, 1);
    assert.deepEqual(order, ["stop:1", "drain", "terminate"]);
    assert.equal(coordinator.getEpoch(), 1);
    const state = JSON.parse(await readFile(stateFile, "utf8")) as {
      epoch: number;
      pending: unknown[];
    };
    assert.equal(state.epoch, 1);
    assert.equal(state.pending.length, 0);

    const reloaded = new RevocationCoordinator({ stateFile });
    assert.equal(reloaded.getEpoch(), 1);
    assert.throws(
      () => reloaded.assertEpoch(0),
      (error) => expectCode(error, "REVOCATION_EPOCH_STALE")
    );
  });
});

test("终止失败时撤销保持待完成而非假报成功", async () => {
  await withTempDirectory(async (directory) => {
    const stateFile = join(directory, "revocation.json");
    const coordinator = new RevocationCoordinator({ stateFile });
    coordinator.registerTarget({
      matches: () => true,
      stopNewWork: () => undefined,
      drain: () => undefined,
      terminate: () => {
        throw new Error("cannot terminate");
      }
    });
    await assert.rejects(
      () =>
        coordinator.revoke({
          scope: "plugin-instance",
          id: "instance-2",
          reason: "malicious"
        }),
      (error) => expectCode(error, "REVOCATION_INCOMPLETE")
    );
    assert.equal(coordinator.getPendingRequests().length, 1);
    const reloaded = new RevocationCoordinator({ stateFile });
    assert.equal(reloaded.getPendingRequests().length, 1);
    assert.equal(reloaded.getEpoch(), 1);
  });
});

test("会话令牌绑定 Core boot、身份、世代和撤销纪元", async () => {
  let now = 1_700_000_000_000;
  const permissions = createPermissions();
  const coordinator = new RevocationCoordinator({ clock: () => now });
  let sequence = 0;
  const broker = new SessionCapabilityBroker({
    coreBootId: "core-boot-a",
    permissions,
    revocations: coordinator,
    clock: () => now,
    idFactory: () => `id-${++sequence}`,
    sessionTtlMs: 10_000
  });
  const identity = {
    installationId: "install-1",
    pluginInstanceId: "plugin-1",
    generation: "gen-1",
    workerId: "worker-1",
    subjectId: "org.test.plugins.app"
  };
  const sessionId = broker.createSession(identity);
  const token = broker.issueToken(sessionId, {
    action: "notes.write",
    resource: "workspace/notes/a",
    reason: "test"
  });
  broker.authorize(token.tokenId, {
    action: "notes.write",
    resource: "workspace/notes/a",
    subjectId: "org.test.plugins.app"
  });

  assert.throws(
    () =>
      broker.authorize(token.tokenId, {
        action: "notes.write",
        resource: "workspace/notes/a",
        subjectId: "org.test.plugins.other"
      }),
    (error) => expectCode(error, "CAPABILITY_SUBJECT_MISMATCH")
  );

  const otherBoot = new SessionCapabilityBroker({
    coreBootId: "core-boot-b",
    permissions,
    revocations: coordinator,
    clock: () => now
  });
  assert.throws(
    () =>
      otherBoot.authorize(token.tokenId, {
        action: "notes.write",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "CAPABILITY_TOKEN_UNKNOWN")
  );

  assert.equal(broker.invalidateIdentity({ workerId: "worker-1" }), 1);
  assert.throws(
    () =>
      broker.authorize(token.tokenId, {
        action: "notes.write",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "CAPABILITY_TOKEN_UNKNOWN")
  );

  now += 1;
  const secondSession = broker.createSession({ ...identity, workerId: "worker-2" });
  const secondToken = broker.issueToken(secondSession, {
    action: "notes.write",
    resource: "workspace/notes/b",
    reason: "test"
  });
  await coordinator.revoke({
    scope: "generation",
    id: "gen-1",
    reason: "test"
  });
  assert.throws(
    () =>
      broker.authorize(secondToken.tokenId, {
        action: "notes.write",
        resource: "workspace/notes/b"
      }),
    (error) => expectCode(error, "CAPABILITY_SESSION_STALE")
  );
  assert.throws(
    () =>
      broker.issueToken(secondSession, {
        action: "notes.write",
        resource: "workspace/notes/c",
        reason: "test"
      }),
    (error) => expectCode(error, "CAPABILITY_SESSION_STALE")
  );
});
