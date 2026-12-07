/**
 * 文件名: provider-sdk.ts
 * 描述: 本地 API 客户端握手实现与 Provider 最小 SDK。
 */

import { connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import {
  assertLocalApiNonce,
  computeTicketProof,
  createNonce,
  decodeLocalApiFrame,
  encodeLocalApiFrame,
  LocalApiFrameDecoder,
  LOCAL_API_PROTOCOL,
  LOCAL_API_VERSION,
  type LocalApiQuotaDescriptor,
  type LocalApiWireError
} from "./local-api-protocol.js";
import type { LocalApiChannelKind } from "./local-api-channels.js";

export interface LocalApiClientOptions {
  endpointPath: string;
  ticketId: string;
  ticketSecret: Buffer;
  expectedCoreBootId?: string;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  maxFrameBytes?: number;
  requestTimeoutMs?: number;
}

export interface LocalApiClientSessionInfo {
  sessionId: string;
  connectionId: string;
  channel: LocalApiChannelKind;
  caller: { kind: string; id: string };
  allowedMethods: string[];
  quota: LocalApiQuotaDescriptor;
  serverNonce: string;
  expiresAt: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
}

function wireError(error: LocalApiWireError | undefined): CoreError {
  if (!error) {
    return new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API returned an empty error");
  }
  return new CoreError(error.code, error.message, error.details ?? {});
}

/**
 * 通用本地 API 客户端：完成 server-hello → HMAC ticket proof → session.open。
 * ticket 密钥只保存在内存，不写入日志。
 */
export class LocalApiClient {
  private readonly options: LocalApiClientOptions;
  private socket?: Socket;
  private decoder?: LocalApiFrameDecoder;
  private sessionInfo?: LocalApiClientSessionInfo;
  private readonly pending = new Map<string, PendingRequest>();
  private handshakeResolve?: (value: LocalApiClientSessionInfo) => void;
  private handshakeReject?: (error: unknown) => void;
  private closed = false;

  constructor(options: LocalApiClientOptions) {
    this.options = options;
  }

  get session(): LocalApiClientSessionInfo | undefined {
    return this.sessionInfo;
  }

  async connect(): Promise<LocalApiClientSessionInfo> {
    if (this.socket || this.sessionInfo) {
      throw new CoreError("INVALID_ARGUMENT", "Local API client is already connected");
    }
    const maxFrameBytes = this.options.maxFrameBytes ?? 1024 * 1024;
    const decoder = new LocalApiFrameDecoder(maxFrameBytes);
    this.decoder = decoder;
    const handshake = new Promise<LocalApiClientSessionInfo>((resolve, reject) => {
      this.handshakeResolve = resolve;
      this.handshakeReject = reject;
    });
    const timer = setTimeout(() => {
      this.fail(new CoreError("LOCAL_API_AUTH_FAILED", "Local API handshake timed out"));
    }, this.options.handshakeTimeoutMs ?? 5_000);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    handshake.finally(clear).catch(() => undefined);

    await new Promise<void>((resolve, reject) => {
      const socket = connect(this.options.endpointPath);
      this.socket = socket;
      const connectTimeout = setTimeout(() => {
        socket.destroy();
        reject(new CoreError("LOCAL_API_AUTH_FAILED", "Local API connection timed out"));
      }, this.options.connectTimeoutMs ?? 5_000);
      connectTimeout.unref?.();
      socket.once("connect", () => {
        clearTimeout(connectTimeout);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(connectTimeout);
        reject(
          new CoreError("LOCAL_API_AUTH_FAILED", "Local API connection failed", {
            cause: error.message
          })
        );
      });
      socket.on("close", () => this.fail(new CoreError("LOCAL_API_SESSION_EXPIRED", "Local API connection closed")));
      socket.on("data", (chunk: Buffer) => {
        try {
          for (const frame of decoder.push(chunk)) this.handleFrame(frame);
        } catch (error) {
          this.fail(error);
        }
      });
    });

    return handshake;
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    options: { requestId?: string; deadlineAt?: number; timeoutMs?: number } = {}
  ): Promise<unknown> {
    if (!this.sessionInfo || !this.socket) {
      throw new CoreError("LOCAL_API_SESSION_UNKNOWN", "Local API client is not connected");
    }
    const requestId = options.requestId ?? `local-${randomUUID()}`;
    const deadlineAt = options.deadlineAt ?? Date.now() + (options.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000);
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new CoreError("LOCAL_API_DEADLINE_EXCEEDED", "Local API request timed out", { method }));
      }, Math.max(1, deadlineAt - Date.now()));
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer });
    });
    this.send({
      type: "request",
      requestId,
      method,
      params,
      deadlineAt
    });
    return response;
  }

  /** 测试/诊断：直接写入一帧，绕过客户端校验。 */
  sendRawFrame(value: unknown): void {
    this.send(value);
  }

  close(): void {
    this.fail(new CoreError("LOCAL_API_SESSION_EXPIRED", "Local API client closed"));
  }

  private send(value: unknown): void {
    if (!this.socket || this.closed) {
      throw new CoreError("LOCAL_API_SESSION_UNKNOWN", "Local API client is closed");
    }
    this.socket.write(encodeLocalApiFrame(value));
  }

  private handleFrame(frame: string): void {
    let message: Record<string, unknown>;
    try {
      message = decodeLocalApiFrame(frame);
    } catch (error) {
      this.fail(error);
      return;
    }
    if (message.type === "server-hello") {
      if (
        message.protocol !== LOCAL_API_PROTOCOL ||
        message.version !== LOCAL_API_VERSION ||
        typeof message.connectionId !== "string" ||
        typeof message.serverNonce !== "string" ||
        typeof message.coreBootId !== "string"
      ) {
        this.fail(new CoreError("LOCAL_API_PROTOCOL_INVALID", "Invalid local API server hello"));
        return;
      }
      if (
        this.options.expectedCoreBootId &&
        message.coreBootId !== this.options.expectedCoreBootId
      ) {
        this.fail(
          new CoreError("LOCAL_API_AUTH_FAILED", "Local API core boot id does not match", {
            reason: "boot-mismatch"
          })
        );
        return;
      }
      const clientNonce = createNonce();
      assertLocalApiNonce(clientNonce, "clientNonce");
      const proof = computeTicketProof(this.options.ticketSecret, {
        connectionId: message.connectionId,
        serverNonce: message.serverNonce,
        clientNonce,
        ticketId: this.options.ticketId
      });
      this.send({
        type: "session.open",
        protocol: LOCAL_API_PROTOCOL,
        version: LOCAL_API_VERSION,
        ticketId: this.options.ticketId,
        clientNonce,
        proof
      });
      return;
    }
    if (message.type === "session.opened") {
      const info: LocalApiClientSessionInfo = {
        sessionId: String(message.sessionId),
        connectionId: String(message.connectionId),
        channel: message.channel as LocalApiChannelKind,
        caller: message.caller as { kind: string; id: string },
        allowedMethods: (message.allowedMethods as string[]) ?? [],
        quota: message.quota as LocalApiQuotaDescriptor,
        serverNonce: String(message.serverNonce),
        expiresAt: Number(message.expiresAt)
      };
      this.sessionInfo = info;
      const resolve = this.handshakeResolve;
      this.handshakeResolve = undefined;
      this.handshakeReject = undefined;
      resolve?.(info);
      return;
    }
    if (message.type === "error") {
      const error = wireError(message.error as LocalApiWireError | undefined);
      if (!this.sessionInfo && this.handshakeReject) {
        this.handshakeReject(error);
        this.handshakeResolve = undefined;
        this.handshakeReject = undefined;
      } else {
        this.fail(error);
      }
      return;
    }
    if (message.type === "response") {
      const requestId = String(message.requestId);
      const pending = this.pending.get(requestId);
      if (!pending) return;
      this.pending.delete(requestId);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message.result);
      } else {
        pending.reject(wireError(message.error as LocalApiWireError | undefined));
      }
      return;
    }
    this.fail(new CoreError("LOCAL_API_PROTOCOL_INVALID", "Unknown local API frame"));
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    if (this.handshakeReject) {
      this.handshakeReject(error);
      this.handshakeResolve = undefined;
      this.handshakeReject = undefined;
    }
    for (const [requestId, pending] of this.pending.entries()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(requestId);
    }
    this.socket?.destroy();
    this.socket = undefined;
  }
}

export interface ProviderDeviceCommand {
  deviceId: string;
  command: string;
  args?: Record<string, unknown>;
  idempotencyKey: string;
  leaseId?: string;
  fencingToken?: string;
  deadlineAt?: number;
}

/**
 * Provider 最小 SDK：只能通过自身 Provider 通道调用设备/委托方法。
 */
export class ProviderSdk {
  private readonly client: LocalApiClient;
  private readonly providerInstanceId?: string;

  constructor(client: LocalApiClient, providerInstanceId?: string) {
    this.client = client;
    this.providerInstanceId = providerInstanceId;
  }

  connect(): Promise<LocalApiClientSessionInfo> {
    return this.client.connect();
  }

  listDevices(params: Record<string, unknown> = {}): Promise<unknown> {
    return this.client.request("device.list", this.withProvider(params));
  }

  getDevice(deviceId: string): Promise<unknown> {
    return this.client.request("device.get", this.withProvider({ deviceId }));
  }

  command(command: ProviderDeviceCommand): Promise<unknown> {
    return this.client.request("device.command", {
      ...this.withProvider({
        deviceId: command.deviceId,
        command: command.command,
        args: command.args ?? {},
        idempotencyKey: command.idempotencyKey
      }),
      ...(command.leaseId ? { leaseId: command.leaseId } : {}),
      ...(command.fencingToken ? { fencingToken: command.fencingToken } : {}),
      ...(command.deadlineAt ? { deadlineAt: command.deadlineAt } : {})
    });
  }

  requestDelegation(params: Record<string, unknown>): Promise<unknown> {
    return this.client.request("delegation.request", this.withProvider(params));
  }

  close(): void {
    this.client.close();
  }

  private withProvider(params: Record<string, unknown>): Record<string, unknown> {
    return {
      ...params,
      ...(this.providerInstanceId ? { providerInstanceId: this.providerInstanceId } : {})
    };
  }
}