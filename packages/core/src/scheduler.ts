import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";

export type LaneName = "control" | "interactive" | "normal" | "background";

export type TaskState =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed-out"
  | "expired";

export interface LaneConfig {
  concurrency: number;
  maxQueue: number;
  weight: number;
}

export type TaskSettlement = "local" | "external";

export interface SchedulerOptions {
  lanes?: Partial<Record<LaneName, Partial<LaneConfig>>>;
  clock?: () => number;
  idFactory?: () => string;
  /** external 任务取消后等待外部终态的宽限期，到期按 cancelled 收敛。 */
  externalCancelGraceMs?: number;
}

export interface JobContext {
  taskId: string;
  signal: AbortSignal;
}

export interface JobOptions<T> {
  /** 预分配 taskId；缺省时由 idFactory 生成。 */
  id?: string;
  /** local 保持 M1 行为；external 由外部调用 settleExternal 决定终态。默认 local。 */
  settlement?: TaskSettlement;
  lane?: LaneName;
  priority?: number;
  timeoutMs?: number;
  deadlineAt?: number;
  validUntil?: number;
  metadata?: Record<string, unknown>;
  run: (context: JobContext) => T | Promise<T>;
}

export interface TaskInfo {
  id: string;
  lane: LaneName;
  settlement: TaskSettlement;
  state: TaskState;
  priority: number;
  createdAt: number;
  startedAt?: number;
  settledAt?: number;
  deadlineAt?: number;
  validUntil?: number;
  metadata: Record<string, unknown>;
}

export interface TaskHandle<T = unknown> {
  id: string;
  lane: LaneName;
  readonly state: TaskState;
  readonly promise: Promise<T>;
  cancel: (reason?: string) => boolean;
  info: () => TaskInfo;
}

interface InternalJob<T = unknown> {
  id: string;
  lane: LaneName;
  settlement: TaskSettlement;
  priority: number;
  sequence: number;
  createdAt: number;
  startedAt?: number;
  settledAt?: number;
  deadlineAt?: number;
  validUntil?: number;
  timeoutMs: number;
  metadata: Record<string, unknown>;
  state: TaskState;
  controller: AbortController;
  cancelReason?: string;
  cancelRequested: boolean;
  /** external 任务的兜底定时器：超时或取消宽限到期时收敛为终态。 */
  externalTimer?: NodeJS.Timeout;
  run: (context: JobContext) => T | Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  promise: Promise<T>;
}

const DEFAULT_LANES: Record<LaneName, LaneConfig> = {
  control: { concurrency: 1, maxQueue: 128, weight: 100 },
  interactive: { concurrency: 4, maxQueue: 512, weight: 70 },
  normal: { concurrency: 8, maxQueue: 1024, weight: 40 },
  background: { concurrency: 2, maxQueue: 2048, weight: 10 }
};

export class TaskScheduler {
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly lanes: Record<LaneName, LaneConfig>;
  private readonly queues: Record<LaneName, InternalJob<any>[]>;
  private readonly running = new Map<LaneName, number>();
  private readonly jobs = new Map<string, InternalJob<any>>();
  private readonly externalCancelGraceMs: number;
  private sequence = 0;
  private closed = false;

  constructor(options: SchedulerOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? randomUUID;
    this.externalCancelGraceMs = options.externalCancelGraceMs ?? 5_000;
    this.lanes = {
      control: { ...DEFAULT_LANES.control, ...options.lanes?.control },
      interactive: { ...DEFAULT_LANES.interactive, ...options.lanes?.interactive },
      normal: { ...DEFAULT_LANES.normal, ...options.lanes?.normal },
      background: { ...DEFAULT_LANES.background, ...options.lanes?.background }
    };
    this.queues = {
      control: [],
      interactive: [],
      normal: [],
      background: []
    };
    this.running = new Map([
      ["control", 0],
      ["interactive", 0],
      ["normal", 0],
      ["background", 0]
    ]);
  }

  submit<T>(options: JobOptions<T>): TaskHandle<T> {
    if (this.closed) {
      throw new CoreError("SCHEDULER_CLOSED", "Scheduler is closed");
    }
    const lane = options.lane ?? "normal";
    const laneConfig = this.lanes[lane];
    const queue = this.queues[lane];
    if (!laneConfig || !queue) {
      throw new CoreError("UNKNOWN_LANE", `Unknown scheduler lane: ${lane}`, { lane });
    }

    const now = this.clock();
    if (options.deadlineAt !== undefined && options.deadlineAt <= now) {
      throw new CoreError("TASK_EXPIRED", "Task deadline has already passed", {
        lane,
        deadlineAt: options.deadlineAt
      });
    }
    if (options.validUntil !== undefined && options.validUntil <= now) {
      throw new CoreError("TASK_EXPIRED", "Task validity has already expired", {
        lane,
        validUntil: options.validUntil
      });
    }
    if (queue.length >= laneConfig.maxQueue) {
      throw new CoreError("QUEUE_FULL", `Scheduler lane ${lane} is full`, {
        lane,
        maxQueue: laneConfig.maxQueue
      });
    }

    let resolvePromise!: (value: T | PromiseLike<T>) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // 外部任务由 settleExternal 决定终态；调用方可能不消费 handle.promise，
    // 这里附加内部处理器避免将正常的终态拒绝上报为 unhandledRejection。
    void promise.catch(() => undefined);

    if (options.id !== undefined) {
      if (typeof options.id !== "string" || options.id.length === 0) {
        throw new CoreError("INVALID_ARGUMENT", "Task id must be a non-empty string");
      }
      if (this.jobs.has(options.id)) {
        throw new CoreError("TASK_ID_CONFLICT", `Task id is already in use: ${options.id}`, {
          taskId: options.id
        });
      }
    }

    this.sequence += 1;
    const job: InternalJob<T> = {
      id: options.id ?? this.idFactory(),
      lane,
      settlement: options.settlement ?? "local",
      priority: options.priority ?? 0,
      sequence: this.sequence,
      createdAt: now,
      deadlineAt: options.deadlineAt,
      validUntil: options.validUntil,
      timeoutMs: options.timeoutMs ?? 30_000,
      metadata: options.metadata ?? {},
      state: "queued",
      controller: new AbortController(),
      cancelRequested: false,
      run: options.run,
      resolve: resolvePromise,
      reject: rejectPromise,
      promise
    };

    this.jobs.set(job.id, job);
    queue.push(job);
    this.drain(lane);

    return {
      id: job.id,
      lane,
      get state() {
        return job.state;
      },
      promise,
      cancel: (reason?: string) => this.cancel(job.id, reason),
      info: () => this.info(job.id)
    };
  }

  cancel(taskId: string, reason = "Cancelled by caller"): boolean {
    const job = this.jobs.get(taskId);
    if (!job || this.isTerminal(job.state)) return false;

    if (job.state === "queued") {
      const queue = this.queues[job.lane];
      const index = queue.findIndex((item) => item.id === taskId);
      if (index >= 0) queue.splice(index, 1);
      job.cancelRequested = true;
      job.cancelReason = reason;
      this.settle(job, "cancelled", new CoreError("TASK_CANCELLED", reason, { taskId }));
      return true;
    }

    if (job.state === "running") {
      job.state = "cancelling";
      job.cancelRequested = true;
      job.cancelReason = reason;
      job.controller.abort(reason);
      if (job.settlement === "external") {
        // 外部任务没有 run promise 可监听 abort，宽限期到期后必须自行收敛。
        this.armExternalTimer(job, this.externalCancelGraceMs);
      }
      return true;
    }

    if (job.state === "cancelling") {
      return true;
    }

    return false;
  }

  /**
   * 外部任务终态上报。只有 settlement=external 的任务可以使用；
   * local 任务保持既有 run/promise 驱动，不允许外部改写。
   */
  settleExternal(taskId: string, state: TaskState, value: unknown): boolean {
    const job = this.jobs.get(taskId);
    if (!job) {
      throw new CoreError("UNKNOWN_TASK", `Unknown task: ${taskId}`, { taskId });
    }
    if (job.settlement !== "external") {
      throw new CoreError("INVALID_ARGUMENT", "Only external tasks can be settled externally", {
        taskId
      });
    }
    if (!EXTERNAL_SETTLEMENT_STATES.has(state)) {
      throw new CoreError("INVALID_ARGUMENT", `Invalid external settlement state: ${state}`, {
        taskId,
        state
      });
    }
    if (this.isTerminal(job.state)) return false;
    if (job.state === "queued") {
      const queue = this.queues[job.lane];
      const index = queue.findIndex((item) => item.id === taskId);
      if (index >= 0) queue.splice(index, 1);
    }
    const settledValue =
      state === "succeeded" ? value : terminalSettlementValue(taskId, state, value);
    this.settle(job, state, settledValue);
    return true;
  }

  async waitForIdle(): Promise<void> {
    while ([...this.running.values()].some((count) => count > 0) || this.totalQueued() > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  get(taskId: string): TaskInfo | undefined {
    const job = this.jobs.get(taskId);
    return job ? this.info(job.id) : undefined;
  }

  stats(): Record<LaneName, { running: number; queued: number; submitted: number }> {
    const result = {} as Record<LaneName, { running: number; queued: number; submitted: number }>;
    for (const lane of Object.keys(this.lanes) as LaneName[]) {
      result[lane] = {
        running: this.running.get(lane) ?? 0,
        queued: this.queues[lane].length,
        submitted: [...this.jobs.values()].filter((job) => job.lane === lane).length
      };
    }
    return result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const queue of Object.values(this.queues)) {
      for (const job of [...queue]) {
        this.cancel(job.id, "Scheduler closed");
      }
    }
  }

  private info(taskId: string): TaskInfo {
    const job = this.jobs.get(taskId);
    if (!job) {
      throw new CoreError("UNKNOWN_TASK", `Unknown task: ${taskId}`, { taskId });
    }
    return {
      id: job.id,
      lane: job.lane,
      settlement: job.settlement,
      state: job.state,
      priority: job.priority,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      settledAt: job.settledAt,
      deadlineAt: job.deadlineAt,
      validUntil: job.validUntil,
      metadata: { ...job.metadata }
    };
  }

  private totalQueued(): number {
    return Object.values(this.queues).reduce((sum, queue) => sum + queue.length, 0);
  }

  private drain(lane: LaneName): void {
    const laneConfig = this.lanes[lane];
    const queue = this.queues[lane];

    while ((this.running.get(lane) ?? 0) < laneConfig.concurrency && queue.length > 0) {
      queue.sort((left, right) => {
        if (left.priority !== right.priority) return right.priority - left.priority;
        const leftDeadline = left.deadlineAt ?? Number.POSITIVE_INFINITY;
        const rightDeadline = right.deadlineAt ?? Number.POSITIVE_INFINITY;
        if (leftDeadline !== rightDeadline) return leftDeadline - rightDeadline;
        return left.sequence - right.sequence;
      });

      const job = queue.shift();
      if (!job) return;

      const now = this.clock();
      if (
        (job.deadlineAt !== undefined && job.deadlineAt <= now) ||
        (job.validUntil !== undefined && job.validUntil <= now)
      ) {
        this.settle(
          job,
          "expired",
          new CoreError("TASK_EXPIRED", "Task expired before it could start", {
            taskId: job.id,
            lane
          })
        );
        continue;
      }

      this.start(job);
    }
  }

  private start(job: InternalJob): void {
    this.running.set(job.lane, (this.running.get(job.lane) ?? 0) + 1);
    job.state = "running";
    job.startedAt = this.clock();

    if (job.settlement === "external") {
      // run 只负责下发（task.run）。外部任务的终态只由 settleExternal 决定，
      // 不能被下发 Promise 的完成或拒绝悄悄改写。
      // 但外部调用方可能永不回报（Worker 崩溃、对端失联），
      // 因此必须有超时兜底，否则 lane 并发槽会被永久占用。
      this.armExternalTimer(job, job.timeoutMs);
      Promise.resolve()
        .then(() =>
          job.run({
            taskId: job.id,
            signal: job.controller.signal
          })
        )
        .then(
          () => undefined,
          () => undefined
        );
      return;
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    let timedOut = false;
    let timeoutError: CoreError | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        timeoutError = new CoreError("TASK_TIMEOUT", `Task timed out after ${job.timeoutMs}ms`, {
          taskId: job.id,
          timeoutMs: job.timeoutMs
        });
        job.controller.abort("Task timed out");
        reject(timeoutError);
      }, job.timeoutMs);
    });

    const abortPromise = new Promise<never>((_, reject) => {
      if (job.controller.signal.aborted) {
        reject(
          new CoreError("TASK_CANCELLED", job.cancelReason ?? "Task cancelled", { taskId: job.id })
        );
        return;
      }
      job.controller.signal.addEventListener(
        "abort",
        () => {
          reject(
            new CoreError("TASK_CANCELLED", job.cancelReason ?? "Task cancelled", { taskId: job.id })
          );
        },
        { once: true }
      );
    });

    Promise.race([
      Promise.resolve().then(() =>
        job.run({
          taskId: job.id,
          signal: job.controller.signal
        })
      ),
      timeoutPromise,
      abortPromise
    ])
      .then((result) => {
        if (!this.isTerminal(job.state)) {
          this.settle(job, "succeeded", result);
        }
      })
      .catch((error: unknown) => {
        if (this.isTerminal(job.state)) return;
        if (timedOut) {
          this.settle(job, "timed-out", timeoutError ?? error);
        } else if (job.cancelRequested) {
          this.settle(job, "cancelled", error);
        } else {
          this.settle(job, "failed", error);
        }
      })
      .finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      });
  }

  /**
   * external 任务的兜底定时器。
   * - 正常运行时按 timeoutMs 计时，到期收敛为 timed-out；
   * - 已请求取消时按宽限期计时，到期收敛为 cancelled。
   * 两种情况都会 abort signal 并释放 lane 并发槽。
   */
  private armExternalTimer(job: InternalJob, delayMs: number): void {
    if (job.externalTimer) {
      clearTimeout(job.externalTimer);
      job.externalTimer = undefined;
    }
    if (this.isTerminal(job.state)) return;
    const timer = setTimeout(() => {
      job.externalTimer = undefined;
      if (this.isTerminal(job.state)) return;
      if (job.cancelRequested) {
        job.controller.abort(job.cancelReason ?? "Task cancelled");
        this.settle(
          job,
          "cancelled",
          new CoreError("TASK_CANCELLED", job.cancelReason ?? "Task cancelled", {
            taskId: job.id,
            reason: "external-settlement-timeout"
          })
        );
        return;
      }
      job.controller.abort("Task timed out");
      this.settle(
        job,
        "timed-out",
        new CoreError("TASK_TIMEOUT", `External task timed out after ${delayMs}ms`, {
          taskId: job.id,
          timeoutMs: delayMs
        })
      );
    }, Math.max(0, delayMs));
    timer.unref?.();
    job.externalTimer = timer;
  }

  private settle<T>(job: InternalJob<T>, state: TaskState, value: unknown): void {
    if (this.isTerminal(job.state)) return;
    if (job.externalTimer) {
      clearTimeout(job.externalTimer);
      job.externalTimer = undefined;
    }
    // validUntil 之后产生的结果不再允许生效，统一降级为 expired。
    if (state === "succeeded" && job.validUntil !== undefined && this.clock() > job.validUntil) {
      state = "expired";
      value = new CoreError("TASK_EXPIRED", "Task result arrived after validUntil", {
        taskId: job.id,
        validUntil: job.validUntil
      });
    }
    const wasRunning = job.state === "running" || job.state === "cancelling";
    job.state = state;
    job.settledAt = this.clock();
    if (wasRunning) {
      this.running.set(job.lane, Math.max(0, (this.running.get(job.lane) ?? 1) - 1));
    }

    if (state === "succeeded") {
      job.resolve(value as T);
    } else {
      job.reject(value);
    }

    this.drain(job.lane);
  }

  private isTerminal(state: TaskState): boolean {
    return ["succeeded", "failed", "cancelled", "timed-out", "expired"].includes(state);
  }
}

const EXTERNAL_SETTLEMENT_STATES = new Set<TaskState>([
  "succeeded",
  "failed",
  "cancelled",
  "timed-out",
  "expired"
]);

/** 外部终态若以裸错误上报，转换为可诊断的 CoreError，保持错误码稳定。 */
function terminalSettlementValue(taskId: string, state: TaskState, value: unknown): CoreError {
  if (value instanceof CoreError) return value;
  const message = value instanceof Error ? value.message : `Task ${state}`;
  const code =
    state === "cancelled"
      ? "TASK_CANCELLED"
      : state === "timed-out"
        ? "TASK_TIMEOUT"
        : state === "expired"
          ? "TASK_EXPIRED"
          : "TASK_FAILED";
  return new CoreError(code, message, { taskId });
}

export interface UiSnapshot<T = unknown> {
  revision: number;
  values: Record<string, T>;
}

export interface SnapshotHubOptions {
  clock?: () => number;
  scheduleFlush?: (callback: () => void) => void;
}

export class SnapshotHub {
  private readonly values = new Map<string, unknown>();
  private readonly listeners = new Set<(snapshot: UiSnapshot) => void>();
  private readonly scheduleFlush: (callback: () => void) => void;
  private scheduled = false;
  private revision = 0;

  constructor(options: SnapshotHubOptions = {}) {
    this.scheduleFlush =
      options.scheduleFlush ?? ((callback) => setTimeout(callback, 0).unref?.());
  }

  publish<T>(key: string, value: T): void {
    this.values.set(key, structuredClone(value));
    this.revision += 1;
    if (!this.scheduled) {
      this.scheduled = true;
      this.scheduleFlush(() => {
        void this.flush();
      });
    }
  }

  read<T>(key: string): T | undefined {
    const value = this.values.get(key);
    return value === undefined ? undefined : structuredClone(value as T);
  }

  snapshot(): UiSnapshot {
    return {
      revision: this.revision,
      values: Object.fromEntries(
        [...this.values.entries()].map(([key, value]) => [key, structuredClone(value)])
      )
    };
  }

  subscribe(listener: (snapshot: UiSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async flush(): Promise<void> {
    this.scheduled = false;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
