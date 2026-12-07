/**
 * 文件名: local-api-helpers.ts
 * 描述: M2-C05 本地 API 验收测试用的 harness、raw 客户端和常量。
 */

import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import {
  computeTicketProof,
  createNonce,
  decodeLocalApiFrame,
  encodeLocalApiFrame,
  LocalApiFrameDecoder
} from "../packages/api/src/local-api-protocol.js";
import {
  FakePeerAuthenticator,
  type LocalApiAcl,
  type LocalApiIssuedTicket,
  type LocalApiTicketBinding
} from "../packages/api/src/local-api-auth.js";
import {
  LocalApiAuditLog,
  type LocalApiAuditEntry
} from "../packages/api/src/local-api-audit.js";
import {
  LocalApiServer,
  type LocalApiHandler,
  type LocalApiListenerConfig
} from "../packages/api/src/local-api-server.js";
import type {
  LocalApiCallerKind,
  LocalApiChannelKind,
  LocalApiQuota
} from "../packages/api/src/local-api-channels.js";
import { LocalApiClient } from "../packages/api/src/provider-sdk.js";

export interface HarnessListener {
  channel: LocalApiChannelKind;
  handlers: Record<string, LocalApiHandler>;
  providerInstanceId?: string;
  acl?: LocalApiAcl;
  quota?: Partial<LocalApiQuota>;
  expectedCallerId?: string;
}

export interface HarnessOptions {
  peer?: FakePeerAuthenticator;
  coreBootId?: string;
  installationId?: string;
  revocationEpoch?: () => number;
}

export class LocalApiHarness {
  readonly dir: string;
  readonly installationId: string;
  readonly coreBootId: string;
  readonly clock = { now: Date.now() };
  readonly auditEntries: LocalApiAuditEntry[] = [];
  readonly listeners: HarnessListener[];
  readonly server: LocalApiServer;
  readonly peer: FakePeerAuthenticator;
  auditFailure = false;
  private readonly audit: LocalApiAuditLog;

  constructor(listeners: HarnessListener[], options: HarnessOptions = {}) {
    this.dir = join(tmpdir(), `insertall-local-api-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    this.installationId = options.installationId ?? "inst-c05";
    this.coreBootId = options.coreBootId ?? "boot-c05-1";
    this.listeners = listeners;
    this.peer = options.peer ?? new FakePeerAuthenticator({ uid: 1000, gid: 1000 });
    this.audit = new LocalApiAuditLog({
      now: () => this.clock.now,
      writer: (entry) => {
        if (this.auditFailure) throw new Error("audit backend unavailable");
        this.auditEntries.push(entry);
      }
    });
    const audit = this.audit;
    this.server = new LocalApiServer({
      installationId: this.installationId,
      coreBootId: this.coreBootId,
      runtimeRoot: this.dir,
      audit,
      peerAuthenticator: this.peer,
      now: () => this.clock.now,
      ...(options.revocationEpoch ? { revocationEpoch: options.revocationEpoch } : {}),
      listeners: listeners.map(
        (listener): LocalApiListenerConfig => ({
          channel: listener.channel,
          handlers: listener.handlers,
          ...(listener.providerInstanceId
            ? { providerInstanceId: listener.providerInstanceId }
            : {}),
          ...(listener.acl ? { acl: listener.acl } : {}),
          ...(listener.quota ? { quota: listener.quota } : {}),
          ...(listener.expectedCallerId
            ? { expectedCallerId: listener.expectedCallerId }
            : {})
        })
      )
    });
  }

  async start(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.server.start();
  }

  async close(): Promise<void> {
    await this.server.close().catch(() => undefined);
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  endpoint(channel: LocalApiChannelKind, providerInstanceId?: string): string {
    return this.server.endpointPath(channel, providerInstanceId);
  }

  issue(ticket: Omit<LocalApiIssuedTicket, "secret" | "expiresAt">): LocalApiIssuedTicket {
    return this.server
      .getTicketIssuer()
      .issue(ticket.channel, ticket.caller, (ticket as { providerInstanceId?: string }).providerInstanceId);
  }

  issueFor(
    channel: LocalApiChannelKind,
    caller: { kind: LocalApiCallerKind; id: string },
    providerInstanceId?: string
  ): LocalApiIssuedTicket {
    return this.server.getTicketIssuer().issue(channel, caller, providerInstanceId);
  }

  client(ticket: LocalApiIssuedTicket, providerInstanceId?: string): LocalApiClient {
    return new LocalApiClient({
      endpointPath: this.endpoint(ticket.channel, providerInstanceId),
      ticketId: ticket.ticketId,
      ticketSecret: ticket.secret,
      expectedCoreBootId: this.coreBootId,
      requestTimeoutMs: 2_000
    });
  }

  async raw(ticket: LocalApiIssuedTicket, providerInstanceId?: string): Promise<RawLocalApiConnection> {
    return RawLocalApiConnection.open(
      this.endpoint(ticket.channel, providerInstanceId),
      ticket
    );
  }

  ticketBinding(ticketId: string): LocalApiTicketBinding | undefined {
    return undefined;
  }

  verifyAuditChain(): boolean {
    return this.audit.verifyChain();
  }
}

export class RawLocalApiConnection {
  private readonly socket: Socket;
  private readonly decoder: LocalApiFrameDecoder;
  private readonly frames: Record<string, unknown>[] = [];
  private readonly waiters: Array<(frame: Record<string, unknown>) => void> = [];
  private closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    this.decoder = new LocalApiFrameDecoder(1024 * 1024);
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const text of this.decoder.push(chunk)) {
          const frame = decodeLocalApiFrame(text);
          const waiter = this.waiters.shift();
          if (waiter) waiter(frame);
          else this.frames.push(frame);
        }
      } catch {
        this.closed = true;
      }
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => {
      this.closed = true;
    });
  }

  static async connectOnly(path: string): Promise<RawLocalApiConnection> {
    const socket = connect(path);
    const connection = new RawLocalApiConnection(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    return connection;
  }

  static async open(path: string, ticket: LocalApiIssuedTicket): Promise<RawLocalApiConnection> {
    const connection = await RawLocalApiConnection.connectOnly(path);
    const hello = await connection.readFrame();
    if (hello.type !== "server-hello") throw new Error("expected server-hello");
    const clientNonce = createNonce();
    const proof = computeTicketProof(ticket.secret, {
      connectionId: String(hello.connectionId),
      serverNonce: String(hello.serverNonce),
      clientNonce,
      ticketId: ticket.ticketId
    });
    connection.send({
      type: "session.open",
      protocol: "insertall-local-api",
      version: 1,
      ticketId: ticket.ticketId,
      clientNonce,
      proof
    });
    const opened = await connection.readFrame();
    if (opened.type !== "session.opened") {
      throw new Error(`session.open failed: ${JSON.stringify(opened)}`);
    }
    return connection;
  }

  send(value: unknown): void {
    this.socket.write(encodeLocalApiFrame(value));
  }

  sendRawText(text: string): void {
    this.socket.write(Buffer.from(text, "utf8"));
  }

  readFrame(timeoutMs = 2_000): Promise<Record<string, unknown>> {
    const existing = this.frames.shift();
    if (existing) return Promise.resolve(existing);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
      timer.unref?.();
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

export function expectCodeOf(error: unknown, code: string): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    (error as { code?: string }).code === code
  );
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}