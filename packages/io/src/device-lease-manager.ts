/**
 * 文件名: device-lease-manager.ts
 * 描述: 设备租约、过期/续租/释放与持久 fencing 序号。
 */
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "../../common/src/atomic-file.js";
import { CoreError } from "../../common/src/errors.js";

export type DeviceLeaseState =
  | "active"
  | "renewing"
  | "releasing"
  | "released"
  | "expired"
  | "revoked";

export interface DeviceLease {
  leaseId: string;
  deviceId: string;
  ownerInstanceId: string;
  fencingToken: string;
  acquiredAt: number;
  expiresAt: number;
  state: DeviceLeaseState;
}

export interface DeviceLeaseManagerOptions {
  /** 持久状态文件。fencing 序号和租约在重启后必须保留。 */
  statePath: string;
  clock?: () => number;
  idFactory?: () => string;
  minTtlMs?: number;
  maxTtlMs?: number;
  defaultTtlMs?: number;
}

export interface AcquireLeaseRequest {
  deviceId: string;
  ownerInstanceId: string;
  ttlMs?: number;
  minTtlMs?: number;
  maxTtlMs?: number;
}

export interface RenewLeaseRequest {
  leaseId: string;
  ownerInstanceId: string;
  ttlMs?: number;
  minTtlMs?: number;
  maxTtlMs?: number;
}

export interface AssertLeaseRequest {
  leaseId: string;
  deviceId: string;
  ownerInstanceId: string;
  fencingToken: string;
}

interface LeaseStateFile {
  schemaVersion: 1;
  lastFencingToken: string;
  deviceFencingTokens: Record<string, string>;
  leases: DeviceLease[];
}

const DEFAULT_MIN_TTL_MS = 1_000;
const DEFAULT_MAX_TTL_MS = 300_000;
const DEFAULT_TTL_MS = 30_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isDecimalString(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value);
}

function assertLeaseRecord(value: unknown): asserts value is DeviceLease {
  if (!isPlainRecord(value)) {
    throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Persisted lease is not an object");
  }
  if (
    typeof value["leaseId"] !== "string" ||
    typeof value["deviceId"] !== "string" ||
    typeof value["ownerInstanceId"] !== "string" ||
    !isDecimalString(value["fencingToken"]) ||
    typeof value["acquiredAt"] !== "number" ||
    typeof value["expiresAt"] !== "number" ||
    typeof value["state"] !== "string"
  ) {
    throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Persisted lease fields are invalid");
  }
}

export class DeviceLeaseManager {
  private readonly statePath: string;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly minTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly defaultTtlMs: number;
  private loadPromise?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private state: LeaseStateFile = {
    schemaVersion: 1,
    lastFencingToken: "0",
    deviceFencingTokens: {},
    leases: []
  };

  constructor(options: DeviceLeaseManagerOptions) {
    if (!options.statePath) {
      throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Lease state path is required");
    }
    this.statePath = options.statePath;
    this.clock = options.clock ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.minTtlMs = options.minTtlMs ?? DEFAULT_MIN_TTL_MS;
    this.maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
  }

  async acquire(request: AcquireLeaseRequest): Promise<DeviceLease> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      if (!request.deviceId) {
        throw new CoreError("DEVICE_NOT_FOUND", "Device id is required for lease acquisition");
      }
      if (!request.ownerInstanceId) {
        throw new CoreError("DEVICE_PERMISSION_DENIED", "Lease owner is required");
      }
      const min = request.minTtlMs ?? this.minTtlMs;
      const max = request.maxTtlMs ?? this.maxTtlMs;
      const ttl = request.ttlMs ?? this.defaultTtlMs;
      this.assertTtl(ttl, min, max);

      const now = this.clock();
      const changed = this.expireLeases(now);

      const current = this.state.leases.find(
        (lease) =>
          lease.deviceId === request.deviceId &&
          (lease.state === "active" || lease.state === "renewing")
      );
      if (current && current.ownerInstanceId === request.ownerInstanceId) {
        if (changed) await this.persist();
        return structuredClone(current);
      }
      if (current) {
        current.state = "revoked";
        current.expiresAt = Math.min(current.expiresAt, now);
      }

      const token = (BigInt(this.state.lastFencingToken) + 1n).toString();
      this.state.lastFencingToken = token;
      this.state.deviceFencingTokens[request.deviceId] = token;
      const lease: DeviceLease = {
        leaseId: this.idFactory(),
        deviceId: request.deviceId,
        ownerInstanceId: request.ownerInstanceId,
        fencingToken: token,
        acquiredAt: now,
        expiresAt: now + ttl,
        state: "active"
      };
      this.state.leases.push(lease);
      await this.persist();
      return structuredClone(lease);
    });
  }

  async renew(request: RenewLeaseRequest): Promise<DeviceLease> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const lease = this.findLease(request.leaseId);
      if (lease.ownerInstanceId !== request.ownerInstanceId) {
        throw new CoreError("DEVICE_PERMISSION_DENIED", "Lease owner does not match");
      }
      const now = this.clock();
      if (lease.state !== "active" && lease.state !== "renewing") {
        throw new CoreError("DEVICE_LEASE_EXPIRED", "Lease is not active", {
          leaseId: lease.leaseId,
          state: lease.state
        });
      }
      if (lease.expiresAt <= now) {
        lease.state = "expired";
        await this.persist();
        throw new CoreError("DEVICE_LEASE_EXPIRED", "Lease has expired", {
          leaseId: lease.leaseId
        });
      }
      const min = request.minTtlMs ?? this.minTtlMs;
      const max = request.maxTtlMs ?? this.maxTtlMs;
      const ttl = request.ttlMs ?? this.defaultTtlMs;
      this.assertTtl(ttl, min, max);
      lease.expiresAt = Math.max(lease.expiresAt, now + ttl);
      lease.state = "active";
      await this.persist();
      return structuredClone(lease);
    });
  }

  async release(request: {
    leaseId: string;
    ownerInstanceId: string;
  }): Promise<DeviceLease> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const lease = this.findLease(request.leaseId);
      if (lease.ownerInstanceId !== request.ownerInstanceId) {
        throw new CoreError("DEVICE_PERMISSION_DENIED", "Lease owner does not match");
      }
      if (lease.state !== "released") {
        lease.state = "released";
        await this.persist();
      }
      return structuredClone(lease);
    });
  }

  /** 驱动侧之前，Host 路径的最后一道 fencing 校验。 */
  async assertLease(request: AssertLeaseRequest): Promise<DeviceLease> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const lease = this.findLease(request.leaseId);
      if (lease.deviceId !== request.deviceId || lease.ownerInstanceId !== request.ownerInstanceId) {
        throw new CoreError("DEVICE_PERMISSION_DENIED", "Lease binding does not match");
      }
      if (lease.fencingToken !== request.fencingToken) {
        throw new CoreError("DEVICE_FENCING_STALE", "Lease fencing token does not match", {
          leaseId: lease.leaseId
        });
      }

      const highest = this.state.deviceFencingTokens[request.deviceId] ?? lease.fencingToken;
      if (BigInt(request.fencingToken) !== BigInt(highest)) {
        throw new CoreError("DEVICE_FENCING_STALE", "Fencing token was superseded", {
          leaseId: lease.leaseId
        });
      }

      const now = this.clock();
      if (lease.state !== "active" && lease.state !== "renewing") {
        throw new CoreError("DEVICE_LEASE_EXPIRED", "Lease is not active", {
          leaseId: lease.leaseId,
          state: lease.state
        });
      }
      if (lease.expiresAt <= now) {
        lease.state = "expired";
        await this.persist();
        throw new CoreError("DEVICE_LEASE_EXPIRED", "Lease has expired", {
          leaseId: lease.leaseId
        });
      }
      return structuredClone(lease);
    });
  }

  async getLease(leaseId: string): Promise<DeviceLease | undefined> {
    await this.ensureLoaded();
    const lease = this.state.leases.find((item) => item.leaseId === leaseId);
    if (!lease) return undefined;
    const clone = structuredClone(lease);
    const now = this.clock();
    if (
      (clone.state === "active" || clone.state === "renewing") &&
      clone.expiresAt <= now
    ) {
      clone.state = "expired";
    }
    return clone;
  }

  /** 设备已知的最高 fencing 序号；释放租约不会降低该值。 */
  async highestFencingToken(deviceId: string): Promise<string> {
    await this.ensureLoaded();
    return this.state.deviceFencingTokens[deviceId] ?? "0";
  }

  async snapshot(): Promise<{
    lastFencingToken: string;
    deviceFencingTokens: Record<string, string>;
    leases: DeviceLease[];
  }> {
    await this.ensureLoaded();
    return structuredClone({
      lastFencingToken: this.state.lastFencingToken,
      deviceFencingTokens: this.state.deviceFencingTokens,
      leases: this.state.leases
    });
  }

  private assertTtl(ttl: number, min: number, max: number): void {
    if (!Number.isInteger(ttl) || ttl < 1 || ttl < min || ttl > max) {
      throw new CoreError("DEVICE_LEASE_INVALID", "Lease TTL is outside the allowed range", {
        ttlMs: ttl,
        minTtlMs: min,
        maxTtlMs: max
      });
    }
  }

  private findLease(leaseId: string): DeviceLease {
    const lease = this.state.leases.find((item) => item.leaseId === leaseId);
    if (!lease) {
      throw new CoreError("DEVICE_LEASE_REQUIRED", "Lease not found", { leaseId });
    }
    return lease;
  }

  private expireLeases(now: number): boolean {
    let changed = false;
    for (const lease of this.state.leases) {
      if (
        (lease.state === "active" || lease.state === "renewing") &&
        lease.expiresAt <= now
      ) {
        lease.state = "expired";
        changed = true;
      }
    }
    return changed;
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
      throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Unable to read lease state", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Lease state is not valid JSON");
    }
    if (
      !isPlainRecord(parsed) ||
      parsed["schemaVersion"] !== 1 ||
      !isDecimalString(parsed["lastFencingToken"]) ||
      !isPlainRecord(parsed["deviceFencingTokens"]) ||
      !Array.isArray(parsed["leases"])
    ) {
      throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Lease state has an invalid structure");
    }
    for (const lease of parsed["leases"]) {
      assertLeaseRecord(lease);
    }
    for (const token of Object.values(parsed["deviceFencingTokens"])) {
      if (!isDecimalString(token)) {
        throw new CoreError("DEVICE_LEASE_STATE_INVALID", "Device fencing token is invalid");
      }
    }
    this.state = parsed as unknown as LeaseStateFile;
  }

  private async persist(): Promise<void> {
    await writeJsonAtomic(this.statePath, this.state);
  }
}