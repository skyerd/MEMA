/**
 * 文件名: triggers.ts
 * 描述: 声明式事件/定时触发器引擎；授权、幂等、并发策略与有界队列，撤销/卸载后停止新触发。
 */

import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import type { JsonValue } from "../../spec/src/types.js";
import { assertPlainJsonValue, evaluateExpression, isPlainObjectValue } from "./expression.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";
import type { DeclarativeGuard, DeclarativeLogger } from "./executor.js";
import type { DeclarativeTriggerPlan } from "./plan.js";

/** 触发器稳定错误码（便于测试与诊断）。 */
export const DECLARATIVE_TRIGGER_ERROR_CODES = {
  QUEUE_FULL: "DECLARATIVE_TRIGGER_QUEUE_FULL",
  UNKNOWN_EVENT: "DECLARATIVE_UNKNOWN_EVENT",
  EVENT_SOURCE_MISSING: "DECLARATIVE_EVENT_SOURCE_MISSING",
  SCHEDULE_UNSUPPORTED: "DECLARATIVE_SCHEDULE_UNSUPPORTED",
  INVALID_FILTER: "DECLARATIVE_INVALID_OPERAND"
} as const;

/** 事件信封：由宿主事件总线投递；允许额外字段但不信任其原型。 */
export interface DeclarativeEventEnvelope {
  readonly id?: string;
  readonly topic?: string;
  readonly payload?: unknown;
  readonly [key: string]: unknown;
}

export interface DeclarativeEventSubscription {
  dispose(): void;
}

/** 事件源抽象：默认接线到内核 EventBus，但测试可注入。 */
export interface DeclarativeEventSource {
  subscribe(
    topics: string[],
    handler: (envelope: DeclarativeEventEnvelope) => void
  ): DeclarativeEventSubscription;
}

export interface DeclarativeScheduleHandle {
  stop(): void;
}

/** 定时源抽象：复用核心调度/闹钟语义，不承诺 hard realtime。 */
export interface DeclarativeScheduleSource {
  start(schedule: string, tick: () => void): DeclarativeScheduleHandle;
}

export interface DeclarativeTriggerInvocation {
  readonly triggerId: string;
  readonly toolId: string;
  readonly input: JsonValue;
  readonly idempotencyKey: string;
  readonly invocationId: string;
  readonly event: JsonValue;
}

export type DeclarativeTriggerSink = (
  invocation: DeclarativeTriggerInvocation
) => Promise<void> | void;

export interface DeclarativeTriggerEngineOptions {
  readonly triggers: readonly DeclarativeTriggerPlan[];
  readonly guard: DeclarativeGuard;
  readonly invoke: DeclarativeTriggerSink;
  readonly events?: DeclarativeEventSource;
  readonly scheduleSource?: DeclarativeScheduleSource;
  readonly isEventRegistered?: (topic: string) => boolean;
  readonly clock?: () => number;
  readonly idFactory?: () => string;
  readonly logger?: DeclarativeLogger;
}

export interface DeclarativeTriggerRuntimeStats {
  readonly triggerId: string;
  readonly concurrency: DeclarativeTriggerPlan["concurrency"];
  readonly active: number;
  readonly queued: number;
  /** `latest` 策略下被合并丢弃的待处理事件数（审计用）。 */
  readonly merged: number;
  readonly stopped: boolean;
  readonly invocations: number;
}

interface PendingTrigger {
  readonly event: JsonValue;
  readonly input: JsonValue;
  readonly idempotencyKey: string;
  readonly invocationId: string;
}

interface TriggerState {
  readonly plan: DeclarativeTriggerPlan;
  active: number;
  queue: PendingTrigger[];
  merged: number;
  stopped: boolean;
  invocations: number;
  scheduleHandle?: DeclarativeScheduleHandle;
}

const DEFAULT_QUEUE_LIMIT = 128;

/**
 * 声明式触发器引擎。
 * - event：必须是已注册主题，且启动前通过 `event.subscribe` 授权；
 * - schedule：由可注入调度源驱动，复用调度语义；
 * - serial/latest/parallel 三种并发策略，队列始终有界；
 * - 撤销纪元变化或 `stop()` 后不再接受新触发。
 */
export class DeclarativeTriggerEngine {
  private readonly states = new Map<string, TriggerState>();
  private readonly guard: DeclarativeGuard;
  private readonly invoke: DeclarativeTriggerSink;
  private readonly events?: DeclarativeEventSource;
  private readonly scheduleSource: DeclarativeScheduleSource;
  private readonly isEventRegistered: (topic: string) => boolean;
  private readonly idFactory: () => string;
  private readonly logger?: DeclarativeLogger;

  private subscriptions: DeclarativeEventSubscription[] = [];
  private started = false;
  private stopped = false;
  private epoch = 0;

  constructor(options: DeclarativeTriggerEngineOptions) {
    this.guard = options.guard;
    this.invoke = options.invoke;
    this.events = options.events;
    this.scheduleSource = options.scheduleSource ?? createIntervalScheduleSource();
    this.isEventRegistered = options.isEventRegistered ?? (() => true);
    this.idFactory = options.idFactory ?? randomUUID;
    this.logger = options.logger;

    for (const plan of options.triggers) {
      if (this.states.has(plan.id)) {
        throw declarativeError(
          CODES.INVALID_PLUGIN,
          `Duplicate trigger id ${plan.id}`,
          "#/triggers",
          { triggerId: plan.id }
        );
      }
      this.states.set(plan.id, {
        plan,
        active: 0,
        queue: [],
        merged: 0,
        stopped: false,
        invocations: 0
      });
    }
  }

  /**
   * 启动引擎：订阅事件、启动定时、完成授权。
   * 任一事件未注册或未获 `event.subscribe` 授权时失败关闭。
   */
  async start(): Promise<void> {
    if (this.started) return;
    if (this.stopped) {
      throw declarativeError(CODES.CANCELLED, "Trigger engine is stopped", "#/triggers");
    }
    this.epoch = this.currentEpoch();
    this.started = true;

    const subscriptions: DeclarativeEventSubscription[] = [];
    try {
      for (const state of this.states.values()) {
        const plan = state.plan;
        if (plan.kind === "event") {
          const topic = plan.event;
          if (typeof topic !== "string" || topic.length === 0) {
            throw declarativeError(
              CODES.INVALID_PLUGIN,
              `Event trigger ${plan.id} has no topic`,
              "#/triggers"
            );
          }
          if (!this.isEventRegistered(topic)) {
            throw declarativeError(
              DECLARATIVE_TRIGGER_ERROR_CODES.UNKNOWN_EVENT,
              `Event trigger ${plan.id} references unregistered topic ${topic}`,
              "#/triggers",
              { triggerId: plan.id, topic }
            );
          }
          if (!this.events) {
            throw declarativeError(
              DECLARATIVE_TRIGGER_ERROR_CODES.EVENT_SOURCE_MISSING,
              "Event trigger requires an event source",
              "#/triggers",
              { triggerId: plan.id, topic }
            );
          }
          // 事件订阅授权：失败即关闭，绝不静默继续。
          await this.guard.authorize({ action: "event.subscribe", resource: `event/${topic}` });
          const subscription = this.events.subscribe([topic], (envelope) => {
            void this.dispatchEvent(topic, envelope);
          });
          subscriptions.push(subscription);
          continue;
        }

        const schedule = plan.schedule;
        if (typeof schedule !== "string" || schedule.length === 0) {
          throw declarativeError(
            CODES.INVALID_PLUGIN,
            `Schedule trigger ${plan.id} has no schedule`,
            "#/triggers"
          );
        }
        state.scheduleHandle = this.scheduleSource.start(schedule, () => {
          void this.dispatchSchedule(plan.id);
        });
      }
    } catch (error) {
      this.stop();
      throw error;
    }
    this.subscriptions = subscriptions;
  }

  /** 停止引擎：取消订阅、停止定时、清空待处理队列；之后不再接受触发。 */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions = [];
    for (const state of this.states.values()) {
      state.stopped = true;
      state.queue = [];
      state.scheduleHandle?.stop();
      state.scheduleHandle = undefined;
    }
  }

  isStopped(): boolean {
    return this.stopped;
  }

  /** 外部事件入口；事件源与测试都经由此处，便于观测有界拒绝。 */
  async dispatchEvent(topic: string, envelope: DeclarativeEventEnvelope): Promise<void> {
    if (!this.started || this.stopped) return;
    if (this.epochChanged()) {
      this.stop();
      return;
    }
    let event: JsonValue;
    try {
      event = assertPlainJsonValue(envelope, "trigger/event");
    } catch (error) {
      this.logError("declarative.trigger.invalid_event", { topic, code: errorCode(error) });
      return;
    }

    for (const state of this.states.values()) {
      const plan = state.plan;
      if (plan.kind !== "event" || plan.event !== topic) continue;
      if (state.stopped) continue;
      if (!this.matchesFilter(state, event)) continue;
      const pending = this.buildPending(state, event);
      this.enqueue(state, pending);
    }
  }

  /** 定时触发入口。 */
  dispatchSchedule(triggerId: string): void {
    if (!this.started || this.stopped) return;
    if (this.epochChanged()) {
      this.stop();
      return;
    }
    const state = this.states.get(triggerId);
    if (!state || state.stopped || state.plan.kind !== "schedule") return;
    const pending = this.buildPending(state, null);
    this.enqueue(state, pending);
  }

  stats(): DeclarativeTriggerRuntimeStats[] {
    return [...this.states.values()]
      .map((state) => ({
        triggerId: state.plan.id,
        concurrency: state.plan.concurrency,
        active: state.active,
        queued: state.queue.length,
        merged: state.merged,
        stopped: state.stopped,
        invocations: state.invocations
      }))
      .sort((left, right) => left.triggerId.localeCompare(right.triggerId));
  }

  /** 等待所有在途与排队触发结束；供测试与卸载排空使用。 */
  async waitForIdle(): Promise<void> {
    for (let attempt = 0; attempt < 5_000; attempt += 1) {
      const busy = [...this.states.values()].some(
        (state) => state.active > 0 || state.queue.length > 0
      );
      if (!busy) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  private enqueue(state: TriggerState, pending: PendingTrigger): void {
    if (this.stopped || state.stopped) return;
    if (this.epochChanged()) {
      this.stop();
      return;
    }
    const limit = Math.max(1, Math.min(state.plan.queueLimit, DEFAULT_QUEUE_LIMIT));
    switch (state.plan.concurrency) {
      case "serial": {
        if (state.active === 0) {
          this.startRun(state, pending);
          return;
        }
        if (state.queue.length >= limit) {
          this.rejectQueueFull(state);
        }
        state.queue.push(pending);
        return;
      }
      case "latest": {
        if (state.active === 0) {
          this.startRun(state, pending);
          return;
        }
        // 只保留最新一条：被替换的待处理事件计入 merged 审计。
        state.merged += state.queue.length;
        state.queue = [pending];
        return;
      }
      case "parallel": {
        if (state.active >= limit) {
          this.rejectQueueFull(state);
        }
        this.startRun(state, pending);
        return;
      }
      default:
        this.rejectQueueFull(state);
    }
  }

  private startRun(state: TriggerState, pending: PendingTrigger): void {
    if (this.stopped || state.stopped) return;
    state.active += 1;
    state.invocations += 1;
    const run = Promise.resolve()
      .then(() =>
        this.invoke({
          triggerId: state.plan.id,
          toolId: state.plan.tool,
          input: pending.input,
          idempotencyKey: pending.idempotencyKey,
          invocationId: pending.invocationId,
          event: pending.event
        })
      )
      .then(
        () => undefined,
        (error: unknown) => {
          this.logError("declarative.trigger.error", {
            triggerId: state.plan.id,
            code: errorCode(error)
          });
        }
      )
      .finally(() => {
        state.active -= 1;
        if (this.epochChanged()) {
          this.stop();
          return;
        }
        if (this.stopped || state.stopped) return;
        if (state.queue.length > 0) {
          const next = state.queue.shift();
          if (next) this.startRun(state, next);
        }
      });
    // 保证不会产生未处理的 rejection。
    void run.catch(() => undefined);
  }

  private buildPending(state: TriggerState, event: JsonValue): PendingTrigger {
    const roots = { event, context: {} as Record<string, JsonValue> };
    const input = evaluateExpression(state.plan.input, roots);
    const keyValue = evaluateExpression(state.plan.idempotencyKey, roots);
    if (typeof keyValue !== "string" || keyValue.length === 0) {
      throw declarativeError(
        DECLARATIVE_TRIGGER_ERROR_CODES.INVALID_FILTER,
        `Trigger ${state.plan.id} idempotencyKey must evaluate to a non-empty string`,
        "#/triggers",
        { triggerId: state.plan.id }
      );
    }
    return {
      event,
      input,
      idempotencyKey: keyValue,
      invocationId: `inv-${this.idFactory()}`
    };
  }

  private matchesFilter(state: TriggerState, event: JsonValue): boolean {
    if (!state.plan.filter) return true;
    const result = evaluateExpression(state.plan.filter, { event, context: {} });
    if (typeof result !== "boolean") {
      throw declarativeError(
        DECLARATIVE_TRIGGER_ERROR_CODES.INVALID_FILTER,
        `Trigger ${state.plan.id} filter must evaluate to boolean`,
        "#/triggers",
        { triggerId: state.plan.id }
      );
    }
    return result;
  }

  private rejectQueueFull(state: TriggerState): never {
    throw declarativeError(
      DECLARATIVE_TRIGGER_ERROR_CODES.QUEUE_FULL,
      `Trigger ${state.plan.id} queue is full`,
      "#/triggers",
      {
        triggerId: state.plan.id,
        queueLimit: state.plan.queueLimit,
        concurrency: state.plan.concurrency
      }
    );
  }

  private currentEpoch(): number {
    try {
      return this.guard.getRevocationEpoch();
    } catch (error) {
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        "Revocation epoch is unavailable",
        "#/triggers",
        { causeCode: errorCode(error) }
      );
    }
  }

  private epochChanged(): boolean {
    try {
      return this.guard.getRevocationEpoch() !== this.epoch;
    } catch {
      return true;
    }
  }

  private logError(event: string, details: Record<string, unknown>): void {
    this.logger?.log({ level: "error", event, details });
  }
}

function errorCode(error: unknown): string {
  if (error instanceof CoreError) return error.code;
  if (error instanceof Error) return error.name;
  return "UNKNOWN";
}

/** 解析 `every 5s` / `30s` / `1000ms` 之类的简单调度串为毫秒。 */
export function parseScheduleIntervalMs(schedule: string): number | null {
  const match = /^(?:every\s+)?(\d{1,9})\s*(ms|s|m|h)$/i.exec(schedule.trim());
  if (!match) return null;
  const raw = match[1];
  const unit = match[2]?.toLowerCase();
  if (!raw || !unit) return null;
  const amount = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const factor = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  const interval = amount * factor;
  return Number.isSafeInteger(interval) && interval > 0 ? interval : null;
}

/**
 * 默认定时源：基于 setInterval 的进程内闹钟。
 * 明确不提供 hard realtime 保证；系统繁忙或事件循环阻塞时会延迟。
 */
export function createIntervalScheduleSource(): DeclarativeScheduleSource {
  return {
    start(schedule: string, tick: () => void): DeclarativeScheduleHandle {
      const interval = parseScheduleIntervalMs(schedule);
      if (interval === null) {
        throw declarativeError(
          DECLARATIVE_TRIGGER_ERROR_CODES.SCHEDULE_UNSUPPORTED,
          `Unsupported schedule expression: ${schedule}`,
          "#/triggers/schedule",
          { schedule }
        );
      }
      const handle = setInterval(tick, interval);
      handle.unref?.();
      return {
        stop: () => clearInterval(handle)
      };
    }
  };
}

/** 仅用于单测/装配的类型收窄辅助。 */
export function isTriggerPlan(value: unknown): value is DeclarativeTriggerPlan {
  return isPlainObjectValue(value) && typeof value["id"] === "string";
}
