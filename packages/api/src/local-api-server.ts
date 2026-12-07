/**
 * 文件名: local-api-server.ts
 * 描述: 每通道独立 Unix socket listener、peer/ticket 认证、会话、配额、去重与审计。
 */

import { createServer, type Server, type Socket } from "node:net";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { CoreError, toCoreError } from "../../common/src/errors.js";
import {
  assertLocalApiRequestId,
  assertLocalApiNonce,
  createNonce,
  decodeLocalApiFrame,
  encodeLocalApiFrame,
  localApiError,
  LocalApiFrameDecoder,
  LocalApiRequestLedger,
  localApiParamsDigest,
  localApiRequestDigest,
  LOCAL_API_PROTOCOL,
  LOCAL_API_VERSION,
  type LocalApiResponseMessage,
  type LocalApiWireError
} from "./local-api-protocol.js";
import {
  assertPeerCredential,
  assertSessionUsable,
  createUnavailablePeerAuthenticator,
  LocalApiSessionRegistry,
  LocalApiTicketIssuer,
  peerMatchesAcl,
  UnavailablePeerAuthenticator,
  type CreateSessionInput,
  type LocalApiAcl,
  type LocalApiSession,
  type PeerAuthenticator,
  type PeerCredential
} from "./local-api-auth.js";
import {
  assertMethodAllowed,
  channelEndpointPath,
  channelPolicy,
  isBestEffortControl,
  isControlMethod,
  isPrivilegedWrite,
  type LocalApiAuthenticatedCaller,
  type LocalApiChannelKind,
  type LocalApiChannelPolicy,
  type LocalApiQuota
} from "./local-api-channels.js";
import type { LocalApiAuditLog, LocalApiAuditPeer } from "./local-api-audit.js";

export interface LocalApiHandlerContext {
  channel: LocalApiChannelKind;
  caller: LocalApiAuthenticatedCaller;
  session: LocalApiSession;
  requestId: string;
  connectionId: string;
  peer: PeerCredential;
}

export type LocalApiHandler = (
  params: Record<string, unknown>,
  context: LocalApiHandlerContext
) => Promise<unknown>;

export interface LocalApiListenerConfig {
  channel: LocalApiChannelKind;
  handlers: Record<string, LocalApiHandler>;
  providerInstanceId?: string;
  acl?: LocalApiAcl;
  /** Provider listener 额外要求 ticket caller id 精确匹配。 */
  expectedCallerId?: string;
  quota?: Partial<LocalApiQuota>;
}

export interface LocalApiServerOptions {
  installationId: string;
  coreBootId: string;
  runtimeRoot: string;
  listeners: LocalApiListenerConfig[];
  audit: LocalApiAuditLog;
  peerAuthenticator?: PeerAuthenticator;
  ticketIssuer?: LocalApiTicketIssuer;
  now?: () => number;
  revocationEpoch?: () => number;
  handshakeTimeoutMs?: number;
  sessionIdleTimeoutMs?: number;
  sessionAbsoluteTimeoutMs?: number;
  platform?: NodeJS.Platform;
}

export interface LocalApiServerStats {
  sessions: number;
  connections: number;
  ledgerEntries: number;
  byChannel: Record<LocalApiChannelKind, number>;
  socketPaths: string[];
}

interface RateWindow {
  second: number;
  count: number;
  controlSecond: number;
  controlCount: number;
}

interface ListenerRuntime {
  config: LocalApiListenerConfig;
  policy: LocalApiChannelPolicy;
  quota: LocalApiQuota;
  path: string;
  allowedMethods: string[];
  expectedCallerId?: string;
  server: Server;
  connections: Map<string, ConnectionState>;
  rates: Map<string, RateWindow>;
}

interface ConnectionState {
  connectionId: string;
  listener: ListenerRuntime;
  socket: Socket;
  decoder: LocalApiFrameDecoder;
  peer?: PeerCredential;
  session?: LocalApiSession;
  serverNonce: string;
  handshakeTimer?: NodeJS.Timeout;
  pending: number;
  closed: boolean;
  opening: boolean;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_ABSOLUTE_TIMEOUT_MS = 60 * 60_000;
const MAX_WRITE_BUFFER_FLOOR = 4 * 1024;

function socketPermissionError(message: string, details: Record<string, unknown>): CoreError {
  return new CoreError("LOCAL_API_PERMISSIONS_INVALID", message, details);
}

export class LocalApiServer {
  private readonly options: LocalApiServerOptions;
  private readonly now: () => number;
  private readonly revocationEpoch: () => number;
  private readonly peerAuthenticator?: PeerAuthenticator;
  private readonly ticketIssuer: LocalApiTicketIssuer;
  private readonly audit: LocalApiAuditLog;
  private readonly sessions = new LocalApiSessionRegistry();
  private readonly ledger = new LocalApiRequestLedger();
  private readonly listeners: ListenerRuntime[] = [];
  private started = false;

  constructor(options: LocalApiServerOptions) {
    if (!options.installationId) {
      throw new CoreError("INVALID_ARGUMENT", "Local API server requires installationId");
    }
    if (!options.coreBootId) {
      throw new CoreError("INVALID_ARGUMENT", "Local API server requires coreBootId");
    }
    if (options.listeners.length === 0) {
      throw new CoreError("INVALID_ARGUMENT", "Local API server requires at least one listener");
    }
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.revocationEpoch = options.revocationEpoch ?? (() => 0);
    this.peerAuthenticator = options.peerAuthenticator;
    this.audit = options.audit;
    this.ticketIssuer =
      options.ticketIssuer ??
      new LocalApiTicketIssuer({
        installationId: options.installationId,
        coreBootId: options.coreBootId,
        now: this.now
      });
  }

  getTicketIssuer(): LocalApiTicketIssuer {
    return this.ticketIssuer;
  }

  endpointPath(channel: LocalApiChannelKind, providerInstanceId?: string): string {
    return channelEndpointPath(
      this.options.runtimeRoot,
      this.options.installationId,
      channel,
      providerInstanceId
    );
  }

  async start(): Promise<void> {
    if (this.started) throw new CoreError("INVALID_ARGUMENT", "Local API server already started");
    const platform = this.options.platform ?? process.platform;
    if (platform === "win32") {
      throw new CoreError(
        "LOCAL_API_PEER_AUTH_UNAVAILABLE",
        "Windows named pipe DACL transport is not implemented; refusing to degrade",
        { platform, reason: "named-pipe-dacl-unavailable" }
      );
    }
    if (!this.peerAuthenticator || this.peerAuthenticator instanceof UnavailablePeerAuthenticator) {
      throw new CoreError(
        "LOCAL_API_PEER_AUTH_UNAVAILABLE",
        "No trusted peer authenticator is configured; refusing to start local API",
        { reason: "peer-authenticator-unavailable" }
      );
    }

    await this.prepareInstallationRoot();

    try {
      for (const config of this.options.listeners) {
        const runtime = await this.createListener(config);
        this.listeners.push(runtime);
      }
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
    this.started = true;
  }

  async close(): Promise<void> {
    for (const listener of this.listeners) {
      for (const connection of [...listener.connections.values()]) {
        connection.closed = true;
        connection.socket.destroy();
      }
      listener.connections.clear();
      listener.rates.clear();
      await new Promise<void>((resolveClose) => {
        listener.server.close(() => resolveClose());
      }).catch(() => undefined);
      await safeUnlinkSocket(listener.path).catch(() => undefined);
    }
    for (const session of this.sessions.all()) this.sessions.close(session.sessionId);
    this.listeners.length = 0;
    this.started = false;
  }

  stats(): LocalApiServerStats {
    const byChannel: Record<LocalApiChannelKind, number> = {
      "host-admin": 0,
      shell: 0,
      "ai-dev": 0,
      provider: 0
    };
    for (const session of this.sessions.all()) {
      byChannel[session.channel] += 1;
    }
    return {
      sessions: this.sessions.size(),
      connections: this.listeners.reduce(
        (total, listener) => total + listener.connections.size,
        0
      ),
      ledgerEntries: this.ledger.size(),
      byChannel,
      socketPaths: this.listeners.map((listener) => listener.path)
    };
  }

  private async prepareInstallationRoot(): Promise<void> {
    const installationRoot = join(
      resolve(this.options.runtimeRoot),
      this.options.installationId
    );
    await mkdir(installationRoot, { recursive: true, mode: 0o700 });
    const stat = await lstat(installationRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw socketPermissionError("Local API runtime root must be a real directory", {
        path: installationRoot
      });
    }
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (currentUid !== undefined && stat.uid !== currentUid) {
      throw socketPermissionError("Local API runtime root owner mismatch", {
        path: installationRoot,
        expectedUid: currentUid,
        actualUid: stat.uid
      });
    }
    await chmod(installationRoot, 0o700);
    const verified = await lstat(installationRoot);
    if ((verified.mode & 0o077) !== 0) {
      throw socketPermissionError("Local API runtime root must be 0700", {
        path: installationRoot,
        mode: (verified.mode & 0o777).toString(8)
      });
    }
  }

  private async createListener(config: LocalApiListenerConfig): Promise<ListenerRuntime> {
    const policy = channelPolicy(config.channel);
    const quota: LocalApiQuota = { ...policy.quota, ...(config.quota ?? {}) };
    const allowedMethods = policy.methods
      .filter((method) => Object.prototype.hasOwnProperty.call(config.handlers, method))
      .sort();
    const endpoint = this.endpointPath(config.channel, config.providerInstanceId);
    const expectedCallerId =
      config.expectedCallerId ??
      (config.channel === "provider" && config.providerInstanceId
        ? `provider:${config.providerInstanceId}`
        : undefined);

    await this.prepareSocketPath(endpoint);

    const server = createServer();
    const runtime: ListenerRuntime = {
      config,
      policy,
      quota,
      path: endpoint,
      allowedMethods,
      ...(expectedCallerId ? { expectedCallerId } : {}),
      server,
      connections: new Map(),
      rates: new Map()
    };

    server.on("connection", (socket: Socket) => {
      void this.handleConnection(runtime, socket);
    });
    server.on("error", () => {
      // listener 级错误由 start/close 处理；单连接错误不拖垮其他通道。
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(endpoint);
    });

    try {
      await chmod(endpoint, 0o600);
      const stat = await lstat(endpoint);
      const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (stat.isSymbolicLink() || !stat.isSocket()) {
        throw socketPermissionError("Local API endpoint is not a socket", { path: endpoint });
      }
      if ((stat.mode & 0o777) !== 0o600) {
        throw socketPermissionError("Local API socket must be 0600", {
          path: endpoint,
          mode: (stat.mode & 0o777).toString(8)
        });
      }
      if (currentUid !== undefined && stat.uid !== currentUid) {
        throw socketPermissionError("Local API socket owner mismatch", {
          path: endpoint,
          expectedUid: currentUid,
          actualUid: stat.uid
        });
      }
    } catch (error) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose())).catch(
        () => undefined
      );
      await safeUnlinkSocket(endpoint).catch(() => undefined);
      throw error;
    }

    return runtime;
  }

  /**
   * 创建前 lstat：拒绝 symlink 和非 socket；只清理 owner 匹配的真实 socket。
   */
  private async prepareSocketPath(endpoint: string): Promise<void> {
    await mkdir(dirname(endpoint), { recursive: true, mode: 0o700 });
    let stat;
    try {
      stat = await lstat(endpoint);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw socketPermissionError("Refusing to replace symlinked local API endpoint", {
        path: endpoint
      });
    }
    if (!stat.isSocket()) {
      throw socketPermissionError("Refusing to replace non-socket local API endpoint", {
        path: endpoint
      });
    }
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (currentUid !== undefined && stat.uid !== currentUid) {
      throw socketPermissionError("Refusing to remove foreign local API socket", {
        path: endpoint,
        expectedUid: currentUid,
        actualUid: stat.uid
      });
    }
    await unlink(endpoint);
  }

  private async handleConnection(runtime: ListenerRuntime, socket: Socket): Promise<void> {
    const connectionId = randomUUID();
    const state: ConnectionState = {
      connectionId,
      listener: runtime,
      socket,
      decoder: new LocalApiFrameDecoder(runtime.quota.maxFrameBytes),
      serverNonce: createNonce(),
      pending: 0,
      closed: false,
      opening: false
    };
    runtime.connections.set(connectionId, state);
    socket.on("close", () => this.cleanupConnection(state));
    socket.on("error", () => this.cleanupConnection(state));

    let peer: PeerCredential;
    try {
      peer = await this.peerAuthenticator!.authenticate(socket);
      assertPeerCredential(peer);
    } catch (error) {
      const code = error instanceof CoreError ? error.code : "LOCAL_API_PEER_AUTH_UNAVAILABLE";
      this.sendErrorAndClose(
        state,
        localApiError(code, "Peer authentication failed", {
          reason: error instanceof CoreError ? error.details : undefined
        })
      );
      return;
    }
    if (!peerMatchesAcl(peer, runtime.config.acl ?? {})) {
      this.sendErrorAndClose(
        state,
        localApiError("LOCAL_API_AUTH_FAILED", "Peer credential is not allowed on this channel", {
          channel: runtime.config.channel,
          ...(typeof peer.uid === "number" ? { uid: peer.uid } : {}),
          ...(typeof peer.gid === "number" ? { gid: peer.gid } : {})
        })
      );
      return;
    }
    state.peer = peer;

    if (state.closed) return;

    this.sendFrame(state, {
      type: "server-hello",
      protocol: LOCAL_API_PROTOCOL,
      version: LOCAL_API_VERSION,
      connectionId,
      serverNonce: state.serverNonce,
      coreBootId: this.options.coreBootId
    });

    state.handshakeTimer = setTimeout(() => {
      if (state.session) return;
      this.sendErrorAndClose(
        state,
        localApiError("LOCAL_API_AUTH_FAILED", "Local API handshake timed out")
      );
    }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    state.handshakeTimer.unref?.();

    socket.on("data", (chunk: Buffer) => {
      if (state.closed) return;
      let frames: string[];
      try {
        frames = state.decoder.push(chunk);
      } catch (error) {
        const coreError = toCoreError(error);
        this.sendErrorAndClose(
          state,
          localApiError(coreError.code, coreError.message, coreError.details)
        );
        return;
      }
      for (const frame of frames) {
        if (state.closed) break;
        void this.handleFrame(state, frame);
      }
    });
  }

  private async handleFrame(state: ConnectionState, frame: string): Promise<void> {
    let message: Record<string, unknown>;
    try {
      message = decodeLocalApiFrame(frame);
    } catch (error) {
      const coreError = toCoreError(error);
      this.sendErrorAndClose(
        state,
        localApiError(coreError.code, coreError.message, coreError.details)
      );
      return;
    }

    try {
      if (message.type === "session.open") {
        await this.handleSessionOpen(state, message);
        return;
      }
      if (message.type === "request") {
        await this.handleRequest(state, message);
        return;
      }
      if (message.type === "session.close") {
        this.auditSafe(state, {
          method: "session.close",
          paramsDigest: localApiParamsDigest({}),
          phase: "session.close",
          allowed: true
        });
        state.closed = true;
        state.socket.end();
        this.cleanupConnection(state);
        return;
      }
      throw new CoreError(
        "LOCAL_API_PROTOCOL_INVALID",
        `Unknown local API message type: ${String(message.type)}`
      );
    } catch (error) {
      const coreError = toCoreError(error);
      if (
        coreError.code === "LOCAL_API_PROTOCOL_INVALID" ||
        coreError.code === "LOCAL_API_FRAME_TOO_LARGE"
      ) {
        this.sendErrorAndClose(state, {
          code: coreError.code,
          message: coreError.message,
          details: coreError.details
        });
        return;
      }
      if (message.type === "request" && typeof message.requestId === "string") {
        this.sendFrame(state, {
          type: "response",
          requestId: message.requestId,
          ok: false,
          error: {
            code: coreError.code,
            message: coreError.message,
            details: coreError.details
          }
        });
        return;
      }
      this.sendErrorAndClose(state, {
        code: coreError.code,
        message: coreError.message,
        details: coreError.details
      });
    }
  }

  private async handleSessionOpen(
    state: ConnectionState,
    message: Record<string, unknown>
  ): Promise<void> {
    if (state.session || state.opening) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API session was opened twice");
    }
    if (message.protocol !== LOCAL_API_PROTOCOL || message.version !== LOCAL_API_VERSION) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API protocol or version mismatch", {
        expectedProtocol: LOCAL_API_PROTOCOL,
        expectedVersion: LOCAL_API_VERSION
      });
    }
    if (typeof message.ticketId !== "string" || message.ticketId.length === 0) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API ticketId is required");
    }
    assertLocalApiNonce(message.clientNonce, "clientNonce");
    if (typeof message.proof !== "string" || message.proof.length === 0) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API ticket proof is required");
    }
    state.opening = true;
    const runtime = state.listener;
    try {
      const ticket = this.ticketIssuer.consume({
        ticketId: message.ticketId,
        channel: runtime.config.channel,
        coreBootId: this.options.coreBootId,
        ...(runtime.config.providerInstanceId
          ? { providerInstanceId: runtime.config.providerInstanceId }
          : {}),
        ...(runtime.expectedCallerId ? { expectedCallerId: runtime.expectedCallerId } : {}),
        proofContext: {
          connectionId: state.connectionId,
          serverNonce: state.serverNonce,
          clientNonce: message.clientNonce,
          ticketId: message.ticketId
        },
        proof: message.proof
      });
      if (ticket.binding.caller.kind !== runtime.policy.callerKind) {
        throw new CoreError(
          "LOCAL_API_AUTH_FAILED",
          "Ticket caller kind is not allowed on this channel",
          { reason: "caller-kind-mismatch" }
        );
      }
      const existingSessions = this.sessions.countByChannel(runtime.config.channel);
      if (existingSessions >= runtime.quota.maxSessions) {
        throw new CoreError(
          "LOCAL_API_QUOTA_EXCEEDED",
          "Local API session limit reached for this channel",
          { channel: runtime.config.channel, maxSessions: runtime.quota.maxSessions }
        );
      }
      const now = this.now();
      const input: CreateSessionInput = {
        connectionId: state.connectionId,
        channel: runtime.config.channel,
        caller: ticket.binding.caller,
        now,
        revocationEpoch: this.revocationEpoch(),
        idleTimeoutMs: this.options.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        absoluteTimeoutMs:
          this.options.sessionAbsoluteTimeoutMs ?? DEFAULT_ABSOLUTE_TIMEOUT_MS,
        ...(runtime.config.providerInstanceId
          ? { providerInstanceId: runtime.config.providerInstanceId }
          : {})
      };
      const session = this.sessions.create(input);
      state.session = session;
      if (state.handshakeTimer) {
        clearTimeout(state.handshakeTimer);
        state.handshakeTimer = undefined;
      }
      this.sendFrame(state, {
        type: "session.opened",
        protocol: LOCAL_API_PROTOCOL,
        version: LOCAL_API_VERSION,
        sessionId: session.sessionId,
        connectionId: state.connectionId,
        channel: session.channel,
        caller: session.caller,
        allowedMethods: runtime.allowedMethods,
        quota: {
          maxSessions: runtime.quota.maxSessions,
          requestsPerSecond: runtime.quota.requestsPerSecond,
          maxPending: runtime.quota.maxPending,
          maxFrameBytes: runtime.quota.maxFrameBytes,
          requestTimeoutMs: runtime.quota.requestTimeoutMs
        },
        serverNonce: state.serverNonce,
        expiresAt: session.absoluteExpiresAt
      });
      void this.recordAudit(state, {
        requestId: undefined,
        sessionId: session.sessionId,
        method: "session.open",
        paramsDigest: localApiParamsDigest({ channel: session.channel }),
        phase: "session.open",
        allowed: true,
        revocationEpoch: session.revocationEpoch
      }).catch(() => undefined);
    } finally {
      state.opening = false;
    }
  }

  private async handleRequest(
    state: ConnectionState,
    message: Record<string, unknown>
  ): Promise<void> {
    const session = state.session;
    if (!session) {
      throw new CoreError(
        "LOCAL_API_SESSION_UNKNOWN",
        "Local API request received before session handshake"
      );
    }
    const requestIdValue = message.requestId;
    if (typeof requestIdValue !== "string") {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API requestId is required");
    }
    assertLocalApiRequestId(requestIdValue);
    const requestId = requestIdValue;
    if (typeof message.method !== "string" || message.method.length === 0) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API method is required");
    }
    const method = message.method;
    const paramsValue = message.params;
    if (
      paramsValue !== undefined &&
      (!paramsValue || typeof paramsValue !== "object" || Array.isArray(paramsValue))
    ) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API params must be an object");
    }
    const params = (paramsValue ?? {}) as Record<string, unknown>;
    const runtime = state.listener;
    const rawDeadline = message.deadlineAt;
    if (
      rawDeadline !== undefined &&
      (typeof rawDeadline !== "number" || !Number.isFinite(rawDeadline))
    ) {
      throw new CoreError("LOCAL_API_PROTOCOL_INVALID", "Local API deadlineAt must be a number");
    }
    const now = this.now();
    const deadlineAt =
      typeof rawDeadline === "number" ? rawDeadline : now + runtime.quota.requestTimeoutMs;

    try {
      assertSessionUsable(session, this.now(), this.revocationEpoch());
    } catch (error) {
      const coreError = toCoreError(error);
      this.sendFrame(state, {
        type: "response",
        requestId,
        ok: false,
        error: {
          code: coreError.code,
          message: coreError.message,
          details: coreError.details
        }
      });
      return;
    }

    try {
      assertMethodAllowed(session.channel, method);
      if (!runtime.allowedMethods.includes(method)) {
        throw new CoreError(
          "LOCAL_API_METHOD_NOT_ALLOWED",
          `Method has no handler on local API channel: ${method}`,
          { channel: session.channel, method, allowed: runtime.allowedMethods }
        );
      }
    } catch (error) {
      const coreError = toCoreError(error);
      void this.recordAudit(state, {
        requestId,
        sessionId: session.sessionId,
        method,
        paramsDigest: localApiParamsDigest(params),
        phase: "begin",
        allowed: false,
        code: coreError.code,
        revocationEpoch: session.revocationEpoch
      }).catch(() => undefined);
      this.sendFrame(state, {
        type: "response",
        requestId,
        ok: false,
        error: {
          code: coreError.code,
          message: coreError.message,
          details: coreError.details
        }
      });
      return;
    }

    if (!this.allowRate(runtime, session.sessionId, method)) {
      this.sendFrame(state, {
        type: "response",
        requestId,
        ok: false,
        error: localApiError("LOCAL_API_QUOTA_EXCEEDED", "Local API request rate exceeded", {
          channel: session.channel,
          requestsPerSecond: runtime.quota.requestsPerSecond
        })
      });
      return;
    }
    if (state.pending >= runtime.quota.maxPending) {
      this.sendFrame(state, {
        type: "response",
        requestId,
        ok: false,
        error: localApiError("LOCAL_API_QUOTA_EXCEEDED", "Too many pending local API requests", {
          maxPending: runtime.quota.maxPending
        })
      });
      return;
    }

    const digest = localApiRequestDigest(session.channel, session.caller.id, method, params);
    let begun: ReturnType<LocalApiRequestLedger["begin"]>;
    try {
      begun = this.ledger.begin(session.sessionId, requestId, digest);
    } catch (error) {
      const coreError = toCoreError(error);
      this.sendFrame(state, {
        type: "response",
        requestId,
        ok: false,
        error: {
          code: coreError.code,
          message: coreError.message,
          details: coreError.details
        }
      });
      return;
    }
    if (begun.kind === "done") {
      this.sendFrame(state, begun.response);
      return;
    }
    if (begun.kind === "in-flight") {
      const shared = await begun.result;
      this.sendFrame(state, { ...shared, requestId });
      return;
    }

    state.pending += 1;
    try {
      const response = await this.dispatchRequest(
        state,
        session,
        requestId,
        method,
        params,
        digest,
        deadlineAt
      );
      this.ledger.complete(session.sessionId, requestId, response);
      this.sessions.touch(
        session,
        this.now(),
        this.options.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
      );
      this.sendFrame(state, response);
    } finally {
      state.pending = Math.max(0, state.pending - 1);
    }
  }

  private async dispatchRequest(
    state: ConnectionState,
    session: LocalApiSession,
    requestId: string,
    method: string,
    params: Record<string, unknown>,
    digest: string,
    deadlineAt: number
  ): Promise<LocalApiResponseMessage> {
    const runtime = state.listener;
    const now = this.now();
    if (now > deadlineAt) {
      return {
        type: "response",
        requestId,
        ok: false,
        error: localApiError("LOCAL_API_DEADLINE_EXCEEDED", "Local API request deadline passed"),
        outcome: "known"
      };
    }

    const privileged = isPrivilegedWrite(method);
    const bestEffort = isBestEffortControl(method);
    let auditFailed = false;
    try {
      await this.recordAudit(state, {
        requestId,
        sessionId: session.sessionId,
        method,
        paramsDigest: digest,
        phase: "begin",
        allowed: true,
        revocationEpoch: session.revocationEpoch
      });
    } catch {
      auditFailed = true;
      if (privileged && !bestEffort) {
        return {
          type: "response",
          requestId,
          ok: false,
          error: localApiError(
            "AUDIT_UNAVAILABLE",
            "Privileged local API write requires a durable audit record",
            { method }
          ),
          outcome: "known"
        };
      }
    }

    const caller: LocalApiAuthenticatedCaller = {
      kind: session.caller.kind,
      id: session.caller.id,
      channel: session.channel,
      sessionId: session.sessionId,
      authenticated: true
    };
    const handler = runtime.config.handlers[method];
    if (!handler) {
      // allowedMethods 已按 handlers 过滤，这里兜住运行期 handler 被清空的情况。
      throw new CoreError(
        "LOCAL_API_METHOD_NOT_ALLOWED",
        `Method has no handler on local API channel: ${method}`,
        { channel: session.channel, method }
      );
    }
    const result = await this.runWithDeadline(
      () =>
        handler(params, {
          channel: session.channel,
          caller,
          session,
          requestId,
          connectionId: state.connectionId,
          peer: state.peer!
        }),
      deadlineAt
    );

    let response: LocalApiResponseMessage;
    let auditOutcome: "known" | "unknown" = "known";
    if (result.kind === "timeout") {
      auditOutcome = "unknown";
      response = {
        type: "response",
        requestId,
        ok: false,
        error: localApiError("LOCAL_API_DEADLINE_EXCEEDED", "Local API request timed out", {
          method
        }),
        outcome: "unknown"
      };
    } else if (result.kind === "error") {
      const coreError = toCoreError(result.error);
      response = {
        type: "response",
        requestId,
        ok: false,
        error: {
          code: coreError.code,
          message: coreError.message,
          details: coreError.details
        },
        outcome: "known"
      };
    } else {
      response = { type: "response", requestId, ok: true, result: result.value };
    }

    try {
      await this.recordAudit(state, {
        requestId,
        sessionId: session.sessionId,
        method,
        paramsDigest: digest,
        phase: "end",
        allowed: true,
        ...(response.error ? { code: response.error.code } : {}),
        outcome: auditOutcome,
        revocationEpoch: session.revocationEpoch
      });
    } catch {
      auditFailed = true;
    }
    if (auditFailed && privileged && !bestEffort) {
      return {
        type: "response",
        requestId,
        ok: false,
        error: localApiError(
          "AUDIT_UNAVAILABLE",
          "Privileged local API write could not be recorded in audit",
          { method }
        ),
        outcome: result.kind === "timeout" ? "unknown" : "known"
      };
    }
    return response;
  }

  private async runWithDeadline(
    run: () => Promise<unknown>,
    deadlineAt: number
  ): Promise<
    | { kind: "result"; value: unknown }
    | { kind: "error"; error: unknown }
    | { kind: "timeout" }
  > {
    const remaining = Math.max(0, deadlineAt - this.now());
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ kind: "timeout" }>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout({ kind: "timeout" }), remaining);
      timer.unref?.();
    });
    const work = Promise.resolve()
      .then(run)
      .then(
        (value) => ({ kind: "result" as const, value }),
        (error) => ({ kind: "error" as const, error })
      );
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private allowRate(
    runtime: ListenerRuntime,
    sessionId: string,
    method: string
  ): boolean {
    const second = Math.floor(this.now() / 1000);
    let window = runtime.rates.get(sessionId);
    if (!window) {
      window = { second, count: 0, controlSecond: second, controlCount: 0 };
      runtime.rates.set(sessionId, window);
    }
    if (isControlMethod(method)) {
      if (window.controlSecond !== second) {
        window.controlSecond = second;
        window.controlCount = 0;
      }
      const controlLimit = Math.max(5, Math.floor(runtime.quota.requestsPerSecond / 2));
      if (window.controlCount >= controlLimit) return false;
      window.controlCount += 1;
      return true;
    }
    if (window.second !== second) {
      window.second = second;
      window.count = 0;
    }
    if (window.count >= runtime.quota.requestsPerSecond) return false;
    window.count += 1;
    return true;
  }

  private async recordAudit(
    state: ConnectionState,
    input: {
      requestId?: string;
      sessionId?: string;
      method: string;
      paramsDigest: string;
      phase: "session.open" | "begin" | "end" | "session.close" | "disconnect";
      allowed: boolean;
      code?: string;
      outcome?: "known" | "unknown";
      revocationEpoch?: number;
    }
  ): Promise<void> {
    const session = state.session;
    const peer: LocalApiAuditPeer | undefined = state.peer
      ? {
          ...(typeof state.peer.pid === "number" ? { pid: state.peer.pid } : {}),
          ...(typeof state.peer.uid === "number" ? { uid: state.peer.uid } : {}),
          ...(typeof state.peer.gid === "number" ? { gid: state.peer.gid } : {}),
          platform: state.peer.platform
        }
      : undefined;
    await this.audit.append({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      connectionId: state.connectionId,
      ...(input.sessionId ?? session?.sessionId
        ? { sessionId: input.sessionId ?? session!.sessionId }
        : {}),
      channel: state.listener.config.channel,
      caller: session?.caller ?? { kind: state.listener.policy.callerKind, id: "unbound" },
      ...(peer ? { peer } : {}),
      method: input.method,
      paramsDigest: input.paramsDigest,
      phase: input.phase,
      allowed: input.allowed,
      ...(input.code ? { code: input.code } : {}),
      ...(input.outcome ? { outcome: input.outcome } : {}),
      ...(typeof input.revocationEpoch === "number"
        ? { revocationEpoch: input.revocationEpoch }
        : {})
    });
  }

  private auditSafe(
    state: ConnectionState,
    input: {
      requestId?: string;
      sessionId?: string;
      method: string;
      paramsDigest: string;
      phase: "session.open" | "begin" | "end" | "session.close" | "disconnect";
      allowed: boolean;
      code?: string;
      outcome?: "known" | "unknown";
      revocationEpoch?: number;
    }
  ): void {
    void this.recordAudit(state, input).catch(() => undefined);
  }

  private sendFrame(state: ConnectionState, value: unknown): void {
    if (state.closed) return;
    const payload = encodeLocalApiFrame(value);
    const limit = Math.max(state.listener.quota.maxWriteBufferBytes, MAX_WRITE_BUFFER_FLOOR);
    if (payload.length > limit) {
      state.closed = true;
      state.socket.destroy();
      this.cleanupConnection(state);
      return;
    }
    if (state.socket.writableLength + payload.length > limit) {
      state.closed = true;
      state.socket.destroy();
      this.cleanupConnection(state);
      return;
    }
    try {
      state.socket.write(payload);
    } catch {
      state.closed = true;
      state.socket.destroy();
      this.cleanupConnection(state);
    }
  }

  private sendErrorAndClose(state: ConnectionState, error: LocalApiWireError): void {
    if (state.closed) return;
    this.sendFrame(state, { type: "error", error });
    state.closed = true;
    state.socket.end();
    setTimeout(() => state.socket.destroy(), 50).unref?.();
    this.cleanupConnection(state);
  }

  private cleanupConnection(state: ConnectionState): void {
    if (state.handshakeTimer) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = undefined;
    }
    const listener = state.listener;
    if (!listener.connections.has(state.connectionId)) return;
    listener.connections.delete(state.connectionId);
    listener.rates.delete(state.session?.sessionId ?? "");
    if (state.session) {
      const session = state.session;
      this.sessions.close(session.sessionId);
      this.ledger.clearSession(session.sessionId);
      this.auditSafe(state, {
        sessionId: session.sessionId,
        method: "session.disconnect",
        paramsDigest: localApiParamsDigest({}),
        phase: "disconnect",
        allowed: true,
        revocationEpoch: session.revocationEpoch
      });
      state.session = undefined;
    }
  }
}

async function safeUnlinkSocket(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isSocket()) return;
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (currentUid !== undefined && stat.uid !== currentUid) return;
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export function createUnavailableLocalApiPeerAuthenticator(): PeerAuthenticator {
  return createUnavailablePeerAuthenticator();
}