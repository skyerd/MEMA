/**
 * 文件名: ipc-protocol.ts
 * 描述: Worker 子进程 IPC 信封、严格 JSON 边界、请求 ID 与会话内请求去重。
 */
import { createHash } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import { canonicalizeJson } from "../../common/src/canonical-json.js";
import type { JsonValue } from "../../common/src/canonical-json.js";
import type { LaneName, TaskState } from "../../core/src/scheduler.js";

export const IPC_PROTOCOL = "insertall-ipc";
export const IPC_VERSION = 1;
export const DEFAULT_MAX_IPC_BYTES = 1024 * 1024;
export const MAX_IPC_DEPTH = 32;
export const MAX_IPC_OBJECT_KEYS = 256;
export const MAX_IPC_ARRAY_ITEMS = 4096;
export const REQUEST_ID_MIN_LENGTH = 8;
export const REQUEST_ID_MAX_LENGTH = 128;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
export const DEFAULT_COMPLETED_REQUEST_LIMIT = 256;
export const DEFAULT_IN_FLIGHT_REQUEST_LIMIT = 64;

export type HostMethod =
  | "runtime.init"
  | "runtime.health"
  | "runtime.revoke"
  | "runtime.shutdown"
  | "plugin.activate"
  | "plugin.deactivate"
  | "tool.invoke"
  | "resource.read"
  | "event.deliver"
  | "task.run"
  | "task.cancel";

export type WorkerMethod =
  | "capability.invoke"
  | "resource.read"
  | "event.subscribe"
  | "event.unsubscribe"
  | "event.publish"
  | "task.submit"
  | "task.get"
  | "task.cancel"
  | "task.settled"
  | "log.write";

export const HOST_METHODS = new Set<HostMethod>([
  "runtime.init",
  "runtime.health",
  "runtime.revoke",
  "runtime.shutdown",
  "plugin.activate",
  "plugin.deactivate",
  "tool.invoke",
  "resource.read",
  "event.deliver",
  "task.run",
  "task.cancel"
]);

export const WORKER_METHODS = new Set<WorkerMethod>([
  "capability.invoke",
  "resource.read",
  "event.subscribe",
  "event.unsubscribe",
  "event.publish",
  "task.submit",
  "task.get",
  "task.cancel",
  "task.settled",
  "log.write"
]);

export type IpcEventName =
  | "runtime.ready"
  | "plugin.activated"
  | "plugin.deactivated"
  | "runtime.error"
  | "task.progress"
  | "event.emit";

export interface IpcRequest {
  protocol: typeof IPC_PROTOCOL;
  version: typeof IPC_VERSION;
  type: "request";
  id: string;
  method: HostMethod | WorkerMethod;
  params?: JsonValue;
  sessionId: string;
  deadlineAt: number;
  revocationEpoch: number;
}

export interface IpcResponse {
  protocol: typeof IPC_PROTOCOL;
  version: typeof IPC_VERSION;
  type: "response";
  id: string;
  ok: boolean;
  sessionId: string;
  result?: JsonValue;
  error?: {
    code: string;
    message: string;
    details?: Record<string, JsonValue>;
  };
}

export interface IpcEvent {
  protocol: typeof IPC_PROTOCOL;
  version: typeof IPC_VERSION;
  type: "event";
  event: IpcEventName;
  sessionId: string;
  payload?: JsonValue;
}

/**
 * 事件桥协议形状。它们复用既有 request/response 信封：
 * - Worker → Host：event.subscribe / event.unsubscribe / event.publish；
 * - Host → Worker：event.deliver 请求，Worker 以 EventDeliverAck 作为响应 result。
 */
export interface EventSubscribeParams {
  subscriptionId: string;
  topics: string[];
  delivery?: "volatile";
}

export interface EventSubscribeResult {
  subscriptionId: string;
  acceptedTopics: string[];
  delivery: "volatile";
  state: "ready";
  maxInFlight: 1;
  replay: "none";
}

export interface EventDeliverParams {
  deliveryId: string;
  subscriptionId: string;
  event: JsonValue;
}

export interface EventDeliverAck {
  deliveryId: string;
  status: "handled";
  duplicate: boolean;
}

/**
 * 任务桥协议形状：
 * - Worker → Host：task.submit / task.get / task.cancel / task.settled；
 * - Host → Worker：task.run / task.cancel；
 * - Worker → Host event：task.progress。
 * IPC 中只出现 taskId/executionId/runKey，绝不出现 run callback。
 */
export type TaskOutcome = "succeeded" | "failed" | "cancelled" | "timed-out";

export type TaskOutcomeCertainty = "known" | "unknown";

export type TaskDispatchState =
  | "not-dispatched"
  | "send-attempted"
  | "accepted"
  | "terminal-report-pending"
  | "settled";

export interface TaskSubmitParams {
  runKey: string;
  idempotencyKey: string;
  lane?: LaneName;
  priority?: number;
  timeoutMs?: number;
  deadlineAt?: number;
  validUntil?: number;
  metadata?: Record<string, JsonValue>;
}

export interface TaskRunParams {
  taskId: string;
  executionId: string;
  runKey: string;
  timeoutMs: number;
}

export interface TaskRunAck {
  taskId: string;
  executionId: string;
  accepted: true;
  duplicate: boolean;
}

export interface TaskCancelParams {
  taskId: string;
  executionId?: string;
  reason?: string;
}

export interface TaskCancelAck {
  taskId: string;
  executionId?: string;
  accepted: boolean;
  state?: TaskState;
}

export interface TaskProgressUpdate {
  percent?: number;
  message?: string;
  data?: JsonValue;
}

export interface TaskProgressPayload {
  taskId: string;
  executionId: string;
  progressSequence: number;
  update: TaskProgressUpdate;
}

export interface TaskSettledParams {
  taskId: string;
  executionId: string;
  outcome: TaskOutcome;
  result?: JsonValue;
  error?: {
    code: string;
    message: string;
    details?: Record<string, JsonValue>;
  };
  terminalDigest: string;
  lastProgressSequence: number;
}

export interface TaskSettledAck {
  taskId: string;
  executionId: string;
  accepted: true;
  duplicate: boolean;
  state: TaskState;
  late: boolean;
}

export interface TaskRecordView {
  taskId: string;
  runKey: string;
  idempotencyKey: string;
  lane: LaneName;
  priority: number;
  timeoutMs: number;
  createdAt: number;
  deadlineAt?: number;
  validUntil?: number;
  state: TaskState;
  outcome: TaskOutcomeCertainty;
  dispatchState: TaskDispatchState;
  executionId: string;
  attempt: number;
  startedAt?: number;
  settledAt?: number;
  cancelRequested: boolean;
  cancelReason?: string;
  result?: JsonValue;
  error?: IpcResponse["error"];
  lateOutcome?: JsonValue;
  lastProgressSequence: number;
  lastProgressPercent?: number;
}

export type IpcMessage = IpcRequest | IpcResponse | IpcEvent;

function assertObject(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC message must be an object");
  }
}

function assertString(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CoreError("WORKER_PROTOCOL_VIOLATION", `IPC field is not a string: ${field}`, {
      field
    });
  }
}

export function assertRequestId(value: unknown, field = "id"): asserts value is string {
  if (typeof value !== "string") {
    throw new CoreError("WORKER_PROTOCOL_VIOLATION", `IPC request id is not a string: ${field}`, {
      field
    });
  }
  if (
    value.length < REQUEST_ID_MIN_LENGTH ||
    value.length > REQUEST_ID_MAX_LENGTH ||
    !REQUEST_ID_PATTERN.test(value)
  ) {
    throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC request id is invalid", {
      field,
      minLength: REQUEST_ID_MIN_LENGTH,
      maxLength: REQUEST_ID_MAX_LENGTH,
      pattern: REQUEST_ID_PATTERN.source
    });
  }
}

function payloadNotSerializable(reason: string, details: Record<string, unknown> = {}): CoreError {
  return new CoreError(
    "IPC_PAYLOAD_NOT_SERIALIZABLE",
    "IPC payload must be strict plain JSON",
    { reason, maxDepth: MAX_IPC_DEPTH, ...details }
  );
}

/**
 * 严格检查 plain JSON：拒绝函数、Symbol、undefined、BigInt、非有限数、
 * 非 plain object、循环引用、嵌套过深、对象键过多和数组元素过多。
 */
function assertBoundedJson(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > MAX_IPC_DEPTH) {
    throw payloadNotSerializable("depth-exceeded");
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw payloadNotSerializable("non-finite-number");
    return;
  }
  if (typeof value !== "object") {
    throw payloadNotSerializable("unsupported-type", { valueType: typeof value });
  }
  if (seen.has(value)) throw payloadNotSerializable("cycle");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_IPC_ARRAY_ITEMS) {
        throw payloadNotSerializable("array-too-large", { maxItems: MAX_IPC_ARRAY_ITEMS });
      }
      for (const item of value) assertBoundedJson(item, depth + 1, seen);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw payloadNotSerializable("non-plain-object", {
        prototype: prototype?.constructor?.name ?? "unknown"
      });
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_IPC_OBJECT_KEYS) {
      throw payloadNotSerializable("object-too-many-keys", { maxKeys: MAX_IPC_OBJECT_KEYS });
    }
    for (const key of keys) {
      if (typeof key !== "string") throw payloadNotSerializable("symbol-key");
      assertBoundedJson((value as Record<string, unknown>)[key], depth + 1, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function strictJsonText(value: unknown): string {
  assertBoundedJson(value, 0, new Set());
  try {
    return canonicalizeJson(value, MAX_IPC_DEPTH);
  } catch (error) {
    if (error instanceof CoreError && error.code === "IPC_PAYLOAD_NOT_SERIALIZABLE") {
      throw error;
    }
    throw payloadNotSerializable(
      error instanceof CoreError ? error.code : "canonicalize-failed"
    );
  }
}

export function validateIpcMessage(
  value: unknown,
  direction: "host-to-worker" | "worker-to-host",
  maxBytes = DEFAULT_MAX_IPC_BYTES
): IpcMessage {
  assertObject(value);
  const text = strictJsonText(value);
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new CoreError("IPC_PAYLOAD_TOO_LARGE", "IPC message exceeds size limit", {
      maxBytes,
      direction
    });
  }

  if (value.protocol !== IPC_PROTOCOL || value.version !== IPC_VERSION) {
    throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC protocol or version mismatch");
  }
  assertString(value.type, "type");

  if (value.type === "request") {
    assertRequestId(value.id, "id");
    assertString(value.method, "method");
    assertString(value.sessionId, "sessionId");
    if (typeof value.deadlineAt !== "number" || !Number.isFinite(value.deadlineAt)) {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC deadlineAt is invalid");
    }
    if (
      typeof value.revocationEpoch !== "number" ||
      !Number.isInteger(value.revocationEpoch) ||
      value.revocationEpoch < 0
    ) {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC revocationEpoch is invalid");
    }
    const allowed = direction === "host-to-worker" ? HOST_METHODS : WORKER_METHODS;
    if (!allowed.has(value.method as HostMethod & WorkerMethod)) {
      throw new CoreError(
        "WORKER_PROTOCOL_VIOLATION",
        `IPC method is not allowed in this direction: ${value.method}`,
        { method: value.method, direction }
      );
    }
    return value as unknown as IpcRequest;
  }

  if (value.type === "response") {
    assertRequestId(value.id, "id");
    assertString(value.sessionId, "sessionId");
    if (typeof value.ok !== "boolean") {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC response ok must be boolean");
    }
    if (value.error !== undefined) {
      if (!value.error || typeof value.error !== "object" || Array.isArray(value.error)) {
        throw new CoreError("WORKER_PROTOCOL_VIOLATION", "IPC response error must be an object");
      }
    }
    return value as unknown as IpcResponse;
  }

  if (value.type === "event") {
    assertString(value.event, "event");
    assertString(value.sessionId, "sessionId");
    const allowedEvents = new Set<IpcEventName>([
      "runtime.ready",
      "plugin.activated",
      "plugin.deactivated",
      "runtime.error",
      "task.progress",
      "event.emit"
    ]);
    if (!allowedEvents.has(value.event as IpcEventName)) {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", `Unknown IPC event: ${value.event}`);
    }
    return value as unknown as IpcEvent;
  }

  throw new CoreError("WORKER_PROTOCOL_VIOLATION", `Unknown IPC message type: ${String(value.type)}`);
}

export function makeIpcError(
  code: string,
  message: string,
  details: Record<string, JsonValue> = {}
): IpcResponse["error"] {
  return { code, message, details };
}

/**
 * 请求摘要只覆盖逻辑请求体（session/method/params），不包含 id、deadline 和 epoch。
 * 相同 id 的完全重发会得到相同摘要；参数变化会得到不同摘要。
 */
export function ipcRequestDigest(
  request: Pick<IpcRequest, "sessionId" | "method" | "params">
): string {
  const material = canonicalizeJson(
    {
      sessionId: request.sessionId,
      method: request.method,
      params: request.params ?? null
    },
    MAX_IPC_DEPTH
  );
  return createHash("sha256").update(material, "utf8").digest("hex");
}

export type IpcLedgerEntry =
  | { kind: "new" }
  | { kind: "done"; response: IpcResponse }
  | { kind: "in-flight"; result: Promise<IpcResponse> };

interface LedgerRecord {
  digest: string;
  response?: IpcResponse;
  resolve?: (response: IpcResponse) => void;
  promise: Promise<IpcResponse>;
  done: boolean;
}

function ledgerKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

/**
 * 单 session 的 requestId 去重账本：
 * - 同 id 同摘要：in-flight 共享 Promise，完成后返回缓存响应；
 * - 同 id 不同摘要：REQUEST_ID_REUSED；
 * - 不同 session 相互隔离；
 * - 已完成响应数量有界，超出淘汰最旧项。
 */
export class IpcRequestLedger {
  private readonly maxCompleted: number;
  private readonly maxInFlight: number;
  private readonly entries = new Map<string, LedgerRecord>();
  private readonly completedOrder: string[] = [];
  private inFlight = 0;

  constructor(
    maxCompleted = DEFAULT_COMPLETED_REQUEST_LIMIT,
    maxInFlight = DEFAULT_IN_FLIGHT_REQUEST_LIMIT
  ) {
    if (!Number.isInteger(maxCompleted) || maxCompleted <= 0) {
      throw new CoreError("INVALID_ARGUMENT", "Completed request limit must be a positive integer");
    }
    if (!Number.isInteger(maxInFlight) || maxInFlight <= 0) {
      throw new CoreError("INVALID_ARGUMENT", "In-flight request limit must be a positive integer");
    }
    this.maxCompleted = maxCompleted;
    this.maxInFlight = maxInFlight;
  }

  begin(sessionId: string, requestId: string, digest: string): IpcLedgerEntry {
    assertString(sessionId, "sessionId");
    assertRequestId(requestId);
    if (typeof digest !== "string" || digest.length === 0) {
      throw new CoreError("INVALID_ARGUMENT", "Request digest must be a non-empty string");
    }

    const key = ledgerKey(sessionId, requestId);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        throw new CoreError(
          "REQUEST_ID_REUSED",
          "IPC request id was reused with a different request body",
          { sessionId, requestId }
        );
      }
      if (existing.done && existing.response) {
        return { kind: "done", response: existing.response };
      }
      return { kind: "in-flight", result: existing.promise };
    }

    if (this.inFlight >= this.maxInFlight) {
      throw new CoreError("WORKER_PENDING_LIMIT", "Too many in-flight IPC requests", {
        sessionId,
        maxInFlight: this.maxInFlight
      });
    }

    let resolve!: (response: IpcResponse) => void;
    const promise = new Promise<IpcResponse>((innerResolve) => {
      resolve = innerResolve;
    });
    this.entries.set(key, {
      digest,
      promise,
      resolve,
      done: false
    });
    this.inFlight += 1;
    return { kind: "new" };
  }

  complete(sessionId: string, requestId: string, response: IpcResponse): void {
    const key = ledgerKey(sessionId, requestId);
    const record = this.entries.get(key);
    if (!record) {
      throw new CoreError("INVALID_ARGUMENT", "Cannot complete an unknown IPC request", {
        sessionId,
        requestId
      });
    }
    if (record.done) return;
    record.done = true;
    record.response = response;
    this.inFlight = Math.max(0, this.inFlight - 1);
    record.resolve?.(response);
    this.completedOrder.push(key);
    while (this.completedOrder.length > this.maxCompleted) {
      const evictedKey = this.completedOrder.shift();
      if (!evictedKey) break;
      const evicted = this.entries.get(evictedKey);
      if (evicted?.done) this.entries.delete(evictedKey);
    }
  }

  clearSession(sessionId: string): void {
    for (const [key, record] of [...this.entries.entries()]) {
      if (key.startsWith(`${sessionId}\u0000`)) {
        if (!record.done) this.inFlight = Math.max(0, this.inFlight - 1);
        this.entries.delete(key);
      }
    }
    for (let index = this.completedOrder.length - 1; index >= 0; index -= 1) {
      if (this.completedOrder[index]?.startsWith(`${sessionId}\u0000`)) {
        this.completedOrder.splice(index, 1);
      }
    }
  }

  size(): number {
    return this.entries.size;
  }
}