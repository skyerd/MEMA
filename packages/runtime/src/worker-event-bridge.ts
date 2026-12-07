/**
 * 文件名: worker-event-bridge.ts
 * 描述: Host 侧 Worker 事件订阅桥：主题 ACL、握手、串行投递、ACK、背压与清理。
 */
import { CoreError, toCoreError } from "../../common/src/errors.js";
import type {
  EventBus,
  EventEnvelope,
  EventPublishResult,
  EventSubscription
} from "../../core/src/events.js";
import type { Manifest } from "../../spec/src/types.js";
import type { EventDeliverAck, EventSubscribeResult } from "./ipc-protocol.js";
import type { WorkerPrincipal } from "./worker-principal.js";

export type { EventDeliverAck, EventSubscribeResult } from "./ipc-protocol.js";

export interface WorkerEventTopicBinding {
  id: string;
  publisherId: string;
}

/** Host 提供的已注册主题视图。只返回当前已注册的事件，不能枚举未来事件。 */
export interface WorkerEventTopicRegistry {
  getTopic(topic: string): WorkerEventTopicBinding | undefined;
  listTopics(): string[];
}

export interface EventUnsubscribeResult {
  subscriptionId: string;
  alreadyClosed: boolean;
}

export interface WorkerEventBridgeLimits {
  maxSubscriptionsPerWorker: number;
  maxTopicsPerSubscription: number;
  maxPendingDeliveries: number;
  maxPendingPayloadBytes: number;
  ackTimeoutMs: number;
  consecutiveTimeoutLimit: number;
  unsubscribeWaitMs: number;
  /** 测试与握手窗口使用的可控延迟，默认 0。 */
  handshakeDelayMs: number;
  maxClosedSubscriptionTombstones: number;
}

export const DEFAULT_WORKER_EVENT_BRIDGE_LIMITS: WorkerEventBridgeLimits = {
  maxSubscriptionsPerWorker: 64,
  maxTopicsPerSubscription: 32,
  maxPendingDeliveries: 128,
  maxPendingPayloadBytes: 256 * 1024,
  ackTimeoutMs: 5_000,
  consecutiveTimeoutLimit: 3,
  unsubscribeWaitMs: 5_000,
  handshakeDelayMs: 0,
  maxClosedSubscriptionTombstones: 256
};

export interface WorkerEventBridgeStats {
  subscriptions: number;
  delivered: number;
  failed: number;
  unknown: number;
  dropped: number;
}

export interface WorkerEventBridgeOptions {
  principal: WorkerPrincipal;
  manifest: Manifest;
  bus: EventBus;
  topics: WorkerEventTopicRegistry;
  authorize: (action: string, resource: string) => void;
  /** Host 检查 Worker 仍 active；否则拒绝新订阅和投递。 */
  assertActive: () => void;
  getRevocationEpoch: () => number;
  /** Host 向 Worker 发送 event.deliver 并等待 ACK。 */
  deliver: (params: {
    subscriptionId: string;
    deliveryId: string;
    event: EventEnvelope;
  }) => Promise<EventDeliverAck>;
  limits?: Partial<WorkerEventBridgeLimits>;
  logger?: {
    debug?(message: string, details?: Record<string, unknown>): void;
    warn?(message: string, details?: Record<string, unknown>): void;
    error?(message: string, details?: Record<string, unknown>): void;
  };
}

type SubscriptionState = "open" | "closing" | "closed";

interface PendingDelivery {
  deliveryId: string;
  event: EventEnvelope;
  bytes: number;
}

interface InFlightDelivery {
  deliveryId: string;
  promise: Promise<EventDeliverAck>;
}

interface SubscriptionRecord {
  id: string;
  topics: string[];
  epoch: number;
  state: SubscriptionState;
  bus?: EventSubscription;
  queue: PendingDelivery[];
  queueBytes: number;
  pumping: boolean;
  current?: InFlightDelivery;
  currentAccounted: boolean;
  consecutiveTimeouts: number;
  deliverySequence: number;
}

const RESTRICTED_TOPIC_PREFIXES = ["runtime.", "host.", "task.", "device."] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function protocolError(message: string, details: Record<string, unknown> = {}): CoreError {
  return new CoreError("WORKER_PROTOCOL_VIOLATION", message, details);
}

function requireSubscriptionId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw protocolError("Event subscriptionId is invalid", {
      field: "subscriptionId"
    });
  }
  return value;
}

function requireTopics(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw protocolError("Event subscription topics must be an array", { field: "topics" });
  }
  const topics: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      throw protocolError("Event subscription topic must be a non-empty string", {
        field: "topics"
      });
    }
    topics.push(item);
  }
  return topics;
}

function topicNotFound(topic: string): CoreError {
  return new CoreError("EVENT_TOPIC_NOT_FOUND", `Event topic is not registered: ${topic}`, {
    topic
  });
}

function subscriptionClosed(message: string): CoreError {
  return new CoreError("EVENT_SUBSCRIPTION_CLOSED", message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 每个 Worker 一个实例。订阅、发布和投递只使用 Host 绑定的 principal，
 * 消息中自报的 publisher/package/session 不会覆盖权威身份。
 */
export class WorkerEventBridge {
  private readonly options: WorkerEventBridgeOptions;
  private readonly limits: WorkerEventBridgeLimits;
  private readonly subscriptions = new Map<string, SubscriptionRecord>();
  private readonly closedOrder: string[] = [];
  private totals = { delivered: 0, failed: 0, unknown: 0, dropped: 0 };

  constructor(options: WorkerEventBridgeOptions) {
    this.options = options;
    this.limits = {
      ...DEFAULT_WORKER_EVENT_BRIDGE_LIMITS,
      ...options.limits
    };
    this.assertLimits();
  }

  getStats(): WorkerEventBridgeStats {
    return {
      subscriptions: this.activeSubscriptionCount(),
      delivered: this.totals.delivered,
      failed: this.totals.failed,
      unknown: this.totals.unknown,
      dropped: this.totals.dropped
    };
  }

  listSubscriptions(): Array<{ id: string; topics: string[]; state: SubscriptionState }> {
    return [...this.subscriptions.values()]
      .map((record) => ({
        id: record.id,
        topics: [...record.topics],
        state: record.state
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async subscribe(rawParams: unknown): Promise<EventSubscribeResult> {
    const params = this.requireParams(rawParams, "event.subscribe");
    const subscriptionId = requireSubscriptionId(params.subscriptionId);
    const topics = requireTopics(params.topics);
    const delivery = params.delivery ?? "volatile";

    if (delivery !== "volatile") {
      throw new CoreError(
        "EVENT_DELIVERY_UNSUPPORTED",
        "Durable event delivery is not supported",
        { delivery, subscriptionId }
      );
    }
    if (topics.length === 0) {
      throw new CoreError("EVENT_TOPIC_NOT_FOUND", "At least one event topic is required");
    }
    if (topics.length > this.limits.maxTopicsPerSubscription) {
      throw new CoreError("EVENT_SUBSCRIPTION_LIMIT", "Too many requested event topics", {
        maxTopicsPerSubscription: this.limits.maxTopicsPerSubscription
      });
    }
    if (this.subscriptions.has(subscriptionId)) {
      throw protocolError("Event subscriptionId was reused in this session", {
        subscriptionId
      });
    }
    if (this.activeSubscriptionCount() >= this.limits.maxSubscriptionsPerWorker) {
      throw new CoreError("EVENT_SUBSCRIPTION_LIMIT", "Worker reached its subscription limit", {
        maxSubscriptionsPerWorker: this.limits.maxSubscriptionsPerWorker
      });
    }

    this.options.assertActive();
    const epoch = this.options.getRevocationEpoch();
    const acceptedTopics = this.resolveTopics(topics);
    if (acceptedTopics.length === 0) {
      throw new CoreError("EVENT_TOPIC_NOT_FOUND", "No registered topic matched the request", {
        topics
      });
    }
    if (acceptedTopics.length > this.limits.maxTopicsPerSubscription) {
      throw new CoreError("EVENT_SUBSCRIPTION_LIMIT", "Expanded topic set exceeds limit", {
        acceptedTopics: acceptedTopics.length,
        maxTopicsPerSubscription: this.limits.maxTopicsPerSubscription
      });
    }

    for (const topic of acceptedTopics) {
      this.options.authorize("event.subscribe", `event/${topic}`);
    }

    const record: SubscriptionRecord = {
      id: subscriptionId,
      topics: acceptedTopics,
      epoch,
      state: "open",
      queue: [],
      queueBytes: 0,
      pumping: false,
      currentAccounted: false,
      consecutiveTimeouts: 0,
      deliverySequence: 0
    };

    try {
      this.subscriptions.set(subscriptionId, record);
      record.bus = this.options.bus.subscribe(acceptedTopics, (event) => {
        this.handleBusEvent(record, event);
      });
      if (this.limits.handshakeDelayMs > 0) {
        await delay(this.limits.handshakeDelayMs);
      }
      if (record.state !== "open") {
        throw subscriptionClosed("Event subscription closed during handshake");
      }
    } catch (error) {
      this.finishClosed(record);
      throw error;
    }

    this.options.logger?.debug?.("Worker event subscription ready", {
      subscriptionId,
      topics: acceptedTopics,
      workerId: this.options.principal.workerId
    });

    return {
      subscriptionId,
      acceptedTopics: [...acceptedTopics],
      delivery: "volatile",
      state: "ready",
      maxInFlight: 1,
      replay: "none"
    };
  }

  async unsubscribe(rawParams: unknown): Promise<EventUnsubscribeResult> {
    const params = this.requireParams(rawParams, "event.unsubscribe");
    const subscriptionId = requireSubscriptionId(params.subscriptionId);
    const record = this.subscriptions.get(subscriptionId);
    if (!record) {
      throw new CoreError(
        "EVENT_SUBSCRIPTION_NOT_FOUND",
        "Event subscription is not owned by this worker session",
        { subscriptionId }
      );
    }
    if (record.state === "closed") {
      return { subscriptionId, alreadyClosed: true };
    }

    // 先摘除 EventBus handler，停止产生新的投递。
    record.bus?.dispose();
    record.bus = undefined;
    record.state = "closing";
    this.dropQueued(record);

    const current = record.current;
    if (current) {
      let timedOut = false;
      await Promise.race([
        current.promise.then(
          () => undefined,
          () => undefined
        ),
        delay(this.limits.unsubscribeWaitMs).then(() => {
          timedOut = true;
        })
      ]);
      if (timedOut && !record.currentAccounted) {
        record.currentAccounted = true;
        this.totals.unknown += 1;
      }
    }

    this.finishClosed(record);
    return { subscriptionId, alreadyClosed: false };
  }

  async publish(rawParams: unknown): Promise<EventPublishResult> {
    const params = this.requireParams(rawParams, "event.publish");
    const topic = params.topic;
    if (typeof topic !== "string" || topic.length === 0) {
      throw new CoreError("EVENT_NOT_DECLARED", "Event topic is required");
    }
    const delivery = params.delivery ?? "volatile";
    if (delivery !== "volatile") {
      throw new CoreError(
        "EVENT_DELIVERY_UNSUPPORTED",
        "Durable event publication is not supported",
        { delivery, topic }
      );
    }

    this.options.assertActive();
    const binding = this.options.topics.getTopic(topic);
    const declaredTopics = new Set(
      (this.options.manifest.provides?.events ?? []).map((event) => event.id)
    );
    if (!binding || binding.publisherId !== this.options.principal.packageId) {
      throw new CoreError("EVENT_NOT_DECLARED", `Unknown event topic: ${topic}`, {
        topic
      });
    }
    if (!declaredTopics.has(topic)) {
      throw new CoreError(
        "EVENT_NOT_DECLARED",
        `Package ${this.options.principal.packageId} did not declare event ${topic}`,
        { packageId: this.options.principal.packageId, topic }
      );
    }

    this.options.authorize("event.publish", `event/${topic}`);

    // 发布者由 Host 绑定，params 中自报的 publisherId 被忽略。
    const result = await this.options.bus.publish({
      publisherId: this.options.principal.packageId,
      topic,
      payload: params.payload ?? null,
      delivery: "volatile"
    });
    return {
      ...result,
      unknown: result.unknown ?? 0,
      dropped: result.dropped ?? 0
    };
  }

  /** 同步、幂等清理：摘除全部 EventBus handler、清空队列并标记已关闭。 */
  dispose(): void {
    for (const record of this.subscriptions.values()) {
      if (record.state === "closed") continue;
      record.state = "closed";
      record.bus?.dispose();
      record.bus = undefined;
      if (record.queue.length > 0) {
        this.totals.dropped += record.queue.length;
      }
      record.queue = [];
      record.queueBytes = 0;
      if (record.current && !record.currentAccounted) {
        record.currentAccounted = true;
        this.totals.unknown += 1;
      }
    }
    this.subscriptions.clear();
    this.closedOrder.length = 0;
  }

  private handleBusEvent(record: SubscriptionRecord, event: EventEnvelope): void {
    if (record.state !== "open") return;

    try {
      this.assertUsable(record);
    } catch (error) {
      this.finishClosed(record);
      throw toCoreError(error);
    }

    const bytes = Buffer.byteLength(JSON.stringify(event.payload ?? null), "utf8");
    if (
      record.queue.length >= this.limits.maxPendingDeliveries ||
      record.queueBytes + bytes > this.limits.maxPendingPayloadBytes
    ) {
      this.totals.dropped += 1;
      throw new CoreError("EVENT_BACKPRESSURE", "Event delivery queue is full", {
        subscriptionId: record.id,
        maxPendingDeliveries: this.limits.maxPendingDeliveries,
        maxPendingPayloadBytes: this.limits.maxPendingPayloadBytes,
        queueBytes: record.queueBytes,
        incomingBytes: bytes
      });
    }

    record.deliverySequence += 1;
    record.queue.push({
      deliveryId: `${record.id}:delivery:${record.deliverySequence}`,
      event,
      bytes
    });
    record.queueBytes += bytes;
    this.startPump(record);
  }

  private startPump(record: SubscriptionRecord): void {
    if (record.pumping || record.state !== "open") return;
    record.pumping = true;
    void this.pump(record)
      .catch(() => undefined)
      .finally(() => {
        record.pumping = false;
        if (record.state === "open" && record.queue.length > 0) {
          this.startPump(record);
        }
      });
  }

  private async pump(record: SubscriptionRecord): Promise<void> {
    while (record.state === "open" && record.queue.length > 0) {
      try {
        this.assertUsable(record);
      } catch {
        this.finishClosed(record);
        return;
      }

      const item = record.queue.shift();
      if (!item) return;
      record.queueBytes = Math.max(0, record.queueBytes - item.bytes);

      const promise = Promise.resolve().then(() =>
        this.options.deliver({
          subscriptionId: record.id,
          deliveryId: item.deliveryId,
          event: item.event
        })
      );
      record.current = { deliveryId: item.deliveryId, promise };
      record.currentAccounted = false;

      try {
        const ack = await this.withAckTimeout(item.deliveryId, promise);
        if (!ack || ack.deliveryId !== item.deliveryId || ack.status !== "handled") {
          throw protocolError("Worker returned an invalid event delivery ACK", {
            subscriptionId: record.id,
            deliveryId: item.deliveryId
          });
        }
        if (!record.currentAccounted && record.state === "open") {
          this.totals.delivered += 1;
        }
        record.consecutiveTimeouts = 0;
      } catch (error) {
        const coreError = toCoreError(error);
        if (record.currentAccounted || (record.state as SubscriptionState) === "closed") {
          continue;
        }
        if (coreError.code === "EVENT_DELIVERY_TIMEOUT" || coreError.code === "WORKER_TIMEOUT") {
          this.totals.unknown += 1;
          record.consecutiveTimeouts += 1;
          this.options.logger?.warn?.("Event delivery ACK timed out", {
            subscriptionId: record.id,
            deliveryId: item.deliveryId,
            consecutiveTimeouts: record.consecutiveTimeouts
          });
        } else if (coreError.code === "EVENT_SUBSCRIPTION_CLOSED") {
          // Worker 已关闭该订阅，这是 unsubscribe/断连竞态，不是攻击。
          this.finishClosed(record);
          return;
        } else if (
          coreError.code === "WORKER_NOT_CONNECTED" ||
          coreError.code === "WORKER_STATE_INVALID"
        ) {
          this.finishClosed(record);
          return;
        } else {
          this.totals.failed += 1;
          this.options.logger?.warn?.("Event delivery failed", {
            subscriptionId: record.id,
            deliveryId: item.deliveryId,
            code: coreError.code
          });
        }
      } finally {
        if (record.current?.deliveryId === item.deliveryId) {
          record.current = undefined;
        }
        record.currentAccounted = false;
      }

      if (record.consecutiveTimeouts >= this.limits.consecutiveTimeoutLimit) {
        this.options.logger?.warn?.("Event subscription opened circuit after timeouts", {
          subscriptionId: record.id,
          consecutiveTimeouts: record.consecutiveTimeouts
        });
        this.finishClosed(record);
        return;
      }
    }
  }

  private async withAckTimeout(
    deliveryId: string,
    promise: Promise<EventDeliverAck>
  ): Promise<EventDeliverAck> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<EventDeliverAck>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new CoreError("EVENT_DELIVERY_TIMEOUT", "Event delivery ACK timed out", {
                deliveryId,
                ackTimeoutMs: this.limits.ackTimeoutMs
              })
            );
          }, this.limits.ackTimeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private assertUsable(record: SubscriptionRecord): void {
    this.options.assertActive();
    if (this.options.getRevocationEpoch() !== record.epoch) {
      throw subscriptionClosed("Event subscription was revoked by a new revocation epoch");
    }
  }

  private resolveTopics(patterns: string[]): string[] {
    const accepted = new Set<string>();
    for (const pattern of patterns) {
      for (const topic of this.expandPattern(pattern)) {
        accepted.add(topic);
      }
      if (accepted.size > this.limits.maxTopicsPerSubscription) break;
    }
    return [...accepted].sort((left, right) => left.localeCompare(right));
  }

  private expandPattern(pattern: string): string[] {
    const registered = this.options.topics.listTopics();
    if (!pattern.includes("*")) {
      return this.options.topics.getTopic(pattern) ? [pattern] : [];
    }

    if (pattern === "*") {
      return registered.filter((topic) => !this.isRestrictedTopic(topic));
    }
    if (pattern.endsWith(".**")) {
      const prefix = pattern.slice(0, -3);
      return registered.filter(
        (topic) =>
          !this.isRestrictedTopic(topic) && (topic === prefix || topic.startsWith(`${prefix}.`))
      );
    }
    if (pattern.endsWith(".*")) {
      const prefix = pattern.slice(0, -2);
      return registered.filter((topic) => {
        if (this.isRestrictedTopic(topic)) return false;
        if (!topic.startsWith(`${prefix}.`)) return false;
        return !topic.slice(prefix.length + 1).includes(".");
      });
    }
    return [];
  }

  private isRestrictedTopic(topic: string): boolean {
    return RESTRICTED_TOPIC_PREFIXES.some((prefix) => topic.startsWith(prefix));
  }

  private dropQueued(record: SubscriptionRecord): void {
    if (record.queue.length > 0) {
      this.totals.dropped += record.queue.length;
    }
    record.queue = [];
    record.queueBytes = 0;
  }

  private finishClosed(record: SubscriptionRecord): void {
    if (record.state === "closed") return;
    record.state = "closed";
    record.bus?.dispose();
    record.bus = undefined;
    this.dropQueued(record);
    this.closedOrder.push(record.id);
    while (this.closedOrder.length > this.limits.maxClosedSubscriptionTombstones) {
      const evicted = this.closedOrder.shift();
      if (!evicted) break;
      const stored = this.subscriptions.get(evicted);
      if (stored?.state === "closed") this.subscriptions.delete(evicted);
    }
  }

  private requireParams(raw: unknown, method: string): Record<string, unknown> {
    if (!isPlainObject(raw)) {
      throw protocolError(`${method} params must be a plain object`, { method });
    }
    return raw;
  }

  private activeSubscriptionCount(): number {
    let count = 0;
    for (const record of this.subscriptions.values()) {
      if (record.state !== "closed") count += 1;
    }
    return count;
  }

  private assertLimits(): void {
    for (const [name, value] of Object.entries(this.limits)) {
      const minimum = name === "handshakeDelayMs" ? 0 : 1;
      if (!Number.isInteger(value) || value < minimum) {
        throw new CoreError(
          "INVALID_ARGUMENT",
          `Event bridge limit is out of range: ${name}`,
          { limit: name, value, minimum }
        );
      }
    }
  }
}