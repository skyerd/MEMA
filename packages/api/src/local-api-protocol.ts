/**
 * 文件名: local-api-protocol.ts
 * 描述: 本地物理 API 的帧格式、握手消息、摘要、requestId 校验和严格 JSON 边界。
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalizeJson } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";

export const LOCAL_API_PROTOCOL = "insertall-local-api";
export const LOCAL_API_VERSION = 1;

export const LOCAL_API_DEFAULT_FRAME_BYTES = 256 * 1024;
export const LOCAL_API_MAX_FRAME_BYTES = 1024 * 1024;
export const LOCAL_API_MAX_DEPTH = 32;
export const LOCAL_API_MAX_OBJECT_KEYS = 256;
export const LOCAL_API_MAX_ARRAY_ITEMS = 4096;

export const LOCAL_API_REQUEST_ID_MIN_LENGTH = 8;
export const LOCAL_API_REQUEST_ID_MAX_LENGTH = 128;
export const LOCAL_API_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

export const LOCAL_API_NONCE_BYTES = 32;
export const LOCAL_API_NONCE_MIN_LENGTH = 16;
export const LOCAL_API_NONCE_MAX_LENGTH = 128;

export type LocalApiMessageType =
  | "server-hello"
  | "session.open"
  | "session.opened"
  | "request"
  | "response"
  | "session.close"
  | "error";

export interface LocalApiWireError {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

export interface LocalApiServerHello {
  type: "server-hello";
  protocol: typeof LOCAL_API_PROTOCOL;
  version: typeof LOCAL_API_VERSION;
  connectionId: string;
  serverNonce: string;
  coreBootId: string;
}

export interface LocalApiSessionOpen {
  type: "session.open";
  protocol: string;
  version: number;
  ticketId: string;
  clientNonce: string;
  proof: string;
}

export interface LocalApiQuotaDescriptor {
  maxSessions: number;
  requestsPerSecond: number;
  maxPending: number;
  maxFrameBytes: number;
  requestTimeoutMs: number;
}

export interface LocalApiSessionOpened {
  type: "session.opened";
  protocol: typeof LOCAL_API_PROTOCOL;
  version: typeof LOCAL_API_VERSION;
  sessionId: string;
  connectionId: string;
  channel: string;
  caller: { kind: string; id: string };
  allowedMethods: string[];
  quota: LocalApiQuotaDescriptor;
  serverNonce: string;
  expiresAt: number;
}

export interface LocalApiRequestMessage {
  type: "request";
  requestId: string;
  method: string;
  params?: Record<string, unknown>;
  deadlineAt?: number;
  /** 消息中的 caller 只用于诊断，不参与认证。 */
  caller?: unknown;
}

export interface LocalApiResponseMessage {
  type: "response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: LocalApiWireError;
  outcome?: "known" | "unknown";
}

export interface LocalApiErrorFrame {
  type: "error";
  error: LocalApiWireError;
}

export type LocalApiInboundMessage =
  | LocalApiSessionOpen
  | LocalApiRequestMessage
  | { type: "session.close" };

export function localApiError(
  code: string,
  message: string,
  details: Record<string, unknown> = {}
): LocalApiWireError {
  return { code, message, details };
}

export function protocolError(message: string, details: Record<string, unknown> = {}): CoreError {
  return new CoreError("LOCAL_API_PROTOCOL_INVALID", message, details);
}

/**
 * 换行分帧。单连接缓冲和单帧长度都受 maxFrameBytes 约束，防止无界内存。
 */
export class LocalApiFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number = LOCAL_API_DEFAULT_FRAME_BYTES) {
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes <= 0) {
      throw new CoreError("INVALID_ARGUMENT", "Frame limit must be a positive integer");
    }
    if (maxFrameBytes > LOCAL_API_MAX_FRAME_BYTES) {
      throw new CoreError("INVALID_ARGUMENT", "Frame limit exceeds hard maximum", {
        maxFrameBytes,
        hardLimit: LOCAL_API_MAX_FRAME_BYTES
      });
    }
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer): string[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: string[] = [];
    let offset = 0;
    for (;;) {
      const newline = this.buffer.indexOf(0x0a, offset);
      if (newline === -1) break;
      const frameBytes = this.buffer.subarray(offset, newline);
      if (frameBytes.length > this.maxFrameBytes) {
        throw new CoreError("LOCAL_API_FRAME_TOO_LARGE", "Local API frame exceeds limit", {
          maxFrameBytes: this.maxFrameBytes,
          frameBytes: frameBytes.length
        });
      }
      frames.push(frameBytes.toString("utf8"));
      offset = newline + 1;
    }
    if (offset > 0) this.buffer = this.buffer.subarray(offset);
    if (this.buffer.length > this.maxFrameBytes) {
      throw new CoreError("LOCAL_API_FRAME_TOO_LARGE", "Local API frame exceeds limit", {
        maxFrameBytes: this.maxFrameBytes,
        frameBytes: this.buffer.length
      });
    }
    return frames;
  }

  pendingBytes(): number {
    return this.buffer.length;
  }
}

export function encodeLocalApiFrame(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function assertBoundedJson(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > LOCAL_API_MAX_DEPTH) {
    throw protocolError("Local API JSON nesting exceeds limit", { maxDepth: LOCAL_API_MAX_DEPTH });
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw protocolError("Local API JSON numbers must be finite");
    }
    return;
  }
  if (typeof value !== "object") {
    throw protocolError("Local API only accepts plain JSON", { valueType: typeof value });
  }
  if (seen.has(value)) throw protocolError("Local API JSON must not contain cycles");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > LOCAL_API_MAX_ARRAY_ITEMS) {
        throw protocolError("Local API JSON array exceeds limit", {
          maxItems: LOCAL_API_MAX_ARRAY_ITEMS
        });
      }
      for (const item of value) assertBoundedJson(item, depth + 1, seen);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw protocolError("Local API only accepts plain objects");
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > LOCAL_API_MAX_OBJECT_KEYS) {
      throw protocolError("Local API JSON object exceeds key limit", {
        maxKeys: LOCAL_API_MAX_OBJECT_KEYS
      });
    }
    for (const key of keys) {
      if (typeof key !== "string") throw protocolError("Local API JSON keys must be strings");
      assertBoundedJson((value as Record<string, unknown>)[key], depth + 1, seen);
    }
  } finally {
    seen.delete(value);
  }
}

export function decodeLocalApiFrame(text: string): Record<string, unknown> {
  if (typeof text !== "string" || text.length === 0) {
    throw protocolError("Local API frame must be non-empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw protocolError("Local API frame is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw protocolError("Local API frame must be a JSON object");
  }
  assertBoundedJson(parsed, 0, new Set());
  return parsed as Record<string, unknown>;
}

export function assertLocalApiRequestId(value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API requestId must be a string");
  }
  if (
    value.length < LOCAL_API_REQUEST_ID_MIN_LENGTH ||
    value.length > LOCAL_API_REQUEST_ID_MAX_LENGTH ||
    !LOCAL_API_REQUEST_ID_PATTERN.test(value)
  ) {
    throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API requestId is invalid", {
      minLength: LOCAL_API_REQUEST_ID_MIN_LENGTH,
      maxLength: LOCAL_API_REQUEST_ID_MAX_LENGTH,
      pattern: LOCAL_API_REQUEST_ID_PATTERN.source
    });
  }
}

export function assertLocalApiNonce(value: unknown, field: string): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length < LOCAL_API_NONCE_MIN_LENGTH ||
    value.length > LOCAL_API_NONCE_MAX_LENGTH ||
    !LOCAL_API_REQUEST_ID_PATTERN.test(value)
  ) {
    throw new CoreError("LOCAL_API_PROTOCOL_INVALID", `Local API nonce is invalid: ${field}`, {
      field,
      minLength: LOCAL_API_NONCE_MIN_LENGTH,
      maxLength: LOCAL_API_NONCE_MAX_LENGTH
    });
  }
}

export function createNonce(bytes: number = LOCAL_API_NONCE_BYTES): string {
  return randomBytes(bytes).toString("hex");
}

export interface TicketProofContext {
  connectionId: string;
  serverNonce: string;
  clientNonce: string;
  ticketId: string;
}

function proofMaterial(context: TicketProofContext): string {
  return canonicalizeJson({
    domain: `${LOCAL_API_PROTOCOL}/ticket-proof/v1`,
    connectionId: context.connectionId,
    serverNonce: context.serverNonce,
    clientNonce: context.clientNonce,
    ticketId: context.ticketId
  });
}

export function computeTicketProof(secret: Buffer, context: TicketProofContext): string {
  if (!Buffer.isBuffer(secret) || secret.length < 16) {
    throw new CoreError("INVALID_ARGUMENT", "Ticket secret must be at least 16 bytes");
  }
  return createHmac("sha256", secret).update(proofMaterial(context), "utf8").digest("hex");
}

export function verifyTicketProof(
  secret: Buffer,
  context: TicketProofContext,
  proof: string
): boolean {
  if (typeof proof !== "string") return false;
  const expected = computeTicketProof(secret, context);
  const expectedBytes = Buffer.from(expected, "utf8");
  const actualBytes = Buffer.from(proof, "utf8");
  if (expectedBytes.length !== actualBytes.length) return false;
  return timingSafeEqual(expectedBytes, actualBytes);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function localApiParamsDigest(params: unknown): string {
  let material: string;
  try {
    material = canonicalizeJson(params ?? null, LOCAL_API_MAX_DEPTH);
  } catch (error) {
    throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API params are not canonical JSON", {
      cause: error instanceof CoreError ? error.code : "canonicalize-failed"
    });
  }
  return `sha256:${sha256(material)}`;
}

/**
 * 请求摘要覆盖通道、会话绑定 caller、方法和参数；不包含 requestId、deadline 和消息内 caller。
 */
export function localApiRequestDigest(
  channel: string,
  callerId: string,
  method: string,
  params: unknown
): string {
  const material = canonicalizeJson(
    { channel, callerId, method, params: params ?? null },
    LOCAL_API_MAX_DEPTH
  );
  return `sha256:${sha256(material)}`;
}

interface LedgerEntry {
  digest: string;
  response?: LocalApiResponseMessage;
  resolve?: (response: LocalApiResponseMessage) => void;
  promise: Promise<LocalApiResponseMessage>;
  done: boolean;
}

export type LocalApiLedgerBegin =
  | { kind: "new" }
  | { kind: "done"; response: LocalApiResponseMessage }
  | { kind: "in-flight"; result: Promise<LocalApiResponseMessage> };

/**
 * 单 session requestId 去重账本：同摘要共享，不同摘要拒绝，缓存数量有界。
 */
export class LocalApiRequestLedger {
  private readonly maxCompleted: number;
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly completedOrder: string[] = [];

  constructor(maxCompleted = 128) {
    if (!Number.isInteger(maxCompleted) || maxCompleted <= 0) {
      throw new CoreError("INVALID_ARGUMENT", "Completed request limit must be positive");
    }
    this.maxCompleted = maxCompleted;
  }

  begin(sessionId: string, requestId: string, digest: string): LocalApiLedgerBegin {
    assertLocalApiRequestId(requestId);
    const key = `${sessionId}\u0000${requestId}`;
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        throw new CoreError(
          "REQUEST_ID_REUSED",
          "Local API requestId was reused with a different request body",
          { sessionId, requestId }
        );
      }
      if (existing.done && existing.response) {
        return { kind: "done", response: existing.response };
      }
      return { kind: "in-flight", result: existing.promise };
    }
    let resolve!: (response: LocalApiResponseMessage) => void;
    const promise = new Promise<LocalApiResponseMessage>((innerResolve) => {
      resolve = innerResolve;
    });
    this.entries.set(key, { digest, promise, resolve, done: false });
    return { kind: "new" };
  }

  complete(sessionId: string, requestId: string, response: LocalApiResponseMessage): void {
    const key = `${sessionId}\u0000${requestId}`;
    const record = this.entries.get(key);
    if (!record || record.done) return;
    record.done = true;
    record.response = response;
    record.resolve?.(response);
    this.completedOrder.push(key);
    while (this.completedOrder.length > this.maxCompleted) {
      const evicted = this.completedOrder.shift();
      if (!evicted) break;
      if (this.entries.get(evicted)?.done) this.entries.delete(evicted);
    }
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const [key, record] of [...this.entries.entries()]) {
      if (!key.startsWith(prefix)) continue;
      if (!record.done) {
        record.done = true;
        record.resolve?.({
          type: "response",
          requestId: key.slice(prefix.length),
          ok: false,
          error: localApiError("LOCAL_API_SESSION_EXPIRED", "Local API session closed")
        });
      }
      this.entries.delete(key);
    }
    for (let index = this.completedOrder.length - 1; index >= 0; index -= 1) {
      if (this.completedOrder[index]?.startsWith(prefix)) this.completedOrder.splice(index, 1);
    }
  }

  size(): number {
    return this.entries.size;
  }
}