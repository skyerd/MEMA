import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";

export type EventDeliveryMode = "volatile" | "durable";

export interface PublishEventInput {
  publisherId: string;
  topic: string;
  payload: unknown;
  delivery?: EventDeliveryMode;
}

export interface EventEnvelope {
  id: string;
  publisherId: string;
  topic: string;
  sequence: number;
  timestamp: number;
  delivery: EventDeliveryMode;
  payload: unknown;
}

export interface EventPublishResult {
  eventId: string;
  sequence: number;
  delivered: number;
  failed: number;
  errors: Array<{ subscriptionId: string; message: string }>;
  /** 事件桥背压丢弃的订阅数（有界队列满）。 */
  dropped?: number;
  /** 已尝试投递但无法确认结果的订阅数（ACK 超时等）。 */
  unknown?: number;
}

export type EventHandler = (event: EventEnvelope) => void | Promise<void>;

export interface EventSubscription {
  id: string;
  topics: string[];
  dispose: () => void;
}

export interface EventBusOptions {
  clock?: () => number;
  maxPayloadBytes?: number;
  idFactory?: () => string;
  /**
   * 单次发布时并行扇出的最大订阅数。默认 32，保持有界，
   * 让慢消费者不会串行阻塞其他订阅。
   */
  maxFanoutConcurrency?: number;
}

export const DEFAULT_MAX_FANOUT_CONCURRENCY = 32;

interface StoredSubscription {
  id: string;
  topics: string[];
  handler: EventHandler;
}

function topicMatches(pattern: string, topic: string): boolean {
  if (pattern === "*" || pattern === topic) return true;
  if (pattern.endsWith(".**")) {
    return topic.startsWith(pattern.slice(0, -3));
  }
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -2);
    return topic.startsWith(`${prefix}.`) && !topic.slice(prefix.length + 1).includes(".");
  }
  return false;
}

export class EventBus {
  private readonly clock: () => number;
  private readonly maxPayloadBytes: number;
  private readonly idFactory: () => string;
  private readonly maxFanoutConcurrency: number;
  private readonly subscriptions = new Map<string, StoredSubscription>();
  private readonly sequences = new Map<string, number>();
  private readonly latest = new Map<string, EventEnvelope>();

  constructor(options: EventBusOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.maxPayloadBytes = options.maxPayloadBytes ?? 16 * 1024;
    this.idFactory = options.idFactory ?? randomUUID;
    const fanout = options.maxFanoutConcurrency ?? DEFAULT_MAX_FANOUT_CONCURRENCY;
    if (!Number.isInteger(fanout) || fanout <= 0) {
      throw new CoreError("INVALID_ARGUMENT", "maxFanoutConcurrency must be a positive integer");
    }
    this.maxFanoutConcurrency = fanout;
  }

  subscribe(topics: string[], handler: EventHandler): EventSubscription {
    if (topics.length === 0) {
      throw new CoreError("INVALID_SUBSCRIPTION", "At least one topic is required");
    }
    const id = this.idFactory();
    this.subscriptions.set(id, { id, topics: [...topics], handler });
    return {
      id,
      topics: [...topics],
      dispose: () => {
        this.subscriptions.delete(id);
      }
    };
  }

  async publish(input: PublishEventInput): Promise<EventPublishResult> {
    if (!input.topic || !input.publisherId) {
      throw new CoreError("INVALID_EVENT", "Event publisher and topic are required");
    }

    const serialized = JSON.stringify(input.payload ?? null);
    const size = Buffer.byteLength(serialized, "utf8");
    if (size > this.maxPayloadBytes) {
      throw new CoreError("EVENT_PAYLOAD_TOO_LARGE", "Event payload exceeds configured limit", {
        size,
        maxPayloadBytes: this.maxPayloadBytes,
        topic: input.topic
      });
    }

    const sequenceKey = `${input.publisherId}\u0000${input.topic}`;
    const sequence = (this.sequences.get(sequenceKey) ?? 0) + 1;
    this.sequences.set(sequenceKey, sequence);

    const event: EventEnvelope = {
      id: this.idFactory(),
      publisherId: input.publisherId,
      topic: input.topic,
      sequence,
      timestamp: this.clock(),
      delivery: input.delivery ?? "volatile",
      payload: structuredClone(input.payload ?? null)
    };
    this.latest.set(input.topic, event);

    const matching = [...this.subscriptions.values()]
      .filter((subscription) =>
        subscription.topics.some((pattern) => topicMatches(pattern, input.topic))
      )
      .sort((left, right) => left.id.localeCompare(right.id));

    let delivered = 0;
    let failed = 0;
    let dropped = 0;
    let unknown = 0;
    const errors: Array<{ subscriptionId: string; message: string }> = [];

    // 有界并行扇出：同一批内的订阅并行执行，避免慢消费者串行阻塞其他订阅；
    // 批大小有界，订阅数再多也不会一次创建无限 Promise。
    for (let index = 0; index < matching.length; index += this.maxFanoutConcurrency) {
      const batch = matching.slice(index, index + this.maxFanoutConcurrency);
      const outcomes = await Promise.allSettled(
        batch.map(async (subscription) => subscription.handler(structuredClone(event)))
      );
      for (let offset = 0; offset < outcomes.length; offset += 1) {
        const subscription = batch[offset];
        const outcome = outcomes[offset];
        if (!subscription || !outcome) continue;
        if (outcome.status === "fulfilled") {
          delivered += 1;
          continue;
        }
        failed += 1;
        const code =
          outcome.reason instanceof CoreError ? outcome.reason.code : undefined;
        if (code === "EVENT_BACKPRESSURE") dropped += 1;
        if (
          code === "EVENT_DELIVERY_UNKNOWN" ||
          code === "EVENT_DELIVERY_TIMEOUT"
        ) {
          unknown += 1;
        }
        errors.push({
          subscriptionId: subscription.id,
          message:
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason)
        });
      }
    }

    return {
      eventId: event.id,
      sequence,
      delivered,
      failed,
      errors,
      dropped,
      unknown
    };
  }

  latestEvent(topic: string): EventEnvelope | undefined {
    const event = this.latest.get(topic);
    return event ? structuredClone(event) : undefined;
  }

  listSubscriptions(): Array<{ id: string; topics: string[] }> {
    return [...this.subscriptions.values()]
      .map((item) => ({ id: item.id, topics: [...item.topics] }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  clear(): void {
    this.subscriptions.clear();
    this.sequences.clear();
    this.latest.clear();
  }
}
