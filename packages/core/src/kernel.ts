import { CoreError, toCoreError } from "../../common/src/errors.js";
import {
  apiVersionSatisfies,
  satisfies
} from "../../common/src/semver.js";
import type {
  EventDefinition,
  Manifest,
  PermissionRequest,
  ResourceDefinition,
  ToolDefinition
} from "../../spec/src/types.js";
import { validateManifest } from "../../spec/src/validate.js";
import { EventBus, type EventSubscription, type EventHandler } from "./events.js";
import {
  MemoryPluginStorage,
  type PluginStorage,
  type PluginStorageProvider
} from "./plugin-storage.js";
import { PermissionBroker, isConstraintSubset, isResourceSubset } from "./permissions.js";
import { CapabilityRegistry } from "./registry.js";
import {
  TaskScheduler,
  type JobOptions,
  type LaneName,
  type TaskHandle
} from "./scheduler.js";

export type PackageState = "installed" | "active" | "inactive" | "failed";

export type CallerKind = "host" | "plugin" | "ai";

export interface Caller {
  kind: CallerKind;
  id: string;
  tokenId?: string;
}

export interface Logger {
  debug(message: string, details?: Record<string, unknown>): void;
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

export interface ToolExecutionContext {
  caller: Caller;
  signal?: AbortSignal;
  logger: Logger;
  invoke: (toolId: string, input: unknown, options?: { resource?: string }) => Promise<unknown>;
}

export type ToolHandler = (
  input: unknown,
  context: ToolExecutionContext
) => unknown | Promise<unknown>;

export type ResourceHandler = (
  resource: string,
  context: ToolExecutionContext
) => unknown | Promise<unknown>;

export interface TaskSubmission {
  lane?: LaneName;
  priority?: number;
  timeoutMs?: number;
  deadlineAt?: number;
  validUntil?: number;
  run: JobOptions<unknown>["run"];
}

export interface PluginContext {
  packageId: string;
  version: string;
  logger: Logger;
  capabilities: {
    invoke: (toolId: string, input: unknown, options?: { resource?: string }) => Promise<unknown>;
  };
  resources: {
    read: (resourceId: string, resource: string) => Promise<unknown>;
  };
  events: {
    subscribe: (topics: string[], handler: EventHandler) => EventSubscription;
    publish: (topic: string, payload: unknown) => Promise<unknown>;
  };
  tasks: {
    submit: (submission: TaskSubmission) => TaskHandle;
  };
  /**
   * 插件私有持久化。仅 `runtime.local` 插件可见；
   * 未注入数据目录时退化为进程内存储，语义一致但重启即失。
   */
  storage: PluginStorage;
}

export interface PluginActivation {
  tools?: Record<string, ToolHandler>;
  resources?: Record<string, ResourceHandler>;
  deactivate?: () => void | Promise<void>;
}

export interface PluginImplementation {
  activate?: (context: PluginContext) => PluginActivation | Promise<PluginActivation>;
  deactivate?: () => void | Promise<void>;
}

export interface InvokeToolRequest {
  toolId: string;
  input?: unknown;
  caller?: Caller;
  resource?: string;
}

export interface ReadResourceRequest {
  resourceId: string;
  resource: string;
  caller?: Caller;
}

export interface DeclarativeCapabilitySource {
  getTool(id: string): { manifest: Manifest; definition: ToolDefinition } | undefined;
  getResource(id: string): { manifest: Manifest; definition: ResourceDefinition } | undefined;
  getEvent(id: string): { manifest: Manifest; definition: EventDefinition } | undefined;
}

export interface DeclarativePermissionGrantView {
  action: string;
  resource: string;
  revoked: boolean;
  expiresAt: number;
  remainingUses?: number | null;
  sourceDigest?: string;
}

export interface DeclarativePermissionPort {
  getRevocationEpoch(): number;
  listGrants(subjectId?: string): ReadonlyArray<DeclarativePermissionGrantView>;
}

/**
 * 声明式 Runtime 装配钩子。
 * Core 只负责识别 manifest.runtime 并注入能力/权限视图，不引用声明式解释器实现。
 */
export interface DeclarativeRuntimeAdapter {
  readonly runtimeId: string;
  createImplementation(context: {
    manifest: Manifest;
    entry: unknown;
    capabilities: DeclarativeCapabilitySource;
    permissions: DeclarativePermissionPort;
    /** 当前插件的精确制品摘要；未提供的旧调用保持原行为。 */
    sourceDigest?: string;
    /** 宿主真实提供的协议版本。用于判断插件引用的能力是否超出宿主支持范围。 */
    hostApi?: string;
  }): PluginImplementation;
}

export interface KernelOptions {
  coreApi?: string;
  permissions?: PermissionBroker;
  events?: EventBus;
  scheduler?: TaskScheduler;
  registry?: CapabilityRegistry;
  logger?: Logger;
  /** 声明式 Runtime 适配器；仅当 manifest.runtime.id 匹配时启用，M1 local 不受影响。 */
  declarativeRuntime?: DeclarativeRuntimeAdapter;
  /** 插件存储工厂；不传则用进程内存储。仅对 local 插件生效。 */
  storage?: PluginStorageProvider;
}

interface PackageRecord {
  manifest: Manifest;
  implementation?: PluginImplementation;
  sourceDigest?: string;
  state: PackageState;
  activation?: PluginActivation;
  handlers: {
    tools: Map<string, ToolHandler>;
    resources: Map<string, ResourceHandler>;
  };
  context?: PluginContext;
  subscriptions: Set<EventSubscription>;
  tasks: Set<TaskHandle>;
  error?: string;
}

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

export class PluginKernel {
  readonly coreApi: string;
  readonly registry: CapabilityRegistry;
  readonly permissions: PermissionBroker;
  readonly events: EventBus;
  readonly scheduler: TaskScheduler;
  private readonly logger: Logger;
  private readonly declarativeRuntime?: DeclarativeRuntimeAdapter;
  private readonly storageProvider?: PluginStorageProvider;
  private readonly memoryStorages = new Map<string, MemoryPluginStorage>();
  private readonly packages = new Map<string, PackageRecord>();

  constructor(options: KernelOptions = {}) {
    this.coreApi = options.coreApi ?? "1.0";
    this.registry = options.registry ?? new CapabilityRegistry();
    this.permissions = options.permissions ?? new PermissionBroker();
    this.events = options.events ?? new EventBus();
    this.scheduler = options.scheduler ?? new TaskScheduler();
    this.logger = options.logger ?? silentLogger;
    this.declarativeRuntime = options.declarativeRuntime;
    this.storageProvider = options.storage;
  }

  /** 取某插件的存储；同一内核内复用实例，deactivate 后数据不丢。 */
  private storageFor(packageId: string): PluginStorage {
    if (this.storageProvider) return this.storageProvider(packageId);
    const existing = this.memoryStorages.get(packageId);
    if (existing) return existing;
    const created = new MemoryPluginStorage();
    this.memoryStorages.set(packageId, created);
    return created;
  }

  install(
    manifestInput: unknown,
    implementation?: PluginImplementation,
    options: { sourceDigest?: string } = {}
  ): PackageState {
    const permissionCatalog = new Set(
      this.registry.listPermissions().map((permission) => permission.action)
    );
    const manifest = validateManifest(manifestInput, {
      permissionCatalog: manifestInput && (manifestInput as Manifest).kind === "plugin"
        ? permissionCatalog
        : undefined
    });

    if (this.packages.has(manifest.id)) {
      throw new CoreError("PACKAGE_ALREADY_INSTALLED", `Package already installed: ${manifest.id}`, {
        packageId: manifest.id
      });
    }
    if (!apiVersionSatisfies(this.coreApi, manifest.coreApi)) {
      throw new CoreError(
        "CORE_API_INCOMPATIBLE",
        `Package ${manifest.id} requires coreApi ${manifest.coreApi}, host provides ${this.coreApi}`,
        { packageId: manifest.id, required: manifest.coreApi, host: this.coreApi }
      );
    }

    this.assertDependencies(manifest);

    if (manifest.kind === "plugin" && !implementation) {
      throw new CoreError("IMPLEMENTATION_MISSING", `Plugin ${manifest.id} has no implementation`, {
        packageId: manifest.id
      });
    }

    this.registry.register(manifest);
    const record: PackageRecord = {
      manifest,
      implementation,
      sourceDigest: options.sourceDigest,
      state: manifest.kind === "plugin" ? "installed" : "active",
      handlers: {
        tools: new Map(),
        resources: new Map()
      },
      subscriptions: new Set(),
      tasks: new Set()
    };
    this.packages.set(manifest.id, record);

    if (manifest.kind !== "plugin") {
      record.context = this.createPluginContext(record);
    }

    return record.state;
  }

  /** 判断该插件是否应由已装配的声明式 Runtime 处理。 */
  isDeclarativePackage(manifest: Manifest): boolean {
    return (
      this.declarativeRuntime !== undefined &&
      manifest.kind === "plugin" &&
      manifest.runtime?.id === this.declarativeRuntime.runtimeId
    );
  }

  /**
   * 安装声明式插件：入口是已解析的 plugin.json，而不是可执行模块。
   * 仅当 manifest.runtime.id 与注入适配器一致时启用；M1 local 安装路径不变。
   */
  installDeclarative(
    manifestInput: unknown,
    entry: unknown,
    options: { sourceDigest?: string } = {}
  ): PackageState {
    if (!this.declarativeRuntime) {
      throw new CoreError(
        "DECLARATIVE_RUNTIME_NOT_CONFIGURED",
        "Declarative runtime adapter is not configured"
      );
    }
    const permissionCatalog = new Set(
      this.registry.listPermissions().map((permission) => permission.action)
    );
    const manifest = validateManifest(manifestInput, {
      permissionCatalog:
        manifestInput && (manifestInput as Manifest).kind === "plugin"
          ? permissionCatalog
          : undefined
    });
    if (manifest.runtime?.id !== this.declarativeRuntime.runtimeId) {
      throw new CoreError(
        "DECLARATIVE_RUNTIME_MISMATCH",
        `Package ${manifest.id} is not a ${this.declarativeRuntime.runtimeId} plugin`,
        { packageId: manifest.id, runtimeId: manifest.runtime?.id }
      );
    }
    const implementation = this.declarativeRuntime.createImplementation({
      manifest,
      entry,
      capabilities: this.registry,
      permissions: this.permissions,
      sourceDigest: options.sourceDigest,
      hostApi: this.coreApi
    });
    return this.install(manifest, implementation, options);
  }

  async activate(packageId: string): Promise<void> {
    const record = this.requirePackage(packageId);
    if (record.manifest.kind !== "plugin") return;
    if (record.state === "active") return;
    if (!record.implementation) {
      throw new CoreError("IMPLEMENTATION_MISSING", `Plugin ${packageId} has no implementation`, {
        packageId
      });
    }

    for (const dependency of record.manifest.requires ?? []) {
      const dependencyRecord = this.packages.get(dependency.id);
      if (!dependencyRecord || dependencyRecord.state !== "active") {
        throw new CoreError(
          "DEPENDENCY_NOT_ACTIVE",
          `Dependency ${dependency.id} is not active`,
          { packageId, dependency: dependency.id }
        );
      }
    }

    record.state = "installed";
    record.error = undefined;
    const context = this.createPluginContext(record);
    record.context = context;

    try {
      const activation = record.implementation.activate
        ? await record.implementation.activate(context)
        : {};
      record.activation = activation;

      for (const tool of record.manifest.provides?.tools ?? []) {
        const handler = activation.tools?.[tool.id];
        if (!handler) {
          throw new CoreError("TOOL_HANDLER_MISSING", `Missing handler for tool ${tool.id}`, {
            packageId,
            toolId: tool.id
          });
        }
        record.handlers.tools.set(tool.id, handler);
      }

      for (const resource of record.manifest.provides?.resources ?? []) {
        const handler = activation.resources?.[resource.id];
        if (!handler) {
          throw new CoreError(
            "RESOURCE_HANDLER_MISSING",
            `Missing handler for resource ${resource.id}`,
            { packageId, resourceId: resource.id }
          );
        }
        record.handlers.resources.set(resource.id, handler);
      }

      for (const toolId of Object.keys(activation.tools ?? {})) {
        if (!record.manifest.provides?.tools?.some((tool) => tool.id === toolId)) {
          throw new CoreError("UNDECLARED_TOOL_HANDLER", `Plugin returned undeclared tool ${toolId}`, {
            packageId,
            toolId
          });
        }
      }

      record.state = "active";
    } catch (error) {
      const coreError = toCoreError(error, "PLUGIN_ACTIVATION_FAILED");
      record.state = "failed";
      record.error = coreError.message;
      await this.cleanupRecord(record);
      throw coreError;
    }
  }

  async deactivate(packageId: string): Promise<void> {
    const record = this.requirePackage(packageId);
    if (record.manifest.kind !== "plugin" || record.state !== "active") return;

    try {
      if (record.activation?.deactivate) {
        await record.activation.deactivate();
      } else if (record.implementation?.deactivate) {
        await record.implementation.deactivate();
      }
    } finally {
      await this.cleanupRecord(record);
      record.state = "inactive";
    }
  }

  async uninstall(packageId: string): Promise<void> {
    const record = this.requirePackage(packageId);
    for (const other of this.packages.values()) {
      if (
        other.manifest.id !== packageId &&
        (other.manifest.requires ?? []).some((dependency) => dependency.id === packageId)
      ) {
        throw new CoreError("UNINSTALL_BLOCKED", `Package ${packageId} is required by ${other.manifest.id}`, {
          packageId,
          dependent: other.manifest.id
        });
      }
    }

    if (record.state === "active") {
      await this.deactivate(packageId);
    }

    this.permissions.revokeGrants({ subjectId: packageId });
    this.registry.unregister(packageId);
    this.packages.delete(packageId);
  }

  grantPermission(
    packageId: string,
    request: PermissionRequest,
    options: { sourceDigest?: string } = {}
  ): void {
    const record = this.requirePackage(packageId);
    const requestedUses = request.validity?.uses ?? null;
    const requestedExpiry = this.permissions.resolveExpiry(request.validity);
    const declared = (record.manifest.permissions ?? []).some((permission) => {
      const declaredUses = permission.validity?.uses ?? null;
      return (
        permission.action === request.action &&
        isResourceSubset(request.resource, permission.resource) &&
        isConstraintSubset(request.constraints ?? {}, permission.constraints ?? {}) &&
        (declaredUses === null || (requestedUses !== null && requestedUses <= declaredUses)) &&
        requestedExpiry <= this.permissions.resolveExpiry(permission.validity)
      );
    });
    if (!declared) {
      throw new CoreError(
        "PERMISSION_NOT_DECLARED",
        `Package ${packageId} did not declare ${request.action} on ${request.resource} with sufficiently broad constraints and validity`,
        { packageId, action: request.action, resource: request.resource }
      );
    }
    this.permissions.grant(packageId, request, {
      grantedBy: "host",
      sourceDigest: options.sourceDigest
    });
  }

  async invokeTool(request: InvokeToolRequest): Promise<unknown> {
    return this.executeTool(
      request.toolId,
      request.input,
      this.normalizeCaller(request.caller),
      request.resource,
      undefined
    );
  }

  submitTool(
    request: InvokeToolRequest,
    options: Omit<JobOptions<unknown>, "run"> = {}
  ): TaskHandle {
    const binding = this.registry.getTool(request.toolId);
    if (!binding) {
      throw new CoreError("TOOL_NOT_FOUND", `Unknown tool: ${request.toolId}`, {
        toolId: request.toolId
      });
    }
    const record = this.requireActiveProvider(binding.manifest.id, request.toolId);
    const lane = this.laneForTool(binding.definition);
    return this.scheduler.submit({
      lane,
      priority: options.priority,
      timeoutMs: options.timeoutMs,
      deadlineAt: options.deadlineAt,
      validUntil: options.validUntil,
      metadata: { toolId: request.toolId, provider: record.manifest.id },
      run: ({ signal }) =>
        this.executeTool(
          request.toolId,
          request.input,
          this.normalizeCaller(request.caller),
          request.resource,
          signal
        )
    });
  }

  async readResource(request: ReadResourceRequest): Promise<unknown> {
    const binding = this.registry.getResource(request.resourceId);
    if (!binding) {
      throw new CoreError("RESOURCE_NOT_FOUND", `Unknown resource: ${request.resourceId}`, {
        resourceId: request.resourceId
      });
    }
    const record = this.requireActiveProvider(binding.manifest.id, request.resourceId);
    const caller = this.normalizeCaller(request.caller);
    this.authorizeCaller(binding.definition.permission, request.resource, caller);
    const handler = record.handlers.resources.get(request.resourceId);
    if (!handler) {
      throw new CoreError("RESOURCE_HANDLER_MISSING", `Missing resource handler`, {
        resourceId: request.resourceId
      });
    }
    return handler(request.resource, this.toolContext(record, caller, undefined));
  }

  async publishEvent(packageId: string, topic: string, payload: unknown): Promise<unknown> {
    const definition = this.registry.getEvent(topic);
    if (!definition || definition.manifest.id !== packageId) {
      throw new CoreError("EVENT_NOT_DECLARED", `Package ${packageId} did not declare event ${topic}`, {
        packageId,
        topic
      });
    }
    return this.events.publish({ publisherId: packageId, topic, payload });
  }

  getState(packageId: string): PackageState {
    return this.requirePackage(packageId).state;
  }

  listPackages(): Array<{ id: string; version: string; kind: string; state: PackageState }> {
    return [...this.packages.values()]
      .map((record) => ({
        id: record.manifest.id,
        version: record.manifest.version,
        kind: record.manifest.kind,
        state: record.state
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  listCapabilities(): ReturnType<CapabilityRegistry["describe"]> {
    return this.registry.describe();
  }

  private async executeTool(
    toolId: string,
    input: unknown,
    caller: Caller,
    resource: string | undefined,
    signal: AbortSignal | undefined
  ): Promise<unknown> {
    const binding = this.registry.getTool(toolId);
    if (!binding) {
      throw new CoreError("TOOL_NOT_FOUND", `Unknown tool: ${toolId}`, { toolId });
    }
    const record = this.requireActiveProvider(binding.manifest.id, toolId);
    const authorizationResource = resource ?? `capability/${toolId}`;
    this.authorizeCaller(binding.definition.permission, authorizationResource, caller);

    if (!binding.definition.idempotent && caller.kind !== "host") {
      this.logger.warn("Invoking non-idempotent tool", {
        toolId,
        callerId: caller.id
      });
    }

    const handler = record.handlers.tools.get(toolId);
    if (!handler) {
      throw new CoreError("TOOL_HANDLER_MISSING", `Missing handler for tool ${toolId}`, {
        toolId
      });
    }
    return handler(input, this.toolContext(record, caller, signal));
  }

  private toolContext(
    record: PackageRecord,
    caller: Caller,
    signal: AbortSignal | undefined
  ): ToolExecutionContext {
    return {
      caller,
      signal,
      logger: this.logger,
      invoke: (toolId, input, options) =>
        this.invokeTool({ toolId, input, caller, resource: options?.resource })
    };
  }

  private authorizeCaller(action: string, resource: string, caller: Caller): void {
    if (caller.kind === "host") return;
    if (!action) {
      throw new CoreError("PERMISSION_REQUIRED", "Tool does not declare a permission", {
        resource
      });
    }

    const sourceDigest =
      caller.kind === "plugin" ? this.packages.get(caller.id)?.sourceDigest : undefined;
    if (caller.tokenId) {
      this.permissions.authorize(caller.tokenId, {
        subjectId: caller.id,
        action,
        resource,
        sourceDigest
      });
      return;
    }

    const issued = this.permissions.issueToken(caller.id, {
      action,
      resource,
      reason: "Capability invocation"
    }, { sourceDigest });
    this.permissions.authorize(issued.tokenId, {
      subjectId: caller.id,
      action,
      resource,
      sourceDigest
    });
  }

  private createPluginContext(record: PackageRecord): PluginContext {
    const packageId = record.manifest.id;
    return {
      packageId,
      version: record.manifest.version,
      logger: this.logger,
      capabilities: {
        invoke: (toolId, input, options) =>
          this.invokeTool({
            toolId,
            input,
            caller: { kind: "plugin", id: packageId },
            resource: options?.resource
          })
      },
      resources: {
        read: (resourceId, resource) =>
          this.readResource({
            resourceId,
            resource,
            caller: { kind: "plugin", id: packageId }
          })
      },
      events: {
        subscribe: (topics, handler) => {
          for (const topic of topics) {
            if (!this.registry.getEvent(topic)) {
              throw new CoreError("EVENT_NOT_DECLARED", `Unknown event topic: ${topic}`, {
                packageId,
                topic
              });
            }
          }
          const subscription = this.events.subscribe(topics, handler);
          record.subscriptions.add(subscription);
          return subscription;
        },
        publish: (topic, payload) => this.publishEvent(packageId, topic, payload)
      },
      tasks: {
        submit: (submission) => {
          const task = this.scheduler.submit({
            lane: submission.lane,
            priority: submission.priority,
            timeoutMs: submission.timeoutMs,
            deadlineAt: submission.deadlineAt,
            validUntil: submission.validUntil,
            metadata: { owner: packageId },
            run: submission.run
          });
          record.tasks.add(task);
          void task.promise.finally(() => record.tasks.delete(task));
          return task;
        }
      },
      storage: this.storageFor(packageId)
    };
  }

  private async cleanupRecord(record: PackageRecord): Promise<void> {
    for (const subscription of record.subscriptions) {
      subscription.dispose();
    }
    record.subscriptions.clear();

    for (const task of record.tasks) {
      task.cancel("Plugin deactivated");
    }
    record.tasks.clear();
    record.handlers.tools.clear();
    record.handlers.resources.clear();
  }

  private requirePackage(packageId: string): PackageRecord {
    const record = this.packages.get(packageId);
    if (!record) {
      throw new CoreError("PACKAGE_NOT_INSTALLED", `Package is not installed: ${packageId}`, {
        packageId
      });
    }
    return record;
  }

  private requireActiveProvider(packageId: string, capabilityId: string): PackageRecord {
    const record = this.requirePackage(packageId);
    if (record.state !== "active") {
      throw new CoreError("PROVIDER_NOT_ACTIVE", `Provider is not active: ${packageId}`, {
        packageId,
        capabilityId,
        state: record.state
      });
    }
    return record;
  }

  private normalizeCaller(caller?: Caller): Caller {
    return caller ?? { kind: "host", id: "host:local" };
  }

  private laneForTool(tool: ToolDefinition): LaneName {
    switch (tool.interaction) {
      case "interactive":
        return "interactive";
      case "deferred":
      case "background":
        return "background";
      case "long-running":
        return "normal";
      default:
        return "normal";
    }
  }

  private assertDependencies(manifest: Manifest): void {
    for (const dependency of manifest.requires ?? []) {
      const installed = this.packages.get(dependency.id);
      if (!installed) {
        throw new CoreError(
          "DEPENDENCY_MISSING",
          `Missing dependency ${dependency.id}@${dependency.version}`,
          { packageId: manifest.id, dependency: dependency.id, range: dependency.version },
          [{ action: "install_component", packageId: dependency.id, version: dependency.version }]
        );
      }
      if (!satisfies(installed.manifest.version, dependency.version)) {
        throw new CoreError(
          "VERSION_CONFLICT",
          `Dependency ${dependency.id}@${installed.manifest.version} does not satisfy ${dependency.version}`,
          {
            packageId: manifest.id,
            dependency: dependency.id,
            installed: installed.manifest.version,
            required: dependency.version
          }
        );
      }
    }

    for (const optional of manifest.optional ?? []) {
      const installed = this.packages.get(optional.id);
      if (installed && !satisfies(installed.manifest.version, optional.version)) {
        throw new CoreError(
          "VERSION_CONFLICT",
          `Optional dependency ${optional.id}@${installed.manifest.version} does not satisfy ${optional.version}`,
          { packageId: manifest.id, dependency: optional.id }
        );
      }
    }

    for (const conflict of manifest.conflicts ?? []) {
      const installed = this.packages.get(conflict.id);
      if (installed && satisfies(installed.manifest.version, conflict.version)) {
        throw new CoreError("PACKAGE_CONFLICT", `Package ${manifest.id} conflicts with ${conflict.id}`, {
          packageId: manifest.id,
          conflict: conflict.id,
          range: conflict.version
        });
      }
    }

    if (manifest.runtime) {
      const runtime = this.packages.get(manifest.runtime.id);
      if (!runtime || runtime.manifest.kind !== "runtime") {
        throw new CoreError(
          "RUNTIME_MISSING",
          `Runtime ${manifest.runtime.id} is not installed`,
          { packageId: manifest.id, runtime: manifest.runtime.id }
        );
      }
      if (!satisfies(runtime.manifest.version, manifest.runtime.version)) {
        throw new CoreError(
          "RUNTIME_INCOMPATIBLE",
          `Runtime ${manifest.runtime.id}@${runtime.manifest.version} does not satisfy ${manifest.runtime.version}`,
          { packageId: manifest.id, runtime: manifest.runtime.id }
        );
      }
    }
  }
}
