import assert from "node:assert/strict";
import test from "node:test";
import { join, resolve } from "node:path";
import { TaskScheduler } from "../packages/core/src/scheduler.js";
import { DelegationBroker } from "../packages/core/src/delegation-broker.js";
import { RevocationCoordinator } from "../packages/core/src/revocation-coordinator.js";
import { channelEndpointPath } from "../packages/api/src/local-api-channels.js";
import { WorkerTaskBridge } from "../packages/runtime/src/worker-task-bridge.js";
import { SessionCapabilityBroker } from "../packages/core/src/session-capability.js";
import { PermissionBroker } from "../packages/core/src/permissions.js";
import { isBlockedAddress } from "../packages/io/src/network-proxy.js";
import { expectCode } from "./helpers.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- S-1：external 任务无超时兜底 ----------

test("external 任务超过 timeoutMs 未回报时由调度器收敛为 timed-out", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } }
  });
  let dispatched = 0;
  const handle = scheduler.submit({
    settlement: "external",
    lane: "control",
    timeoutMs: 30,
    run: () => {
      dispatched += 1;
    }
  });

  await delay(8);
  assert.equal(dispatched, 1);
  assert.equal(handle.state, "running");

  await delay(60);
  assert.equal(handle.state, "timed-out", "超时后必须收敛为终态，不能停在 running");
  assert.equal(scheduler.stats().control.running, 0, "超时后必须释放 lane 并发槽");
  await assert.rejects(handle.promise, (error) => expectCode(error, "TASK_TIMEOUT"));
});

test("external 超时释放槽位后，排队的后续任务可以继续执行", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } }
  });
  scheduler.submit({
    settlement: "external",
    lane: "control",
    timeoutMs: 25,
    run: () => undefined
  });

  let secondRan = false;
  const second = scheduler.submit({
    lane: "control",
    run: () => {
      secondRan = true;
      return "ok";
    }
  });

  await delay(6);
  assert.equal(second.state, "queued");

  await delay(60);
  assert.equal(secondRan, true, "前一个 external 任务超时后，后续任务不能被永久阻塞");
  assert.equal(await second.promise, "ok");
});

// ---------- S-3：external 取消后不释放槽位 ----------

test("external 任务取消后在宽限期内无外部终态时收敛为 cancelled", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } },
    externalCancelGraceMs: 20
  });
  const handle = scheduler.submit({
    settlement: "external",
    lane: "control",
    timeoutMs: 5_000,
    run: () => undefined
  });

  await delay(8);
  assert.equal(handle.cancel("user cancelled"), true);
  assert.equal(handle.state, "cancelling");

  await delay(50);
  assert.equal(handle.state, "cancelled", "取消宽限期结束后必须收敛，不能停在 cancelling");
  assert.equal(scheduler.stats().control.running, 0, "取消后必须释放 lane 并发槽");
  await assert.rejects(handle.promise, (error) => expectCode(error, "TASK_CANCELLED"));
});

test("external 取消后若外部及时回报，以外部终态为准", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } },
    externalCancelGraceMs: 60
  });
  const handle = scheduler.submit({
    settlement: "external",
    lane: "control",
    timeoutMs: 5_000,
    run: () => undefined
  });

  await delay(8);
  handle.cancel("stop");
  assert.equal(scheduler.settleExternal(handle.id, "succeeded", { value: 1 }), true);
  assert.equal(handle.state, "succeeded");
  assert.deepEqual(await handle.promise, { value: 1 });
});

// ---------- S-2：validUntil 过期后仍接受成功结果 ----------

test("external 成功上报晚于 validUntil 时降级为 expired，不当作成功", async () => {
  let now = 1_000;
  const scheduler = new TaskScheduler({
    clock: () => now,
    lanes: { control: { concurrency: 1, maxQueue: 8 } }
  });
  const handle = scheduler.submit({
    settlement: "external",
    lane: "control",
    timeoutMs: 60_000,
    validUntil: 1_500,
    run: () => undefined
  });

  await delay(8);
  now = 2_000;
  assert.equal(scheduler.settleExternal(handle.id, "succeeded", { stale: true }), true);
  assert.equal(handle.state, "expired", "超过 validUntil 的成功结果不得被接受");
  await assert.rejects(handle.promise, (error) => expectCode(error, "TASK_EXPIRED"));
});

test("local 任务结果晚于 validUntil 时同样降级为 expired", async () => {
  let now = 1_000;
  const scheduler = new TaskScheduler({
    clock: () => now,
    lanes: { normal: { concurrency: 2, maxQueue: 8 } }
  });
  const handle = scheduler.submit({
    lane: "normal",
    validUntil: 1_200,
    run: () => {
      now = 1_500;
      return "late";
    }
  });

  await assert.rejects(handle.promise, (error) => expectCode(error, "TASK_EXPIRED"));
  assert.equal(handle.state, "expired");
});

// ---------- D-7：委托父预算不联动扣减 ----------

function makeBroker() {
  let now = 1_000_000;
  const clock = () => now;
  const revocations = new RevocationCoordinator({ clock });
  let seq = 0;
  return {
    broker: new DelegationBroker({
      revocations,
      clock,
      idFactory: () => `id-${++seq}`
    }),
    advance: (ms: number) => {
      now += ms;
    }
  };
}

const PROVIDER = "org.test.provider.fetch";

function grantBase(expiresAt: number) {
  return {
    subject: { kind: "provider" as const, packageId: PROVIDER },
    audiencePackageId: PROVIDER,
    action: "files.read",
    resource: "workspace/a.txt",
    expiresAt
  };
}

function authRequest() {
  return {
    audiencePackageId: PROVIDER,
    action: "files.read",
    resource: "workspace/a.txt"
  };
}

test("子委托消耗会联动扣减父委托预算，父预算不可被重复切分", () => {
  const { broker } = makeBroker();
  const parent = broker.createGrant({
    ...grantBase(1_060_000),
    issuer: { kind: "user", id: "user-1" },
    subject: { kind: "plugin", packageId: "org.test.plugins.p" },
    audiencePackageId: "org.test.plugins.p",
    delegable: true,
    maxChainHops: 2,
    remainingUses: 2
  });

  const childA = broker.createGrant({
    ...grantBase(1_060_000),
    issuer: { kind: "plugin", id: "org.test.plugins.p" },
    parentGrantId: parent.grantId,
    remainingUses: 2
  });
  const childB = broker.createGrant({
    ...grantBase(1_060_000),
    issuer: { kind: "plugin", id: "org.test.plugins.p" },
    parentGrantId: parent.grantId,
    remainingUses: 2
  });

  broker.authorize(childA.grantId, authRequest());
  assert.equal(broker.getGrant(parent.grantId)?.validity.remainingUses, 1, "父预算应被扣到 1");

  broker.authorize(childB.grantId, authRequest());
  assert.equal(broker.getGrant(parent.grantId)?.validity.remainingUses, 0, "父预算应被扣到 0");

  // 父预算耗尽后，子链的第二次使用必须失败
  assert.throws(
    () => broker.authorize(childA.grantId, authRequest()),
    (error) => expectCode(error, "DELEGATION_EXPIRED")
  );
});

test("父预算耗尽后不能新开子委托", () => {
  const { broker } = makeBroker();
  const parent = broker.createGrant({
    ...grantBase(1_060_000),
    issuer: { kind: "user", id: "user-1" },
    subject: { kind: "plugin", packageId: "org.test.plugins.p" },
    audiencePackageId: "org.test.plugins.p",
    delegable: true,
    maxChainHops: 2,
    remainingUses: 1
  });

  const child = broker.createGrant({
    ...grantBase(1_060_000),
    issuer: { kind: "plugin", id: "org.test.plugins.p" },
    parentGrantId: parent.grantId,
    remainingUses: 1
  });
  broker.authorize(child.grantId, authRequest());

  assert.throws(
    () =>
      broker.createGrant({
        ...grantBase(1_060_000),
        issuer: { kind: "plugin", id: "org.test.plugins.p" },
        parentGrantId: parent.grantId,
        remainingUses: 1
      }),
    (error) => expectCode(error, "DELEGATION_ESCALATION")
  );
});

// ---------- LA-3：物理通道路径穿越 ----------

test("物理通道 installationId 拒绝 . 与 .. 逃逸", () => {
  assert.throws(
    () => channelEndpointPath("/var/lib/insertall/root", "..", "shell"),
    (error) => expectCode(error, "INVALID_ARGUMENT")
  );
  assert.throws(
    () => channelEndpointPath("/var/lib/insertall/root", ".", "shell"),
    (error) => expectCode(error, "INVALID_ARGUMENT")
  );
  for (const id of ["../..", "a/../../b", "C:\\x", ""]) {
    assert.throws(
      () => channelEndpointPath("/var/lib/insertall/root", id, "shell"),
      (error) => expectCode(error, "INVALID_ARGUMENT")
    );
  }
  assert.equal(
    channelEndpointPath("/var/lib/insertall/root", "install-0001", "shell"),
    join(resolve("/var/lib/insertall/root"), "install-0001", "shell.sock")
  );
});

// ---------- I-2：任务记录永不回收 ----------

function createBridgeHarness(maxRecords: number) {
  const scheduler = new TaskScheduler({ lanes: { normal: { concurrency: 4, maxQueue: 64 } } });
  let seq = 0;
  const bridge = new WorkerTaskBridge({
    principal: {
      installationId: "installation-1",
      pluginInstanceId: "instance-1",
      packageId: "org.test.plugins.taskworker",
      subjectId: "user-1",
      generationId: "generation-1",
      workerId: "worker-1",
      sessionId: "session-1",
      revocationEpoch: 0
    },
    scheduler,
    assertActive: () => undefined,
    getRevocationEpoch: () => 0,
    deliverRun: async (params) => ({
      taskId: params.taskId,
      executionId: params.executionId,
      accepted: true,
      duplicate: false
    }),
    deliverCancel: async (params) => ({ taskId: params.taskId, accepted: true }),
    terminateWorker: () => undefined,
    idFactory: () => `task-${++seq}`,
    limits: { maxRecords }
  });
  return { bridge };
}

function settleSucceeded(
  bridge: WorkerTaskBridge,
  record: { taskId: string; executionId: string },
  digest: string
): void {
  bridge.settle({
    taskId: record.taskId,
    executionId: record.executionId,
    outcome: "succeeded",
    result: { ok: true },
    terminalDigest: digest,
    lastProgressSequence: 0
  } as never);
}

test("终态任务记录达到上限后被回收，Worker 不会永久拒绝新任务", async () => {
  const { bridge } = createBridgeHarness(3);
  for (let i = 0; i < 3; i += 1) {
    const record = await bridge.submit({ runKey: "demo.run", idempotencyKey: `key-${i}` });
    settleSucceeded(bridge, record, `digest-${i}`);
  }
  assert.equal(bridge.getStats().records, 3);

  const next = await bridge.submit({ runKey: "demo.run", idempotencyKey: "key-new" });
  assert.ok(next.taskId, "容量达到上限后仍应接受新任务");
  assert.ok(bridge.getStats().records <= 3, "记录数不得超过上限");
});

test("运行中的任务不会被容量回收淘汰", async () => {
  const { bridge } = createBridgeHarness(2);
  const first = await bridge.submit({ runKey: "demo.run", idempotencyKey: "run-a" });
  const second = await bridge.submit({ runKey: "demo.run", idempotencyKey: "run-b" });
  assert.ok(first.taskId && second.taskId);

  await assert.rejects(
    () => bridge.submit({ runKey: "demo.run", idempotencyKey: "run-c" }),
    (error) => expectCode(error, "QUEUE_FULL")
  );
});

// ---------- I-1：metadata 无规模限制 ----------

test("任务 metadata 超过深度或体积上限时被拒绝", async () => {
  const { bridge } = createBridgeHarness(16);
  const deep: Record<string, unknown> = {};
  let cursor = deep;
  for (let i = 0; i < 10; i += 1) {
    const next: Record<string, unknown> = {};
    cursor.child = next;
    cursor = next;
  }
  await assert.rejects(
    () => bridge.submit({ runKey: "demo.run", idempotencyKey: "deep", metadata: deep }),
    (error) => expectCode(error, "TASK_SUBMISSION_INVALID")
  );
  await assert.rejects(
    () =>
      bridge.submit({
        runKey: "demo.run",
        idempotencyKey: "big",
        metadata: { blob: "x".repeat(70 * 1024) }
      }),
    (error) => expectCode(error, "TASK_SUBMISSION_INVALID")
  );
});

// ---------- SS-5：空身份过滤器撤销全部会话 ----------

test("invalidateIdentity 空过滤器被拒绝，不会撤销全部会话", () => {
  const revocations = new RevocationCoordinator({ clock: () => 1_000_000 });
  const permissions = new PermissionBroker({ clock: () => 1_000_000 });
  const broker = new SessionCapabilityBroker({
    coreBootId: "boot-1",
    permissions,
    revocations,
    clock: () => 1_000_000
  });
  broker.createSession({
    installationId: "installation-1",
    pluginInstanceId: "instance-1",
    generation: "generation-1",
    workerId: "worker-1",
    subjectId: "user-1"
  } as never);
  assert.equal(broker.sessionCount(), 1);
  assert.throws(
    () => broker.invalidateIdentity({}),
    (error) => expectCode(error, "INVALID_ARGUMENT")
  );
  assert.equal(broker.sessionCount(), 1, "空过滤器不得撤销会话");
});

// ---------- N-19：NAT64 / 6to4 内嵌 IPv4 ----------

test("NAT64 与 6to4 地址被视为内网并封禁，公网 IPv6 不误伤", () => {
  assert.equal(isBlockedAddress("64:ff9b::7f00:1"), true);
  assert.equal(isBlockedAddress("2002:7f00:0001::"), true);
  assert.equal(isBlockedAddress("2001:4860:4860::8888"), false);
  assert.equal(isBlockedAddress("2606:4700::1111"), false);
});
