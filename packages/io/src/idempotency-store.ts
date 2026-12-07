import { CoreError } from "../../common/src/errors.js";

export interface IdempotencyRecord {
  requestDigest: string;
  result: unknown;
}

export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();
  private readonly inflight = new Map<
    string,
    { requestDigest: string; promise: Promise<unknown> }
  >();

  async execute<T>(key: string, requestDigest: string, operation: () => Promise<T>): Promise<T> {
    if (!key) {
      throw new CoreError("INVALID_IDEMPOTENCY_KEY", "Idempotency key is required");
    }
    const existing = this.records.get(key);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new CoreError(
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key was used for a different request",
          { key }
        );
      }
      return structuredClone(existing.result) as T;
    }

    const running = this.inflight.get(key);
    if (running) {
      if (running.requestDigest !== requestDigest) {
        throw new CoreError(
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key was used for a different in-flight request",
          { key }
        );
      }
      return (await running.promise) as T;
    }

    const promise = operation();
    this.inflight.set(key, { requestDigest, promise });
    try {
      const result = await promise;
      this.records.set(key, { requestDigest, result: structuredClone(result) });
      return result;
    } finally {
      this.inflight.delete(key);
    }
  }

  snapshot(): Record<string, IdempotencyRecord> {
    return Object.fromEntries(
      [...this.records.entries()].map(([key, value]) => [
        key,
        { requestDigest: value.requestDigest, result: structuredClone(value.result) }
      ])
    );
  }
}
