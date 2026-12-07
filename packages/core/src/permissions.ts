import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname } from "node:path";
import { canonicalizeJson, parseJsonStrict } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";
import { isAction } from "../../common/src/patterns.js";
import type { PermissionConstraints, Validity } from "../../spec/src/types.js";

export type ConfirmationLevel = "deny" | "allow_once" | "allow_session" | "allow_profile";

export interface PermissionRequest {
  action: string;
  resource: string;
  reason?: string;
  constraints?: PermissionConstraints;
  validity?: Validity;
}

export interface PermissionGrant {
  id: string;
  subjectId: string;
  action: string;
  resource: string;
  constraints: PermissionConstraints;
  expiresAt: number;
  remainingUses: number | null;
  delegable: boolean;
  revoked: boolean;
  createdAt: number;
  /** 绑定到唯一插件制品；不进入 Manifest 或声明式包公共 Schema。 */
  sourceDigest?: string;
}

export interface IssuedCapability {
  tokenId: string;
  expiresAt: number;
  remainingUses: number | null;
}

export interface AuthorizationRequest {
  subjectId?: string;
  action: string;
  resource: string;
  constraints?: PermissionConstraints;
  /** 已安装插件调用必须匹配当前制品摘要。 */
  sourceDigest?: string;
}

export interface AuditEntry {
  sequence: number;
  action: string;
  subjectId: string | null;
  resource: string;
  allowed: boolean;
  reason: string;
  timestamp: number;
  tokenId?: string;
}

interface StoredCapability {
  id: string;
  grantId: string;
  subjectId: string;
  action: string;
  resource: string;
  constraints: PermissionConstraints;
  expiresAt: number;
  remainingUses: number | null;
  globalEpoch: number;
}

export interface PermissionBrokerOptions {
  clock?: () => number;
  defaultGrantTtlMs?: number;
  idFactory?: () => string;
  /** 可选本地授权状态；只持久化 Grant 与全局纪元，绝不持久化 Token。 */
  stateFile?: string;
}

export interface PermissionBrokerSnapshot {
  schemaVersion: 1;
  grants: PermissionGrant[];
  globalEpoch: number;
}

type PersistedPermissionState = PermissionBrokerSnapshot;

const MAX_CONSTRAINT_KEYS = [
  "maxBytes",
  "maxDurationMs",
  "maxCalls",
  "maxConcurrent",
  "ratePerMinute",
  "maxOutputBytes"
] as const;

const SET_CONSTRAINT_KEYS = [
  "methods",
  "allowedOrigins",
  "allowedHosts",
  "mimeTypes"
] as const;

export function normalizeResource(resource: string): string {
  if (resource.includes("\0") || resource.includes("\\")) {
    throw new CoreError("INVALID_RESOURCE", "Resource contains forbidden characters", {
      resource
    });
  }
  const segments = resource.split("/");
  const result: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw new CoreError("INVALID_RESOURCE", "Resource traversal is not allowed", {
        resource
      });
    }
    result.push(segment);
  }
  if (result.length === 0) {
    throw new CoreError("INVALID_RESOURCE", "Resource cannot be empty", { resource });
  }
  return result.join("/");
}

function normalizePattern(pattern: string): string[] {
  const normalized = normalizeResource(pattern);
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.includes("*") && segment !== "*" && segment !== "**") {
      throw new CoreError("INVALID_RESOURCE_PATTERN", "Wildcards must occupy an entire segment", {
        pattern
      });
    }
  }
  return segments;
}

function matchSegments(
  pattern: string[],
  resource: string[],
  patternIndex = 0,
  resourceIndex = 0
): boolean {
  if (patternIndex === pattern.length) return resourceIndex === resource.length;
  const current = pattern[patternIndex];
  if (current === "**") {
    if (matchSegments(pattern, resource, patternIndex + 1, resourceIndex)) return true;
    return (
      resourceIndex < resource.length &&
      matchSegments(pattern, resource, patternIndex, resourceIndex + 1)
    );
  }
  if (resourceIndex >= resource.length) return false;
  if (current !== "*" && current !== resource[resourceIndex]) return false;
  return matchSegments(pattern, resource, patternIndex + 1, resourceIndex + 1);
}

export function resourceMatches(pattern: string, resource: string): boolean {
  return matchSegments(normalizePattern(pattern), normalizeResource(resource).split("/"));
}

const OTHER_SEGMENT = "\0other";

function epsilonClosure(pattern: string[], states: Iterable<number>): Set<number> {
  const result = new Set<number>();
  const pending = [...states];
  while (pending.length > 0) {
    const state = pending.pop();
    if (state === undefined || result.has(state)) continue;
    result.add(state);
    if (pattern[state] === "**") pending.push(state + 1);
  }
  return result;
}

function advancePattern(
  pattern: string[],
  states: ReadonlySet<number>,
  segment: string
): Set<number> {
  const next = new Set<number>();
  for (const state of states) {
    const current = pattern[state];
    if (current === "**") next.add(state);
    else if (current === "*" || current === segment) next.add(state + 1);
  }
  return epsilonClosure(pattern, next);
}

function patternStateKey(states: ReadonlySet<number>): string {
  return [...states].sort((left, right) => left - right).join(",");
}

export function isResourceSubset(requested: string, granted: string): boolean {
  const requestedPattern = normalizePattern(requested);
  const grantedPattern = normalizePattern(granted);
  if (
    requestedPattern.length === grantedPattern.length &&
    requestedPattern.every((segment, index) => segment === grantedPattern[index])
  ) {
    return true;
  }
  if (!requestedPattern.some((segment) => segment === "*" || segment === "**")) {
    return resourceMatches(granted, requested);
  }
  const wildcardCount = [...requestedPattern, ...grantedPattern].filter(
    (segment) => segment === "*" || segment === "**"
  ).length;
  if (requestedPattern.length + grantedPattern.length > 48 || wildcardCount > 24) {
    throw new CoreError(
      "RESOURCE_PATTERN_TOO_COMPLEX",
      "Resource patterns exceed the static complexity budget",
      {
        segments: requestedPattern.length + grantedPattern.length,
        wildcards: wildcardCount,
        maxSegments: 48,
        maxWildcards: 24
      }
    );
  }
  const alphabet = [
    ...new Set(
      [...requestedPattern, ...grantedPattern].filter(
        (segment) => segment !== "*" && segment !== "**"
      )
    ),
    OTHER_SEGMENT
  ];
  const queue: Array<[Set<number>, Set<number>]> = [
    [epsilonClosure(requestedPattern, [0]), epsilonClosure(grantedPattern, [0])]
  ];
  const visited = new Set<string>();
  let transitions = 0;
  for (let index = 0; index < queue.length; index += 1) {
    const [requestedStates, grantedStates] = queue[index]!;
    const key = `${patternStateKey(requestedStates)}|${patternStateKey(grantedStates)}`;
    if (visited.has(key)) continue;
    if (visited.size >= 512) {
      throw new CoreError(
        "RESOURCE_PATTERN_TOO_COMPLEX",
        "Resource subset check exceeded its state budget"
      );
    }
    visited.add(key);
    if (
      requestedStates.has(requestedPattern.length) &&
      !grantedStates.has(grantedPattern.length)
    ) {
      return false;
    }
    for (const segment of alphabet) {
      const nextRequested = advancePattern(requestedPattern, requestedStates, segment);
      if (nextRequested.size === 0) continue;
      transitions += 1;
      if (transitions > 8_192) {
        throw new CoreError(
          "RESOURCE_PATTERN_TOO_COMPLEX",
          "Resource subset check exceeded its transition budget"
        );
      }
      queue.push([
        nextRequested,
        advancePattern(grantedPattern, grantedStates, segment)
      ]);
    }
  }
  return true;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function isConstraintSubset(
  requested: PermissionConstraints = {},
  granted: PermissionConstraints = {}
): boolean {
  const keys = new Set([...Object.keys(requested), ...Object.keys(granted)]);
  for (const key of keys) {
    if (!Object.hasOwn(requested, key) || !Object.hasOwn(granted, key)) return false;
    const requestedValue = requested[key];
    const grantedValue = granted[key];

    if ((MAX_CONSTRAINT_KEYS as readonly string[]).includes(key)) {
      if (
        typeof requestedValue !== "number" ||
        typeof grantedValue !== "number" ||
        requestedValue > grantedValue
      ) {
        return false;
      }
      continue;
    }

    if ((SET_CONSTRAINT_KEYS as readonly string[]).includes(key)) {
      if (!Array.isArray(requestedValue) || !Array.isArray(grantedValue)) return false;
      const allowed = new Set(grantedValue);
      if (!requestedValue.every((item) => allowed.has(item))) return false;
      continue;
    }

    if (key === "readOnly") {
      if (requestedValue === true && grantedValue !== true) return false;
      if (requestedValue === false && grantedValue === true) return false;
      if (typeof requestedValue !== "boolean" || typeof grantedValue !== "boolean") {
        return false;
      }
      continue;
    }

    if (!jsonEqual(requestedValue, grantedValue)) return false;
  }
  return true;
}

function assertPermissionRequest(request: PermissionRequest): void {
  if (!isAction(request.action)) {
    throw new CoreError("INVALID_PERMISSION_ACTION", `Invalid permission action: ${request.action}`, {
      action: request.action
    });
  }
  normalizeResource(request.resource);
}

const SOURCE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const GRANT_KEYS = new Set([
  "id",
  "subjectId",
  "action",
  "resource",
  "constraints",
  "expiresAt",
  "remainingUses",
  "delegable",
  "revoked",
  "createdAt",
  "sourceDigest"
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalidPermissionState(code: string): never {
  throw new CoreError(code, "Persisted permission state is invalid");
}

function assertSourceDigest(sourceDigest: string): void {
  if (!SOURCE_DIGEST_PATTERN.test(sourceDigest)) {
    throw new CoreError("INVALID_SOURCE_DIGEST", "Source digest must be a SHA-256 artifact digest");
  }
}

function parsePersistedGrant(value: unknown, code: string): PermissionGrant {
  if (!isPlainRecord(value) || Object.keys(value).some((key) => !GRANT_KEYS.has(key))) {
    return invalidPermissionState(code);
  }
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.subjectId !== "string" ||
    value.subjectId.length === 0 ||
    typeof value.action !== "string" ||
    !isAction(value.action) ||
    typeof value.resource !== "string" ||
    !isPlainRecord(value.constraints) ||
    typeof value.expiresAt !== "number" ||
    !Number.isFinite(value.expiresAt) ||
    (value.remainingUses !== null &&
      (typeof value.remainingUses !== "number" ||
        !Number.isSafeInteger(value.remainingUses) ||
        value.remainingUses < 0)) ||
    typeof value.delegable !== "boolean" ||
    typeof value.revoked !== "boolean" ||
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    (value.sourceDigest !== undefined &&
      (typeof value.sourceDigest !== "string" ||
        !SOURCE_DIGEST_PATTERN.test(value.sourceDigest)))
  ) {
    return invalidPermissionState(code);
  }
  try {
    if (normalizeResource(value.resource) !== value.resource) return invalidPermissionState(code);
    canonicalizeJson(value.constraints);
  } catch {
    return invalidPermissionState(code);
  }
  return {
    id: value.id,
    subjectId: value.subjectId,
    action: value.action,
    resource: value.resource,
    constraints: structuredClone(value.constraints),
    expiresAt: value.expiresAt,
    remainingUses: value.remainingUses,
    delegable: value.delegable,
    revoked: value.revoked,
    createdAt: value.createdAt,
    ...(typeof value.sourceDigest === "string" ? { sourceDigest: value.sourceDigest } : {})
  };
}

function parsePermissionState(value: unknown, code: string): PersistedPermissionState {
  if (
    !isPlainRecord(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.grants) ||
    typeof value.globalEpoch !== "number" ||
    !Number.isSafeInteger(value.globalEpoch) ||
    value.globalEpoch < 1 ||
    Object.keys(value).some((key) => !["schemaVersion", "grants", "globalEpoch"].includes(key))
  ) {
    return invalidPermissionState(code);
  }
  const grants = value.grants.map((grant) => parsePersistedGrant(grant, code));
  if (new Set(grants.map((grant) => grant.id)).size !== grants.length) {
    return invalidPermissionState(code);
  }
  return { schemaVersion: 1, grants, globalEpoch: value.globalEpoch };
}

export class PermissionBroker {
  private readonly clock: () => number;
  private readonly defaultGrantTtlMs: number;
  private readonly idFactory: () => string;
  private readonly stateFile?: string;
  private readonly grants = new Map<string, PermissionGrant>();
  private readonly capabilities = new Map<string, StoredCapability>();
  private readonly audit: AuditEntry[] = [];
  private globalEpoch = 1;
  private auditSequence = 0;

  constructor(options: PermissionBrokerOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.defaultGrantTtlMs = options.defaultGrantTtlMs ?? 5 * 60 * 1000;
    this.idFactory = options.idFactory ?? randomUUID;
    this.stateFile = options.stateFile;
    if (this.stateFile) this.applyState(this.loadState(this.stateFile));
  }

  resolveExpiry(validity: Validity = {}, now: number = this.clock()): number {
    return Math.min(
      validity.expiresAt ?? Number.POSITIVE_INFINITY,
      now + (validity.durationMs ?? this.defaultGrantTtlMs)
    );
  }

  grant(
    subjectId: string,
    request: PermissionRequest,
    options: { delegable?: boolean; grantedBy?: string; sourceDigest?: string } = {}
  ): PermissionGrant {
    if (!subjectId) {
      throw new CoreError("INVALID_SUBJECT", "Permission subject is required");
    }
    assertPermissionRequest(request);
    if (options.sourceDigest !== undefined) assertSourceDigest(options.sourceDigest);
    const now = this.clock();
    const validity = request.validity ?? {};
    const expiresAt = this.resolveExpiry(validity, now);

    if (expiresAt <= now) {
      throw new CoreError("INVALID_PERMISSION_VALIDITY", "Permission expires before it is granted", {
        subjectId,
        action: request.action
      });
    }

    const grant: PermissionGrant = {
      id: this.idFactory(),
      subjectId,
      action: request.action,
      resource: normalizeResource(request.resource),
      constraints: structuredClone(request.constraints ?? {}),
      expiresAt,
      remainingUses: validity.uses ?? null,
      delegable: options.delegable ?? false,
      revoked: false,
      createdAt: now,
      ...(options.sourceDigest === undefined ? {} : { sourceDigest: options.sourceDigest })
    };
    this.grants.set(grant.id, grant);
    try {
      this.persist();
    } catch (error) {
      this.grants.delete(grant.id);
      throw error;
    }
    return structuredClone(grant);
  }

  issueToken(
    subjectId: string,
    request: PermissionRequest,
    options: { sourceDigest?: string } = {}
  ): IssuedCapability {
    assertPermissionRequest(request);
    if (options.sourceDigest !== undefined) assertSourceDigest(options.sourceDigest);
    const now = this.clock();
    const candidates = [...this.grants.values()]
      .filter(
        (grant) =>
          grant.subjectId === subjectId &&
          !grant.revoked &&
          grant.expiresAt > now &&
          (grant.remainingUses === null || grant.remainingUses > 0) &&
          grant.action === request.action &&
          (options.sourceDigest === undefined || grant.sourceDigest === options.sourceDigest) &&
          isResourceSubset(request.resource, grant.resource) &&
          isConstraintSubset(request.constraints ?? {}, grant.constraints)
      )
      .sort((left, right) => right.expiresAt - left.expiresAt);

    const grant = candidates[0];
    if (!grant) {
      this.recordAudit({
        action: request.action,
        subjectId,
        resource: request.resource,
        allowed: false,
        reason: "NO_MATCHING_GRANT",
        timestamp: now
      });
      throw new CoreError(
        "PERMISSION_DENIED",
        `No grant allows ${request.action} on ${request.resource}`,
        { subjectId, action: request.action, resource: request.resource },
        [{ action: "request_permission", actionId: request.action, resource: request.resource }]
      );
    }

    const requestedExpiry = Math.min(
      request.validity?.expiresAt ?? Number.POSITIVE_INFINITY,
      request.validity?.durationMs === undefined
        ? Number.POSITIVE_INFINITY
        : now + request.validity.durationMs
    );
    const expiresAt = Math.min(grant.expiresAt, requestedExpiry);
    const requestedUses = request.validity?.uses ?? null;
    const remainingUses =
      requestedUses === null
        ? grant.remainingUses
        : grant.remainingUses === null
          ? requestedUses
          : Math.min(requestedUses, grant.remainingUses);

    const capability: StoredCapability = {
      id: this.idFactory(),
      grantId: grant.id,
      subjectId,
      action: request.action,
      resource: normalizeResource(request.resource),
      constraints: structuredClone(request.constraints ?? grant.constraints),
      expiresAt,
      remainingUses,
      globalEpoch: this.globalEpoch
    };
    this.capabilities.set(capability.id, capability);
    return {
      tokenId: capability.id,
      expiresAt,
      remainingUses
    };
  }

  authorize(tokenId: string, request: AuthorizationRequest): void {
    const now = this.clock();
    const capability = this.capabilities.get(tokenId);
    const deny = (reason: string): never => {
      this.recordAudit({
        action: request.action,
        subjectId: request.subjectId ?? capability?.subjectId ?? null,
        resource: request.resource,
        allowed: false,
        reason,
        timestamp: now,
        tokenId
      });
      throw new CoreError("PERMISSION_DENIED", `Permission denied: ${reason}`, {
        tokenId,
        action: request.action,
        resource: request.resource,
        reason
      });
    };

    if (!capability) {
      return deny("UNKNOWN_TOKEN");
    }
    if (capability.globalEpoch !== this.globalEpoch) return deny("GLOBAL_REVOCATION");
    if (capability.expiresAt <= now) return deny("TOKEN_EXPIRED");
    if (request.subjectId && capability.subjectId !== request.subjectId) {
      return deny("SUBJECT_MISMATCH");
    }
    if (capability.action !== request.action) return deny("ACTION_MISMATCH");
    if (!isResourceSubset(request.resource, capability.resource)) {
      return deny("RESOURCE_OUT_OF_SCOPE");
    }
    if (!isConstraintSubset(request.constraints ?? {}, capability.constraints)) {
      return deny("CONSTRAINT_ESCALATION");
    }

    const grant = this.grants.get(capability.grantId);
    if (!grant || grant.revoked) return deny("GRANT_REVOKED");
    if (request.sourceDigest !== undefined && grant.sourceDigest !== request.sourceDigest) {
      return deny("SOURCE_DIGEST_MISMATCH");
    }
    if (capability.remainingUses !== null && capability.remainingUses <= 0) {
      return deny("TOKEN_EXHAUSTED");
    }
    if (grant.remainingUses !== null && grant.remainingUses <= 0) return deny("GRANT_EXHAUSTED");

    const previousCapabilityUses = capability.remainingUses;
    const previousGrantUses = grant.remainingUses;
    if (capability.remainingUses !== null) capability.remainingUses -= 1;
    if (grant.remainingUses !== null) grant.remainingUses -= 1;
    try {
      // 次数消耗必须先持久化，再向调用方报告授权成功。
      this.persist();
    } catch (error) {
      capability.remainingUses = previousCapabilityUses;
      grant.remainingUses = previousGrantUses;
      throw error;
    }

    this.recordAudit({
      action: request.action,
      subjectId: capability.subjectId,
      resource: request.resource,
      allowed: true,
      reason: "AUTHORIZED",
      timestamp: now,
      tokenId
    });
  }

  revokeToken(tokenId: string): boolean {
    const deleted = this.capabilities.delete(tokenId);
    this.recordAudit({
      action: "permission.revoke.token",
      subjectId: null,
      resource: tokenId,
      allowed: true,
      reason: deleted ? "TOKEN_REVOKED" : "TOKEN_NOT_FOUND",
      timestamp: this.clock(),
      tokenId
    });
    return deleted;
  }

  revokeGrants(predicate: {
    subjectId?: string;
    action?: string;
    resource?: string;
  }): number {
    const snapshot = this.createSnapshot();
    let count = 0;
    const revokedGrantIds = new Set<string>();
    for (const grant of this.grants.values()) {
      if (
        (predicate.subjectId === undefined || grant.subjectId === predicate.subjectId) &&
        (predicate.action === undefined || grant.action === predicate.action) &&
        (predicate.resource === undefined || resourceMatches(predicate.resource, grant.resource))
      ) {
        if (!grant.revoked) {
          grant.revoked = true;
          count += 1;
        }
        revokedGrantIds.add(grant.id);
      }
    }

    for (const capability of this.capabilities.values()) {
      if (revokedGrantIds.has(capability.grantId)) {
        capability.remainingUses = 0;
      }
    }
    this.persistOrRestore(snapshot);

    this.recordAudit({
      action: "permission.revoke.grants",
      subjectId: predicate.subjectId ?? null,
      resource: predicate.resource ?? "*",
      allowed: true,
      reason: `REVOKED_${count}`,
      timestamp: this.clock()
    });
    return count;
  }

  revokeAll(): void {
    const snapshot = this.createSnapshot();
    for (const grant of this.grants.values()) grant.revoked = true;
    this.capabilities.clear();
    this.globalEpoch += 1;
    this.persistOrRestore(snapshot);
    this.recordAudit({
      action: "permission.revoke.all",
      subjectId: null,
      resource: "*",
      allowed: true,
      reason: `GLOBAL_EPOCH_${this.globalEpoch}`,
      timestamp: this.clock()
    });
  }

  /** 创建不含 Token 的授权快照，供安装失败时恢复事务前状态。 */
  createSnapshot(): PermissionBrokerSnapshot {
    return structuredClone({
      schemaVersion: 1 as const,
      grants: [...this.grants.values()],
      globalEpoch: this.globalEpoch
    });
  }

  /** 恢复快照并失效所有临时 Token；恢复本身也必须原子落盘。 */
  restoreSnapshot(snapshot: PermissionBrokerSnapshot): void {
    const restored = parsePermissionState(snapshot, "PERMISSION_SNAPSHOT_INVALID");
    const previous = this.createSnapshot();
    this.applyState(restored);
    try {
      this.persist();
    } catch (error) {
      this.applyState(previous);
      throw error;
    }
  }

  getGrant(grantId: string): PermissionGrant | undefined {
    const grant = this.grants.get(grantId);
    return grant ? structuredClone(grant) : undefined;
  }

  listGrants(subjectId?: string): PermissionGrant[] {
    return [...this.grants.values()]
      .filter((grant) => subjectId === undefined || grant.subjectId === subjectId)
      .map((grant) => structuredClone(grant));
  }

  getAuditTrail(): AuditEntry[] {
    return this.audit.map((entry) => ({ ...entry }));
  }

  getRevocationEpoch(): number {
    return this.globalEpoch;
  }

  private loadState(path: string): PersistedPermissionState {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: 1, grants: [], globalEpoch: 1 };
      }
      throw new CoreError("PERMISSION_STATE_CORRUPT", "Unable to read permission state", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
    try {
      return parsePermissionState(parseJsonStrict(text), "PERMISSION_STATE_CORRUPT");
    } catch (error) {
      if (error instanceof CoreError && error.code === "PERMISSION_STATE_CORRUPT") throw error;
      throw new CoreError("PERMISSION_STATE_CORRUPT", "Permission state is not valid JSON", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private applyState(state: PersistedPermissionState): void {
    this.grants.clear();
    for (const grant of state.grants) this.grants.set(grant.id, structuredClone(grant));
    this.globalEpoch = state.globalEpoch;
    // Token 只属于当前进程，恢复快照或重启后一律重新签发。
    this.capabilities.clear();
  }

  private persistOrRestore(snapshot: PermissionBrokerSnapshot): void {
    try {
      this.persist();
    } catch (error) {
      this.applyState(snapshot);
      throw error;
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    const directory = dirname(this.stateFile);
    const temporary = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`;
    const state: PersistedPermissionState = {
      schemaVersion: 1,
      grants: [...this.grants.values()],
      globalEpoch: this.globalEpoch
    };
    let handle: number | undefined;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      handle = openSync(temporary, "wx", 0o600);
      writeFileSync(handle, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      fsyncSync(handle);
      closeSync(handle);
      handle = undefined;
      renameSync(temporary, this.stateFile);
      // Windows 不支持目录 fsync；文件句柄已 fsync，跳过目录同步。
      if (process.platform !== "win32") {
        const directoryHandle = openSync(directory, "r");
        try {
          fsyncSync(directoryHandle);
        } finally {
          closeSync(directoryHandle);
        }
      }
    } catch (error) {
      if (handle !== undefined) {
        try {
          closeSync(handle);
        } catch {
          // 保留原始写入错误。
        }
      }
      rmSync(temporary, { force: true });
      throw new CoreError("PERMISSION_STATE_WRITE_FAILED", "Unable to persist permission state", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private recordAudit(entry: Omit<AuditEntry, "sequence">): void {
    this.auditSequence += 1;
    this.audit.push({ sequence: this.auditSequence, ...entry });
  }
}
