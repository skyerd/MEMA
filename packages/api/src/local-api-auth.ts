/**
 * 文件名: local-api-auth.ts
 * 描述: 本地物理 API 的 peer credential、一次性 ticket 与会话绑定。
 */

import { randomBytes, randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import {
  assertLocalApiNonce,
  computeTicketProof,
  verifyTicketProof,
  type TicketProofContext
} from "./local-api-protocol.js";
import type { LocalApiCallerKind, LocalApiChannelKind } from "./local-api-channels.js";

export type PeerPlatform = "linux" | "darwin" | "win32";

export interface PeerCredential {
  pid?: number;
  uid?: number;
  gid?: number;
  platform: PeerPlatform;
}

/**
 * 生产 peer 认证必须来自原生 shim（SO_PEERCRED 等）。C05 不实现 shim，
 * 因此默认装配会在启动阶段失败关闭，只有测试可注入 fake。
 */
export interface PeerAuthenticator {
  authenticate(connection: unknown): Promise<PeerCredential>;
}

export class UnavailablePeerAuthenticator implements PeerAuthenticator {
  async authenticate(_connection?: unknown): Promise<PeerCredential> {
    throw new CoreError(
      "LOCAL_API_PEER_AUTH_UNAVAILABLE",
      "No trusted peer credential provider is configured",
      { reason: "peer-authenticator-unavailable" }
    );
  }
}

export function createUnavailablePeerAuthenticator(): PeerAuthenticator {
  return new UnavailablePeerAuthenticator();
}

export class FakePeerAuthenticator implements PeerAuthenticator {
  private readonly credential: PeerCredential;

  constructor(credential: Partial<PeerCredential> = {}) {
    this.credential = {
      platform: credential.platform ?? (process.platform === "win32" ? "win32" : "linux"),
      ...(credential.pid !== undefined ? { pid: credential.pid } : {}),
      ...(credential.uid !== undefined ? { uid: credential.uid } : { uid: 1000 }),
      ...(credential.gid !== undefined ? { gid: credential.gid } : { gid: 1000 })
    };
  }

  async authenticate(_connection?: unknown): Promise<PeerCredential> {
    return { ...this.credential };
  }
}

export interface LocalApiAcl {
  allowedUids?: readonly number[];
  allowedGids?: readonly number[];
}

export function assertPeerCredential(peer: unknown): asserts peer is PeerCredential {
  if (!peer || typeof peer !== "object") {
    throw new CoreError("LOCAL_API_PEER_AUTH_UNAVAILABLE", "Peer credential is not an object");
  }
  const credential = peer as PeerCredential;
  if (
    credential.platform !== "linux" &&
    credential.platform !== "darwin" &&
    credential.platform !== "win32"
  ) {
    throw new CoreError("LOCAL_API_PEER_AUTH_UNAVAILABLE", "Peer credential platform is invalid");
  }
  const hasIdentity = Number.isInteger(credential.uid) || Number.isInteger(credential.gid);
  if (!hasIdentity) {
    throw new CoreError(
      "LOCAL_API_PEER_AUTH_UNAVAILABLE",
      "Peer credential has no uid/gid identity"
    );
  }
}

export function peerMatchesAcl(peer: PeerCredential, acl: LocalApiAcl = {}): boolean {
  if (acl.allowedUids && acl.allowedUids.length > 0) {
    if (typeof peer.uid !== "number" || !acl.allowedUids.includes(peer.uid)) return false;
  }
  if (acl.allowedGids && acl.allowedGids.length > 0) {
    if (typeof peer.gid !== "number" || !acl.allowedGids.includes(peer.gid)) return false;
  }
  return true;
}

export interface LocalApiTicketBinding {
  installationId: string;
  coreBootId: string;
  channel: LocalApiChannelKind;
  caller: { kind: LocalApiCallerKind; id: string };
  providerInstanceId?: string;
}

export interface LocalApiTicketRecord {
  ticketId: string;
  secret: Buffer;
  binding: LocalApiTicketBinding;
  expiresAt: number;
  used: boolean;
}

export interface LocalApiIssuedTicket {
  ticketId: string;
  secret: Buffer;
  channel: LocalApiChannelKind;
  caller: { kind: LocalApiCallerKind; id: string };
  expiresAt: number;
}

export interface TicketIssuerOptions {
  installationId: string;
  coreBootId: string;
  now?: () => number;
  ticketTtlMs?: number;
  maxOutstanding?: number;
}

export interface ConsumeTicketInput {
  ticketId: string;
  channel: LocalApiChannelKind;
  coreBootId: string;
  providerInstanceId?: string;
  expectedCallerId?: string;
  proofContext: TicketProofContext;
  proof: string;
}

const DEFAULT_TICKET_TTL_MS = 60_000;
const DEFAULT_MAX_OUTSTANDING = 128;

/**
 * 一次性 ticket：绑定 installationId/coreBootId/channel/caller/expiry，
 * 256 位随机密钥只通过受保护通道传递，不进入命令行、日志或审计。
 */
export class LocalApiTicketIssuer {
  private readonly installationId: string;
  private readonly coreBootId: string;
  private readonly now: () => number;
  private readonly ticketTtlMs: number;
  private readonly maxOutstanding: number;
  private readonly tickets = new Map<string, LocalApiTicketRecord>();

  constructor(options: TicketIssuerOptions) {
    if (!options.installationId) {
      throw new CoreError("INVALID_ARGUMENT", "Ticket issuer requires installationId");
    }
    if (!options.coreBootId) {
      throw new CoreError("INVALID_ARGUMENT", "Ticket issuer requires coreBootId");
    }
    this.installationId = options.installationId;
    this.coreBootId = options.coreBootId;
    this.now = options.now ?? (() => Date.now());
    this.ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    this.maxOutstanding = options.maxOutstanding ?? DEFAULT_MAX_OUTSTANDING;
    if (!Number.isInteger(this.ticketTtlMs) || this.ticketTtlMs <= 0) {
      throw new CoreError("INVALID_ARGUMENT", "Ticket TTL must be a positive integer");
    }
  }

  issue(
    channel: LocalApiChannelKind,
    caller: { kind: LocalApiCallerKind; id: string },
    providerInstanceId?: string
  ): LocalApiIssuedTicket {
    this.prune();
    const outstanding = [...this.tickets.values()].filter((ticket) => !ticket.used).length;
    if (outstanding >= this.maxOutstanding) {
      throw new CoreError("LOCAL_API_QUOTA_EXCEEDED", "Too many outstanding local API tickets", {
        maxOutstanding: this.maxOutstanding
      });
    }
    const ticketId = randomUUID();
    const secret = randomBytes(32);
    const expiresAt = this.now() + this.ticketTtlMs;
    this.tickets.set(ticketId, {
      ticketId,
      secret,
      expiresAt,
      used: false,
      binding: {
        installationId: this.installationId,
        coreBootId: this.coreBootId,
        channel,
        caller: { kind: caller.kind, id: caller.id },
        ...(providerInstanceId ? { providerInstanceId } : {})
      }
    });
    return {
      ticketId,
      secret,
      channel,
      caller: { kind: caller.kind, id: caller.id },
      expiresAt
    };
  }

  /**
   * 校验顺序：存在性 → 过期 → 安装/boot/通道/caller → proof → 标记已用。
   * proof 失败不会消耗 ticket。
   */
  consume(input: ConsumeTicketInput): LocalApiTicketRecord {
    if (input.proofContext.ticketId !== input.ticketId) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket proof context does not match ticket", {
        reason: "ticket-context-mismatch"
      });
    }
    const record = this.tickets.get(input.ticketId);
    if (!record) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket is unknown or already consumed", {
        reason: "unknown-ticket"
      });
    }
    const now = this.now();
    if (record.expiresAt <= now) {
      throw new CoreError("LOCAL_API_TICKET_EXPIRED", "Local API ticket has expired", {
        ticketIdPresent: true
      });
    }
    if (record.used) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket has already been consumed", {
        reason: "ticket-replayed"
      });
    }
    const binding = record.binding;
    if (binding.installationId !== this.installationId) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket installation does not match host", {
        reason: "installation-mismatch"
      });
    }
    if (binding.coreBootId !== input.coreBootId) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket belongs to a different core boot", {
        reason: "boot-mismatch"
      });
    }
    if (binding.channel !== input.channel) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket is bound to a different channel", {
        reason: "channel-mismatch"
      });
    }
    if (input.expectedCallerId !== undefined && binding.caller.id !== input.expectedCallerId) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket is bound to a different caller", {
        reason: "caller-mismatch"
      });
    }
    if (
      input.providerInstanceId !== undefined &&
      binding.providerInstanceId !== input.providerInstanceId
    ) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket is bound to another provider listener", {
        reason: "provider-mismatch"
      });
    }
    if (!verifyTicketProof(record.secret, input.proofContext, input.proof)) {
      throw new CoreError("LOCAL_API_AUTH_FAILED", "Ticket challenge response is invalid", {
        reason: "proof-mismatch"
      });
    }
    record.used = true;
    return record;
  }

  /** 测试和装配使用：生成客户端 proof，不暴露服务器密钥。 */
  proofFor(ticket: LocalApiIssuedTicket, context: Omit<TicketProofContext, "ticketId">): string {
    return computeTicketProof(ticket.secret, { ...context, ticketId: ticket.ticketId });
  }

  outstandingCount(): number {
    return [...this.tickets.values()].filter((ticket) => !ticket.used).length;
  }

  private prune(): void {
    const now = this.now();
    for (const [ticketId, record] of [...this.tickets.entries()]) {
      if (record.expiresAt + this.ticketTtlMs <= now) this.tickets.delete(ticketId);
    }
  }
}

export interface LocalApiSession {
  sessionId: string;
  connectionId: string;
  channel: LocalApiChannelKind;
  caller: { kind: LocalApiCallerKind; id: string };
  providerInstanceId?: string;
  openedAt: number;
  lastActivityAt: number;
  idleExpiresAt: number;
  absoluteExpiresAt: number;
  revocationEpoch: number;
  closed: boolean;
}

export interface CreateSessionInput {
  connectionId: string;
  channel: LocalApiChannelKind;
  caller: { kind: LocalApiCallerKind; id: string };
  providerInstanceId?: string;
  now: number;
  revocationEpoch: number;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
}

export const LOCAL_API_SESSION_IDLE_MS = 10 * 60_000;
export const LOCAL_API_SESSION_ABSOLUTE_MS = 60 * 60_000;

/**
 * 会话固定 caller；消息中的 caller 字段永远不进入这里。
 */
export class LocalApiSessionRegistry {
  private readonly sessions = new Map<string, LocalApiSession>();

  create(input: CreateSessionInput): LocalApiSession {
    const session: LocalApiSession = {
      sessionId: randomUUID(),
      connectionId: input.connectionId,
      channel: input.channel,
      caller: { kind: input.caller.kind, id: input.caller.id },
      ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
      openedAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.now + input.idleTimeoutMs,
      absoluteExpiresAt: input.now + input.absoluteTimeoutMs,
      revocationEpoch: input.revocationEpoch,
      closed: false
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  get(sessionId: string): LocalApiSession | undefined {
    return this.sessions.get(sessionId);
  }

  touch(session: LocalApiSession, now: number, idleTimeoutMs: number): void {
    session.lastActivityAt = now;
    session.idleExpiresAt = now + idleTimeoutMs;
  }

  close(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.closed = true;
    this.sessions.delete(sessionId);
  }

  closeByConnection(connectionId: string): LocalApiSession[] {
    const closed: LocalApiSession[] = [];
    for (const [sessionId, session] of [...this.sessions.entries()]) {
      if (session.connectionId !== connectionId) continue;
      session.closed = true;
      this.sessions.delete(sessionId);
      closed.push(session);
    }
    return closed;
  }

  countByChannel(channel: LocalApiChannelKind): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.channel === channel && !session.closed) count += 1;
    }
    return count;
  }

  size(): number {
    return this.sessions.size;
  }

  all(): LocalApiSession[] {
    return [...this.sessions.values()];
  }
}

export function assertSessionUsable(
  session: LocalApiSession,
  now: number,
  currentRevocationEpoch: number
): void {
  if (session.closed) {
    throw new CoreError("LOCAL_API_SESSION_EXPIRED", "Local API session is closed", {
      sessionId: session.sessionId
    });
  }
  if (session.revocationEpoch !== currentRevocationEpoch) {
    throw new CoreError("LOCAL_API_SESSION_EXPIRED", "Local API session was revoked", {
      sessionId: session.sessionId,
      reason: "revocation-epoch-changed"
    });
  }
  if (now >= session.absoluteExpiresAt || now >= session.idleExpiresAt) {
    throw new CoreError("LOCAL_API_SESSION_EXPIRED", "Local API session expired", {
      sessionId: session.sessionId
    });
  }
}

/** 用于测试与客户端构造：ticket 的公开部分。 */
export interface LocalApiClientTicket {
  ticketId: string;
  secret: Buffer;
  channel: LocalApiChannelKind;
  caller: { kind: LocalApiCallerKind; id: string };
}

export function assertClientTicketNonce(clientNonce: string): void {
  assertLocalApiNonce(clientNonce, "clientNonce");
}