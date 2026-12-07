/**
 * 文件名: declarative-trigger.test.ts
 * 描述: M2-D04 声明式 Trigger 验收：未授权事件、队列有界、撤销/停止、schedule 接入与 latest 合并。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog
} from "../packages/declarative/src/compiler.js";
import type { DeclarativeGuard } from "../packages/declarative/src/executor.js";
import type { DeclarativePlan } from "../packages/declarative/src/plan.js";
import {
  DeclarativeTriggerEngine,
  parseScheduleIntervalMs,
  type DeclarativeEventSource,
  type DeclarativeScheduleSource,
  type DeclarativeTriggerInvocation
} from "../packages/declarative/src/triggers.js";
import { DECLARATIVE_ENTRY_FORMAT, DECLARATIVE_RUNTIME_ID } from "../packages/spec/src/validate.js";
import type { DeclarativePlugin, Manifest } from "../packages/spec/src/types.js";
import { expectCode } from "./helpers.js";

const PKG_ID = "org.test.plugins.trigger";
const RUN_TOOL = `${PKG_ID}.run`;
const EVENT = `${PKG_ID}.tick`;

const emptyCatalog: CapabilityCatalog = {
  getTool: () => undefined,
  getResource: () => undefined,
  getEvent: () => undefined
};

function compileTriggerPlan(options: {
  kind: "event" | "schedule";
  concurrency: "serial" | "latest" | "parallel";
  queueLimit: number;
}): DeclarativePlan {
  const needsEvent = options.kind === "event";
  const manifest: Manifest = {
    schemaVersion: 1,
    id: PKG_ID,
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: needsEvent
      ? [{ action: "event.subscribe", resource: "event/**", reason: "test" }]
      : [],
    provides: {
      tools: [
        {
          id: RUN_TOOL,
          capabilityApi: "1.0",
          permission: "trigger.run",
          interaction: "background",
          sideEffect: "none",
          idempotent: true
        }
      ],
      resources: [],
      events: needsEvent ? [{ id: EVENT, capabilityApi: "1.0" }] : []
    }
  };
  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: true,
        outputSchema: true,
        steps: [{ id: "seed", kind: "const", value: "ok" }],
        output: { var: "$steps.seed" }
      }
    },
    resources: {},
    triggers: [
      needsEvent
        ? {
            id: "on_tick",
            kind: "event",
            event: EVENT,
            tool: RUN_TOOL,
            input: { var: "$event" },
            idempotencyKey: { var: "$event.id" },
            concurrency: options.concurrency,
            queueLimit: options.queueLimit
          }
        : {
            id: "on_tick",
            kind: "schedule",
            schedule: "every 1s",
            tool: RUN_TOOL,
            input: { var: "$context" },
            idempotencyKey: "scheduled-tick",
            concurrency: options.concurrency,
            queueLimit: options.queueLimit
          }
    ]
  };
  return compileDeclarativePlugin(plugin, { manifest, catalog: emptyCatalog });
}

class FakeGuard implements DeclarativeGuard {
  epoch = 1;
  deny = false;
  readonly authorized: Array<{ action: string; resource: string }> = [];
  getRevocationEpoch(): number {
    return this.epoch;
  }
  authorize(request: { action: string; resource: string }): void {
    this.authorized.push(request);
    if (this.deny) {
      throw new CoreError("PERMISSION_DENIED", "denied by test guard", {});
    }
  }
}

class FakeEventSource implements DeclarativeEventSource {
  private readonly handlers = new Map<
    string,
    Array<(envelope: { topic?: string; [key: string]: unknown }) => void>
  >();

  subscribe(
    topics: string[],
    handler: (envelope: { topic?: string; [key: string]: unknown }) => void
  ): { dispose(): void } {
    for (const topic of topics) {
      const list = this.handlers.get(topic) ?? [];
      list.push(handler);
      this.handlers.set(topic, list);
    }
    return {
      dispose: () => {
        for (const topic of topics) {
          this.handlers.set(
            topic,
            (this.handlers.get(topic) ?? []).filter((item) => item !== handler)
          );
        }
      }
    };
  }

  emit(topic: string, payload: unknown, id = "evt-1"): void {
    for (const handler of this.handlers.get(topic) ?? []) {
      handler({ id, topic, payload });
    }
  }
}

interface SinkState {
  readonly calls: DeclarativeTriggerInvocation[];
  readonly resolvers: Array<() => void>;
  gateOpen: boolean;
}

interface EngineHarness {
  engine: DeclarativeTriggerEngine;
  guard: FakeGuard;
  source: FakeEventSource;
  state: SinkState;
}

function buildEngine(
  plan: DeclarativePlan,
  options: {
    guard?: FakeGuard;
    schedule?: DeclarativeScheduleSource;
    gateOpen?: boolean;
    isEventRegistered?: (topic: string) => boolean;
  } = {}
): EngineHarness {
  const guard = options.guard ?? new FakeGuard();
  const source = new FakeEventSource();
  const state: SinkState = { calls: [], resolvers: [], gateOpen: options.gateOpen ?? false };
  const engine = new DeclarativeTriggerEngine({
    triggers: plan.triggers,
    guard,
    events: source,
    ...(options.schedule ? { scheduleSource: options.schedule } : {}),
    ...(options.isEventRegistered ? { isEventRegistered: options.isEventRegistered } : {}),
    invoke: async (invocation) => {
      state.calls.push(invocation);
      if (state.gateOpen) return;
      await new Promise<void>((resolveCall) => state.resolvers.push(resolveCall));
    }
  });
  return { engine, guard, source, state };
}

test("事件触发：已注册且获 event.subscribe 授权后投递并生成 invocationId/幂等键", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "serial", queueLimit: 4 });
  const harness = buildEngine(plan, { gateOpen: true });
  await harness.engine.start();
  assert.deepEqual(harness.guard.authorized, [
    { action: "event.subscribe", resource: `event/${EVENT}` }
  ]);
  harness.source.emit(EVENT, { note: "hello" }, "evt-42");
  await harness.engine.waitForIdle();
  assert.equal(harness.state.calls.length, 1);
  const call = harness.state.calls[0]!;
  assert.equal(call.toolId, RUN_TOOL);
  assert.match(call.invocationId, /^inv-/);
  assert.equal(call.idempotencyKey, "evt-42");
  harness.engine.stop();
});

test("未授权事件订阅被拒绝，引擎失败关闭", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "serial", queueLimit: 4 });
  const guard = new FakeGuard();
  guard.deny = true;
  const harness = buildEngine(plan, { guard, gateOpen: true });
  await assert.rejects(harness.engine.start(), (error) => expectCode(error, "PERMISSION_DENIED"));
  assert.equal(harness.engine.isStopped(), true);
});

test("引用未注册事件时拒绝启动", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "serial", queueLimit: 4 });
  const harness = buildEngine(plan, { gateOpen: true, isEventRegistered: () => false });
  await assert.rejects(
    harness.engine.start(),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_EVENT")
  );
});

test("serial 队列满时有界失败，不无限堆积", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "serial", queueLimit: 2 });
  const harness = buildEngine(plan);
  await harness.engine.start();
  await harness.engine.dispatchEvent(EVENT, { id: "e1", topic: EVENT, payload: {} });
  await harness.engine.dispatchEvent(EVENT, { id: "e2", topic: EVENT, payload: {} });
  await harness.engine.dispatchEvent(EVENT, { id: "e3", topic: EVENT, payload: {} });
  await assert.rejects(
    harness.engine.dispatchEvent(EVENT, { id: "e4", topic: EVENT, payload: {} }),
    (error) => expectCode(error, "DECLARATIVE_TRIGGER_QUEUE_FULL")
  );
  assert.equal(harness.state.calls.length, 1);
  const stats = harness.engine.stats()[0]!;
  assert.equal(stats.queued, 2);
  harness.engine.stop();
});

test("latest 只保留最新待处理事件并审计合并数量", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "latest", queueLimit: 8 });
  const harness = buildEngine(plan);
  await harness.engine.start();
  await harness.engine.dispatchEvent(EVENT, { id: "e1", topic: EVENT, payload: {} });
  await harness.engine.dispatchEvent(EVENT, { id: "e2", topic: EVENT, payload: {} });
  await harness.engine.dispatchEvent(EVENT, { id: "e3", topic: EVENT, payload: {} });
  const stats = harness.engine.stats()[0]!;
  assert.equal(stats.merged, 1);
  assert.equal(stats.queued, 1);
  assert.equal(harness.state.calls.length, 1);
  harness.engine.stop();
});

test("撤销纪元变化后不再触发", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "serial", queueLimit: 4 });
  const harness = buildEngine(plan, { gateOpen: true });
  await harness.engine.start();
  await harness.engine.dispatchEvent(EVENT, { id: "e1", topic: EVENT, payload: {} });
  await harness.engine.waitForIdle();
  assert.equal(harness.state.calls.length, 1);
  harness.guard.epoch = 2;
  await harness.engine.dispatchEvent(EVENT, { id: "e2", topic: EVENT, payload: {} });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  assert.equal(harness.state.calls.length, 1, "撤销后不应再有新触发");
  assert.equal(harness.engine.isStopped(), true);
});

test("stop 后不再接受触发（模拟卸载/停用）", async () => {
  const plan = compileTriggerPlan({ kind: "event", concurrency: "serial", queueLimit: 4 });
  const harness = buildEngine(plan, { gateOpen: true });
  await harness.engine.start();
  harness.engine.stop();
  await harness.engine.dispatchEvent(EVENT, { id: "e1", topic: EVENT, payload: {} });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  assert.equal(harness.state.calls.length, 0);
});

test("schedule 触发复用可注入调度源并按时触发", async () => {
  const plan = compileTriggerPlan({ kind: "schedule", concurrency: "serial", queueLimit: 4 });
  let tick: (() => void) | undefined;
  let startedSchedule: string | undefined;
  const scheduleSource: DeclarativeScheduleSource = {
    start(schedule: string, callback: () => void) {
      startedSchedule = schedule;
      tick = callback;
      return { stop: () => undefined };
    }
  };
  const harness = buildEngine(plan, { schedule: scheduleSource, gateOpen: true });
  await harness.engine.start();
  assert.equal(startedSchedule, "every 1s");
  assert.equal(harness.state.calls.length, 0);
  assert.ok(tick);
  tick();
  await harness.engine.waitForIdle();
  assert.equal(harness.state.calls.length, 1);
  assert.equal(harness.state.calls[0]!.idempotencyKey, "scheduled-tick");
  harness.engine.stop();
});

test("parseScheduleIntervalMs 解析简单调度且拒绝非法值", () => {
  assert.equal(parseScheduleIntervalMs("every 2s"), 2000);
  assert.equal(parseScheduleIntervalMs("500ms"), 500);
  assert.equal(parseScheduleIntervalMs("1m"), 60_000);
  assert.equal(parseScheduleIntervalMs("0s"), null);
  assert.equal(parseScheduleIntervalMs("cron * * * *"), null);
});

test("触发器源码不含 eval/new Function/vm/动态 import", () => {
  const text = readFileSync(resolve(import.meta.dirname, "../packages/declarative/src/triggers.ts"), "utf8");
  assert.equal(/\beval\s*\(/.test(text), false);
  assert.equal(/new\s+Function\s*\(/.test(text), false);
  assert.equal(/node:vm|from\s+["']vm["']/.test(text), false);
  assert.equal(/\bimport\s*\(/.test(text), false);
});
