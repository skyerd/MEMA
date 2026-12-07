/**
 * 文件名: host-admin.ts
 * 描述: Host Admin 方法 Gateway。M1 直调入口保留，物理入口必须使用受认证会话。
 */

import { CoreError } from "../../common/src/errors.js";
import {
  assertMethodAllowed,
  type LocalApiAuthenticatedCaller
} from "./local-api-channels.js";

export type ApiCallerKind = "host-admin" | "shell" | "plugin" | "ai-dev";

export interface ApiCaller {
  kind: ApiCallerKind;
  id: string;
}

export type AuthenticatedApiCaller = LocalApiAuthenticatedCaller;

export type HostAdminHandler = (params: Record<string, unknown>) => Promise<unknown>;

function isAuthenticatedCaller(caller: ApiCaller | LocalApiAuthenticatedCaller): boolean {
  return (caller as { authenticated?: unknown }).authenticated === true;
}

export class HostAdminGateway {
  private readonly handlers: Map<string, HostAdminHandler>;

  constructor(handlers: Record<string, HostAdminHandler>) {
    this.handlers = new Map(Object.entries(handlers));
  }

  async dispatch(
    caller: ApiCaller | LocalApiAuthenticatedCaller,
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<unknown> {
    if (isAuthenticatedCaller(caller)) {
      const authenticated = caller as LocalApiAuthenticatedCaller;
      if (authenticated.kind !== "host-admin" || authenticated.channel !== "host-admin") {
        throw new CoreError(
          "CALLER_IDENTITY_UNTRUSTED",
          "Host Admin access requires an authenticated host-admin channel",
          {
            callerKind: authenticated.kind,
            channel: authenticated.channel,
            method
          }
        );
      }
      // 纵深防御：物理 server 已校验通道白名单，Gateway 再独立校验一次。
      assertMethodAllowed("host-admin", method);
    } else if (caller.kind !== "host-admin") {
      throw new CoreError("CALLER_IDENTITY_UNTRUSTED", "Host Admin access requires host-admin caller", {
        callerKind: caller.kind,
        callerId: caller.id,
        method
      });
    }
    const handler = this.handlers.get(method);
    if (!handler) {
      throw new CoreError("HOST_ADMIN_METHOD_NOT_FOUND", `Unknown host admin method: ${method}`, {
        method
      });
    }
    return handler(params);
  }

  listMethods(): string[] {
    return [...this.handlers.keys()].sort();
  }
}