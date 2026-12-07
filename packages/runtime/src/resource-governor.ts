export interface WorkerResourceLimits {
  maxIpcBytes: number;
  maxPendingRequests: number;
  activationTimeoutMs: number;
  defaultToolTimeoutMs: number;
  stopGraceMs: number;
  maxHeapMb: number;
  maxRssMb?: number;
  maxScratchBytes: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
}

export const DEFAULT_WORKER_LIMITS: WorkerResourceLimits = {
  maxIpcBytes: 1024 * 1024,
  maxPendingRequests: 32,
  activationTimeoutMs: 5_000,
  defaultToolTimeoutMs: 30_000,
  stopGraceMs: 2_000,
  maxHeapMb: 128,
  maxScratchBytes: 64 * 1024 * 1024,
  maxStdoutBytes: 64 * 1024,
  maxStderrBytes: 64 * 1024
};

export function mergeWorkerLimits(
  overrides: Partial<WorkerResourceLimits> = {}
): WorkerResourceLimits {
  return { ...DEFAULT_WORKER_LIMITS, ...overrides };
}
