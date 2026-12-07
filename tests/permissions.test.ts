import assert from "node:assert/strict";
import test from "node:test";
import {
  PermissionBroker,
  isConstraintSubset,
  isResourceSubset,
  normalizeResource,
  resourceMatches
} from "../packages/core/src/permissions.js";
import { expectCode } from "./helpers.js";

function createBroker(): { broker: PermissionBroker; tick: (milliseconds: number) => void } {
  let now = 1_000;
  let sequence = 0;
  const broker = new PermissionBroker({
    clock: () => now,
    defaultGrantTtlMs: 60_000,
    idFactory: () => `id-${++sequence}`
  });
  return {
    broker,
    tick: (milliseconds: number) => {
      now += milliseconds;
    }
  };
}

test("资源范围支持单层与递归通配，并拒绝路径穿越", () => {
  assert.equal(resourceMatches("workspace/notes/*", "workspace/notes/a"), true);
  assert.equal(resourceMatches("workspace/notes/*", "workspace/notes/a/b"), false);
  assert.equal(resourceMatches("workspace/**", "workspace/notes/a/b"), true);
  assert.equal(isResourceSubset("workspace/notes/**", "workspace/**"), true);
  assert.equal(isResourceSubset("workspace/**", "workspace/notes/**"), false);
  assert.equal(isResourceSubset("workspace/notes/*", "workspace/notes/**"), true);
  assert.equal(isResourceSubset("workspace/a/private", "workspace/**/public"), false);
  assert.equal(isResourceSubset("workspace/a/public", "workspace/**/public"), true);
  assert.equal(isResourceSubset("workspace/*/public", "workspace/**/public"), true);
  assert.equal(isResourceSubset("workspace/**", "workspace/**/public"), false);
  assert.equal(isResourceSubset("a/**/b/*/c", "a/**/b/*/c"), true);
  const crowded = Array.from({ length: 18 }, () => "*").join("/");
  assert.throws(
    () => isResourceSubset(`**/${crowded}/requested`, `**/${crowded}/granted`),
    (error) => expectCode(error, "RESOURCE_PATTERN_TOO_COMPLEX")
  );
  assert.throws(() => normalizeResource("workspace/../secrets"), (error) =>
    expectCode(error, "INVALID_RESOURCE")
  );
});

test("中间递归通配符在真实签发链路上也不能越过后缀", () => {
  const { broker } = createBroker();
  broker.grant("plugin:a", {
    action: "notes.read",
    resource: "workspace/**/public",
    reason: "只读公开目录"
  });
  assert.throws(
    () =>
      broker.issueToken("plugin:a", {
        action: "notes.read",
        resource: "workspace/acme/private"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
  const token = broker.issueToken("plugin:a", {
    action: "notes.read",
    resource: "workspace/acme/public"
  });
  broker.authorize(token.tokenId, {
    subjectId: "plugin:a",
    action: "notes.read",
    resource: "workspace/acme/public"
  });
});

test("约束只能收窄，不能扩大", () => {
  assert.equal(
    isConstraintSubset(
      { maxBytes: 100, methods: ["read"] },
      { maxBytes: 1_000, methods: ["read", "write"] }
    ),
    true
  );
  assert.equal(
    isConstraintSubset({ maxBytes: 2_000 }, { maxBytes: 1_000 }),
    false
  );
  assert.equal(
    isConstraintSubset({ methods: ["write"] }, { methods: ["read"] }),
    false
  );
  assert.equal(isConstraintSubset({ readOnly: true }, { readOnly: false }), false);
  assert.equal(isConstraintSubset({}, { maxBytes: 100 }), false);
});

test("默认拒绝；只有显式授权才能签发并调用", () => {
  const { broker } = createBroker();
  assert.throws(
    () =>
      broker.issueToken("plugin:a", {
        action: "notes.write",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );

  broker.grant("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/**",
    reason: "test"
  });
  const token = broker.issueToken("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/a"
  });
  assert.equal(typeof token.tokenId, "string");
  broker.authorize(token.tokenId, {
    subjectId: "plugin:a",
    action: "notes.write",
    resource: "workspace/notes/a"
  });
});

test("令牌不能跨主体、跨资源或提升约束", () => {
  const { broker } = createBroker();
  broker.grant("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/**",
    reason: "test",
    constraints: { maxBytes: 100 }
  });
  const token = broker.issueToken("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/a",
    constraints: { maxBytes: 50 }
  });

  assert.throws(
    () =>
      broker.authorize(token.tokenId, {
        subjectId: "plugin:b",
        action: "notes.write",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
  assert.throws(
    () =>
      broker.authorize(token.tokenId, {
        subjectId: "plugin:a",
        action: "notes.write",
        resource: "workspace/notes/b"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
  assert.throws(
    () =>
      broker.authorize(token.tokenId, {
        subjectId: "plugin:a",
        action: "notes.write",
        resource: "workspace/notes/a",
        constraints: { maxBytes: 500 }
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
});

test("一次性授权和到期授权不可重复使用", () => {
  const { broker, tick } = createBroker();
  broker.grant(
    "plugin:a",
    {
      action: "notes.write",
      resource: "workspace/notes/**",
      validity: { uses: 1 },
      reason: "once"
    },
    { delegable: false }
  );
  const first = broker.issueToken("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/a",
    validity: { uses: 1 }
  });
  broker.authorize(first.tokenId, {
    subjectId: "plugin:a",
    action: "notes.write",
    resource: "workspace/notes/a"
  });
  assert.throws(
    () =>
      broker.issueToken("plugin:a", {
        action: "notes.write",
        resource: "workspace/notes/b"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );

  broker.grant("plugin:b", {
    action: "notes.read",
    resource: "workspace/notes/**",
    reason: "expiry",
    validity: { durationMs: 10 }
  });
  const expiring = broker.issueToken("plugin:b", {
    action: "notes.read",
    resource: "workspace/notes/a"
  });
  tick(11);
  assert.throws(
    () =>
      broker.authorize(expiring.tokenId, {
        subjectId: "plugin:b",
        action: "notes.read",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
});

test("绝对期限会收紧 Token，且不会越过 Grant 自身期限", () => {
  const { broker, tick } = createBroker();
  broker.grant("plugin:a", {
    action: "notes.read",
    resource: "workspace/notes/**",
    reason: "绝对期限测试",
    validity: { durationMs: 100 }
  });
  const token = broker.issueToken("plugin:a", {
    action: "notes.read",
    resource: "workspace/notes/a",
    validity: { expiresAt: 1_010 }
  });
  assert.equal(token.expiresAt, 1_010);
  tick(11);
  assert.throws(
    () =>
      broker.authorize(token.tokenId, {
        subjectId: "plugin:a",
        action: "notes.read",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
});

test("撤销会立即使相关令牌失效并记录审计", () => {
  const { broker } = createBroker();
  broker.grant("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/**",
    reason: "test"
  });
  broker.grant("plugin:b", {
    action: "notes.read",
    resource: "workspace/notes/**",
    reason: "test"
  });
  const tokenA = broker.issueToken("plugin:a", {
    action: "notes.write",
    resource: "workspace/notes/a"
  });
  const tokenB = broker.issueToken("plugin:b", {
    action: "notes.read",
    resource: "workspace/notes/b"
  });

  assert.equal(broker.revokeGrants({ subjectId: "plugin:a" }), 1);
  assert.throws(
    () =>
      broker.authorize(tokenA.tokenId, {
        subjectId: "plugin:a",
        action: "notes.write",
        resource: "workspace/notes/a"
      }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
  broker.authorize(tokenB.tokenId, {
    subjectId: "plugin:b",
    action: "notes.read",
    resource: "workspace/notes/b"
  });

  assert.ok(broker.getAuditTrail().some((entry) => entry.reason === "GRANT_REVOKED"));
  assert.ok(broker.getAuditTrail().some((entry) => entry.allowed));
});
