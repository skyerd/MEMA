/**
 * 文件名: device-operation-store.ts
 * 描述: 设备命令 WAL 的持久记录存储。
 */
import { readFile } from "node:fs/promises";
import { writeJsonAtomic } from "../../common/src/atomic-file.js";
import type { JsonValue } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";

export type DeviceOperationState =
  | "prepared"
  | "dispatching"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "unknown";

export type DeviceDispatchOutcome = "not-dispatched" | "dispatched" | "unknown";

export interface DeviceOperationError {
  code: string;
  message: string;
  details?: Record<string, JsonValue>;
}

export interface DeviceOperationRecord {
  operationId: string;
  requesterInstanceId: string;
  rootUserId: string;
  providerId: string;
  deviceId: string;
  command: string;
  argsDigest: string;
  idempotencyKey: string;
  leaseId?: string;
  fencingToken?: string;
  deviceRevision: string;
  confirmationId: string;
  state: DeviceOperationState;
  dispatchOutcome?: DeviceDispatchOutcome;
  outcome?: "known" | "unknown";
  result?: JsonValue;
  error?: DeviceOperationError;
  lateOutcome?: JsonValue;
  createdAt: number;
  updatedAt: number;
}

interface OperationStateFile {
  schemaVersion: 1;
  operations: DeviceOperationRecord[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export class DeviceOperationStore {
  private readonly statePath: string;
  private loadPromise?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private operations = new Map<string, DeviceOperationRecord>();

  constructor(statePath: string) {
    if (!statePath) {
      throw new CoreError("DEVICE_OPERATION_STATE_INVALID", "Operation state path is required");
    }
    this.statePath = statePath;
  }

  async initialize(): Promise<void> {
    await this.ensureLoaded();
  }

  async put(record: DeviceOperationRecord): Promise<void> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      this.operations.set(record.operationId, structuredClone(record));
      await this.persist();
    });
  }

  async update(
    operationId: string,
    patch: Partial<DeviceOperationRecord>
  ): Promise<DeviceOperationRecord> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const current = this.operations.get(operationId);
      if (!current) {
        throw new CoreError("DEVICE_OPERATION_NOT_FOUND", "Device operation not found", {
          operationId
        });
      }
      const next: DeviceOperationRecord = { ...current, ...structuredClone(patch) };
      this.operations.set(operationId, next);
      await this.persist();
      return structuredClone(next);
    });
  }

  async get(operationId: string): Promise<DeviceOperationRecord | undefined> {
    await this.ensureLoaded();
    const record = this.operations.get(operationId);
    return record ? structuredClone(record) : undefined;
  }

  async findByIdempotency(
    requesterInstanceId: string,
    deviceId: string,
    command: string,
    idempotencyKey: string
  ): Promise<DeviceOperationRecord | undefined> {
    await this.ensureLoaded();
    for (const record of this.operations.values()) {
      if (
        record.requesterInstanceId === requesterInstanceId &&
        record.deviceId === deviceId &&
        record.command === command &&
        record.idempotencyKey === idempotencyKey
      ) {
        return structuredClone(record);
      }
    }
    return undefined;
  }

  async list(): Promise<DeviceOperationRecord[]> {
    await this.ensureLoaded();
    return [...this.operations.values()].map((record) => structuredClone(record));
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = this.load();
    }
    return this.loadPromise;
  }

  private async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.statePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw new CoreError("DEVICE_OPERATION_STATE_INVALID", "Unable to read operation state", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CoreError("DEVICE_OPERATION_STATE_INVALID", "Operation state is not valid JSON");
    }
    if (
      !isPlainRecord(parsed) ||
      parsed["schemaVersion"] !== 1 ||
      !Array.isArray(parsed["operations"])
    ) {
      throw new CoreError(
        "DEVICE_OPERATION_STATE_INVALID",
        "Operation state has an invalid structure"
      );
    }
    for (const record of parsed["operations"]) {
      if (!isPlainRecord(record) || typeof record["operationId"] !== "string") {
        throw new CoreError(
          "DEVICE_OPERATION_STATE_INVALID",
          "Persisted operation record is invalid"
        );
      }
      this.operations.set(record["operationId"], record as unknown as DeviceOperationRecord);
    }
  }

  private async persist(): Promise<void> {
    const file: OperationStateFile = {
      schemaVersion: 1,
      operations: [...this.operations.values()]
    };
    await writeJsonAtomic(this.statePath, file);
  }
}