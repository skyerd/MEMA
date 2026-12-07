/**
 * 文件名: local-api-channels.ts
 * 描述: 本地物理 API 通道划分、静态方法白名单、配额、端点路径和 ShellGateway。
 */

import { resolve, join, isAbsolute } from "node:path";
import { CoreError } from "../../common/src/errors.js";

export type LocalApiChannelKind = "host-admin" | "shell" | "ai-dev" | "provider";

export type LocalApiCallerKind =
  | "host-admin"
  | "shell"
  | "plugin"
  | "ai-dev"
  | "provider";

export interface LocalApiAuthenticatedCaller {
  kind: LocalApiCallerKind;
  id: string;
  channel: LocalApiChannelKind;
  sessionId: string;
  authenticated: true;
}

export interface LocalApiQuota {
  maxSessions: number;
  requestsPerSecond: number;
  maxPending: number;
  maxFrameBytes: number;
  requestTimeoutMs: number;
  maxWriteBufferBytes: number;
}

export interface LocalApiChannelPolicy {
  kind: LocalApiChannelKind;
  callerKind: LocalApiCallerKind;
  methods: readonly string[];
  forbiddenPrefixes: readonly string[];
  quota: LocalApiQuota;
}

const KIB = 1024;

export const HOST_ADMIN_METHODS = [
  "profile.apply",
  "profile.install",
  "profile.rollback",
  "permission.grant",
  "permission.revoke",
  "runtime.revoke",
  "audit.read",
  "host.describe"
] as const;

export const SHELL_METHODS = ["describe", "list", "invoke", "read", "events.subscribe"] as const;

export const AI_DEV_METHODS = ["validate", "resolve", "inspect", "test"] as const;

export const PROVIDER_METHODS = [
  "device.list",
  "device.get",
  "device.command",
  "delegation.request",
  "delegation.status"
] as const;

/** Shell 明令禁止的方法前缀，即使误注册到 handler 也不能调用。 */
export const SHELL_FORBIDDEN_PREFIXES = [
  "install",
  "grant",
  "revoke",
  "sign",
  "publish",
  "permission.",
  "runtime.",
  "profile.",
  "truststore.",
  "root.",
  "secret.",
  "audit."
] as const;

/** AI Dev 禁止触碰生产 Root、TrustStore、密钥、签名和发布。 */
export const AI_DEV_FORBIDDEN_PREFIXES = [
  "root.",
  "truststore.",
  "trust.",
  "sign.",
  "publish.",
  "secret.",
  "key.",
  "permission.",
  "install.",
  "profile.",
  "runtime.",
  "device.",
  "audit."
] as const;

/** Provider 只能处理自身通道的设备/委托方法。 */
export const PROVIDER_FORBIDDEN_PREFIXES = [
  "install.",
  "grant.",
  "revoke.",
  "sign.",
  "publish.",
  "profile.",
  "audit.",
  "root.",
  "truststore.",
  "permission."
] as const;

const ADMIN_QUOTA: LocalApiQuota = {
  maxSessions: 2,
  requestsPerSecond: 20,
  maxPending: 8,
  maxFrameBytes: 256 * KIB,
  requestTimeoutMs: 30_000,
  maxWriteBufferBytes: 512 * KIB
};

const SHELL_QUOTA: LocalApiQuota = {
  maxSessions: 4,
  requestsPerSecond: 60,
  maxPending: 16,
  maxFrameBytes: 256 * KIB,
  requestTimeoutMs: 30_000,
  maxWriteBufferBytes: 512 * KIB
};

const AI_DEV_QUOTA: LocalApiQuota = {
  maxSessions: 2,
  requestsPerSecond: 10,
  maxPending: 4,
  maxFrameBytes: 1024 * KIB,
  requestTimeoutMs: 60_000,
  maxWriteBufferBytes: 2 * 1024 * KIB
};

const PROVIDER_QUOTA: LocalApiQuota = {
  maxSessions: 2,
  requestsPerSecond: 60,
  maxPending: 16,
  maxFrameBytes: 256 * KIB,
  requestTimeoutMs: 30_000,
  maxWriteBufferBytes: 512 * KIB
};

export const CHANNEL_POLICIES: Record<LocalApiChannelKind, LocalApiChannelPolicy> = {
  "host-admin": {
    kind: "host-admin",
    callerKind: "host-admin",
    methods: HOST_ADMIN_METHODS,
    forbiddenPrefixes: [],
    quota: ADMIN_QUOTA
  },
  shell: {
    kind: "shell",
    callerKind: "shell",
    methods: SHELL_METHODS,
    forbiddenPrefixes: SHELL_FORBIDDEN_PREFIXES,
    quota: SHELL_QUOTA
  },
  "ai-dev": {
    kind: "ai-dev",
    callerKind: "ai-dev",
    methods: AI_DEV_METHODS,
    forbiddenPrefixes: AI_DEV_FORBIDDEN_PREFIXES,
    quota: AI_DEV_QUOTA
  },
  provider: {
    kind: "provider",
    callerKind: "provider",
    methods: PROVIDER_METHODS,
    forbiddenPrefixes: PROVIDER_FORBIDDEN_PREFIXES,
    quota: PROVIDER_QUOTA
  }
};

export function channelPolicy(kind: LocalApiChannelKind): LocalApiChannelPolicy {
  const policy = CHANNEL_POLICIES[kind];
  if (!policy) {
    throw new CoreError("INVALID_ARGUMENT", `Unknown local API channel: ${String(kind)}`);
  }
  return policy;
}

export function isPrivilegedWrite(method: string): boolean {
  return /(install|rollback|grant|revoke|sign|publish|command|apply|delegation\.request)/.test(
    method
  );
}

/** 撤销/取消即使在审计不可用时也尽力执行。 */
export function isBestEffortControl(method: string): boolean {
  return /(^|\.)(revoke|cancel)(\.|$)/.test(method);
}

export function isControlMethod(method: string): boolean {
  return /(revoke|cancel)/.test(method);
}

export function assertMethodAllowed(channel: LocalApiChannelKind, method: string): void {
  const policy = channelPolicy(channel);
  const forbidden = policy.forbiddenPrefixes.find(
    (prefix) => method === prefix || method.startsWith(prefix)
  );
  if (forbidden || !policy.methods.includes(method)) {
    throw new CoreError(
      "LOCAL_API_METHOD_NOT_ALLOWED",
      `Method is not allowed on local API channel: ${method}`,
      {
        channel,
        method,
        allowed: [...policy.methods].sort(),
        ...(forbidden ? { forbiddenPrefix: forbidden } : {})
      }
    );
  }
}

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function assertProviderInstanceId(providerInstanceId: string): void {
  if (!PROVIDER_ID_PATTERN.test(providerInstanceId)) {
    throw new CoreError("INVALID_ARGUMENT", "Provider instance id is invalid", {
      providerInstanceId
    });
  }
}

export function channelSocketName(
  channel: LocalApiChannelKind,
  providerInstanceId?: string
): string {
  switch (channel) {
    case "host-admin":
      return "admin.sock";
    case "shell":
      return "shell.sock";
    case "ai-dev":
      return "ai-dev.sock";
    case "provider": {
      if (!providerInstanceId) {
        throw new CoreError(
          "INVALID_ARGUMENT",
          "Provider channel requires a provider instance id"
        );
      }
      assertProviderInstanceId(providerInstanceId);
      return `provider-${providerInstanceId}.sock`;
    }
    default: {
      const exhaustive: never = channel;
      throw new CoreError("INVALID_ARGUMENT", `Unknown channel: ${String(exhaustive)}`);
    }
  }
}

export function channelEndpointPath(
  runtimeRoot: string,
  installationId: string,
  channel: LocalApiChannelKind,
  providerInstanceId?: string
): string {
  if (installationId.length === 0 || installationId.includes("/") || installationId.includes("\\")) {
    throw new CoreError("INVALID_ARGUMENT", "Installation id is invalid", { installationId });
  }
  if (isAbsolute(installationId)) {
    throw new CoreError("INVALID_ARGUMENT", "Installation id must be relative");
  }
  // 单独的 . 或 .. 不含分隔符，能通过上面的检查，但仍会逃出 runtimeRoot。
  if (installationId === "." || installationId === "..") {
    throw new CoreError("INVALID_ARGUMENT", "Installation id must not be a path segment", {
      installationId
    });
  }
  return join(resolve(runtimeRoot), installationId, channelSocketName(channel, providerInstanceId));
}

export type ShellGatewayHandler = (params: Record<string, unknown>) => Promise<unknown>;

export interface ShellGatewayOptions {
  /** 事件订阅会长期持有回调，不通过一次性 JSON 响应返回。 */
  subscribeEvents?: (
    params: Record<string, unknown>,
    emit: (event: unknown) => void
  ) => { dispose: () => void };
}

/**
 * Shell 通道的受认证门。它只实现 Shell 静态白名单中的只读/调用方法，
 * 任何 install/grant/revoke/sign/publish 都会在到达 handler 前失败。
 */
export class ShellGateway {
  private readonly handlers: Map<string, ShellGatewayHandler>;
  private readonly subscribeEvents?: ShellGatewayOptions["subscribeEvents"];

  constructor(handlers: Record<string, ShellGatewayHandler>, options: ShellGatewayOptions = {}) {
    this.handlers = new Map(Object.entries(handlers));
    this.subscribeEvents = options.subscribeEvents;
  }

  async dispatch(
    caller: LocalApiAuthenticatedCaller,
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<unknown> {
    if (caller.authenticated !== true || caller.channel !== "shell" || caller.kind !== "shell") {
      throw new CoreError(
        "CALLER_IDENTITY_UNTRUSTED",
        "Shell API requires an authenticated shell channel caller",
        { callerKind: caller.kind, channel: caller.channel, method }
      );
    }
    assertMethodAllowed("shell", method);
    const handler = this.handlers.get(method);
    if (!handler) {
      throw new CoreError("SHELL_METHOD_NOT_FOUND", `Shell method is not implemented: ${method}`, {
        method
      });
    }
    return handler(params);
  }

  subscribe(
    caller: LocalApiAuthenticatedCaller,
    params: Record<string, unknown>,
    emit: (event: unknown) => void
  ): { dispose: () => void } {
    if (caller.authenticated !== true || caller.channel !== "shell" || caller.kind !== "shell") {
      throw new CoreError(
        "CALLER_IDENTITY_UNTRUSTED",
        "Shell API requires an authenticated shell channel caller",
        { callerKind: caller.kind, channel: caller.channel }
      );
    }
    assertMethodAllowed("shell", "events.subscribe");
    if (!this.subscribeEvents) {
      throw new CoreError("SHELL_METHOD_NOT_FOUND", "Shell event subscription is not configured");
    }
    return this.subscribeEvents(params, emit);
  }

  listMethods(): string[] {
    return [...SHELL_METHODS].sort();
  }
}