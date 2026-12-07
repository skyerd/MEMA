/**
 * 文件名: runtime.ts
 * 描述: 声明式运行时装配；创建调用、接入调度器并在执行/出队前重查撤销与授权。
 */

import { CoreError } from "../../common/src/errors.js";
import { resourceMatches } from "../../core/src/permissions.js";
import type {
  DeclarativePlugin,
  EventDefinition,
  JsonValue,
  Manifest,
  ResourceDefinition,
  ToolDefinition
} from "../../spec/src/types.js";
import { DECLARATIVE_RUNTIME_ID } from "../../spec/src/validate.js";
import type {
  PluginActivation,
  PluginContext,
  PluginImplementation,
  ResourceHandler,
  ToolHandler
} from "../../core/src/kernel.js";
import type { LaneName, TaskScheduler } from "../../core/src/scheduler.js";
import type { DeclarativeExecutionBudget } from "./budget.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";
import { assertPlainJsonValue, isPlainObjectValue } from "./expression.js";
import {
  DeclarativeExecutor,
  type DeclarativeGuard,
  type DeclarativeHost,
  type DeclarativeLogger,
  type DeclarativeNetworkRequest
} from "./executor.js";
import {
  createInvocation,
  DeclarativeIdempotencyLedger,
  type DeclarativeCallerIdentity,
  type DeclarativeInvocation
} from "./invocation.js";
import type { DeclarativePlan, DeclarativeTriggerPlan } from "./plan.js";
import {
  capabilityCatalogFromRegistry,
  compileDeclarativePlugin,
  type CapabilityRegistryView
} from "./compiler.js";
import { DeclarativeResourceService } from "./resources.js";
import { DeclarativeTriggerEngine } from "./triggers.js";

/* -------------------------------------------------------------------------- */
/* 可注入调度器                                                              */
/* -------------------------------------------------------------------------- */

export interface DeclarativeJobContext {
  readonly taskId: string;
  readonly signal: AbortSignal;
}

export interface DeclarativeTaskHandle<T = unknown> {
  readonly id: string;
  readonly promise: Promise<T>;
  cancel(reason?: string): boolean;
}

export interface DeclarativeScheduler {
  submit<T>(options: {
    readonly timeoutMs?: number;
    readonly metadata?: Record<string, unknown>;
    readonly run: (context: DeclarativeJobContext) => Promise<T> | T;
  }): DeclarativeTaskHandle<T>;
}

/** 将现有 TaskScheduler 适配为声明式调度器；lane 可选，默认 normal。 */
export function schedulerFromTaskScheduler(
  scheduler: TaskScheduler,
  lane?: LaneName
): DeclarativeScheduler {
  return {
    submit<T>(options: {
      readonly timeoutMs?: number;
      readonly metadata?: Record<string, unknown>;
      readonly run: (context: DeclarativeJobContext) => Promise<T> | T;
    }): DeclarativeTaskHandle<T> {
      const handle = scheduler.submit<T>({
        ...(lane ? { lane } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.metadata ? { metadata: options.metadata } : {}),
        run: (context) => options.run({ taskId: context.taskId, signal: context.signal })
      });
      return {
        id: handle.id,
        promise: handle.promise,
        cancel: (reason?: string) => handle.cancel(reason)
      };
    }
  };
}

/* -------------------------------------------------------------------------- */
/* 权限/网络适配（结构化最小接口，避免耦合具体实现）                          */
/* -------------------------------------------------------------------------- */

export interface PermissionBrokerLike {
  getRevocationEpoch(): number;
  authorize(tokenId: string, request: { action: string; resource: string }): void;
}

export interface SessionCapabilityBrokerLike {
  authorize(tokenId: string, request: { action: string; resource: string }): void;
}

export interface RevocationEpochSource {
  getEpoch(): number;
}

export function guardFromPermissionBroker(
  broker: PermissionBrokerLike,
  tokenId: string
): DeclarativeGuard {
  return {
    getRevocationEpoch: () => broker.getRevocationEpoch(),
    authorize: (request) => broker.authorize(tokenId, {
      action: request.action,
      resource: request.resource
    })
  };
}

export function guardFromSessionCapability(
  broker: SessionCapabilityBrokerLike,
  tokenId: string,
  revocations: RevocationEpochSource
): DeclarativeGuard {
  return {
    getRevocationEpoch: () => revocations.getEpoch(),
    authorize: (request) => broker.authorize(tokenId, {
      action: request.action,
      resource: request.resource
    })
  };
}

export interface NetworkProxyLike {
  request(request: {
    method: DeclarativeNetworkRequest["method"];
    origin: string;
    pathAndQuery: string;
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    bodyBase64: string;
    truncated: boolean;
  }>;
}

/** 将现有 NetworkProxy 适配为声明式网络调用；pathAndQuery 必须是字符串。 */
export function networkInvokerFromProxy(
  proxy: NetworkProxyLike
): (request: DeclarativeNetworkRequest) => Promise<JsonValue> {
  return async (request) => {
    if (typeof request.pathAndQuery !== "string") {
      throw declarativeError(
        CODES.INVALID_OPERAND,
        "http.request pathAndQuery must evaluate to a string",
        "#",
        { stepId: request.stepId }
      );
    }
    const response = await proxy.request({
      method: request.method,
      origin: request.origin,
      pathAndQuery: request.pathAndQuery
    });
    return {
      status: response.status,
      headers: response.headers,
      bodyBase64: response.bodyBase64,
      truncated: response.truncated
    };
  };
}

/* -------------------------------------------------------------------------- */
/* 运行时                                                                     */
/* -------------------------------------------------------------------------- */

export interface DeclarativeRuntimeOptions {
  readonly plan: DeclarativePlan;
  readonly host: DeclarativeHost;
  readonly guard: DeclarativeGuard;
  readonly scheduler?: DeclarativeScheduler;
  readonly ledger?: DeclarativeIdempotencyLedger;
  readonly clock?: () => number;
  readonly idFactory?: () => string;
  readonly policyBudget?: Partial<DeclarativeExecutionBudget>;
  readonly logger?: DeclarativeLogger;
  /** 调度器超时相对声明式截止时间的宽限，默认 1000ms。 */
  readonly schedulerGraceMs?: number;
}

export interface DeclarativeInvokeOptions {
  readonly toolId: string;
  readonly input: JsonValue;
  readonly caller: DeclarativeCallerIdentity;
  readonly invocationId?: string;
  readonly idempotencyKey?: string;
  readonly context?: Record<string, JsonValue>;
  readonly event?: JsonValue;
  readonly signal?: AbortSignal;
  readonly budget?: Partial<DeclarativeExecutionBudget>;
  readonly deadlineAt?: number;
}

export interface DeclarativeInvocationResult {
  readonly invocationId: string;
  readonly taskId?: string;
  readonly output: JsonValue;
}

const DEFAULT_SCHEDULER_GRACE_MS = 1_000;

export class DeclarativeRuntime {
  readonly plan: DeclarativePlan;
  private readonly host: DeclarativeHost;
  private readonly guard: DeclarativeGuard;
  private readonly scheduler?: DeclarativeScheduler;
  private readonly ledger: DeclarativeIdempotencyLedger;
  private readonly executor: DeclarativeExecutor;
  private readonly clock: () => number;
  private readonly idFactory?: () => string;
  private readonly policyBudget?: Partial<DeclarativeExecutionBudget>;
  private readonly schedulerGraceMs: number;

  constructor(options: DeclarativeRuntimeOptions) {
    this.plan = options.plan;
    this.host = options.host;
    this.guard = options.guard;
    this.scheduler = options.scheduler;
    this.ledger = options.ledger ?? new DeclarativeIdempotencyLedger();
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory;
    this.policyBudget = options.policyBudget;
    this.schedulerGraceMs = options.schedulerGraceMs ?? DEFAULT_SCHEDULER_GRACE_MS;
    this.executor = new DeclarativeExecutor({
      host: this.host,
      guard: this.guard,
      ledger: this.ledger,
      clock: this.clock,
      ...(options.logger ? { logger: options.logger } : {})
    });
  }

  async invoke(options: DeclarativeInvokeOptions): Promise<DeclarativeInvocationResult> {
    const invocation = createInvocation({
      plan: this.plan,
      toolId: options.toolId,
      input: options.input,
      caller: options.caller,
      revocationEpoch: this.currentEpoch(),
      ...(this.policyBudget ? { policyBudget: this.policyBudget } : {}),
      ...(options.budget ? { budget: options.budget } : {}),
      ...(options.context ? { context: options.context } : {}),
      ...(options.event !== undefined ? { event: options.event } : {}),
      ...(options.invocationId ? { invocationId: options.invocationId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
      clock: this.clock,
      ...(this.idFactory ? { idFactory: this.idFactory } : {})
    });

    // 入队前：确认当前授权仍有效。
    this.assertEpoch(invocation);

    if (!this.scheduler) {
      const output = await this.executor.execute(this.plan, invocation, {
        ...(options.signal ? { signal: options.signal } : {})
      });
      return { invocationId: invocation.invocationId, output };
    }

    const handle = this.scheduler.submit<JsonValue>({
      timeoutMs: invocation.budget.timeoutMs + this.schedulerGraceMs,
      metadata: {
        invocationId: invocation.invocationId,
        toolId: invocation.toolId,
        planDigest: this.plan.planDigest
      },
      run: async (context) => {
        // 出队前：再次确认撤销纪元未变化。
        this.assertEpoch(invocation);
        return this.executor.execute(this.plan, invocation, { signal: context.signal });
      }
    });

    const onAbort = (): void => {
      handle.cancel("Declarative invocation cancelled");
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const output = await handle.promise;
      return { invocationId: invocation.invocationId, taskId: handle.id, output };
    } catch (error) {
      throw mapSchedulerError(error);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  getLedger(): DeclarativeIdempotencyLedger {
    return this.ledger;
  }

  private currentEpoch(): number {
    try {
      return this.guard.getRevocationEpoch();
    } catch (error) {
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        "Revocation epoch is unavailable",
        "#",
        { causeCode: error instanceof CoreError ? error.code : "UNKNOWN" }
      );
    }
  }

  private assertEpoch(invocation: DeclarativeInvocation): void {
    const current = this.currentEpoch();
    if (current !== invocation.revocationEpoch) {
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        "Invocation authorization was revoked",
        "#",
        {
          reason: "REVOCATION_EPOCH_CHANGED",
          expected: invocation.revocationEpoch,
          actual: current
        }
      );
    }
  }
}

function mapSchedulerError(error: unknown): unknown {
  if (error instanceof CoreError) {
    if (error.code === "TASK_TIMEOUT") {
      return declarativeError(
        CODES.EXECUTION_TIMEOUT,
        "Execution timed out in scheduler",
        "#",
        { causeCode: error.code }
      );
    }
    if (error.code === "TASK_CANCELLED") {
      return declarativeError(CODES.CANCELLED, "Execution was cancelled", "#", {
        causeCode: error.code
      });
    }
  }
  return error;
}

/* -------------------------------------------------------------------------- */
/* 声明式 Runtime 装配：把 plan 适配为 Core PluginImplementation              */
/* -------------------------------------------------------------------------- */

export interface DeclarativeRuntimeEntry {
  readonly plugin: DeclarativePlugin;
  readonly templates?: Readonly<Record<string, string>>;
}

export interface DeclarativeCapabilitySource {
  getTool(id: string): { manifest: Manifest; definition: ToolDefinition } | undefined;
  getResource(id: string): { manifest: Manifest; definition: ResourceDefinition } | undefined;
  getEvent(id: string): { manifest: Manifest; definition: EventDefinition } | undefined;
}

export interface DeclarativePermissionGrantView {
  readonly action: string;
  readonly resource: string;
  readonly revoked: boolean;
  readonly expiresAt: number;
  readonly remainingUses?: number | null;
  readonly sourceDigest?: string;
}

export interface DeclarativePermissionPort {
  getRevocationEpoch(): number;
  listGrants(subjectId?: string): ReadonlyArray<DeclarativePermissionGrantView>;
}

export interface DeclarativeRuntimeAdapterContext {
  readonly manifest: Manifest;
  readonly entry: unknown;
  readonly capabilities: DeclarativeCapabilitySource;
  readonly permissions: DeclarativePermissionPort;
  readonly sourceDigest?: string;
  readonly clock?: () => number;
  /**
   * 宿主真实提供的协议版本。
   *
   * 不能拿 `manifest.coreApi` 顶替：那只是插件"声明它需要什么"，
   * 用它当宿主版本会同时放行两种情况——插件以为宿主支持 1.0 却引用了 1.2 的能力，
   * 以及宿主明明只到 1.0 却被当成 1.2。缺省回落到 coreApi 只为兼容旧调用方。
   */
  readonly hostApi?: string;
}

export interface DeclarativeRuntimeAdapter {
  readonly runtimeId: string;
  createImplementation(context: DeclarativeRuntimeAdapterContext): PluginImplementation;
}

/** 由 Host 权限代理派生的只读预检守卫：不重复执行副作用，只校验授权存在。 */
export function guardFromPermissionPort(
  port: DeclarativePermissionPort,
  subjectId: string,
  sourceDigest?: string
): DeclarativeGuard {
  return {
    getRevocationEpoch: () => port.getRevocationEpoch(),
    authorize: (request) => {
      const now = Date.now();
      const allowed = port.listGrants(subjectId).some((grant) => {
        if (grant.revoked || grant.expiresAt <= now) return false;
        if (grant.remainingUses !== undefined && grant.remainingUses !== null && grant.remainingUses <= 0) {
          return false;
        }
        if (sourceDigest !== undefined && grant.sourceDigest !== sourceDigest) return false;
        if (grant.action !== request.action) return false;
        try {
          return resourceMatches(grant.resource, request.resource);
        } catch {
          return false;
        }
      });
      if (!allowed) {
        throw new CoreError(
          "PERMISSION_DENIED",
          `Permission denied for ${request.action} on ${request.resource}`,
          { subjectId, action: request.action, resource: request.resource }
        );
      }
    }
  };
}

function parseRuntimeEntry(entry: unknown): DeclarativeRuntimeEntry {
  if (
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as { plugin?: unknown }).plugin === "object" &&
    (entry as { plugin?: unknown }).plugin !== null
  ) {
    return entry as DeclarativeRuntimeEntry;
  }
  throw declarativeError(
    CODES.INVALID_PLUGIN,
    "Declarative runtime entry must contain a parsed plugin.json",
    "#/entry"
  );
}

function renderPromptTemplate(
  template: string,
  vars: JsonValue
): JsonValue {
  const object = isPlainObjectValue(vars) ? vars : {};
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(object, key)) return "";
    const value = object[key];
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

export interface DeclarativeRuntimeAdapterOptions {
  /** deactivate 等待在途调用的上限；超时只停止等待，不宣称外部操作已撤销。 */
  readonly deactivationTimeoutMs?: number;
}

const DEFAULT_DEACTIVATION_TIMEOUT_MS = 1_000;

function lifecycleCancelled(): CoreError {
  return declarativeError(
    CODES.CANCELLED,
    "Declarative activation is not accepting invocations",
    "#/lifecycle"
  );
}

function mergeActivationSignal(
  activationSignal: AbortSignal,
  contextSignal?: AbortSignal
): AbortSignal {
  if (!contextSignal || contextSignal === activationSignal) return activationSignal;
  return AbortSignal.any([activationSignal, contextSignal]);
}

/** 单次 activate 的独立取消域与在途集合。 */
class DeclarativeActivationScope {
  private readonly controller = new AbortController();
  private readonly inflight = new Set<Promise<unknown>>();
  private accepting = true;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  assertActive(): void {
    if (!this.accepting || this.signal.aborted) throw lifecycleCancelled();
  }

  invoke<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    contextSignal?: AbortSignal
  ): Promise<T> {
    if (!this.accepting || this.signal.aborted || contextSignal?.aborted) {
      return Promise.reject(lifecycleCancelled());
    }
    const signal = mergeActivationSignal(this.signal, contextSignal);
    const invocation = Promise.resolve().then(() => {
      // 关闭与排队到微任务之间可能交错，真正分派前必须再检查一次。
      this.assertActive();
      if (signal.aborted) throw lifecycleCancelled();
      return operation(signal);
    });
    this.inflight.add(invocation);
    const settled = (): void => {
      this.inflight.delete(invocation);
    };
    void invocation.then(settled, settled);
    return invocation;
  }

  close(): void {
    this.accepting = false;
  }

  abort(): void {
    this.controller.abort();
  }

  /** 只等待协作收敛；不强制终止或回滚已经分派的 Provider/外部操作。 */
  async drain(timeoutMs: number): Promise<void> {
    const pending = [...this.inflight];
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([
        Promise.allSettled(pending).then(() => undefined),
        timeout
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

class DeclarativeActivationOperation {
  readonly scope = new DeclarativeActivationScope();
  readonly subscriptions = new Set<{ dispose(): void }>();
  readonly promise: Promise<PluginActivation>;
  triggerEngine?: DeclarativeTriggerEngine;
  cleanupPromise?: Promise<void>;

  constructor(
    start: (operation: DeclarativeActivationOperation) => Promise<PluginActivation>
  ) {
    // 延迟到微任务，确保 current 已指向本操作；停用可与启动安全交错。
    this.promise = Promise.resolve().then(() => start(this));
  }
}

interface DeclarativeLifecycleOptions {
  readonly manifest: Manifest;
  readonly plan: DeclarativePlan;
  readonly templates: Readonly<Record<string, string>>;
  readonly guard: DeclarativeGuard;
  readonly clock: () => number;
  readonly ledger: DeclarativeIdempotencyLedger;
  readonly capabilities: DeclarativeCapabilitySource;
  readonly deactivationTimeoutMs: number;
}

class DeclarativePluginLifecycle {
  private current?: DeclarativeActivationOperation;

  constructor(private readonly options: DeclarativeLifecycleOptions) {}

  activate(pluginContext: PluginContext): Promise<PluginActivation> {
    // 活跃、启动中、清理中的同一操作均共享；停用后才创建新的取消域。
    if (this.current) return this.current.promise;
    const operation = new DeclarativeActivationOperation((created) =>
      this.startActivation(created, pluginContext)
    );
    this.current = operation;
    return operation.promise;
  }

  deactivate(): Promise<void> {
    return this.current ? this.stopActivation(this.current) : Promise.resolve();
  }

  private async startActivation(
    operation: DeclarativeActivationOperation,
    pluginContext: PluginContext
  ): Promise<PluginActivation> {
    try {
      operation.scope.assertActive();
      const { runtime, resourceService } = this.createExecution(operation, pluginContext);
      const tools = this.createTools(operation, runtime);
      const resources = this.createResources(operation, resourceService);
      await this.startTriggers(operation, pluginContext, runtime);
      operation.scope.assertActive();
      return {
        tools,
        resources,
        deactivate: () => this.stopActivation(operation)
      };
    } catch (error) {
      await this.stopActivation(operation);
      throw error;
    }
  }

  private createExecution(
    operation: DeclarativeActivationOperation,
    pluginContext: PluginContext
  ): {
    runtime: DeclarativeRuntime;
    resourceService: DeclarativeResourceService;
  } {
    const { manifest, plan, templates, guard, clock, ledger } = this.options;
    const resolvers = Object.fromEntries(
      Object.keys(plan.resourcePlans ?? {}).map((resourceId) => [
        resourceId,
        async (
          _id: string,
          query: { offset?: number; limit?: number }
        ): Promise<JsonValue> => {
          const result = await operation.scope.invoke((signal) =>
            runtime.invoke({
              toolId: resourceId,
              input: { ...query },
              caller: { subjectId: manifest.id },
              signal
            })
          );
          return result.output;
        }
      ])
    );
    const resourceService = new DeclarativeResourceService({
      resources: plan.resources,
      resolvers,
      external: async (resourceId) =>
        assertPlainJsonValue(
          await pluginContext.resources.read(resourceId, `capability/${resourceId}`),
          `resource/${resourceId}`
        )
    });
    const host = this.createHost(pluginContext, resourceService, templates);
    const runtime = new DeclarativeRuntime({ plan, host, guard, ledger, clock });
    return { runtime, resourceService };
  }

  private createHost(
    pluginContext: PluginContext,
    resourceService: DeclarativeResourceService,
    templates: Readonly<Record<string, string>>
  ): DeclarativeHost {
    return {
      invokeCapability: async (request) =>
        assertPlainJsonValue(
          await pluginContext.capabilities.invoke(request.toolId, request.input),
          `capability/${request.toolId}/output`,
          { maxArrayLength: 4_096, maxObjectKeys: 1_024 }
        ),
      readResource: async (request) =>
        resourceService.read(request.resourceId, request.resource),
      requestNetwork: async () => {
        throw declarativeError(
          CODES.FEATURE_UNSUPPORTED,
          "Network is not wired for declarative plugins in the reference host",
          "#/network"
        );
      },
      publishEvent: async (request) => {
        await pluginContext.events.publish(request.topic, request.payload);
      },
      renderPrompt: async (request) => {
        const body = templates[request.template];
        if (body === undefined) return { template: request.template, vars: request.vars };
        return renderPromptTemplate(body, request.vars);
      }
    };
  }

  private createTools(
    operation: DeclarativeActivationOperation,
    runtime: DeclarativeRuntime
  ): Record<string, ToolHandler> {
    const tools: Record<string, ToolHandler> = {};
    for (const toolId of Object.keys(this.options.plan.tools)) {
      tools[toolId] = async (input: unknown, toolContext) => {
        const result = await operation.scope.invoke(
          (signal) => runtime.invoke({
            toolId,
            input: assertPlainJsonValue(input ?? null, `tool/${toolId}/input`),
            caller: { subjectId: this.options.manifest.id },
            signal
          }),
          toolContext.signal
        );
        return result.output;
      };
    }
    return tools;
  }

  private createResources(
    operation: DeclarativeActivationOperation,
    resourceService: DeclarativeResourceService
  ): Record<string, ResourceHandler> {
    const resources: Record<string, ResourceHandler> = {};
    for (const resourceId of Object.keys(this.options.plan.resources)) {
      resources[resourceId] = async (resource, resourceContext) =>
        operation.scope.invoke(
          () => resourceService.read(resourceId, resource),
          resourceContext.signal
        );
    }
    return resources;
  }

  private async startTriggers(
    operation: DeclarativeActivationOperation,
    pluginContext: PluginContext,
    runtime: DeclarativeRuntime
  ): Promise<void> {
    const { plan, guard, clock, manifest, capabilities } = this.options;
    if (plan.triggers.length === 0) return;
    const engine = new DeclarativeTriggerEngine({
      triggers: plan.triggers,
      guard,
      clock,
      events: {
        subscribe: (topics, handler) => {
          operation.scope.assertActive();
          const subscription = pluginContext.events.subscribe(topics, (envelope) => {
            handler(envelope as unknown as { topic?: string; [key: string]: unknown });
          });
          const tracked = {
            dispose: (): void => {
              if (!operation.subscriptions.delete(tracked)) return;
              subscription.dispose();
            }
          };
          operation.subscriptions.add(tracked);
          try {
            operation.scope.assertActive();
          } catch (error) {
            tracked.dispose();
            throw error;
          }
          return tracked;
        }
      },
      isEventRegistered: (topic: string) => capabilities.getEvent(topic) !== undefined,
      invoke: async (invocation) => {
        await operation.scope.invoke((signal) =>
          runtime.invoke({
            toolId: invocation.toolId,
            input: invocation.input,
            caller: { subjectId: manifest.id },
            event: invocation.event,
            invocationId: invocation.invocationId,
            idempotencyKey: invocation.idempotencyKey,
            context: { triggerId: invocation.triggerId },
            signal
          })
        );
      }
    });
    operation.triggerEngine = engine;
    await engine.start();
  }

  private stopActivation(operation: DeclarativeActivationOperation): Promise<void> {
    if (operation.cleanupPromise) return operation.cleanupPromise;

    // 顺序固定：先停新调用和 Trigger，再协作取消并限时等待在途调用。
    operation.scope.close();
    operation.triggerEngine?.stop();
    for (const subscription of [...operation.subscriptions]) subscription.dispose();
    operation.subscriptions.clear();
    operation.scope.abort();
    operation.cleanupPromise = operation.scope
      .drain(this.options.deactivationTimeoutMs)
      .finally(() => {
        if (this.current === operation) this.current = undefined;
      });
    return operation.cleanupPromise;
  }
}

function normalizeDeactivationTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_DEACTIVATION_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CoreError(
      "INVALID_ARGUMENT",
      "deactivationTimeoutMs must be a non-negative safe integer",
      { deactivationTimeoutMs: value }
    );
  }
  return value;
}

/**
 * 创建声明式 Runtime 适配器，供 Kernel 在 manifest.runtime=declarative 时装配。
 * 不导入任何插件包内代码：插件只提供 plugin.json 与 templates。
 */
export function createDeclarativeRuntimeAdapter(
  options: DeclarativeRuntimeAdapterOptions = {}
): DeclarativeRuntimeAdapter {
  const deactivationTimeoutMs = normalizeDeactivationTimeout(options.deactivationTimeoutMs);
  return {
    runtimeId: DECLARATIVE_RUNTIME_ID,
    createImplementation(context: DeclarativeRuntimeAdapterContext): PluginImplementation {
      const entry = parseRuntimeEntry(context.entry);
      const manifest = context.manifest;
      const plan = compileDeclarativePlugin(entry.plugin, {
        manifest,
        catalog: capabilityCatalogFromRegistry(context.capabilities as CapabilityRegistryView),
        hostApi: context.hostApi ?? manifest.coreApi
      });
      const guard = guardFromPermissionPort(
        context.permissions,
        manifest.id,
        context.sourceDigest
      );
      const lifecycle = new DeclarativePluginLifecycle({
        manifest,
        plan,
        templates: entry.templates ?? {},
        guard,
        clock: context.clock ?? (() => Date.now()),
        ledger: new DeclarativeIdempotencyLedger(),
        capabilities: context.capabilities,
        deactivationTimeoutMs
      });
      return {
        activate: (pluginContext) => lifecycle.activate(pluginContext),
        deactivate: () => lifecycle.deactivate()
      };
    }
  };
}
