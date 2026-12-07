/**
 * 文件名: ai-dev-api.ts
 * 描述: AI Dev 方法 Gateway。受认证入口绑定 ai-dev 通道并拒绝生产 Root/TrustStore；
 *       接入声明式 validate/resolve/inspect/test，不提供签名、发布、生产授权或 Native 开启。
 */

import { resolve, relative, isAbsolute } from "node:path";
import { CoreError } from "../../common/src/errors.js";
import {
  capabilityCatalogFromJson,
  assertSafeAiInput,
  buildDeclarativeAiContext,
  createDeclarativePluginScaffold,
  listProfileCapabilities,
  toAiDiagnostic,
  DECLARATIVE_AI_ERROR_CODES,
  type DeclarativeAiContext,
  type DeclarativeAiDiagnostic,
  type DeclarativePluginScaffold,
  type DeclarativeScaffoldRequest
} from "../../declarative/src/ai-context.js";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog
} from "../../declarative/src/compiler.js";
import { simulateDeclarativePlugin } from "../../declarative/src/simulator.js";
import { isPlainObjectValue } from "../../declarative/src/expression.js";
import { validateDeclarativePlugin, validateManifest, validateProfile } from "../../spec/src/validate.js";
import type { DeclarativePlugin, Manifest, Profile } from "../../spec/src/types.js";
import type { ApiCaller, HostAdminHandler } from "./host-admin.js";
import {
  assertMethodAllowed,
  type LocalApiAuthenticatedCaller
} from "./local-api-channels.js";

const LEGACY_AI_DEV_METHODS = new Set([
  "validatePackage",
  "resolveWorkspace",
  "inspectPackage",
  "runIsolatedTests"
]);

const DECLARATIVE_AI_DEV_METHODS = new Set(["validate", "resolve", "inspect", "test"]);

/** AI Dev 允许的方法；签名/发布/生产授权/Native 永远不在其中。 */
const AI_DEV_ALLOWED_METHODS = new Set([
  ...LEGACY_AI_DEV_METHODS,
  ...DECLARATIVE_AI_DEV_METHODS
]);

function isAuthenticatedCaller(caller: ApiCaller | LocalApiAuthenticatedCaller): boolean {
  return (caller as { authenticated?: unknown }).authenticated === true;
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObjectValue(value)) {
    throw new CoreError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "AI Dev parameters must be a plain object",
      { path }
    );
  }
  return value;
}

function requireField(params: Record<string, unknown>, field: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(params, field) || params[field] === undefined) {
    throw new CoreError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      `AI Dev parameter is required: ${field}`,
      { path: `#/${field}` },
      [{ action: "fix_field", path: `#/${field}`, message: `Provide ${field}` }]
    );
  }
  return params[field];
}

function readManifestValue(value: unknown): Manifest {
  return validateManifest(assertSafeAiInput(value));
}

function readPluginValue(value: unknown): DeclarativePlugin {
  return validateDeclarativePlugin(assertSafeAiInput(value));
}

function readCatalogValue(value: unknown): CapabilityCatalog {
  return capabilityCatalogFromJson(value ?? { tools: [], resources: [], events: [] });
}

function readProfileValue(value: unknown): Profile {
  return validateProfile(assertSafeAiInput(value));
}

function readManifestsValue(value: unknown): Manifest[] {
  const guarded = assertSafeAiInput(value);
  if (!Array.isArray(guarded)) {
    throw new CoreError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "AI Dev manifests must be an array",
      { path: "#/manifests" }
    );
  }
  return guarded.map((item) => validateManifest(item));
}

function failure(error: unknown): { ok: false; diagnostics: DeclarativeAiDiagnostic[] } {
  return { ok: false, diagnostics: [toAiDiagnostic(error)] };
}

export interface DeclarativeAiDevServiceLike {
  validate(params: Record<string, unknown>): Promise<unknown>;
  resolve(params: Record<string, unknown>): Promise<unknown>;
  inspect(params: Record<string, unknown>): Promise<unknown>;
  test(params: Record<string, unknown>): Promise<unknown>;
  scaffold(params: Record<string, unknown>): Promise<unknown>;
  dispatch(method: string, params: Record<string, unknown>): Promise<unknown>;
}

/**
 * 声明式 AI Dev 服务：只做编译、能力检索、脚手架、检查与模拟。
 * 不读写生产 Root/TrustStore，不签名、不发布、不授予生产权限、不开启 Native。
 */
export class DeclarativeAiDevService implements DeclarativeAiDevServiceLike {
  async validate(params: Record<string, unknown>): Promise<unknown> {
    let manifest: Manifest;
    let plugin: DeclarativePlugin;
    let catalog: CapabilityCatalog;
    try {
      manifest = readManifestValue(requireField(params, "manifest"));
      plugin = readPluginValue(requireField(params, "plugin"));
      catalog = readCatalogValue(params["catalog"]);
    } catch (error) {
      return failure(error);
    }
    try {
      const plan = compileDeclarativePlugin(plugin, { manifest, catalog });
      return {
        ok: true,
        valid: true,
        planDigest: plan.planDigest,
        permissions: plan.permissions,
        dependencies: plan.dependencies,
        warnings: plan.warnings,
        safety: {
          canSign: false,
          canPublish: false,
          nativeEnabled: false
        }
      };
    } catch (error) {
      return failure(error);
    }
  }

  async resolve(params: Record<string, unknown>): Promise<unknown> {
    try {
      const profile = readProfileValue(requireField(params, "profile"));
      const manifests = readManifestsValue(requireField(params, "manifests"));
      const query = params["query"];
      if (query !== undefined && typeof query !== "string") {
        throw new CoreError(
          DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
          "query must be a string",
          { path: "#/query" }
        );
      }
      const context: DeclarativeAiContext = buildDeclarativeAiContext({
        profile,
        manifests,
        ...(params["diagnostics"] !== undefined
          ? { diagnostics: asArray(params["diagnostics"], "#/diagnostics") }
          : {})
      });
      const normalizedQuery = typeof query === "string" ? query.trim().toLowerCase() : "";
      const matches = (values: readonly { readonly id: string; readonly packageId: string }[]) =>
        normalizedQuery.length === 0
          ? values
          : values.filter(
              (item) =>
                item.id.toLowerCase().includes(normalizedQuery) ||
                item.packageId.toLowerCase().includes(normalizedQuery)
            );
      return {
        ok: true,
        context,
        matches: {
          tools: matches(context.capabilities.tools),
          resources: matches(context.capabilities.resources),
          events: matches(context.capabilities.events)
        }
      };
    } catch (error) {
      return failure(error);
    }
  }

  async scaffold(params: Record<string, unknown>): Promise<unknown> {
    try {
      const profile = readProfileValue(requireField(params, "profile"));
      const manifests = readManifestsValue(requireField(params, "manifests"));
      const request: DeclarativeScaffoldRequest = {
        packageId: requireStringField(params, "packageId"),
        version: requireStringField(params, "version"),
        displayName: requireStringField(params, "displayName"),
        description: requireStringField(params, "description"),
        profile,
        manifests,
        ...(params["publisher"] !== undefined
          ? { publisher: requireStringField(params, "publisher") }
          : {}),
        ...(params["coreApi"] !== undefined
          ? { coreApi: requireStringField(params, "coreApi") }
          : {})
      };
      const use = params["use"];
      if (use !== undefined) {
        const record = asRecord(assertSafeAiInput(use), "#/use");
        if (
          typeof record["toolId"] !== "undefined" ||
          typeof record["resourceId"] !== "undefined" ||
          typeof record["eventId"] !== "undefined"
        ) {
          return createDeclarativePluginScaffold({
            ...request,
            use: {
              ...(typeof record["toolId"] === "string" ? { toolId: record["toolId"] } : {}),
              ...(typeof record["resourceId"] === "string"
                ? { resourceId: record["resourceId"] }
                : {}),
              ...(typeof record["eventId"] === "string" ? { eventId: record["eventId"] } : {})
            }
          });
        }
      }
      const scaffold: DeclarativePluginScaffold = createDeclarativePluginScaffold(request);
      return scaffold;
    } catch (error) {
      return failure(error);
    }
  }

  async inspect(params: Record<string, unknown>): Promise<unknown> {
    const action = params["action"] ?? "summary";
    if (action === "scaffold") {
      return this.scaffold(params);
    }
    if (action !== "summary") {
      return failure(
        new CoreError(
          DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
          `Unsupported inspect action: ${String(action)}`,
          { path: "#/action", allowed: ["summary", "scaffold"] }
        )
      );
    }
    try {
      const manifest = readManifestValue(requireField(params, "manifest"));
      const plugin = readPluginValue(requireField(params, "plugin"));
      const catalog = readCatalogValue(params["catalog"]);
      const plan = compileDeclarativePlugin(plugin, { manifest, catalog });
      const capabilities = listProfileCapabilities(
        {
          schemaVersion: 1,
          name: manifest.id,
          coreApi: manifest.coreApi,
          packages: [{ id: manifest.id, version: manifest.version }]
        },
        [manifest]
      );
      return {
        ok: true,
        package: { id: manifest.id, version: manifest.version },
        planDigest: plan.planDigest,
        tools: Object.keys(plan.tools)
          .sort((left, right) => left.localeCompare(right))
          .map((id) => {
            const tool = plan.tools[id];
            return tool
              ? {
                  id: tool.id,
                  sideEffect: tool.sideEffect,
                  idempotency: tool.idempotency,
                  dependencies: tool.dependencies.map((item) => ({
                    kind: item.kind,
                    id: item.id
                  })),
                  permissions: tool.permissions
                }
              : { id };
          }),
        triggers: plan.triggers.map((trigger) => ({
          id: trigger.id,
          kind: trigger.kind,
          tool: trigger.tool,
          permissions: trigger.permissions
        })),
        permissions: plan.permissions,
        warnings: plan.warnings,
        capabilities,
        safety: {
          canSign: false,
          canPublish: false,
          nativeEnabled: false
        }
      };
    } catch (error) {
      return failure(error);
    }
  }

  async test(params: Record<string, unknown>): Promise<unknown> {
    let manifest: Manifest;
    let plugin: DeclarativePlugin;
    let catalog: CapabilityCatalog;
    try {
      manifest = readManifestValue(requireField(params, "manifest"));
      plugin = readPluginValue(requireField(params, "plugin"));
      catalog = readCatalogValue(params["catalog"]);
    } catch (error) {
      return failure(error);
    }
    return simulateDeclarativePlugin({
      manifest,
      plugin,
      catalog,
      ...(params["fixtures"] !== undefined ? { fixtures: params["fixtures"] } : {}),
      ...(params["grants"] !== undefined ? { grants: params["grants"] } : {}),
      ...(params["allowedPermissions"] !== undefined
        ? { allowedPermissions: params["allowedPermissions"] }
        : {}),
      ...(params["templates"] !== undefined ? { templates: params["templates"] } : {})
    });
  }

  async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "validate":
        return this.validate(params);
      case "resolve":
        return this.resolve(params);
      case "inspect":
        return this.inspect(params);
      case "test":
        return this.test(params);
      default:
        throw new CoreError(
          "AI_DEV_METHOD_NOT_ALLOWED",
          `AI Dev method is not allowed: ${method}`,
          { method, allowed: [...DECLARATIVE_AI_DEV_METHODS].sort() }
        );
    }
  }
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new CoreError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "AI Dev parameter must be an array",
      { path }
    );
  }
  return value;
}

function requireStringField(params: Record<string, unknown>, field: string): string {
  const value = requireField(params, field);
  if (typeof value !== "string" || value.length === 0) {
    throw new CoreError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      `${field} must be a non-empty string`,
      { path: `#/${field}` }
    );
  }
  return value;
}

export interface AiDevGatewayOptions {
  readonly declarative?: DeclarativeAiDevServiceLike;
}

export class AiDevGateway {
  private readonly workspaceRoot: string;
  private readonly handlers: Map<string, HostAdminHandler>;
  private readonly declarative: DeclarativeAiDevServiceLike;

  constructor(
    workspaceRoot: string,
    handlers: Record<string, HostAdminHandler> = {},
    options: AiDevGatewayOptions = {}
  ) {
    this.workspaceRoot = resolve(workspaceRoot);
    this.handlers = new Map(Object.entries(handlers));
    this.declarative = options.declarative ?? new DeclarativeAiDevService();
  }

  assertWorkspacePath(path: string): string {
    if (isAbsolute(path)) {
      throw new CoreError("AI_DEV_WORKSPACE_VIOLATION", "AI Dev API requires relative paths", {
        path
      });
    }
    const resolved = resolve(this.workspaceRoot, path);
    const relation = relative(this.workspaceRoot, resolved);
    if (relation.startsWith("..") || isAbsolute(relation)) {
      throw new CoreError("AI_DEV_WORKSPACE_VIOLATION", "Path escapes AI Dev workspace", {
        path
      });
    }
    return resolved;
  }

  async dispatch(
    caller: ApiCaller | LocalApiAuthenticatedCaller,
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<unknown> {
    let declarativeAllowed = false;
    if (isAuthenticatedCaller(caller)) {
      const authenticated = caller as LocalApiAuthenticatedCaller;
      if (authenticated.kind !== "ai-dev" || authenticated.channel !== "ai-dev") {
        throw new CoreError(
          "CALLER_IDENTITY_UNTRUSTED",
          "AI Dev API requires an authenticated ai-dev channel",
          {
            callerKind: authenticated.kind,
            channel: authenticated.channel,
            method
          }
        );
      }
      // 静态白名单同时拒绝 root./truststore./sign./publish./secret./key. 等生产边界。
      assertMethodAllowed("ai-dev", method);
      declarativeAllowed = DECLARATIVE_AI_DEV_METHODS.has(method);
    } else {
      if (caller.kind !== "ai-dev") {
        throw new CoreError("CALLER_IDENTITY_UNTRUSTED", "AI Dev API requires ai-dev caller", {
          callerKind: caller.kind,
          method
        });
      }
      if (!AI_DEV_ALLOWED_METHODS.has(method)) {
        throw new CoreError(
          "AI_DEV_METHOD_NOT_ALLOWED",
          `AI Dev method is not allowed: ${method}`,
          { method, allowed: [...AI_DEV_ALLOWED_METHODS].sort() }
        );
      }
    }

    // 所有 AI 输入都按不可信数据处理：超大、代码字段、动态 Origin、秘密字段失败关闭。
    assertSafeAiInput(params);

    const handler = this.handlers.get(method);
    if (handler) return handler(params);
    if (declarativeAllowed) return this.declarative.dispatch(method, params);
    throw new CoreError("AI_DEV_METHOD_NOT_FOUND", `AI Dev method is not implemented: ${method}`, {
      method
    });
  }

  listMethods(): string[] {
    return [...AI_DEV_ALLOWED_METHODS].sort();
  }
}