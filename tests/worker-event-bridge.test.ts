import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import { EventBus, type EventEnvelope } from "../packages/core/src/events.js";
import { WorkerProcess } from "../packages/runtime/src/process-supervisor.js";
import {
  WorkerEventBridge,
  type EventDeliverAck,
  type WorkerEventBridgeLimits,
  type WorkerEventBridgeOptions,
  type WorkerEventTopicRegistry
} from "../packages/runtime/src/worker-event-bridge.js";
import type { WorkerPrincipal } from "../packages/runtime/src/worker-principal.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

const PACKAGE_ID = "org.test.plugins.eventworker";
const TOPIC_SUB = "org.test.events.notes.created";
const TOPIC_DELETED = "org.test.events.notes.deleted";
const TOPIC_DECLARED = "org.test.plugins.eventworker.published";
const TOPIC_MISSING = "org.test.events.missing";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(5);
  }
  assert.ok(condition(), "condition was not observed before timeout");
}

function topicRegistry(entries: Record<string, string>): WorkerEventTopicRegistry {
  const topics = new Map(Object.entries(entries));
  return {
    getTopic(topic: string) {
      const publisherId = topics.get(topic);
      return publisherId ? { id: topic, publisherId } : undefined;
    },
    listTopics() {
      return [...topics.keys()].sort();
    }
  };
}

function principalFor(packageId = PACKAGE_ID): WorkerPrincipal {
  return {
    installationId: "installation-1",
    pluginInstanceId: "instance-1",
    packageId,
    subjectId: "user-1",
    generationId: "generation-1",
    workerId: "worker-1",
    sessionId: "session-1",
    revocationEpoch: 0
  };
}

function eventManifest(eventIds: string[] = []): Manifest {
  return createPluginManifest({
    id: PACKAGE_ID,
    runtime: { id: "org.insertall.runtime.worker", version: "^1.0.0" },
    provides: {
      tools: [],
      resources: [],
      events: eventIds.map((id) => ({ id, capabilityApi: "1.0" }))
    }
  });
}

interface BridgeHarness {
  bridge: WorkerEventBridge;
  bus: EventBus;
  topics: WorkerEventTopicRegistry;
  deliveries: Array<{ deliveryId: string; event: EventEnvelope }>;
}

function createBridge(
  overrides: Partial<Omit<WorkerEventBridgeOptions, "principal" | "manifest">> & {
    manifest?: Manifest;
    limits?: Partial<WorkerEventBridgeLimits>;
  } = {}
): BridgeHarness {
  const bus = overrides.bus ?? new EventBus();
  const topics =
    overrides.topics ??
    topicRegistry({
      [TOPIC_SUB]: "org.test.spec.notes",
      [TOPIC_DELETED]: "org.test.spec.notes",
      [TOPIC_DECLARED]: PACKAGE_ID,
      "runtime.ready": "org.insertall.runtime.worker",
      "host.admin": "org.insertall.host",
      "task.progress": "org.insertall.core",
      "device.state": "org.insertall.provider"
    });
  const deliveries: Array<{ deliveryId: string; event: EventEnvelope }> = [];
  const bridge = new WorkerEventBridge({
    principal: principalFor(),
    manifest: overrides.manifest ?? eventManifest([TOPIC_DECLARED]),
    bus,
    topics,
    authorize: overrides.authorize ?? (() => undefined),
    assertActive: overrides.assertActive ?? (() => undefined),
    getRevocationEpoch: overrides.getRevocationEpoch ?? (() => 0),
    deliver:
      overrides.deliver ??
      (async (params) => {
        deliveries.push({ deliveryId: params.deliveryId, event: params.event });
        return { deliveryId: params.deliveryId, status: "handled", duplicate: false };
      }),
    limits: overrides.limits
  });
  return { bridge, bus, topics, deliveries };
}

function envelope(topic: string, sequence: number, block = false): EventEnvelope {
  return {
    id: `event-${topic}-${sequence}`,
    publisherId: "org.test.spec.notes",
    topic,
    sequence,
    timestamp: Date.now(),
    delivery: "volatile",
    payload: { sequence, block }
  };
}

function neverAck(): Promise<EventDeliverAck> {
  return new Promise<EventDeliverAck>(() => undefined);
}

test("通配符只展开已注册主题，* 不自动开放受限命名空间", async () => {
  const authorized: string[] = [];
  const harness = createBridge({
    authorize: (action, resource) => {
      authorized.push(`${action}:${resource}`);
    }
  });

  const result = await harness.bridge.subscribe({
    subscriptionId: "subscription-wildcard",
    topics: ["org.test.events.notes.*", "*"]
  });
  assert.deepEqual(result.acceptedTopics, [TOPIC_SUB, TOPIC_DELETED, TOPIC_DECLARED]);
  for (const forbidden of ["runtime.ready", "host.admin", "task.progress", "device.state"]) {
    assert.ok(!result.acceptedTopics.includes(forbidden));
  }
  assert.deepEqual(authorized, [
    `event.subscribe:event/${TOPIC_SUB}`,
    `event.subscribe:event/${TOPIC_DELETED}`,
    `event.subscribe:event/${TOPIC_DECLARED}`
  ]);
  assert.equal(harness.bus.listSubscriptions().length, 1);

  // 显式订阅受限命名空间仍需注册和权限，但不会被 * 自动放大。
  const explicit = await harness.bridge.subscribe({
    subscriptionId: "subscription-explicit",
    topics: ["runtime.ready"]
  });
  assert.deepEqual(explicit.acceptedTopics, ["runtime.ready"]);
  harness.bridge.dispose();
});

test("未注册主题、空展开与 durable 请求明确失败", async () => {
  const harness = createBridge();
  await assert.rejects(
    harness.bridge.subscribe({ subscriptionId: "subscription-missing", topics: [TOPIC_MISSING] }),
    (error) => expectCode(error, "EVENT_TOPIC_NOT_FOUND")
  );
  await assert.rejects(
    harness.bridge.subscribe({ subscriptionId: "subscription-empty", topics: ["nothing.*"] }),
    (error) => expectCode(error, "EVENT_TOPIC_NOT_FOUND")
  );
  await assert.rejects(
    harness.bridge.subscribe({
      subscriptionId: "subscription-durable",
      topics: [TOPIC_SUB],
      delivery: "durable"
    }),
    (error) => expectCode(error, "EVENT_DELIVERY_UNSUPPORTED")
  );
  await assert.rejects(
    harness.bridge.publish({ topic: TOPIC_DECLARED, payload: {}, delivery: "durable" }),
    (error) => expectCode(error, "EVENT_DELIVERY_UNSUPPORTED")
  );
  assert.equal(harness.bus.listSubscriptions().length, 0);
  harness.bridge.dispose();
});

test("主题权限被拒绝时订阅整体失败且不注册 EventBus handler", async () => {
  const authorized: string[] = [];
  const harness = createBridge({
    authorize: (_action, resource) => {
      authorized.push(resource);
      if (resource === `event/${TOPIC_DELETED}`) {
        throw new CoreError("PERMISSION_DENIED", "denied for test");
      }
    }
  });

  await assert.rejects(
    harness.bridge.subscribe({
      subscriptionId: "subscription-denied",
      topics: [TOPIC_SUB, TOPIC_DELETED]
    }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
  assert.deepEqual(authorized, [`event/${TOPIC_SUB}`, `event/${TOPIC_DELETED}`]);
  assert.equal(harness.bus.listSubscriptions().length, 0);
  assert.equal(harness.bridge.getStats().subscriptions, 0);
  harness.bridge.dispose();
});

test("发布只能发布自身声明事件，Host 忽略自报发布者", async () => {
  const harness = createBridge();
  const received: EventEnvelope[] = [];
  harness.bus.subscribe([TOPIC_DECLARED], (event) => {
    received.push(event);
  });

  const authorized: string[] = [];
  const publishHarness = createBridge({
    bus: harness.bus,
    topics: harness.topics,
    authorize: (action, resource) => {
      authorized.push(`${action}:${resource}`);
    }
  });

  await publishHarness.bridge.publish({
    topic: TOPIC_DECLARED,
    payload: { value: 1 },
    publisherId: "org.evil",
    packageId: "org.evil",
    sessionId: "foreign-session"
  });
  assert.equal(received.length, 1);
  assert.equal(received[0]?.publisherId, PACKAGE_ID);
  assert.deepEqual(authorized, [`event.publish:event/${TOPIC_DECLARED}`]);

  await assert.rejects(
    publishHarness.bridge.publish({ topic: TOPIC_MISSING, payload: {} }),
    (error) => expectCode(error, "EVENT_NOT_DECLARED")
  );
  await assert.rejects(
    publishHarness.bridge.publish({ topic: TOPIC_SUB, payload: {} }),
    (error) => expectCode(error, "EVENT_NOT_DECLARED")
  );
  harness.bridge.dispose();
  publishHarness.bridge.dispose();
});

test("单订阅严格保序，跨订阅并行且慢订阅不阻塞其他订阅", async () => {
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const order: string[] = [];
  let bDelivered = false;

  const harness = createBridge({
    deliver: async (params) => {
      const payload = params.event.payload as { sequence?: number; block?: boolean } | undefined;
      const key = `${params.event.topic}:${String(payload?.sequence)}`;
      order.push(`start:${key}`);
      if (params.event.topic === TOPIC_SUB && payload?.block === true) {
        await firstGate;
      }
      order.push(`end:${key}`);
      if (params.event.topic === TOPIC_DELETED) bDelivered = true;
      return { deliveryId: params.deliveryId, status: "handled", duplicate: false };
    }
  });

  await harness.bridge.subscribe({ subscriptionId: "subscription-a", topics: [TOPIC_SUB] });
  await harness.bridge.subscribe({ subscriptionId: "subscription-b", topics: [TOPIC_DELETED] });

  await harness.bus.publish({ publisherId: "org.test.spec.notes", topic: TOPIC_SUB, payload: { sequence: 1, block: true } });
  await harness.bus.publish({ publisherId: "org.test.spec.notes", topic: TOPIC_SUB, payload: { sequence: 2, block: false } });
  await waitFor(() => order.includes("start:org.test.events.notes.created:1"));
  await harness.bus.publish({ publisherId: "org.test.spec.notes", topic: TOPIC_DELETED, payload: { sequence: 1 } });
  await waitFor(() => bDelivered);

  assert.ok(!order.includes("start:org.test.events.notes.created:2"));
  releaseFirst?.();
  await waitFor(() => order.includes("end:org.test.events.notes.created:2"));
  assert.deepEqual(
    order.filter((item) => item.includes("org.test.events.notes.created")),
    [
      "start:org.test.events.notes.created:1",
      "end:org.test.events.notes.created:1",
      "start:org.test.events.notes.created:2",
      "end:org.test.events.notes.created:2"
    ]
  );
  harness.bridge.dispose();
});

test("队列满返回 EVENT_BACKPRESSURE 并计入 dropped，不无限增长", async () => {
  const harness = createBridge({
    deliver: () => neverAck(),
    limits: { maxPendingDeliveries: 2, maxPendingPayloadBytes: 64 * 1024 }
  });
  await harness.bridge.subscribe({ subscriptionId: "subscription-queue", topics: [TOPIC_SUB] });

  const results = [];
  for (let index = 1; index <= 6; index += 1) {
    results.push(
      await harness.bus.publish({
        publisherId: "org.test.spec.notes",
        topic: TOPIC_SUB,
        payload: { sequence: index }
      })
    );
  }
  const dropped = results.reduce((sum, item) => sum + (item.dropped ?? 0), 0);
  assert.ok(dropped >= 1, `expected backpressure drops, got ${dropped}`);
  assert.ok(harness.bridge.getStats().dropped >= 1);
  assert.equal(harness.bridge.getStats().subscriptions, 1);
  harness.bridge.dispose();
});

test("ACK 超时记 unknown 不重试，连续超时只断路目标订阅", async () => {
  let attempts = 0;
  const harness = createBridge({
    deliver: () => {
      attempts += 1;
      return neverAck();
    },
    limits: { ackTimeoutMs: 20, consecutiveTimeoutLimit: 3, unsubscribeWaitMs: 50 }
  });
  await harness.bridge.subscribe({ subscriptionId: "subscription-timeout", topics: [TOPIC_SUB] });

  for (let index = 1; index <= 3; index += 1) {
    await harness.bus.publish({
      publisherId: "org.test.spec.notes",
      topic: TOPIC_SUB,
      payload: { sequence: index }
    });
  }
  await waitFor(() => harness.bridge.getStats().unknown === 3);
  assert.equal(attempts, 3, "volatile timeout must not retry the same delivery");
  assert.equal(harness.bridge.getStats().subscriptions, 0);
  assert.equal(harness.bridge.getStats().delivered, 0);

  const after = await harness.bus.publish({
    publisherId: "org.test.spec.notes",
    topic: TOPIC_SUB,
    payload: { sequence: 4 }
  });
  assert.equal(after.delivered, 0);
  assert.equal(attempts, 3);
  harness.bridge.dispose();
});

test("投递前重查 active 与撤销纪元，撤销后订阅自动关闭", async () => {
  let epoch = 0;
  let active = true;
  const harness = createBridge({
    getRevocationEpoch: () => epoch,
    assertActive: () => {
      if (!active) throw new CoreError("WORKER_STATE_INVALID", "worker inactive");
    }
  });
  await harness.bridge.subscribe({ subscriptionId: "subscription-epoch", topics: [TOPIC_SUB] });

  epoch = 1;
  const revoked = await harness.bus.publish({
    publisherId: "org.test.spec.notes",
    topic: TOPIC_SUB,
    payload: { sequence: 1 }
  });
  assert.equal(revoked.delivered, 0);
  assert.equal(revoked.failed, 1);
  assert.equal(harness.deliveries.length, 0);
  assert.equal(harness.bridge.getStats().subscriptions, 0);

  active = false;
  await assert.rejects(
    harness.bridge.subscribe({ subscriptionId: "subscription-inactive", topics: [TOPIC_SUB] }),
    (error) => expectCode(error, "WORKER_STATE_INVALID")
  );
  harness.bridge.dispose();
});

test("其他 Worker 的 subscriptionId 不可枚举，unsubscribe 幂等且清理无残留", async () => {
  const bus = new EventBus();
  const topics = topicRegistry({ [TOPIC_SUB]: "org.test.spec.notes" });
  const workerA = createBridge({ bus, topics });
  const workerB = createBridge({ bus, topics });

  await workerA.bridge.subscribe({ subscriptionId: "subscription-a", topics: [TOPIC_SUB] });
  await workerB.bridge.subscribe({ subscriptionId: "subscription-b", topics: [TOPIC_SUB] });
  assert.equal(bus.listSubscriptions().length, 2);

  await assert.rejects(
    workerA.bridge.unsubscribe({ subscriptionId: "subscription-b" }),
    (error) => expectCode(error, "EVENT_SUBSCRIPTION_NOT_FOUND")
  );
  assert.equal(workerB.bridge.getStats().subscriptions, 1);
  assert.equal(bus.listSubscriptions().length, 2);

  assert.deepEqual(await workerA.bridge.unsubscribe({ subscriptionId: "subscription-a" }), {
    subscriptionId: "subscription-a",
    alreadyClosed: false
  });
  assert.deepEqual(await workerA.bridge.unsubscribe({ subscriptionId: "subscription-a" }), {
    subscriptionId: "subscription-a",
    alreadyClosed: true
  });
  assert.equal(bus.listSubscriptions().length, 1);

  workerA.bridge.dispose();
  assert.equal(workerA.bridge.getStats().subscriptions, 0);
  assert.equal(bus.listSubscriptions().length, 1);
  workerB.bridge.dispose();
  assert.equal(bus.listSubscriptions().length, 0);
});

test("EventBus 使用有界 Promise.allSettled 扇出，慢消费者不阻塞其他订阅", async () => {
  const bus = new EventBus({ maxFanoutConcurrency: 2 });
  let activeHandlers = 0;
  let maxActive = 0;
  const completed: number[] = [];

  for (let index = 0; index < 5; index += 1) {
    bus.subscribe([TOPIC_SUB], async () => {
      activeHandlers += 1;
      maxActive = Math.max(maxActive, activeHandlers);
      await delay(10);
      completed.push(index);
      activeHandlers -= 1;
    });
  }

  const result = await bus.publish({
    publisherId: "org.test.spec.notes",
    topic: TOPIC_SUB,
    payload: {}
  });
  assert.equal(result.delivered, 5);
  assert.equal(result.failed, 0);
  assert.ok(maxActive <= 2, `fan-out concurrency exceeded bound: ${maxActive}`);
  assert.equal(completed.length, 5);
  assert.equal(activeHandlers, 0);
});

async function withPluginDirectory<T>(
  moduleSource: string,
  callback: (directory: string) => Promise<T>
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-event-bridge-"));
  try {
    await writeFile(join(directory, "plugin.mjs"), moduleSource, "utf8");
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function integrationManifest(toolIds: string[], eventIds: string[] = []): Manifest {
  return createPluginManifest({
    id: PACKAGE_ID,
    runtime: { id: "org.insertall.runtime.worker", version: "^1.0.0" },
    provides: {
      tools: toolIds.map((id) => ({
        id,
        capabilityApi: "1.0",
        permission: "notes.write",
        interaction: "interactive",
        sideEffect: "read",
        idempotent: true
      })),
      resources: [],
      events: eventIds.map((id) => ({ id, capabilityApi: "1.0" }))
    }
  });
}

function integrationHost(
  bus: EventBus,
  topics: WorkerEventTopicRegistry,
  limits: Partial<WorkerEventBridgeLimits> = {}
) {
  return {
    events: bus,
    topics,
    authorize: () => undefined,
    limits
  };
}

test("真实 Worker：ready 前不执行 handler，ready 后按投递顺序释放缓存", async () => {
  const bus = new EventBus();
  const topics = topicRegistry({ [TOPIC_SUB]: "org.test.spec.notes" });
  const moduleSource = `
export function activate(context) {
  const executions = [];
  const subscription = context.events.subscribe(["${TOPIC_SUB}"], (event) => {
    executions.push(event.payload?.sequence ?? null);
  });
  return {
    tools: {
      "${PACKAGE_ID}.state": async () => ({
        state: subscription.state,
        executions: [...executions]
      })
    },
    resources: {}
  };
}
`;
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: integrationManifest([`${PACKAGE_ID}.state`]),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      eventHost: integrationHost(bus, topics, { handshakeDelayMs: 250 })
    });
    try {
      await worker.start();
      await worker.activate();

      await bus.publish({
        publisherId: "org.test.spec.notes",
        topic: TOPIC_SUB,
        payload: { sequence: 1 }
      });
      await bus.publish({
        publisherId: "org.test.spec.notes",
        topic: TOPIC_SUB,
        payload: { sequence: 2 }
      });

      const before = (await worker.invokeTool(`${PACKAGE_ID}.state`, {})) as {
        state: string;
        executions: number[];
      };
      assert.equal(before.state, "handshaking");
      assert.deepEqual(before.executions, []);

      await delay(450);
      const after = (await worker.invokeTool(`${PACKAGE_ID}.state`, {})) as {
        state: string;
        executions: number[];
      };
      assert.equal(after.state, "ready");
      assert.deepEqual(after.executions, [1, 2]);
    } finally {
      await worker.terminate("test cleanup");
    }
  });
  assert.equal(bus.listSubscriptions().length, 0);
});

test("真实 Worker：伪造身份被拒绝、未声明主题/发布失败、重复 delivery 与退出清理", async () => {
  const bus = new EventBus();
  const topics = topicRegistry({ [TOPIC_SUB]: "org.test.spec.notes" });
  const rawHelper = `
const SESSION = process.env.INSERTALL_WORKER_SESSION;
function rawRequest(options) {
  const id = options.id;
  const timeoutMs = 2000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      process.off("message", onMessage);
      reject(new Error("raw request timeout"));
    }, timeoutMs);
    function onMessage(message) {
      if (message && message.type === "response" && message.id === id) {
        clearTimeout(timer);
        process.off("message", onMessage);
        resolve(message);
      }
    }
    process.on("message", onMessage);
    process.send({
      protocol: "insertall-ipc",
      version: 1,
      type: "request",
      sessionId: SESSION,
      deadlineAt: Date.now() + timeoutMs,
      revocationEpoch: 0,
      ...(options.identity ?? {}),
      id,
      method: options.method,
      params: options.params
    });
  });
}
`;
  const moduleSource = `
${rawHelper}
export function activate(context) {
  const executions = [];
  const subscription = context.events.subscribe(["${TOPIC_SUB}"], (event) => {
    executions.push(event.payload?.sequence ?? null);
  });
  return {
    tools: {
      "${PACKAGE_ID}.ready": async () => {
        await subscription.ready;
        return { id: subscription.id, state: subscription.state };
      },
      "${PACKAGE_ID}.count": async () => ({ count: executions.length }),
      "${PACKAGE_ID}.forge": async () =>
        rawRequest({
          id: "forge-event-0001",
          method: "event.subscribe",
          params: { subscriptionId: "subscription-forged", topics: ["${TOPIC_SUB}"] },
          identity: { packageId: "org.evil", userId: "user-evil" }
        }),
      "${PACKAGE_ID}.undeclared": async () => {
        const bad = context.events.subscribe(["${TOPIC_MISSING}"], () => undefined);
        try {
          await bad.ready;
          return { ok: true };
        } catch (error) {
          return { ok: false, code: error?.code };
        }
      },
      "${PACKAGE_ID}.publish-bad": async () => {
        try {
          await context.events.publish("${TOPIC_MISSING}", {});
          return { ok: true };
        } catch (error) {
          return { ok: false, code: error?.code };
        }
      }
    },
    resources: {}
  };
}
`;
  const toolIds = [
    `${PACKAGE_ID}.ready`,
    `${PACKAGE_ID}.count`,
    `${PACKAGE_ID}.forge`,
    `${PACKAGE_ID}.undeclared`,
    `${PACKAGE_ID}.publish-bad`
  ];
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: integrationManifest(toolIds),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      eventHost: integrationHost(bus, topics)
    });
    try {
      await worker.start();
      await worker.activate();
      const ready = (await worker.invokeTool(`${PACKAGE_ID}.ready`, {})) as {
        id: string;
        state: string;
      };
      assert.equal(ready.state, "ready");
      assert.equal(bus.listSubscriptions().length, 1);

      const forged = (await worker.invokeTool(`${PACKAGE_ID}.forge`, {})) as {
        ok: boolean;
        error?: { code: string };
      };
      assert.equal(forged.ok, false);
      assert.equal(forged.error?.code, "CALLER_IDENTITY_UNTRUSTED");
      assert.equal(bus.listSubscriptions().length, 1);

      const undeclared = (await worker.invokeTool(`${PACKAGE_ID}.undeclared`, {})) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(undeclared.ok, false);
      assert.equal(undeclared.code, "EVENT_TOPIC_NOT_FOUND");

      const publishBadResult = (await worker.invokeTool(`${PACKAGE_ID}.publish-bad`, {})) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(publishBadResult.ok, false);
      assert.equal(publishBadResult.code, "EVENT_NOT_DECLARED");

      const first = await worker.deliverEvent(
        ready.id,
        envelope(TOPIC_SUB, 1),
        "delivery-duplicate-1"
      );
      assert.deepEqual(first, {
        deliveryId: "delivery-duplicate-1",
        status: "handled",
        duplicate: false
      });
      const duplicate = await worker.deliverEvent(
        ready.id,
        envelope(TOPIC_SUB, 1),
        "delivery-duplicate-1"
      );
      assert.deepEqual(duplicate, {
        deliveryId: "delivery-duplicate-1",
        status: "handled",
        duplicate: true
      });
      const count = (await worker.invokeTool(`${PACKAGE_ID}.count`, {})) as { count: number };
      assert.equal(count.count, 1);

      await worker.deliverEvent(ready.id, envelope(TOPIC_SUB, 2), "delivery-duplicate-2");
      const countAfter = (await worker.invokeTool(`${PACKAGE_ID}.count`, {})) as {
        count: number;
      };
      assert.equal(countAfter.count, 2);
    } finally {
      await worker.terminate("test cleanup");
    }
  });
  assert.equal(bus.listSubscriptions().length, 0);
});

test("真实 Worker：只能发布自身声明事件，自报 publisherId 被 Host 覆盖", async () => {
  const bus = new EventBus();
  const topics = topicRegistry({ [TOPIC_DECLARED]: PACKAGE_ID });
  const received: EventEnvelope[] = [];
  bus.subscribe([TOPIC_DECLARED], (event) => {
    received.push(event);
  });
  const rawHelper = `
const SESSION = process.env.INSERTALL_WORKER_SESSION;
function rawPublish(publisherId) {
  const id = "publish-forged-0001";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("raw request timeout")), 2000);
    function onMessage(message) {
      if (message && message.type === "response" && message.id === id) {
        clearTimeout(timer);
        process.off("message", onMessage);
        resolve(message);
      }
    }
    process.on("message", onMessage);
    process.send({
      protocol: "insertall-ipc",
      version: 1,
      type: "request",
      id,
      method: "event.publish",
      params: {
        topic: "${TOPIC_DECLARED}",
        payload: { via: "raw" },
        publisherId
      },
      sessionId: SESSION,
      deadlineAt: Date.now() + 2000,
      revocationEpoch: 0
    });
  });
}
`;
  const moduleSource = `
${rawHelper}
export function activate(context) {
  return {
    tools: {
      "${PACKAGE_ID}.publish": async () => context.events.publish("${TOPIC_DECLARED}", { via: "sdk" }),
      "${PACKAGE_ID}.publish-forged": async () => rawPublish("org.evil")
    },
    resources: {}
  };
}
`;
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: integrationManifest(
        [`${PACKAGE_ID}.publish`, `${PACKAGE_ID}.publish-forged`],
        [TOPIC_DECLARED]
      ),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      eventHost: integrationHost(bus, topics)
    });
    try {
      await worker.start();
      await worker.activate();

      await worker.invokeTool(`${PACKAGE_ID}.publish`, {});
      assert.equal(received.length, 1);
      assert.equal(received[0]?.publisherId, PACKAGE_ID);
      assert.deepEqual(received[0]?.payload, { via: "sdk" });

      const forged = (await worker.invokeTool(`${PACKAGE_ID}.publish-forged`, {})) as {
        ok: boolean;
        result?: { delivered: number };
      };
      assert.equal(forged.ok, true);
      assert.equal(received.length, 2);
      assert.equal(received[1]?.publisherId, PACKAGE_ID);
      assert.deepEqual(received[1]?.payload, { via: "raw" });
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});