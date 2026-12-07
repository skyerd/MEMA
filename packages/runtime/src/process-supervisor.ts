/**
 * 文件名: process-supervisor.ts
 * 描述: Host 侧的 Worker 子进程生命周期、通道身份绑定、IPC 校验和请求去重。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "../../common/src/canonical-json.js";
import { CoreError, toCoreError } from "../../common/src/errors.js";
import type { EventBus, EventEnvelope } from "../../core/src/events.js";
import type { TaskScheduler } from "../../core/src/scheduler.js";
import type { Manifest } from "../../spec/src/types.js";
import { validateManifest } from "../../spec/src/validate.js";
import {
  IPC_PROTOCOL,
  IPC_VERSION,
  IpcRequestLedger,
  ipcRequestDigest,
  validateIpcMessage,
  type IpcEvent,
  type IpcRequest,
  type IpcResponse,
  type TaskCancelAck,
  type TaskCancelParams,
  type TaskRunAck,
  type TaskRunParams
} from "./ipc-protocol.js";
import {
  isolationAdapterFor,
  type IsolationMode
} from "./os-isolation-adapter.js";
import {
  mergeWorkerLimits,
  type WorkerResourceLimits
} from "./resource-governor.js";
import {
  assertMessageIdentity,
  resolveWorkerPrincipal,
  type WorkerIdentityMode,
  type WorkerPrincipal
} from "./worker-principal.js";
import {
  WorkerEventBridge,
  type EventDeliverAck,
  type WorkerEventBridgeLimits,
  type WorkerEventTopicRegistry
} from "./worker-event-bridge.js";
import {
  WorkerTaskBridge,
  type WorkerTaskBridgeLimits
} from "./worker-task-bridge.js";

const BOOTSTRAP_PATH = fileURLToPath(
  new URL("../bootstrap/worker-bootstrap.mjs", import.meta.url)
);

export interface WorkerHandlers {
  onCapabilityInvoke?: (params: {
    toolId: string;
    input: unknown;
    resource: string | null;
    principal: WorkerPrincipal;
  }) => Promise<unknown>;
  onResourceRead?: (params: {
    resourceId: string;
    resource: string;
    principal: WorkerPrincipal;
  }) => Promise<unknown>;
  onEventPublish?: (params: {
    topic: string;
    payload: unknown;
    principal: WorkerPrincipal;
  }) => Promise<unknown>;
  onEventSubscribe?: (params: {
    topics: string[];
    principal: WorkerPrincipal;
  }) => Promise<() => void>;
}

/**
 * Host 事件桥依赖。提供该对象后，event.subscribe/unsubscribe/publish
 * 由 WorkerEventBridge 完整实现；未提供时保留旧的 handlers 兼容路径。
 */
export interface WorkerEventHost {
  events: EventBus;
  topics: WorkerEventTopicRegistry;
  authorize: (action: string, resource: string) => void;
  getRevocationEpoch?: () => number;
  limits?: Partial<WorkerEventBridgeLimits>;
}

/**
 * Host 任务桥依赖。提供该对象后，task.submit/get/cancel/settled/progress
 * 由 WorkerTaskBridge 实现；未提供时任务方法保持不可用。
 */
export interface WorkerTaskHost {
  scheduler: TaskScheduler;
  limits?: Partial<WorkerTaskBridgeLimits>;
}

export interface WorkerProcessOptions {
  manifest: Manifest;
  packageRoot: string;
  entryModule: string;
  scratchRoot?: string;
  isolation?: IsolationMode;
  limits?: Partial<WorkerResourceLimits>;
  handlers?: WorkerHandlers;
  eventHost?: WorkerEventHost;
  taskHost?: WorkerTaskHost;
  sessionId?: string;
  revocationEpoch?: number;
  identityMode?: WorkerIdentityMode;
  principal?: Partial<WorkerPrincipal>;
  logger?: {
    debug(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
    error(message: string, details?: Record<string, unknown>): void;
  };
}

export type WorkerState = "created" | "starting" | "ready" | "active" | "stopping" | "stopped" | "failed";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
}

function jsonDetails(details: Record<string, unknown>): Record<string, JsonValue> {
  try {
    const serialized = JSON.stringify(details);
    if (serialized === undefined) return {};
    return JSON.parse(serialized) as Record<string, JsonValue>;
  } catch {
    return {};
  }
}

export class WorkerProcess {
  private readonly options: WorkerProcessOptions;
  private readonly limits: WorkerResourceLimits;
  private readonly sessionId: string;
  private readonly revocationEpoch: number;
  private readonly workerPrincipal: WorkerPrincipal;
  private readonly requestLedger: IpcRequestLedger;
  private readonly eventBridgeInstance?: WorkerEventBridge;
  private readonly taskBridgeInstance?: WorkerTaskBridge;
  private child?: ChildProcess;
  private scratchDirectory?: string;
  private currentState: WorkerState = "created";
  private readyPromise?: Promise<void>;
  private resolveReady?: () => void;
  private rejectReady?: (reason: unknown) => void;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly subscriptions = new Map<string, () => void>();
  private sequence = 0;
  private stdoutBytes = 0;
  private stderrBytes = 0;

  constructor(options: WorkerProcessOptions) {
    this.options = options;
    validateManifest(options.manifest);
    this.limits = mergeWorkerLimits(options.limits);
    this.sessionId =
      options.sessionId ??
      options.principal?.sessionId ??
      `worker-session-${randomUUID()}`;
    this.revocationEpoch =
      options.revocationEpoch ?? options.principal?.revocationEpoch ?? 0;
    this.workerPrincipal = resolveWorkerPrincipal({
      manifestId: options.manifest.id,
      sessionId: this.sessionId,
      revocationEpoch: this.revocationEpoch,
      mode: options.identityMode,
      principal: options.principal
    });
    this.requestLedger = new IpcRequestLedger();

    if (options.eventHost) {
      const host = options.eventHost;
      this.eventBridgeInstance = new WorkerEventBridge({
        principal: this.workerPrincipal,
        manifest: options.manifest,
        bus: host.events,
        topics: host.topics,
        authorize: host.authorize,
        assertActive: () => {
          if (this.currentState !== "ready" && this.currentState !== "active") {
            throw new CoreError("WORKER_STATE_INVALID", "Worker is not active", {
              state: this.currentState
            });
          }
        },
        getRevocationEpoch: host.getRevocationEpoch ?? (() => this.revocationEpoch),
        deliver: (params) => this.deliverForBridge(params),
        limits: host.limits,
        logger: options.logger
      });
    }

    if (options.taskHost) {
      const host = options.taskHost;
      this.taskBridgeInstance = new WorkerTaskBridge({
        principal: this.workerPrincipal,
        scheduler: host.scheduler,
        assertActive: () => {
          if (this.currentState !== "ready" && this.currentState !== "active") {
            throw new CoreError("WORKER_STATE_INVALID", "Worker is not active", {
              state: this.currentState
            });
          }
        },
        getRevocationEpoch: () => this.revocationEpoch,
        deliverRun: (params) => this.deliverTaskRun(params),
        deliverCancel: (params) => this.deliverTaskCancel(params),
        terminateWorker: (reason) => this.terminate(reason),
        limits: host.limits,
        logger: options.logger
      });
    }
  }

  get state(): WorkerState {
    return this.currentState;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get principal(): WorkerPrincipal {
    return this.workerPrincipal;
  }

  get eventBridge(): WorkerEventBridge | undefined {
    return this.eventBridgeInstance;
  }

  get taskBridge(): WorkerTaskBridge | undefined {
    return this.taskBridgeInstance;
  }

  async start(): Promise<void> {
    if (this.currentState !== "created") {
      throw new CoreError("WORKER_STATE_INVALID", `Cannot start worker in state ${this.currentState}`);
    }
    this.currentState = "starting";
    const adapter = isolationAdapterFor(this.options.isolation ?? "development-process");
    await adapter.assertAvailable();

    const scratchBase = this.options.scratchRoot ?? tmpdir();
    this.scratchDirectory = await mkdtemp(join(scratchBase, "insertall-worker-"));
    const environment = {
      ...adapter.prepareEnvironment({
        scratchDirectory: this.scratchDirectory,
        maxHeapMb: this.limits.maxHeapMb
      }),
      INSERTALL_WORKER_SESSION: this.sessionId,
      INSERTALL_REVOCATION_EPOCH: String(this.revocationEpoch)
    };

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    this.child = spawn(
      process.execPath,
      [
        "--no-addons",
        `--max-old-space-size=${this.limits.maxHeapMb}`,
        BOOTSTRAP_PATH
      ],
      {
        cwd: this.scratchDirectory,
        env: environment,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        serialization: "json"
      }
    );

    this.child.on("message", (message) => {
      void this.handleMessage(message);
    });
    this.child.on("error", (error) => {
      this.fail(new CoreError("WORKER_SPAWN_FAILED", "Worker process failed", {
        message: error.message
      }));
    });
    this.child.on("exit", (code, signal) => {
      const wasStopping = this.currentState === "stopping";
      this.currentState = wasStopping ? "stopped" : "failed";
      const error = new CoreError(
        wasStopping ? "WORKER_STOPPED" : "WORKER_EXITED",
        wasStopping ? "Worker stopped" : "Worker exited unexpectedly",
        { code, signal }
      );
      this.rejectReadyOnce(error);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
      this.requestLedger.clearSession(this.sessionId);
      this.disposeEventBridge();
      this.disposeTaskBridge("Worker exited");
    });
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBytes += chunk.length;
      if (this.stdoutBytes > this.limits.maxStdoutBytes) {
        this.fail(new CoreError("WORKER_RESOURCE_LIMIT", "Worker stdout exceeded limit"));
      }
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrBytes += chunk.length;
      if (this.stderrBytes > this.limits.maxStderrBytes) {
        this.fail(new CoreError("WORKER_RESOURCE_LIMIT", "Worker stderr exceeded limit"));
      }
    });

    await this.withTimeout(
      this.readyPromise,
      this.limits.activationTimeoutMs,
      "WORKER_HANDSHAKE_TIMEOUT",
      "Worker did not become ready"
    );
    this.currentState = "ready";

    await this.request("runtime.init", {
      entryModule: this.options.entryModule,
      packageRoot: this.options.packageRoot
    }, this.limits.activationTimeoutMs);
  }

  async activate(): Promise<{ tools: string[]; resources: string[] }> {
    this.assertState("ready");
    const result = (await this.request(
      "plugin.activate",
      {},
      this.limits.activationTimeoutMs,
      true
    )) as { tools?: unknown; resources?: unknown };
    const tools = Array.isArray(result.tools) ? result.tools.map(String).sort() : [];
    const resources = Array.isArray(result.resources)
      ? result.resources.map(String).sort()
      : [];
    const expectedTools = (this.options.manifest.provides?.tools ?? [])
      .map((tool) => tool.id)
      .sort();
    const expectedResources = (this.options.manifest.provides?.resources ?? [])
      .map((resource) => resource.id)
      .sort();
    if (
      JSON.stringify(tools) !== JSON.stringify(expectedTools) ||
      JSON.stringify(resources) !== JSON.stringify(expectedResources)
    ) {
      await this.terminate("handler mismatch");
      throw new CoreError(
        "WORKER_HANDLER_MISMATCH",
        "Worker activation handlers do not match manifest",
        { expectedTools, tools, expectedResources, resources }
      );
    }
    this.currentState = "active";
    return { tools, resources };
  }

  async invokeTool(
    toolId: string,
    input: unknown,
    timeoutMs = this.limits.defaultToolTimeoutMs
  ): Promise<unknown> {
    this.assertState("active");
    return this.request(
      "tool.invoke",
      { toolId, input: (input ?? null) as JsonValue },
      timeoutMs,
      true
    );
  }

  async readResource(resourceId: string, resource: string): Promise<unknown> {
    this.assertState("active");
    return this.request(
      "resource.read",
      { resourceId, resource },
      this.limits.defaultToolTimeoutMs,
      true
    );
  }

  async deliverEvent(
    subscriptionId: string,
    event: unknown,
    deliveryId = `manual-${String(++this.sequence).padStart(8, "0")}`
  ): Promise<EventDeliverAck> {
    this.assertState("active");
    return this.deliverForBridge({
      subscriptionId,
      deliveryId,
      event: event as EventEnvelope
    });
  }

  private async deliverForBridge(params: {
    subscriptionId: string;
    deliveryId: string;
    event: EventEnvelope;
  }): Promise<EventDeliverAck> {
    const result = (await this.request(
      "event.deliver",
      {
        subscriptionId: params.subscriptionId,
        deliveryId: params.deliveryId,
        event: params.event as unknown as JsonValue
      },
      this.limits.defaultToolTimeoutMs
    )) as Partial<EventDeliverAck> | undefined;

    if (
      !result ||
      result.deliveryId !== params.deliveryId ||
      result.status !== "handled"
    ) {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", "Worker returned an invalid delivery ACK", {
        subscriptionId: params.subscriptionId,
        deliveryId: params.deliveryId
      });
    }
    return {
      deliveryId: params.deliveryId,
      status: "handled",
      duplicate: result.duplicate === true
    };
  }

  private async deliverTaskRun(params: TaskRunParams): Promise<TaskRunAck> {
    const result = (await this.request(
      "task.run",
      {
        taskId: params.taskId,
        executionId: params.executionId,
        runKey: params.runKey,
        timeoutMs: params.timeoutMs
      },
      params.timeoutMs,
      true
    )) as Partial<TaskRunAck> | undefined;

    if (
      !result ||
      result.accepted !== true ||
      typeof result.taskId !== "string" ||
      typeof result.executionId !== "string"
    ) {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", "Worker returned an invalid task.run ACK", {
        taskId: params.taskId
      });
    }
    return {
      taskId: result.taskId,
      executionId: result.executionId,
      accepted: true,
      duplicate: result.duplicate === true
    };
  }

  private async deliverTaskCancel(params: TaskCancelParams): Promise<TaskCancelAck> {
    const result = (await this.request(
      "task.cancel",
      {
        taskId: params.taskId,
        ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
        ...(params.reason !== undefined ? { reason: params.reason } : {})
      },
      this.limits.defaultToolTimeoutMs
    )) as Partial<TaskCancelAck> | undefined;

    if (!result || typeof result.taskId !== "string" || typeof result.accepted !== "boolean") {
      throw new CoreError("WORKER_PROTOCOL_VIOLATION", "Worker returned an invalid task.cancel ACK", {
        taskId: params.taskId
      });
    }
    return {
      taskId: result.taskId,
      accepted: result.accepted,
      executionId: result.executionId,
      state: result.state
    };
  }

  private requireTaskBridge(): WorkerTaskBridge {
    if (!this.taskBridgeInstance) {
      throw new CoreError("TASKS_NOT_SUPPORTED", "Task execution is not available in this runtime");
    }
    return this.taskBridgeInstance;
  }

  async shutdown(): Promise<void> {
    if (!this.child || this.currentState === "stopped" || this.currentState === "failed") {
      this.disposeTaskBridge("Worker shutdown");
      return;
    }
    this.disposeEventBridge();
    this.currentState = "stopping";
    this.disposeTaskBridge("Worker shutdown");
    try {
      await this.request("runtime.shutdown", {}, this.limits.stopGraceMs);
    } catch {
      this.child.kill("SIGTERM");
    }
    await this.waitForExit(this.limits.stopGraceMs);
    if (this.child.exitCode === null) {
      this.child.kill("SIGKILL");
      await this.waitForExit(this.limits.stopGraceMs);
    }
    await this.cleanupScratch();
  }

  async terminate(reason = "terminated"): Promise<void> {
    if (!this.child || this.currentState === "stopped") {
      this.disposeEventBridge();
      this.disposeTaskBridge(reason);
      return;
    }
    this.disposeEventBridge();
    this.disposeTaskBridge(reason);
    this.currentState = "stopping";
    this.child.kill("SIGTERM");
    await this.waitForExit(this.limits.stopGraceMs);
    if (this.child.exitCode === null) {
      this.child.kill("SIGKILL");
      await this.waitForExit(this.limits.stopGraceMs);
    }
    this.options.logger?.warn("Worker terminated", { reason, pid: this.pid });
    await this.cleanupScratch();
  }

  private async request(
    method: IpcRequest["method"],
    params: Record<string, unknown>,
    timeoutMs: number,
    failOnTimeout = false
  ): Promise<unknown> {
    if (!this.child?.connected) {
      throw new CoreError("WORKER_NOT_CONNECTED", "Worker IPC channel is not connected");
    }
    if (this.pending.size >= this.limits.maxPendingRequests) {
      throw new CoreError("WORKER_PENDING_LIMIT", "Too many pending worker requests");
    }

    const id = `host-${String(++this.sequence).padStart(16, "0")}`;
    const message: IpcRequest = {
      protocol: IPC_PROTOCOL,
      version: IPC_VERSION,
      type: "request",
      id,
      method,
      params: params as JsonValue,
      sessionId: this.sessionId,
      deadlineAt: Date.now() + timeoutMs,
      revocationEpoch: this.revocationEpoch
    };
    validateIpcMessage(message, "host-to-worker", this.limits.maxIpcBytes);

    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const timeoutError = new CoreError(
          "WORKER_TIMEOUT",
          `Worker request timed out: ${method}`,
          { method, timeoutMs }
        );
        reject(timeoutError);
        if (failOnTimeout) void this.terminate("request timeout");
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });

    this.child.send(message);
    return promise;
  }

  private async handleMessage(raw: unknown): Promise<void> {
    let message;
    try {
      message = validateIpcMessage(raw, "worker-to-host", this.limits.maxIpcBytes);
    } catch (error) {
      this.fail(toCoreError(error, "WORKER_PROTOCOL_VIOLATION"));
      return;
    }

    if (message.type === "response") {
      this.handleResponse(message);
      return;
    }

    if (message.type === "event") {
      if (!this.isBoundSession(message.sessionId)) {
        this.options.logger?.warn("Ignoring IPC event from another session", {
          event: message.event
        });
        return;
      }
      try {
        assertMessageIdentity(message, this.workerPrincipal);
      } catch (error) {
        this.options.logger?.warn("Ignoring IPC event with mismatched identity", {
          event: message.event,
          code: toCoreError(error).code
        });
        return;
      }
      this.handleEvent(message);
      return;
    }

    if (!this.isBoundSession(message.sessionId)) {
      this.sendResponse(
        this.errorResponse(
          message.id,
          new CoreError("CALLER_IDENTITY_UNTRUSTED", "IPC request session does not match channel", {
            field: "sessionId"
          })
        )
      );
      return;
    }
    try {
      assertMessageIdentity(message, this.workerPrincipal);
    } catch (error) {
      this.sendResponse(this.errorResponse(message.id, error));
      return;
    }

    await this.handleWorkerRequest(message);
  }

  private isBoundSession(sessionId: string): boolean {
    return sessionId === this.sessionId;
  }

  private handleResponse(message: IpcResponse): void {
    if (!this.isBoundSession(message.sessionId)) {
      this.options.logger?.warn("Ignoring IPC response from another session", {
        id: message.id
      });
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(
        new CoreError(
          message.error?.code ?? "WORKER_REQUEST_FAILED",
          message.error?.message ?? "Worker request failed",
          message.error?.details ?? {}
        )
      );
    }
  }

  private handleEvent(message: IpcEvent): void {
    switch (message.event) {
      case "runtime.ready":
        this.resolveReady?.();
        this.resolveReady = undefined;
        break;
      case "event.emit": {
        const payload = message.payload as
          | { level?: string; message?: string; details?: unknown }
          | undefined;
        this.options.logger?.debug(payload?.message ?? "worker event", {
          level: payload?.level,
          details: payload?.details
        });
        break;
      }
      case "runtime.error":
        this.fail(
          new CoreError("WORKER_RUNTIME_ERROR", "Worker reported a runtime error", {
            payload: message.payload
          })
        );
        break;
      case "task.progress":
        if (this.taskBridgeInstance) {
          try {
            this.taskBridgeInstance.receiveProgress(message.payload);
          } catch (error) {
            this.options.logger?.warn("Rejected task progress event", {
              code: toCoreError(error).code
            });
          }
        }
        break;
      default:
        break;
    }
  }

  private async handleWorkerRequest(message: IpcRequest): Promise<void> {
    let digest: string;
    try {
      digest = ipcRequestDigest(message);
    } catch (error) {
      this.sendResponse(
        this.errorResponse(message.id, toCoreError(error, "IPC_PAYLOAD_NOT_SERIALIZABLE"))
      );
      return;
    }

    let entry;
    try {
      entry = this.requestLedger.begin(this.sessionId, message.id, digest);
    } catch (error) {
      this.sendResponse(this.errorResponse(message.id, error));
      return;
    }

    if (entry.kind === "done") {
      this.sendResponse(entry.response);
      return;
    }
    if (entry.kind === "in-flight") {
      const shared = await entry.result;
      this.sendResponse(shared);
      return;
    }

    const response = await this.executeWorkerRequest(message);
    this.requestLedger.complete(this.sessionId, message.id, response);
    this.sendResponse(response);
  }

  private async executeWorkerRequest(message: IpcRequest): Promise<IpcResponse> {
    try {
      let result: unknown;
      const params = (message.params ?? {}) as Record<string, unknown>;
      switch (message.method) {
        case "capability.invoke":
          if (!this.options.handlers?.onCapabilityInvoke) {
            throw new CoreError("CAPABILITY_BROKER_UNAVAILABLE", "Capability broker is unavailable");
          }
          result = await this.options.handlers.onCapabilityInvoke({
            toolId: String(params.toolId),
            input: params.input,
            resource: typeof params.resource === "string" ? params.resource : null,
            principal: this.workerPrincipal
          });
          break;
        case "resource.read":
          if (!this.options.handlers?.onResourceRead) {
            throw new CoreError("RESOURCE_BROKER_UNAVAILABLE", "Resource broker is unavailable");
          }
          result = await this.options.handlers.onResourceRead({
            resourceId: String(params.resourceId),
            resource: String(params.resource),
            principal: this.workerPrincipal
          });
          break;
        case "event.publish":
          if (this.eventBridgeInstance) {
            result = await this.eventBridgeInstance.publish(params);
            break;
          }
          if (!this.options.handlers?.onEventPublish) {
            throw new CoreError("EVENT_BROKER_UNAVAILABLE", "Event broker is unavailable");
          }
          result = await this.options.handlers.onEventPublish({
            topic: String(params.topic),
            payload: params.payload,
            principal: this.workerPrincipal
          });
          break;
        case "event.subscribe": {
          if (this.eventBridgeInstance) {
            result = await this.eventBridgeInstance.subscribe(params);
            break;
          }
          if (!this.options.handlers?.onEventSubscribe) {
            throw new CoreError("EVENT_BROKER_UNAVAILABLE", "Event broker is unavailable");
          }
          const subscriptionId = String(params.subscriptionId);
          const dispose = await this.options.handlers.onEventSubscribe({
            topics: Array.isArray(params.topics) ? params.topics.map(String) : [],
            principal: this.workerPrincipal
          });
          this.subscriptions.set(subscriptionId, dispose);
          result = { subscriptionId };
          break;
        }
        case "event.unsubscribe": {
          if (this.eventBridgeInstance) {
            result = await this.eventBridgeInstance.unsubscribe(params);
            break;
          }
          const subscriptionId = String(params.subscriptionId);
          this.subscriptions.get(subscriptionId)?.();
          this.subscriptions.delete(subscriptionId);
          result = { unsubscribed: true };
          break;
        }
        case "task.submit":
          result = await this.requireTaskBridge().submit(params);
          break;
        case "task.get":
          result = this.requireTaskBridge().get(params);
          break;
        case "task.cancel":
          result = await this.requireTaskBridge().cancel(params);
          break;
        case "task.settled":
          result = this.requireTaskBridge().settle(params);
          break;
        case "log.write":
          result = { accepted: true };
          break;
        default:
          throw new CoreError("WORKER_PROTOCOL_VIOLATION", `Unknown worker method: ${message.method}`);
      }
      return this.successResponse(message.id, result);
    } catch (error) {
      return this.errorResponse(message.id, error);
    }
  }

  private successResponse(id: string, result: unknown): IpcResponse {
    return {
      protocol: IPC_PROTOCOL,
      version: IPC_VERSION,
      type: "response",
      id,
      ok: true,
      sessionId: this.sessionId,
      result: (result ?? null) as JsonValue
    };
  }

  private errorResponse(id: string, error: unknown): IpcResponse {
    const coreError = toCoreError(error);
    return {
      protocol: IPC_PROTOCOL,
      version: IPC_VERSION,
      type: "response",
      id,
      ok: false,
      sessionId: this.sessionId,
      error: {
        code: coreError.code,
        message: coreError.message,
        details: jsonDetails(coreError.details)
      }
    };
  }

  private sendResponse(response: IpcResponse): void {
    if (!this.child?.connected) return;
    try {
      validateIpcMessage(response, "host-to-worker", this.limits.maxIpcBytes);
      this.child.send(response);
    } catch (error) {
      const failure = this.errorResponse(
        response.id,
        toCoreError(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
      );
      try {
        validateIpcMessage(failure, "host-to-worker", this.limits.maxIpcBytes);
        this.child.send(failure);
      } catch {
        this.options.logger?.warn("Failed to send IPC error response", { id: response.id });
      }
    }
  }

  private fail(error: CoreError): void {
    this.options.logger?.error("Worker failure", error.toDiagnostic() as unknown as Record<string, unknown>);
    this.disposeEventBridge();
    this.disposeTaskBridge("Worker failure");
    this.currentState = "failed";
    this.rejectReadyOnce(error);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    void this.terminate("worker failure");
  }

  private disposeEventBridge(): void {
    this.eventBridgeInstance?.dispose();
    for (const dispose of this.subscriptions.values()) dispose();
    this.subscriptions.clear();
  }

  private disposeTaskBridge(reason?: string): void {
    this.taskBridgeInstance?.dispose(reason);
  }

  private rejectReadyOnce(error: unknown): void {
    this.rejectReady?.(error);
    this.rejectReady = undefined;
  }

  private assertState(expected: WorkerState): void {
    if (this.currentState !== expected) {
      throw new CoreError("WORKER_STATE_INVALID", `Worker is not ${expected}`, {
        state: this.currentState,
        expected
      });
    }
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    code: string,
    message: string
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new CoreError(code, message, { timeoutMs })), timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async waitForExit(timeoutMs: number): Promise<void> {
    if (!this.child || this.child.exitCode !== null) return;
    await Promise.race([
      new Promise<void>((resolve) => this.child?.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
    ]);
  }

  private async cleanupScratch(): Promise<void> {
    if (!this.scratchDirectory) return;
    await rm(this.scratchDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}