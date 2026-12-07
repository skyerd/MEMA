import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import type { PermissionRequest, PermissionConstraints } from "../../spec/src/types.js";
import { PermissionBroker } from "./permissions.js";
import type { RevocationCoordinator } from "./revocation-coordinator.js";
import type { SessionIdentity } from "./identity.js";

export interface SessionCapabilityOptions {
  coreBootId: string;
  permissions: PermissionBroker;
  revocations: RevocationCoordinator;
  clock?: () => number;
  idFactory?: () => string;
  sessionTtlMs?: number;
}

export interface IssuedSessionToken {
  tokenId: string;
  sessionId: string;
  expiresAt: number;
}

export interface CapabilityAuthorizationRequest {
  action: string;
  resource: string;
  constraints?: PermissionConstraints;
  subjectId?: string;
}

interface SessionRecord {
  id: string;
  identity: SessionIdentity;
  coreBootId: string;
  epoch: number;
  expiresAt: number;
  active: boolean;
}

interface BoundTokenRecord {
  id: string;
  sessionId: string;
  underlyingTokenId: string;
  expiresAt: number;
}

export class SessionCapabilityBroker {
  private readonly coreBootId: string;
  private readonly permissions: PermissionBroker;
  private readonly revocations: RevocationCoordinator;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly sessionTtlMs: number;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tokens = new Map<string, BoundTokenRecord>();

  constructor(options: SessionCapabilityOptions) {
    if (!options.coreBootId) {
      throw new CoreError("INVALID_IDENTITY", "coreBootId is required");
    }
    this.coreBootId = options.coreBootId;
    this.permissions = options.permissions;
    this.revocations = options.revocations;
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? randomUUID;
    this.sessionTtlMs = options.sessionTtlMs ?? 5 * 60 * 1000;
  }

  createSession(identity: SessionIdentity): string {
    for (const [field, value] of Object.entries(identity)) {
      if (typeof value !== "string" || value.length === 0) {
        throw new CoreError("INVALID_IDENTITY", `Missing session identity field: ${field}`, {
          field
        });
      }
    }
    const id = `session-${this.idFactory()}`;
    const now = this.clock();
    this.sessions.set(id, {
      id,
      identity: { ...identity },
      coreBootId: this.coreBootId,
      epoch: this.revocations.getEpoch(),
      expiresAt: now + this.sessionTtlMs,
      active: true
    });
    return id;
  }

  issueToken(sessionId: string, request: PermissionRequest): IssuedSessionToken {
    const session = this.requireActiveSession(sessionId);
    try {
      this.revocations.assertEpoch(session.epoch);
    } catch {
      session.active = false;
      throw new CoreError("CAPABILITY_SESSION_STALE", "Session revocation epoch is stale", {
        sessionId
      });
    }
    const issued = this.permissions.issueToken(session.identity.subjectId, request);
    const tokenId = `bound-${this.idFactory()}`;
    this.tokens.set(tokenId, {
      id: tokenId,
      sessionId,
      underlyingTokenId: issued.tokenId,
      expiresAt: Math.min(issued.expiresAt, session.expiresAt)
    });
    return {
      tokenId,
      sessionId,
      expiresAt: Math.min(issued.expiresAt, session.expiresAt)
    };
  }

  authorize(tokenId: string, request: CapabilityAuthorizationRequest): void {
    const token = this.tokens.get(tokenId);
    if (!token) {
      throw new CoreError("CAPABILITY_TOKEN_UNKNOWN", "Capability token is unknown", { tokenId });
    }
    const session = this.sessions.get(token.sessionId);
    if (!session || !session.active) {
      throw new CoreError("CAPABILITY_SESSION_REVOKED", "Capability session is not active", {
        sessionId: token.sessionId
      });
    }
    if (session.coreBootId !== this.coreBootId) {
      throw new CoreError("CAPABILITY_CORE_BOOT_MISMATCH", "Token belongs to another Core boot");
    }
    if (session.epoch !== this.revocations.getEpoch()) {
      session.active = false;
      throw new CoreError("CAPABILITY_SESSION_STALE", "Capability session epoch is stale", {
        sessionId: session.id
      });
    }
    if (this.clock() >= token.expiresAt || this.clock() >= session.expiresAt) {
      throw new CoreError("CAPABILITY_SESSION_EXPIRED", "Capability session has expired", {
        sessionId: session.id
      });
    }
    if (request.subjectId && request.subjectId !== session.identity.subjectId) {
      throw new CoreError("CAPABILITY_SUBJECT_MISMATCH", "Token subject does not match request", {
        expected: session.identity.subjectId,
        actual: request.subjectId
      });
    }
    this.permissions.authorize(token.underlyingTokenId, {
      subjectId: session.identity.subjectId,
      action: request.action,
      resource: request.resource,
      constraints: request.constraints
    });
  }

  revokeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.active = false;
    for (const [tokenId, token] of this.tokens) {
      if (token.sessionId === sessionId) {
        this.permissions.revokeToken(token.underlyingTokenId);
        this.tokens.delete(tokenId);
      }
    }
  }

  invalidateIdentity(filter: Partial<Pick<SessionIdentity, "installationId" | "pluginInstanceId" | "generation" | "workerId">>): number {
    // 空过滤器等价于 every() 恒真，会撤销全部会话；显式拒绝比默认全匹配安全。
    const active = Object.entries(filter).filter(([, value]) => value !== undefined);
    if (active.length === 0) {
      throw new CoreError(
        "INVALID_ARGUMENT",
        "invalidateIdentity requires at least one filter field"
      );
    }
    let count = 0;
    for (const session of this.sessions.values()) {
      if (
        Object.entries(filter).every(
          ([key, value]) =>
            value === undefined ||
            session.identity[key as keyof SessionIdentity] === value
        )
      ) {
        this.revokeSession(session.id);
        count += 1;
      }
    }
    return count;
  }

  sessionCount(): number {
    return [...this.sessions.values()].filter((session) => session.active).length;
  }

  private requireActiveSession(sessionId: string): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new CoreError("CAPABILITY_SESSION_UNKNOWN", "Session is unknown", { sessionId });
    }
    if (session.epoch !== this.revocations.getEpoch()) {
      session.active = false;
      throw new CoreError("CAPABILITY_SESSION_STALE", "Session revocation epoch is stale", {
        sessionId
      });
    }
    if (!session.active) {
      throw new CoreError("CAPABILITY_SESSION_REVOKED", "Session is revoked", { sessionId });
    }
    if (session.coreBootId !== this.coreBootId) {
      throw new CoreError("CAPABILITY_CORE_BOOT_MISMATCH", "Session belongs to another Core boot");
    }
    if (this.clock() >= session.expiresAt) {
      session.active = false;
      throw new CoreError("CAPABILITY_SESSION_EXPIRED", "Session has expired", { sessionId });
    }
    return session;
  }
}
