/**
 * 文件名: worker-task-bridge.ts
 * 描述: Host 侧双向任务桥：TaskRecord、幂等提交、外部终态、取消/超时/进度与失联语义。
 */
import { createHash } from "node:crypto";
import { canonicalizeJson } from "../../common/src/canonical-json.js";
import type { JsonValue } from "../../common/src/canonical-json.js";
import { CoreError, toCoreError } from "../../common/src/errors.js";
import type { LaneName, TaskScheduler, TaskState } from "../../core/src/scheduler.js";
import type {
  IpcResponse,
  TaskCancelAck,
  TaskCancelParams,
  TaskDispatchState,
  TaskOutcome,
  TaskOutcomeCertainty,
  TaskProgressPayload,
  TaskRecordView,
  TaskRunAck,
  TaskRunParams,
  TaskSettledAck,
  TaskSettledParams,
  TaskSubmitParams
} from "./ipc-protocol.js";
import type { WorkerPrincipal } from "./worker-principal.js";

export interface WorkerTaskBridgeLimits {
  cancelGraceMs: number;
  runAckTimeoutMs: number;
  maxRecords: number;
  /** 终态记录在容量回收时的保留窗口；窗口外的记录优先淘汰。 */
  terminalRetentionMs: number;
}

export const DEFAULT_WORKER_TASK_BRIDGE_LIMITS: WorkerTaskBridgeLimits = {
  cancelGraceMs: 5_000,
  runAckTimeoutMs: 5_000,
  maxRecords: 1_024,
  terminalRetentionMs: 300_000
};

export interface WorkerTaskBridgeStats {
  records: number;
  queued: number;
  running: number;
  cancelled: number;
  timedOut: number;
  unknown: number;
}

export interface WorkerTaskBridgeOptions {
  principal: WorkerPrincipal;
  scheduler: TaskScheduler;
  /** Host 检查 Worker 仍 active、会话未撤销。 */
  assertActive: () => void;
  getRevocationEpoch: () => number;
  /** Host → Worker 下发 task.run，并等待 accepted 响应。 */
  deliverRun: (params: TaskRunParams) => Promise<TaskRunAck>;
  /** Host → Worker 下发 task.cancel；接受响应不代表取消完成。 */
  deliverCancel: (params: TaskCancelParams) => Promise<TaskCancelAck>;
  /** 取消宽限结束且 Worker 未给出终态时，终止该 Worker。 */
  terminateWorker: (reason: string) => Promise<void> | void;
  clock?: () => number;
  idFactory?: () => string;
  limits?: Partial<WorkerTaskBridgeLimits>;
  logger?: {
    debug?(message: string, details?: Record<string, unknown>): void;
    warn?(message: string, details?: Record<string, unknown>): void;
    error?(message: string, details?: Record<string, unknown>): void;
  };
}

/** 解析并补齐默认值后的提交参数，保证 Host 记录字段为必填。 */
interface NormalizedTaskSubmitParams extends TaskSubmitParams {
  lane: LaneName;
  priority: number;
  timeoutMs: number;
}

interface HostTaskRecordInternal extends TaskRecordView {
  epoch: number;
  metadata?: Record<string, JsonValue>;
  settledByWorker: boolean;
  terminalDigest?: string;
  lateTerminalDigest?: string;
  workerAcknowledgedTerminal: boolean;
  timeoutRequested: boolean;
  runTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
}

const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  "succeeded",
  "failed",
  "cancelled",
  "timed-out",
  "expired"
]);

const SETTLE_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  "succeeded",
  "failed",
  "cancelled",
  "timed-out"
]);

const OUTCOMES: ReadonlySet<TaskOutcome> = new Set<TaskOutcome>([
  "succeeded",
  "failed",
  "cancelled",
  "timed-out"
]);

/** 这些错误表明 task.run 尚未真正发送，可以安全地判定为 known failed。 */
const UNTRANSMITTED_CODES: ReadonlySet<string> = new Set([
  "WORKER_NOT_CONNECTED",
  "WORKER_STATE_INVALID",
  "TASK_RUN_REJECTED",
  "TASK_EXECUTION_MISMATCH",
  "CALLER_IDENTITY_UNTRUSTED"
]);

const LANES: ReadonlySet<LaneName> = new Set<LaneName>([
  "control",
  "interactive",
  "normal",
  "background"
]);

const DEFAULT_TIMEOUT_MS = 30_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireObject(value: unknown, method: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new CoreError("TASK_SUBMISSION_INVALID", `${method} params must be a plain object`, {
      method
    });
  }
  return value;
}

function requireString(value: unknown, field: string, code = "TASK_SUBMISSION_INVALID"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new CoreError(code, `Task field is missing or invalid: ${field}`, { field });
  }
  return value;
}

function requireFiniteNumber(value: unknown, field: string, code: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CoreError(code, `Task field is not a finite number: ${field}`, { field });
  }
  return value;
}

const MAX_METADATA_BYTES = 64 * 1024;
const MAX_METADATA_DEPTH = 6;

function metadataDepth(value: unknown, depth = 0): number {
  if (depth > MAX_METADATA_DEPTH) return depth;
  if (Array.isArray(value)) {
    let max = depth;
    for (const item of value) max = Math.max(max, metadataDepth(item, depth + 1));
    return max;
  }
  if (isPlainObject(value)) {
    let max = depth;
    for (const item of Object.values(value)) max = Math.max(max, metadataDepth(item, depth + 1));
    return max;
  }
  return depth;
}

function normalizeMetadata(value: unknown): Record<string, JsonValue> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    throw new CoreError("TASK_SUBMISSION_INVALID", "Task metadata must be a plain object", {
      field: "metadata"
    });
  }
  // metadata 会进入幂等摘要并做全量 canonicalize，必须先限制规模。
  if (metadataDepth(value) > MAX_METADATA_DEPTH) {
    throw new CoreError("TASK_SUBMISSION_INVALID", "Task metadata exceeds depth limit", {
      field: "metadata",
      maxDepth: MAX_METADATA_DEPTH
    });
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new CoreError("TASK_SUBMISSION_INVALID", "Task metadata must be JSON-serializable", {
      field: "metadata"
    });
  }
  if (encoded.length > MAX_METADATA_BYTES) {
    throw new CoreError("TASK_SUBMISSION_INVALID", "Task metadata exceeds size limit", {
      field: "metadata",
      maxBytes: MAX_METADATA_BYTES
    });
  }
  return value as Record<string, JsonValue>;
}

function terminalError(state: TaskState, message: string, details: Record<string, unknown> = {}): CoreError {
  const code =
    state === "cancelled"
      ? "TASK_CANCELLED"
      : state === "timed-out"
        ? "TASK_TIMEOUT"
        : state === "expired"
          ? "TASK_EXPIRED"
          : "TASK_FAILED";
  return new CoreError(code, message, details);
}

function errorView(error: unknown, fallbackCode = "TASK_FAILED"): NonNullable<IpcResponse["error"]> {
  const core = toCoreError(error, fallbackCode);
  return {
    code: core.code,
    message: core.message,
    details: jsonDetails(core.details)
  };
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 每个 Worker 一个实例。所有身份、幂等键和终态判断都使用 Host 绑定的 principal，
 * Worker 只能通过 runKey 引用本地 callback，IPC 中不出现函数。
 */
export class WorkerTaskBridge {
  private readonly options: WorkerTaskBridgeOptions;
  private readonly limits: WorkerTaskBridgeLimits;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly records = new Map<string, HostTaskRecordInternal>();
  private readonly idempotency = new Map<string, string>();
  private disposed = false;

  constructor(options: WorkerTaskBridgeOptions) {
    this.options = options;
    this.limits = { ...DEFAULT_WORKER_TASK_BRIDGE_LIMITS, ...options.limits };
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => `task-${createHash("sha256").update(`${Date.now()}-${Math.random()}`).digest("hex").slice(0, 32)}`);
    this.assertLimits();
  }

  getStats(): WorkerTaskBridgeStats {
    let queued = 0;
    let running = 0;
    let cancelled = 0;
    let timedOut = 0;
    let unknown = 0;
    for (const record of this.records.values()) {
      if (record.state === "queued") queued += 1;
      if (record.state === "running" || record.state === "cancelling") running += 1;
      if (record.state === "cancelled") cancelled += 1;
      if (record.state === "timed-out") timedOut += 1;
      if (record.outcome === "unknown") unknown += 1;
    }
    return { records: this.records.size, queued, running, cancelled, timedOut, unknown };
  }

  /** Worker → Host：task.submit。同幂等键同摘要返回原记录，不重复入队。 */
  async submit(rawParams: unknown): Promise<TaskRecordView> {
    this.assertNotDisposed();
    const params = this.parseSubmitParams(rawParams);
    this.options.assertActive();

    const key = this.idempotencyKey(params.idempotencyKey);
    const digest = this.requestDigest(params);
    const existingTaskId = this.idempotency.get(key);
    if (existingTaskId) {
      const existing = this.records.get(existingTaskId);
      if (existing) {
        if (digestOf(existing, this.options.principal.packageId) !== digest) {
          throw new CoreError(
            "IDEMPOTENCY_KEY_REUSED",
            "Task idempotency key was reused with a different request",
            { taskId: existing.taskId }
          );
        }
        return this.view(existing);
      }
      this.idempotency.delete(key);
    }

    const now = this.clock();
    // 终态记录会一直累积；不回收的话，达到 maxRecords 后该 Worker 会永久拒绝新任务。
    this.pruneRecords(now);
    if (this.records.size >= this.limits.maxRecords) {
      throw new CoreError("QUEUE_FULL", "Worker task record limit reached", {
        maxRecords: this.limits.maxRecords
      });
    }

    if (params.deadlineAt !== undefined && params.deadlineAt <= now) {
      throw new CoreError("TASK_EXPIRED", "Task deadline has already passed", {
        deadlineAt: params.deadlineAt
      });
    }
    if (params.validUntil !== undefined && params.validUntil <= now) {
      throw new CoreError("TASK_EXPIRED", "Task validity has already expired", {
        validUntil: params.validUntil
      });
    }
    if (!LANES.has(params.lane)) {
      throw new CoreError("TASK_SUBMISSION_INVALID", `Unknown scheduler lane: ${params.lane}`, {
        lane: params.lane
      });
    }

    const taskId = this.allocateTaskId();
    const record: HostTaskRecordInternal = {
      taskId,
      runKey: params.runKey,
      idempotencyKey: params.idempotencyKey,
      lane: params.lane,
      priority: params.priority,
      timeoutMs: params.timeoutMs,
      metadata: params.metadata,
      createdAt: now,
      deadlineAt: params.deadlineAt,
      validUntil: params.validUntil,
      state: "queued",
      outcome: "known",
      dispatchState: "not-dispatched",
      executionId: `exec-${taskId}-1`,
      attempt: 1,
      cancelRequested: false,
      lastProgressSequence: 0,
      epoch: this.options.getRevocationEpoch(),
      settledByWorker: false,
      workerAcknowledgedTerminal: false,
      timeoutRequested: false
    };

    this.records.set(taskId, record);
    this.idempotency.set(key, taskId);

    try {
      this.options.scheduler.submit({
        id: taskId,
        settlement: "external",
        lane: record.lane,
        priority: record.priority,
        timeoutMs: record.timeoutMs,
        deadlineAt: record.deadlineAt,
        validUntil: record.validUntil,
        metadata: {
          runKey: record.runKey,
          idempotencyKey: record.idempotencyKey
        },
        run: () => this.dispatch(record)
      });
    } catch (error) {
      this.records.delete(taskId);
      this.idempotency.delete(key);
      throw error;
    }

    return this.view(record);
  }

  /** Worker → Host：task.get。只返回本 Worker 的 TaskRecord。 */
  get(rawParams: unknown): TaskRecordView {
    const params = requireObject(rawParams, "task.get");
    const taskId = requireString(params.taskId, "taskId", "UNKNOWN_TASK");
    const record = this.records.get(taskId);
    if (!record) {
      throw new CoreError("UNKNOWN_TASK", `Unknown task: ${taskId}`, { taskId });
    }
    this.syncFromScheduler(record);
    return this.view(record);
  }

  /** Worker → Host：task.cancel。queued 立即取消；running 必须等待 Worker 终态或宽限。 */
  async cancel(rawParams: unknown): Promise<TaskCancelAck> {
    this.assertNotDisposed();
    const params = requireObject(rawParams, "task.cancel");
    const taskId = requireString(params.taskId, "taskId", "UNKNOWN_TASK");
    const record = this.records.get(taskId);
    if (!record) {
      throw new CoreError("UNKNOWN_TASK", `Unknown task: ${taskId}`, { taskId });
    }
    const reason =
      typeof params.reason === "string" && params.reason.length > 0
        ? params.reason
        : "Cancelled by worker";

    if (TERMINAL_STATES.has(record.state)) {
      return {
        taskId,
        executionId: record.executionId,
        accepted: false,
        state: record.state
      };
    }
    if (record.cancelRequested) {
      return { taskId, executionId: record.executionId, accepted: true, state: record.state };
    }

    record.cancelRequested = true;
    record.cancelReason = reason;
    const info = this.options.scheduler.get(taskId);

    if (record.dispatchState === "not-dispatched" || info?.state === "queued") {
      try {
        this.options.scheduler.cancel(taskId, reason);
      } catch {
        // 任务可能刚刚被调度器判为过期，以 scheduler 状态为准。
      }
      this.syncFromScheduler(record);
      if (!TERMINAL_STATES.has(record.state)) {
        this.finish(record, "cancelled", "known", undefined, errorView(
          terminalError("cancelled", reason, { taskId })
        ), false);
      }
      return { taskId, executionId: record.executionId, accepted: true, state: record.state };
    }

    record.state = "cancelling";
    try {
      this.options.scheduler.cancel(taskId, reason);
    } catch {
      // scheduler 已终态时由终态路径处理。
    }
    void this.deliverCancel(record, reason);
    this.scheduleGrace(record, () => this.options.terminateWorker("task cancel grace expired"));
    return { taskId, executionId: record.executionId, accepted: true, state: record.state };
  }

  /** Worker → Host：task.settled。终态去重；迟到结果只写 lateOutcome。 */
  settle(rawParams: unknown): TaskSettledAck {
    this.assertNotDisposed();
    const params = this.parseSettledParams(rawParams);
    const record = this.records.get(params.taskId);
    if (!record) {
      throw new CoreError("UNKNOWN_TASK", `Unknown task: ${params.taskId}`, {
        taskId: params.taskId
      });
    }
    if (params.executionId !== record.executionId) {
      throw new CoreError(
        "TASK_EXECUTION_MISMATCH",
        "Task settled executionId does not match the current attempt",
        { taskId: record.taskId, expected: record.executionId }
      );
    }
    if (TERMINAL_STATES.has(record.state)) {
      record.workerAcknowledgedTerminal = true;
      this.clearGrace(record);
      if (record.settledByWorker && record.terminalDigest) {
        if (record.terminalDigest === params.terminalDigest) {
          return this.settledAck(record, true, false);
        }
        throw new CoreError(
          "TASK_TERMINAL_CONFLICT",
          "Task already reported a different terminal outcome",
          { taskId: record.taskId, state: record.state }
        );
      }
      if (record.lateTerminalDigest && record.lateTerminalDigest !== params.terminalDigest) {
        throw new CoreError(
          "TASK_TERMINAL_CONFLICT",
          "Task already recorded a different late outcome",
          { taskId: record.taskId, state: record.state }
        );
      }
      record.lateTerminalDigest = params.terminalDigest;
      record.lateOutcome = this.lateOutcomePayload(params);
      this.options.logger?.warn?.("Task result arrived after Host terminal state", {
        taskId: record.taskId,
        state: record.state,
        outcome: params.outcome
      });
      return this.settledAck(record, false, true);
    }

    const state = outcomeToState(params.outcome);
    record.terminalDigest = params.terminalDigest;
    record.settledByWorker = true;
    record.workerAcknowledgedTerminal = true;
    record.lastProgressSequence = Math.max(record.lastProgressSequence, params.lastProgressSequence);
    this.clearRunTimer(record);
    this.clearGrace(record);
    this.finish(
      record,
      state,
      "known",
      params.outcome === "succeeded" ? (params.result ?? null) : undefined,
      params.outcome === "succeeded" ? undefined : params.error,
      true
    );
    return this.settledAck(record, false, false);
  }

  /** Worker → Host task.progress 事件。非法进度抛错，由 Host 记录诊断。 */
  receiveProgress(rawPayload: unknown): boolean {
    const payload = this.parseProgressPayload(rawPayload);
    const record = this.records.get(payload.taskId);
    if (!record || TERMINAL_STATES.has(record.state)) return false;
    if (payload.executionId !== record.executionId) {
      throw new CoreError(
        "TASK_PROGRESS_INVALID",
        "Task progress executionId does not match the current attempt",
        { taskId: record.taskId, expected: record.executionId }
      );
    }
    if (payload.progressSequence <= record.lastProgressSequence) return false;
    const percent = payload.update.percent;
    if (percent !== undefined) {
      if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
        throw new CoreError("TASK_PROGRESS_INVALID", "Task progress percent is out of range", {
          taskId: record.taskId,
          percent
        });
      }
      if (record.lastProgressPercent !== undefined && percent < record.lastProgressPercent) {
        throw new CoreError("TASK_PROGRESS_INVALID", "Task progress percent must not decrease", {
          taskId: record.taskId,
          percent,
          previous: record.lastProgressPercent
        });
      }
      record.lastProgressPercent = percent;
    }
    record.lastProgressSequence = payload.progressSequence;
    return true;
  }

  /**
   * 容量回收：终态记录不能无限累积。
   * 先淘汰超出保留窗口的终态记录；若仍然超限，按最早结算的顺序继续淘汰，
   * 保证 Worker 不会因为容量写满而永久拒绝新任务。
   * 被淘汰记录的幂等键一并失效，重放时会当作新任务处理。
   */
  private pruneRecords(now: number): void {
    const limit = this.limits.maxRecords;
    if (this.records.size < limit) return;
    const terminals = [...this.records.values()]
      .filter((record) => TERMINAL_STATES.has(record.state) && record.settledAt !== undefined)
      .sort((left, right) => (left.settledAt ?? 0) - (right.settledAt ?? 0));
    let overflow = this.records.size - limit + 1;
    const retention = this.limits.terminalRetentionMs;
    for (const record of terminals) {
      if (overflow <= 0) return;
      if ((record.settledAt ?? 0) + retention > now) continue;
      this.evictRecord(record);
      overflow -= 1;
    }
    for (const record of terminals) {
      if (overflow <= 0) return;
      if (!this.records.has(record.taskId)) continue;
      this.evictRecord(record);
      overflow -= 1;
    }
  }

  private evictRecord(record: HostTaskRecordInternal): void {
    this.records.delete(record.taskId);
    this.idempotency.delete(this.idempotencyKey(record.idempotencyKey));
  }

  /** Worker 退出：按未发送/已发送未 accepted/accepted 未 settled 区分 known/unknown。 */
  workerExited(reason = "Worker exited"): void {
    if (this.disposed) return;
    for (const record of this.records.values()) {
      if (TERMINAL_STATES.has(record.state)) continue;
      this.syncFromScheduler(record);
      if (TERMINAL_STATES.has(record.state)) continue;

      if (record.cancelRequested) {
        this.finish(
          record,
          "cancelled",
          record.dispatchState === "not-dispatched" ? "known" : "unknown",
          undefined,
          errorView(terminalError("cancelled", reason, { taskId: record.taskId })),
          false
        );
        continue;
      }
      if (record.dispatchState === "not-dispatched") {
        try {
          this.options.scheduler.cancel(record.taskId, reason);
        } catch {
          // 已终态则忽略。
        }
        this.finish(
          record,
          "failed",
          "known",
          undefined,
          errorView(new CoreError("WORKER_EXITED", reason, { taskId: record.taskId })),
          false
        );
        continue;
      }
      this.finish(
        record,
        "failed",
        "unknown",
        undefined,
        errorView(
          new CoreError("OPERATION_OUTCOME_UNKNOWN", "Worker exited before reporting task result", {
            taskId: record.taskId
          })
        ),
        false
      );
    }
  }

  /** 同步、幂等清理。不会把已确定的 Worker 终态改写为 unknown。 */
  dispose(reason = "Task bridge disposed"): void {
    if (this.disposed) return;
    this.workerExited(reason);
    this.disposed = true;
  }

  private async dispatch(record: HostTaskRecordInternal): Promise<void> {
    if (this.disposed || TERMINAL_STATES.has(record.state)) return;

    try {
      this.options.assertActive();
      const epoch = this.options.getRevocationEpoch();
      if (epoch !== record.epoch) {
        throw new CoreError(
          "CALLER_IDENTITY_UNTRUSTED",
          "Worker revocation epoch changed before task dispatch",
          { taskId: record.taskId, expected: record.epoch, actual: epoch }
        );
      }
      const now = this.clock();
      if (record.deadlineAt !== undefined && record.deadlineAt <= now) {
        throw new CoreError("TASK_EXPIRED", "Task deadline passed before dispatch", {
          taskId: record.taskId
        });
      }
      if (record.validUntil !== undefined && record.validUntil <= now) {
        throw new CoreError("TASK_EXPIRED", "Task validity expired before dispatch", {
          taskId: record.taskId
        });
      }

      if (record.cancelRequested) {
        if (record.dispatchState === "not-dispatched") {
          this.finish(
            record,
            "cancelled",
            "known",
            undefined,
            errorView(terminalError("cancelled", record.cancelReason ?? "Task cancelled")),
            false
          );
        }
        return;
      }

      record.state = "running";
      record.startedAt = record.startedAt ?? now;
      record.dispatchState = "send-attempted";

      const params: TaskRunParams = {
        taskId: record.taskId,
        executionId: record.executionId,
        runKey: record.runKey,
        timeoutMs: record.timeoutMs
      };
      const ack = await this.withRunAckTimeout(this.options.deliverRun(params));
      if (this.disposed || TERMINAL_STATES.has(record.state)) return;
      if (
        !ack ||
        ack.accepted !== true ||
        ack.taskId !== record.taskId ||
        ack.executionId !== record.executionId
      ) {
        throw new CoreError("WORKER_PROTOCOL_VIOLATION", "Worker returned an invalid task.run ACK", {
          taskId: record.taskId
        });
      }
      record.dispatchState = "accepted";
      if (!record.cancelRequested) {
        this.startRunTimer(record);
      }
    } catch (error) {
      if (this.disposed || TERMINAL_STATES.has(record.state)) return;
      const core = toCoreError(error);
      if (UNTRANSMITTED_CODES.has(core.code)) {
        record.dispatchState = "not-dispatched";
        this.finish(record, "failed", "known", undefined, errorView(core), false);
      } else {
        record.dispatchState = "send-attempted";
        this.finish(
          record,
          "failed",
          "unknown",
          undefined,
          errorView(
            new CoreError(
              "OPERATION_OUTCOME_UNKNOWN",
              "Task dispatch outcome is unknown after send",
              { taskId: record.taskId, cause: core.code }
            )
          ),
          false
        );
      }
    }
  }

  private startRunTimer(record: HostTaskRecordInternal): void {
    if (this.disposed || TERMINAL_STATES.has(record.state)) return;
    this.clearRunTimer(record);
    const timer = setTimeout(() => this.handleTimeout(record), record.timeoutMs);
    timer.unref?.();
    record.runTimer = timer;
  }

  private handleTimeout(record: HostTaskRecordInternal): void {
    if (this.disposed || TERMINAL_STATES.has(record.state)) return;
    record.runTimer = undefined;
    record.cancelRequested = true;
    record.cancelReason = "Task timed out";
    record.timeoutRequested = true;
    record.state = "cancelling";
    try {
      this.options.scheduler.cancel(record.taskId, record.cancelReason);
    } catch {
      // scheduler 可能已过期。
    }
    this.finish(
      record,
      "timed-out",
      "unknown",
      undefined,
      errorView(
        new CoreError("TASK_TIMEOUT", `Task timed out after ${record.timeoutMs}ms`, {
          taskId: record.taskId,
          timeoutMs: record.timeoutMs
        })
      ),
      false
    );
    void this.deliverCancel(record, record.cancelReason);
    this.scheduleGrace(record, () => this.options.terminateWorker("task timeout grace expired"));
  }

  private scheduleGrace(record: HostTaskRecordInternal, action: () => Promise<void> | void): void {
    this.clearGrace(record);
    const timer = setTimeout(() => {
      record.graceTimer = undefined;
      if (record.workerAcknowledgedTerminal) return;
      if (!TERMINAL_STATES.has(record.state)) {
        this.finish(
          record,
          "cancelled",
          "unknown",
          undefined,
          errorView(
            new CoreError(
              "OPERATION_OUTCOME_UNKNOWN",
              "Worker did not confirm cancellation before grace expired",
              { taskId: record.taskId }
            )
          ),
          false
        );
      }
      void Promise.resolve()
        .then(action)
        .catch((error: unknown) => {
          this.options.logger?.warn?.("Failed to terminate worker after task grace", {
            taskId: record.taskId,
            code: toCoreError(error).code
          });
        });
    }, this.limits.cancelGraceMs);
    timer.unref?.();
    record.graceTimer = timer;
  }

  private async deliverCancel(record: HostTaskRecordInternal, reason: string): Promise<void> {
    try {
      await this.options.deliverCancel({
        taskId: record.taskId,
        executionId: record.executionId,
        reason
      });
    } catch (error) {
      // 取消传递失败不等于取消完成；宽限结束后仍按 unknown 处理。
      this.options.logger?.warn?.("Failed to deliver task cancel", {
        taskId: record.taskId,
        code: toCoreError(error).code
      });
    }
  }

  private finish(
    record: HostTaskRecordInternal,
    state: TaskState,
    certainty: TaskOutcomeCertainty,
    result: JsonValue | undefined,
    error: IpcResponse["error"] | undefined,
    settledByWorker: boolean
  ): boolean {
    if (TERMINAL_STATES.has(record.state)) return false;
    record.state = state;
    record.outcome = certainty;
    record.settledAt = this.clock();
    record.settledByWorker = settledByWorker;
    if (settledByWorker) record.dispatchState = "settled";
    if (result !== undefined) record.result = result;
    if (error !== undefined) record.error = error;
    this.clearRunTimer(record);
    this.clearGrace(record);
    try {
      this.options.scheduler.settleExternal(
        record.taskId,
        state,
        state === "succeeded" && result !== undefined
          ? result
          : terminalError(state, record.error?.message ?? `Task ${state}`, {
              taskId: record.taskId,
              code: record.error?.code
            })
      );
    } catch {
      // 调度器可能已过期或已由其他路径终态，TaskRecord 仍是权威事实。
    }
    this.options.logger?.debug?.("Task settled", {
      taskId: record.taskId,
      state,
      outcome: certainty,
      dispatchState: record.dispatchState
    });
    return true;
  }

  private syncFromScheduler(record: HostTaskRecordInternal): void {
    if (this.disposed || TERMINAL_STATES.has(record.state)) return;
    const info = this.options.scheduler.get(record.taskId);
    if (!info) return;
    if (info.state === "cancelling" && record.state !== "cancelling") {
      record.state = "cancelling";
      return;
    }
    if (TERMINAL_STATES.has(info.state)) {
      // 调度器终态只证明 Host 侧任务结束，不能证明已下发 Worker 的外部副作用结果。
      // 未下发（not-dispatched）的取消/过期仍是 known；已下发的超时、过期、取消保持 unknown。
      const uncertain =
        info.state === "timed-out" || info.state === "expired" || info.state === "cancelled";
      const certainty =
        uncertain && record.dispatchState !== "not-dispatched" ? "unknown" : "known";
      this.finish(
        record,
        info.state,
        certainty,
        undefined,
        errorView(terminalError(info.state, `Task ${info.state} before dispatch`, {
          taskId: record.taskId
        })),
        false
      );
    }
  }

  private settledAck(record: HostTaskRecordInternal, duplicate: boolean, late: boolean): TaskSettledAck {
    return {
      taskId: record.taskId,
      executionId: record.executionId,
      accepted: true,
      duplicate,
      state: record.state,
      late
    };
  }

  private lateOutcomePayload(params: TaskSettledParams): JsonValue {
    return {
      outcome: params.outcome,
      result: params.result ?? null,
      error: params.error ?? null,
      terminalDigest: params.terminalDigest,
      reportedAt: this.clock()
    } as JsonValue;
  }

  private view(record: HostTaskRecordInternal): TaskRecordView {
    return {
      taskId: record.taskId,
      runKey: record.runKey,
      idempotencyKey: record.idempotencyKey,
      lane: record.lane,
      priority: record.priority,
      timeoutMs: record.timeoutMs,
      createdAt: record.createdAt,
      ...(record.deadlineAt !== undefined ? { deadlineAt: record.deadlineAt } : {}),
      ...(record.validUntil !== undefined ? { validUntil: record.validUntil } : {}),
      state: record.state,
      outcome: record.outcome,
      dispatchState: record.dispatchState,
      executionId: record.executionId,
      attempt: record.attempt,
      ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
      ...(record.settledAt !== undefined ? { settledAt: record.settledAt } : {}),
      cancelRequested: record.cancelRequested,
      ...(record.cancelReason !== undefined ? { cancelReason: record.cancelReason } : {}),
      ...(record.result !== undefined ? { result: record.result } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.lateOutcome !== undefined ? { lateOutcome: record.lateOutcome } : {}),
      lastProgressSequence: record.lastProgressSequence,
      ...(record.lastProgressPercent !== undefined
        ? { lastProgressPercent: record.lastProgressPercent }
        : {})
    };
  }

  private parseSubmitParams(raw: unknown): NormalizedTaskSubmitParams {
    const params = requireObject(raw, "task.submit");
    const runKey = requireString(params.runKey, "runKey");
    const idempotencyKey = requireString(
      params.idempotencyKey,
      "idempotencyKey",
      "TASK_IDEMPOTENCY_KEY_REQUIRED"
    );
    const lane = params.lane === undefined ? "normal" : (params.lane as LaneName);
    const priority =
      params.priority === undefined
        ? 0
        : requireFiniteNumber(params.priority, "priority", "TASK_SUBMISSION_INVALID");
    if (!Number.isInteger(priority)) {
      throw new CoreError("TASK_SUBMISSION_INVALID", "Task priority must be an integer");
    }
    const timeoutMs =
      params.timeoutMs === undefined
        ? DEFAULT_TIMEOUT_MS
        : requireFiniteNumber(params.timeoutMs, "timeoutMs", "TASK_SUBMISSION_INVALID");
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new CoreError("TASK_SUBMISSION_INVALID", "Task timeoutMs must be a positive integer");
    }
    const deadlineAt =
      params.deadlineAt === undefined
        ? undefined
        : requireFiniteNumber(params.deadlineAt, "deadlineAt", "TASK_SUBMISSION_INVALID");
    const validUntil =
      params.validUntil === undefined
        ? undefined
        : requireFiniteNumber(params.validUntil, "validUntil", "TASK_SUBMISSION_INVALID");
    return {
      runKey,
      idempotencyKey,
      lane,
      priority,
      timeoutMs,
      deadlineAt,
      validUntil,
      metadata: normalizeMetadata(params.metadata)
    };
  }

  private parseSettledParams(raw: unknown): TaskSettledParams {
    const params = requireObject(raw, "task.settled");
    const taskId = requireString(params.taskId, "taskId", "UNKNOWN_TASK");
    const executionId = requireString(params.executionId, "executionId", "TASK_EXECUTION_MISMATCH");
    const outcome = params.outcome;
    if (typeof outcome !== "string" || !OUTCOMES.has(outcome as TaskOutcome)) {
      throw new CoreError("TASK_SUBMISSION_INVALID", `Invalid task outcome: ${String(outcome)}`, {
        field: "outcome"
      });
    }
    const terminalDigest = requireString(params.terminalDigest, "terminalDigest");
    const lastProgressSequence = requireFiniteNumber(
      params.lastProgressSequence,
      "lastProgressSequence",
      "TASK_PROGRESS_INVALID"
    );
    if (!Number.isInteger(lastProgressSequence) || lastProgressSequence < 0) {
      throw new CoreError("TASK_PROGRESS_INVALID", "lastProgressSequence must be a non-negative integer");
    }
    return {
      taskId,
      executionId,
      outcome: outcome as TaskOutcome,
      result: params.result as JsonValue | undefined,
      error: params.error as TaskSettledParams["error"],
      terminalDigest,
      lastProgressSequence
    };
  }

  private parseProgressPayload(raw: unknown): TaskProgressPayload {
    const payload = requireObject(raw, "task.progress");
    const taskId = requireString(payload.taskId, "taskId", "TASK_PROGRESS_INVALID");
    const executionId = requireString(payload.executionId, "executionId", "TASK_PROGRESS_INVALID");
    const progressSequence = requireFiniteNumber(
      payload.progressSequence,
      "progressSequence",
      "TASK_PROGRESS_INVALID"
    );
    if (!Number.isInteger(progressSequence) || progressSequence <= 0) {
      throw new CoreError("TASK_PROGRESS_INVALID", "progressSequence must be a positive integer");
    }
    const update = payload.update;
    if (!isPlainObject(update)) {
      throw new CoreError("TASK_PROGRESS_INVALID", "Task progress update must be a plain object");
    }
    return {
      taskId,
      executionId,
      progressSequence,
      update: update as TaskProgressPayload["update"]
    };
  }

  private requestDigest(params: TaskSubmitParams): string {
    return createHash("sha256")
      .update(
        canonicalizeJson(
          {
            packageId: this.options.principal.packageId,
            runKey: params.runKey,
            lane: params.lane,
            priority: params.priority,
            timeoutMs: params.timeoutMs,
            deadlineAt: params.deadlineAt ?? null,
            validUntil: params.validUntil ?? null,
            metadata: params.metadata ?? null
          },
          32
        ),
        "utf8"
      )
      .digest("hex");
  }

  private idempotencyKey(idempotencyKey: string): string {
    return `${this.options.principal.pluginInstanceId}\u0000${idempotencyKey}`;
  }

  private allocateTaskId(): string {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const id = this.idFactory();
      if (typeof id === "string" && id.length > 0 && !this.records.has(id)) return id;
    }
    throw new CoreError("INVALID_ARGUMENT", "Unable to allocate a unique task id");
  }

  private withRunAckTimeout(promise: Promise<TaskRunAck>): Promise<TaskRunAck> {
    return Promise.race([
      promise,
      delay(this.limits.runAckTimeoutMs).then(() => {
        throw new CoreError("WORKER_TIMEOUT", "Worker did not acknowledge task.run", {
          timeoutMs: this.limits.runAckTimeoutMs
        });
      })
    ]);
  }

  private clearRunTimer(record: HostTaskRecordInternal): void {
    if (record.runTimer) clearTimeout(record.runTimer);
    record.runTimer = undefined;
  }

  private clearGrace(record: HostTaskRecordInternal): void {
    if (record.graceTimer) clearTimeout(record.graceTimer);
    record.graceTimer = undefined;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new CoreError("WORKER_STATE_INVALID", "Task bridge is disposed");
    }
  }

  private assertLimits(): void {
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new CoreError("INVALID_ARGUMENT", `Task bridge limit is invalid: ${name}`, {
          limit: name,
          value
        });
      }
    }
  }
}

function outcomeToState(outcome: TaskOutcome): TaskState {
  switch (outcome) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "timed-out":
      return "timed-out";
  }
}

function digestOf(record: HostTaskRecordInternal, packageId: string): string {
  return createHash("sha256")
    .update(
      canonicalizeJson(
        {
          packageId,
          runKey: record.runKey,
          lane: record.lane,
          priority: record.priority,
          timeoutMs: record.timeoutMs,
          deadlineAt: record.deadlineAt ?? null,
          validUntil: record.validUntil ?? null,
          metadata: record.metadata ?? null
        },
        32
      ),
      "utf8"
    )
    .digest("hex");
}