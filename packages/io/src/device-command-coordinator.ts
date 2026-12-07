/**
 * 文件名: device-command-coordinator.ts
 * 描述: 设备命令的逐次确认、租约/fencing 校验、WAL、未知结果、恢复与 FakeAdapter 验收。
 */
import { randomUUID } from "node:crypto";
import type { JsonValue } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";
import {
  type DeviceCommandDescriptor,
  type DeviceDescriptor,
  DeviceProxy
} from "./device-proxy.js";
import { DeviceLeaseManager, type DeviceLease } from "./device-lease-manager.js";
import {
  type DeviceDispatchOutcome,
  type DeviceOperationError,
  type DeviceOperationRecord,
  type DeviceOperationState,
  DeviceOperationStore
} from "./device-operation-store.js";

export interface DeviceRequester {
  instanceId: string;
  providerId: string;
  rootUserId: string;
}

export interface DeviceConfirmationRecord {
  confirmationId: string;
  requesterInstanceId: string;
  rootUserId: string;
  deviceId: string;
  command: string;
  canonicalArgsDigest: string;
  leaseId?: string;
  fencingToken?: string;
  expectedDeviceRevision: string;
  expiresAt: number;
  remainingUses: number;
}

export interface GrantConfirmationRequest {
  requester: DeviceRequester;
  deviceId: string;
  command: string;
  args: JsonValue;
  leaseId?: string;
  fencingToken?: string;
  expectedDeviceRevision?: string;
  ttlMs?: number;
}

export interface DeviceCommandRequest {
  requester: DeviceRequester;
  deviceId: string;
  command: string;
  args: JsonValue;
  idempotencyKey: string;
  confirmationId?: string;
  leaseId?: string;
  fencingToken?: string;
  expectedDeviceRevision?: string;
  timeoutMs?: number;
}

export interface DeviceCommandOutcome {
  operationId: string;
  state: DeviceOperationState;
  outcome: "known" | "unknown";
  dispatchOutcome: DeviceDispatchOutcome;
  reused: boolean;
  result?: JsonValue;
  error?: DeviceOperationError;
}

export interface DeviceRecoveryReport {
  recovered: number;
  preparedNotDispatched: number;
  markedUnknown: number;
}

export interface DeviceAdapterDispatchRequest {
  operationId: string;
  deviceId: string;
  providerId: string;
  command: string;
  args: JsonValue;
  argsDigest: string;
  deviceRevision: string;
  leaseId?: string;
  fencingToken?: string;
}

export interface DeviceAdapterDispatchResult {
  dispatchOutcome: "dispatched" | "not-dispatched";
  outcome?: "succeeded" | "failed" | "unknown";
  result?: JsonValue;
  error?: DeviceOperationError;
}

export interface DeviceAdapterOutcomeQuery {
  deviceId: string;
  providerCommandId: string;
  fencingToken?: string;
}

export interface DeviceAdapterOutcome {
  state: "succeeded" | "failed" | "unknown";
  result?: JsonValue;
  error?: DeviceOperationError;
}

export interface DeviceAdapter {
  readonly fencingEnforced: boolean;
  dispatch(request: DeviceAdapterDispatchRequest): Promise<DeviceAdapterDispatchResult>;
  queryOutcome?(request: DeviceAdapterOutcomeQuery): Promise<DeviceAdapterOutcome>;
}

export interface DeviceCommandCoordinatorOptions {
  proxy: DeviceProxy;
  leases: DeviceLeaseManager;
  operations: DeviceOperationStore;
  adapter: DeviceAdapter;
  clock?: () => number;
  confirmationTtlMs?: number;
  idFactory?: () => string;
}

const DEFAULT_CONFIRMATION_TTL_MS = 60_000;

function isFencingSideEffect(command: DeviceCommandDescriptor): boolean {
  return (
    command.sideEffect === "write" ||
    command.sideEffect === "external" ||
    command.sideEffect === "physical"
  );
}

function requiresLease(command: DeviceCommandDescriptor): boolean {
  return command.leaseRequired || isFencingSideEffect(command);
}

function cloneJson<T>(value: T): T {
  return structuredClone(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 设备命令验收用适配器。fencingEnforced=false 表示驱动不能执行 fencing，
 * 写/物理命令必须由协调器失败关闭。
 */
export type FakeDeviceAdapterMode =
  | "succeeded"
  | "failed"
  | "not-dispatched"
  | "dispatched"
  | "unknown"
  | "hang"
  | "throw";

export interface FakeDeviceAdapterOptions {
  fencingEnforced: boolean;
  mode?: FakeDeviceAdapterMode;
  result?: JsonValue;
  notDispatchedError?: DeviceOperationError;
  failedError?: DeviceOperationError;
}

export class FakeDeviceAdapter implements DeviceAdapter {
  readonly fencingEnforced: boolean;
  readonly calls: DeviceAdapterDispatchRequest[] = [];
  mode: FakeDeviceAdapterMode;
  result?: JsonValue;
  notDispatchedError: DeviceOperationError;
  failedError: DeviceOperationError;
  private readonly currentFencingTokens = new Map<string, string>();
  private readonly queryOutcomes = new Map<string, DeviceAdapterOutcome>();

  constructor(options: FakeDeviceAdapterOptions) {
    this.fencingEnforced = options.fencingEnforced;
    this.mode = options.mode ?? "succeeded";
    this.result = options.result;
    this.notDispatchedError = options.notDispatchedError ?? {
      code: "DEVICE_DISPATCH_REJECTED",
      message: "FakeAdapter rejected dispatch before sending"
    };
    this.failedError = options.failedError ?? {
      code: "DEVICE_COMMAND_FAILED",
      message: "FakeAdapter reported a known failure"
    };
  }

  setCurrentFencingToken(deviceId: string, token: string): void {
    this.currentFencingTokens.set(deviceId, token);
  }

  setQueryOutcome(operationId: string, outcome: DeviceAdapterOutcome): void {
    this.queryOutcomes.set(operationId, cloneJson(outcome));
  }

  async dispatch(request: DeviceAdapterDispatchRequest): Promise<DeviceAdapterDispatchResult> {
    this.calls.push(cloneJson(request));

    if (this.fencingEnforced) {
      if (!request.fencingToken) {
        return {
          dispatchOutcome: "not-dispatched",
          error: {
            code: "DEVICE_LEASE_REQUIRED",
            message: "Fencing token is required by the fake driver"
          }
        };
      }
      const current = this.currentFencingTokens.get(request.deviceId);
      if (current !== undefined && current !== request.fencingToken) {
        return {
          dispatchOutcome: "not-dispatched",
          error: {
            code: "DEVICE_FENCING_STALE",
            message: "Fake driver rejected a stale fencing token",
            details: { current, provided: request.fencingToken }
          }
        };
      }
    }

    switch (this.mode) {
      case "not-dispatched":
        return {
          dispatchOutcome: "not-dispatched",
          error: cloneJson(this.notDispatchedError)
        };
      case "throw":
        throw new CoreError("DEVICE_LINK_LOST", "Fake device link lost after dispatch attempt");
      case "hang":
        return new Promise<DeviceAdapterDispatchResult>(() => undefined);
      case "failed":
        return {
          dispatchOutcome: "dispatched",
          outcome: "failed",
          error: cloneJson(this.failedError)
        };
      case "dispatched":
        return { dispatchOutcome: "dispatched" };
      case "unknown":
        return { dispatchOutcome: "dispatched", outcome: "unknown" };
      case "succeeded":
      default:
        return {
          dispatchOutcome: "dispatched",
          outcome: "succeeded",
          result: this.result === undefined ? { ok: true } : cloneJson(this.result)
        };
    }
  }

  async queryOutcome(request: DeviceAdapterOutcomeQuery): Promise<DeviceAdapterOutcome> {
    const outcome = this.queryOutcomes.get(request.providerCommandId);
    return outcome ? cloneJson(outcome) : { state: "unknown" };
  }
}

export class DeviceCommandCoordinator {
  private readonly proxy: DeviceProxy;
  private readonly leases: DeviceLeaseManager;
  private readonly operations: DeviceOperationStore;
  private readonly adapter: DeviceAdapter;
  private readonly clock: () => number;
  private readonly confirmationTtlMs: number;
  private readonly idFactory: () => string;
  private readonly confirmations = new Map<string, DeviceConfirmationRecord>();

  constructor(options: DeviceCommandCoordinatorOptions) {
    this.proxy = options.proxy;
    this.leases = options.leases;
    this.operations = options.operations;
    this.adapter = options.adapter;
    this.clock = options.clock ?? Date.now;
    this.confirmationTtlMs = options.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
    this.idFactory = options.idFactory ?? randomUUID;
  }

  /**
   * 可信 Host 路径生成逐次确认。确认绑定参数摘要、租约/fencing、设备 revision，
   * remainingUses 固定为 1，不提供 session/profile 级替代。
   */
  grantConfirmation(request: GrantConfirmationRequest): DeviceConfirmationRecord {
    const device = this.requireProviderDevice(request.deviceId, request.requester.providerId);
    this.proxy.getCommand(request.deviceId, request.command);
    const prepared = this.proxy.prepareCommandArgs(request.deviceId, request.command, request.args);
    const ttlMs = request.ttlMs ?? this.confirmationTtlMs;
    if (!Number.isInteger(ttlMs) || ttlMs < 1) {
      throw new CoreError("DEVICE_CONFIRMATION_INVALID", "Confirmation TTL must be positive", {
        ttlMs
      });
    }
    const now = this.clock();
    const confirmation: DeviceConfirmationRecord = {
      confirmationId: this.idFactory(),
      requesterInstanceId: request.requester.instanceId,
      rootUserId: request.requester.rootUserId,
      deviceId: request.deviceId,
      command: request.command,
      canonicalArgsDigest: prepared.argsDigest,
      leaseId: request.leaseId,
      fencingToken: request.fencingToken,
      expectedDeviceRevision: request.expectedDeviceRevision ?? device.revision,
      expiresAt: now + ttlMs,
      remainingUses: 1
    };
    this.confirmations.set(confirmation.confirmationId, confirmation);
    return cloneJson(confirmation);
  }

  async invoke(request: DeviceCommandRequest): Promise<DeviceCommandOutcome> {
    if (!request.idempotencyKey) {
      throw new CoreError("DEVICE_IDEMPOTENCY_UNAVAILABLE", "idempotencyKey is required", {
        deviceId: request.deviceId,
        command: request.command
      });
    }
    const device = this.requireProviderDevice(request.deviceId, request.requester.providerId);
    const command = this.proxy.getCommand(request.deviceId, request.command);
    const prepared = this.proxy.prepareCommandArgs(request.deviceId, request.command, request.args);
    const argsDigest = prepared.argsDigest;

    const existing = await this.operations.findByIdempotency(
      request.requester.instanceId,
      request.deviceId,
      request.command,
      request.idempotencyKey
    );
    if (existing) {
      if (existing.argsDigest !== argsDigest) {
        throw new CoreError(
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key was used for different device command arguments",
          {
            deviceId: request.deviceId,
            command: request.command
          }
        );
      }
      return this.toOutcome(existing, true);
    }

    const now = this.clock();
    if (
      request.expectedDeviceRevision !== undefined &&
      request.expectedDeviceRevision !== device.revision
    ) {
      throw new CoreError("DEVICE_REVISION_CONFLICT", "Device revision does not match", {
        expected: request.expectedDeviceRevision,
        actual: device.revision
      });
    }

    const confirmation = this.requireConfirmation(request, device, command, argsDigest, now);
    const lease = await this.requireActiveLease(request, device, command);
    const timeoutMs = this.resolveTimeout(request, command);

    if (confirmation) {
      confirmation.remainingUses = 0;
    }

    const operationId = this.idFactory();
    const createdAt = this.clock();
    const record: DeviceOperationRecord = {
      operationId,
      requesterInstanceId: request.requester.instanceId,
      rootUserId: request.requester.rootUserId,
      providerId: device.providerId,
      deviceId: device.deviceId,
      command: command.name,
      argsDigest,
      idempotencyKey: request.idempotencyKey,
      leaseId: lease?.leaseId,
      fencingToken: lease?.fencingToken,
      deviceRevision: device.revision,
      confirmationId: confirmation?.confirmationId ?? "",
      state: "prepared",
      outcome: "unknown",
      createdAt,
      updatedAt: createdAt
    };
    await this.operations.put(record);
    await this.operations.update(operationId, {
      state: "dispatching",
      dispatchOutcome: undefined,
      updatedAt: this.clock()
    });

    const dispatchRequest: DeviceAdapterDispatchRequest = {
      operationId,
      deviceId: device.deviceId,
      providerId: device.providerId,
      command: command.name,
      args: prepared.args,
      argsDigest,
      deviceRevision: device.revision,
      leaseId: lease?.leaseId,
      fencingToken: lease?.fencingToken
    };

    return this.dispatch(operationId, dispatchRequest, timeoutMs);
  }

  /**
   * Host/Provider 重启后的恢复。prepared 可确定为未下发；dispatching 之后一律 unknown。
   * 该方法幂等，不自动重放任何命令。
   */
  async recover(): Promise<DeviceRecoveryReport> {
    const records = await this.operations.list();
    let preparedNotDispatched = 0;
    let markedUnknown = 0;
    for (const record of records) {
      if (record.state === "prepared") {
        await this.operations.update(record.operationId, {
          state: "failed",
          outcome: "known",
          dispatchOutcome: "not-dispatched",
          error: {
            code: "DEVICE_DISPATCH_ABORTED",
            message: "Command was persisted as prepared but never attempted"
          },
          updatedAt: this.clock()
        });
        preparedNotDispatched += 1;
      } else if (record.state === "dispatching" || record.state === "dispatched") {
        await this.operations.update(record.operationId, {
          state: "unknown",
          outcome: "unknown",
          dispatchOutcome: "unknown",
          error: {
            code: "OPERATION_OUTCOME_UNKNOWN",
            message: "Recovered after dispatch attempt without a determined outcome"
          },
          updatedAt: this.clock()
        });
        markedUnknown += 1;
      }
    }
    return {
      recovered: preparedNotDispatched + markedUnknown,
      preparedNotDispatched,
      markedUnknown
    };
  }

  /**
   * 通过 Adapter 对同一 providerCommandId 的确定证据协调 unknown。
   * 绝不根据设备当前属性猜测结果。
   */
  async reconcile(request: {
    requester: DeviceRequester;
    operationId: string;
  }): Promise<DeviceCommandOutcome> {
    const record = await this.operations.get(request.operationId);
    if (!record) {
      throw new CoreError("DEVICE_OPERATION_NOT_FOUND", "Device operation not found", {
        operationId: request.operationId
      });
    }
    if (
      record.providerId !== request.requester.providerId ||
      record.requesterInstanceId !== request.requester.instanceId
    ) {
      throw new CoreError("DEVICE_PERMISSION_DENIED", "Operation does not belong to requester");
    }
    if (record.state === "succeeded" || record.state === "failed") {
      return this.toOutcome(record, false);
    }

    const command = this.proxy.getCommand(record.deviceId, record.command);
    if (!command.supportsOutcomeQuery || !this.adapter.queryOutcome) {
      return this.toOutcome(record, false);
    }
    const queried = await this.adapter.queryOutcome({
      deviceId: record.deviceId,
      providerCommandId: record.operationId,
      fencingToken: record.fencingToken
    });

    if (queried.state === "succeeded") {
      const updated = await this.operations.update(record.operationId, {
        state: "succeeded",
        outcome: "known",
        result: queried.result,
        error: undefined,
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }
    if (queried.state === "failed") {
      const updated = await this.operations.update(record.operationId, {
        state: "failed",
        outcome: "known",
        result: undefined,
        error: queried.error ?? {
          code: "DEVICE_COMMAND_FAILED",
          message: "Adapter reported a known device command failure"
        },
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }
    if (record.state === "dispatching" || record.state === "dispatched") {
      const updated = await this.operations.update(record.operationId, {
        state: "unknown",
        outcome: "unknown",
        dispatchOutcome: "unknown",
        error: {
          code: "OPERATION_OUTCOME_UNKNOWN",
          message: "Outcome query did not produce determined evidence"
        },
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }
    return this.toOutcome(record, false);
  }

  private async dispatch(
    operationId: string,
    request: DeviceAdapterDispatchRequest,
    timeoutMs: number
  ): Promise<DeviceCommandOutcome> {
    let timedOut = false;
    const dispatchPromise = this.adapter.dispatch(request);
    const guarded = dispatchPromise.then(
      async (result) => {
        if (timedOut) {
          await this.recordLateOutcome(operationId, result);
          return { kind: "late" as const };
        }
        return { kind: "result" as const, result };
      },
      async (error: unknown) => {
        if (timedOut) {
          await this.recordLateError(operationId, error);
          return { kind: "late" as const };
        }
        return { kind: "error" as const, error };
      }
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    });
    const raced = await Promise.race([guarded, timeoutPromise]);
    if (timer) clearTimeout(timer);

    if (raced.kind === "timeout") {
      timedOut = true;
      const updated = await this.operations.update(operationId, {
        state: "unknown",
        outcome: "unknown",
        dispatchOutcome: "unknown",
        error: {
          code: "DEVICE_COMMAND_TIMEOUT",
          message: "Device command timed out after a dispatch attempt"
        },
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }

    if (raced.kind === "error") {
      const updated = await this.operations.update(operationId, {
        state: "unknown",
        outcome: "unknown",
        dispatchOutcome: "unknown",
        error: {
          code: "OPERATION_OUTCOME_UNKNOWN",
          message: "Adapter failed after the dispatch attempt",
          details: { cause: errorMessage(raced.error) }
        },
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }

    if (raced.kind === "late") {
      const current = await this.operations.get(operationId);
      if (!current) {
        throw new CoreError("DEVICE_OPERATION_NOT_FOUND", "Device operation disappeared");
      }
      return this.toOutcome(current, false);
    }

    return this.applyDispatchResult(operationId, raced.result);
  }

  private async applyDispatchResult(
    operationId: string,
    result: DeviceAdapterDispatchResult
  ): Promise<DeviceCommandOutcome> {
    if (result.dispatchOutcome === "not-dispatched") {
      const updated = await this.operations.update(operationId, {
        state: "failed",
        outcome: "known",
        dispatchOutcome: "not-dispatched",
        error: result.error ?? {
          code: "DEVICE_DISPATCH_REJECTED",
          message: "Adapter explicitly reported the command was not dispatched"
        },
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }

    const dispatched = await this.operations.update(operationId, {
      state: "dispatched",
      dispatchOutcome: "dispatched",
      outcome: "unknown",
      updatedAt: this.clock()
    });

    if (result.outcome === "succeeded") {
      const updated = await this.operations.update(operationId, {
        state: "succeeded",
        outcome: "known",
        result: result.result,
        error: undefined,
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }
    if (result.outcome === "failed") {
      const updated = await this.operations.update(operationId, {
        state: "failed",
        outcome: "known",
        error: result.error ?? {
          code: "DEVICE_COMMAND_FAILED",
          message: "Adapter reported a known device command failure"
        },
        updatedAt: this.clock()
      });
      return this.toOutcome(updated, false);
    }
    return this.toOutcome(dispatched, false);
  }

  private async recordLateOutcome(
    operationId: string,
    result: DeviceAdapterDispatchResult
  ): Promise<void> {
    const current = await this.operations.get(operationId);
    if (!current || (current.state !== "unknown" && current.state !== "dispatched")) {
      return;
    }
    await this.operations.update(operationId, {
      lateOutcome: result as unknown as JsonValue,
      updatedAt: this.clock()
    });
  }

  private async recordLateError(operationId: string, error: unknown): Promise<void> {
    const current = await this.operations.get(operationId);
    if (!current || (current.state !== "unknown" && current.state !== "dispatched")) {
      return;
    }
    await this.operations.update(operationId, {
      lateOutcome: {
        error: {
          code: error instanceof CoreError ? error.code : "OPERATION_OUTCOME_UNKNOWN",
          message: errorMessage(error)
        }
      },
      updatedAt: this.clock()
    });
  }

  private requireConfirmation(
    request: DeviceCommandRequest,
    device: DeviceDescriptor,
    command: DeviceCommandDescriptor,
    argsDigest: string,
    now: number
  ): DeviceConfirmationRecord | undefined {
    if (command.confirmation !== "allow_once") {
      return undefined;
    }
    if (!request.confirmationId) {
      throw new CoreError(
        "DEVICE_CONFIRMATION_REQUIRED",
        "Device command requires per-use confirmation",
        { deviceId: request.deviceId, command: request.command }
      );
    }
    const confirmation = this.confirmations.get(request.confirmationId);
    if (!confirmation) {
      throw new CoreError("DEVICE_CONFIRMATION_MISMATCH", "Confirmation does not exist");
    }
    if (
      confirmation.remainingUses !== 1 ||
      confirmation.expiresAt <= now ||
      confirmation.requesterInstanceId !== request.requester.instanceId ||
      confirmation.rootUserId !== request.requester.rootUserId ||
      confirmation.deviceId !== request.deviceId ||
      confirmation.command !== request.command ||
      confirmation.canonicalArgsDigest !== argsDigest ||
      confirmation.leaseId !== request.leaseId ||
      confirmation.fencingToken !== request.fencingToken
    ) {
      throw new CoreError(
        "DEVICE_CONFIRMATION_MISMATCH",
        "Confirmation is not bound to this requester, device, command, arguments or lease"
      );
    }
    if (
      request.expectedDeviceRevision !== undefined &&
      request.expectedDeviceRevision !== confirmation.expectedDeviceRevision
    ) {
      throw new CoreError(
        "DEVICE_CONFIRMATION_MISMATCH",
        "Confirmation is bound to a different device revision"
      );
    }
    if (confirmation.expectedDeviceRevision !== device.revision) {
      throw new CoreError("DEVICE_REVISION_CONFLICT", "Device revision changed after confirmation", {
        expected: confirmation.expectedDeviceRevision,
        actual: device.revision
      });
    }
    return confirmation;
  }

  private async requireActiveLease(
    request: DeviceCommandRequest,
    device: DeviceDescriptor,
    command: DeviceCommandDescriptor
  ): Promise<DeviceLease | undefined> {
    if (isFencingSideEffect(command)) {
      if (!device.lease.supported || !device.lease.fencingEnforced) {
        throw new CoreError(
          "DEVICE_FENCING_UNSUPPORTED",
          "Device driver does not enforce fencing for write or physical commands",
          { deviceId: device.deviceId, command: command.name }
        );
      }
      if (!this.adapter.fencingEnforced) {
        throw new CoreError(
          "DEVICE_FENCING_UNSUPPORTED",
          "Adapter does not enforce fencing for write or physical commands",
          { deviceId: device.deviceId, command: command.name }
        );
      }
    }

    if (!requiresLease(command)) {
      return undefined;
    }
    if (!request.leaseId || !request.fencingToken) {
      throw new CoreError("DEVICE_LEASE_REQUIRED", "Device command requires an active lease");
    }
    return this.leases.assertLease({
      leaseId: request.leaseId,
      deviceId: device.deviceId,
      ownerInstanceId: request.requester.instanceId,
      fencingToken: request.fencingToken
    });
  }

  private resolveTimeout(
    request: DeviceCommandRequest,
    command: DeviceCommandDescriptor
  ): number {
    const timeoutMs = request.timeoutMs ?? command.timeout.defaultMs;
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs < command.timeout.minMs ||
      timeoutMs > command.timeout.maxMs
    ) {
      throw new CoreError("DEVICE_COMMAND_TIMEOUT", "Requested timeout is outside allowed range", {
        timeoutMs,
        minMs: command.timeout.minMs,
        maxMs: command.timeout.maxMs
      });
    }
    return timeoutMs;
  }

  private requireProviderDevice(deviceId: string, providerId: string): DeviceDescriptor {
    const device = this.proxy.describeDevice(deviceId);
    if (device.providerId !== providerId) {
      throw new CoreError("DEVICE_NOT_FOUND", "Device not found for provider", { deviceId });
    }
    return device;
  }

  private toOutcome(record: DeviceOperationRecord, reused: boolean): DeviceCommandOutcome {
    const known = record.state === "succeeded" || record.state === "failed";
    const outcome: DeviceCommandOutcome = {
      operationId: record.operationId,
      state: record.state,
      outcome: known ? "known" : "unknown",
      dispatchOutcome: record.dispatchOutcome ?? "unknown",
      reused
    };
    if (record.result !== undefined) {
      outcome.result = cloneJson(record.result);
    }
    if (record.error) {
      outcome.error = cloneJson(record.error);
    }
    return outcome;
  }
}

/** 设备代理不提供安全级急停或“停止已生效”保证。 */
export const DEVICE_PROXY_SAFETY_NOTICE = {
  safetyCertified: false,
  emergencyStop: false
} as const;