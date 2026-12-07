/**
 * 文件名: worker-principal.ts
 * 描述: Host 为每个 Worker 通道固定的身份主体，消息中的身份字段不能覆盖该绑定。
 */
import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";

export interface WorkerPrincipal {
  installationId: string;
  pluginInstanceId: string;
  packageId: string;
  subjectId: string;
  generationId: string;
  workerId: string;
  sessionId: string;
  revocationEpoch: number;
}

export type WorkerIdentityMode = "development" | "managed";

export const DEVELOPMENT_IDENTITY_PREFIX = "development-";
export const DEVELOPMENT_SUBJECT_ID = "development";

const IDENTITY_STRING_FIELDS = [
  "installationId",
  "pluginInstanceId",
  "packageId",
  "subjectId",
  "generationId",
  "workerId",
  "sessionId"
] as const;

type IdentityStringField = (typeof IDENTITY_STRING_FIELDS)[number];

/**
 * 消息顶层的身份字段到 Host 绑定字段的映射。
 * 同名字段只用于一致性诊断，不参与认证。
 */
const MESSAGE_IDENTITY_FIELDS: Record<string, keyof WorkerPrincipal> = {
  installationId: "installationId",
  pluginInstanceId: "pluginInstanceId",
  instanceId: "pluginInstanceId",
  packageId: "packageId",
  subjectId: "subjectId",
  userId: "subjectId",
  generationId: "generationId",
  generation: "generationId",
  workerId: "workerId",
  sessionId: "sessionId",
  revocationEpoch: "revocationEpoch"
};

function identityError(message: string, details: Record<string, unknown> = {}): CoreError {
  return new CoreError("CALLER_IDENTITY_UNTRUSTED", message, details);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertNonEmptyString(value: unknown, field: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw identityError(`Worker principal field is missing or empty: ${field}`, { field });
  }
}

function assertRevocationEpoch(value: unknown): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw identityError("Worker principal revocationEpoch is invalid", {
      field: "revocationEpoch"
    });
  }
}

export function isCompleteWorkerPrincipal(value: unknown): value is WorkerPrincipal {
  if (!isPlainObject(value)) return false;
  for (const field of IDENTITY_STRING_FIELDS) {
    if (typeof value[field] !== "string" || value[field].length === 0) return false;
  }
  return (
    typeof value.revocationEpoch === "number" &&
    Number.isInteger(value.revocationEpoch) &&
    value.revocationEpoch >= 0
  );
}

export function assertCompleteWorkerPrincipal(value: unknown): asserts value is WorkerPrincipal {
  if (!isPlainObject(value)) {
    throw identityError("Worker principal must be a plain object");
  }
  for (const field of IDENTITY_STRING_FIELDS) {
    assertNonEmptyString(value[field], field);
  }
  assertRevocationEpoch(value.revocationEpoch);
}

export interface ResolveWorkerPrincipalOptions {
  manifestId: string;
  sessionId: string;
  revocationEpoch?: number;
  mode?: WorkerIdentityMode;
  principal?: Partial<WorkerPrincipal>;
  idFactory?: () => string;
}

/**
 * Host 创建 WorkerProcess 时调用。Managed 模式要求完整身份；
 * Development 模式可以补全显式的 development 身份，但仍不能改写 packageId/session。
 */
export function resolveWorkerPrincipal(
  options: ResolveWorkerPrincipalOptions
): Readonly<WorkerPrincipal> {
  assertNonEmptyString(options.manifestId, "manifestId");
  assertNonEmptyString(options.sessionId, "sessionId");

  const supplied = options.principal ?? {};
  if (!isPlainObject(supplied)) {
    throw identityError("Worker principal must be a plain object");
  }

  for (const field of IDENTITY_STRING_FIELDS) {
    const value = supplied[field];
    if (value !== undefined) assertNonEmptyString(value, field);
  }
  if (supplied.revocationEpoch !== undefined) {
    assertRevocationEpoch(supplied.revocationEpoch);
  }

  if (supplied.packageId !== undefined && supplied.packageId !== options.manifestId) {
    throw identityError("Worker principal packageId does not match manifest", {
      field: "packageId"
    });
  }
  if (supplied.sessionId !== undefined && supplied.sessionId !== options.sessionId) {
    throw identityError("Worker principal sessionId does not match channel", {
      field: "sessionId"
    });
  }

  const revocationEpoch =
    options.revocationEpoch ??
    supplied.revocationEpoch ??
    0;
  if (supplied.revocationEpoch !== undefined && supplied.revocationEpoch !== revocationEpoch) {
    throw identityError("Worker principal revocationEpoch does not match channel", {
      field: "revocationEpoch"
    });
  }

  const mode: WorkerIdentityMode =
    options.mode ?? (isCompleteWorkerPrincipal(supplied) ? "managed" : "development");

  if (mode === "managed") {
    assertCompleteWorkerPrincipal(supplied);
    if (supplied.packageId !== options.manifestId) {
      throw identityError("Worker principal packageId does not match manifest", {
        field: "packageId"
      });
    }
    if (supplied.sessionId !== options.sessionId) {
      throw identityError("Worker principal sessionId does not match channel", {
        field: "sessionId"
      });
    }
    if (supplied.revocationEpoch !== revocationEpoch) {
      throw identityError("Worker principal revocationEpoch does not match channel", {
        field: "revocationEpoch"
      });
    }
    return Object.freeze({ ...supplied });
  }

  const id = (options.idFactory ?? randomUUID)();
  const principal: WorkerPrincipal = {
    installationId:
      supplied.installationId ?? `${DEVELOPMENT_IDENTITY_PREFIX}installation-${id}`,
    pluginInstanceId:
      supplied.pluginInstanceId ?? `${DEVELOPMENT_IDENTITY_PREFIX}instance-${id}`,
    packageId: options.manifestId,
    subjectId: supplied.subjectId ?? DEVELOPMENT_SUBJECT_ID,
    generationId:
      supplied.generationId ?? `${DEVELOPMENT_IDENTITY_PREFIX}generation-${id}`,
    workerId: supplied.workerId ?? `${DEVELOPMENT_IDENTITY_PREFIX}worker-${id}`,
    sessionId: options.sessionId,
    revocationEpoch
  };
  return Object.freeze(principal);
}

/**
 * 校验消息自报的身份字段与 Host 绑定一致。任何不一致都拒绝，绝不覆盖 principal。
 * 该函数只读取消息顶层与 `principal` 顶层，不递归进入业务参数。
 */
export function assertMessageIdentity(message: unknown, principal: WorkerPrincipal): void {
  if (!isPlainObject(message)) return;

  for (const [field, boundField] of Object.entries(MESSAGE_IDENTITY_FIELDS)) {
    if (!(field in message)) continue;
    if (message[field] !== principal[boundField]) {
      throw identityError("Message identity does not match Host channel binding", {
        field,
        boundField
      });
    }
  }

  if ("principal" in message) {
    const nested = message.principal;
    if (!isPlainObject(nested)) {
      throw identityError("Message principal must be a plain object", { field: "principal" });
    }
    for (const [field, boundField] of Object.entries(MESSAGE_IDENTITY_FIELDS)) {
      if (!(field in nested)) continue;
      if (nested[field] !== principal[boundField]) {
        throw identityError("Message identity does not match Host channel binding", {
          field: `principal.${field}`,
          boundField
        });
      }
    }
  }
}

export function principalForDiagnostics(principal: WorkerPrincipal): Record<string, string | number> {
  return {
    installationId: principal.installationId,
    pluginInstanceId: principal.pluginInstanceId,
    packageId: principal.packageId,
    subjectId: principal.subjectId,
    generationId: principal.generationId,
    workerId: principal.workerId,
    sessionId: principal.sessionId,
    revocationEpoch: principal.revocationEpoch
  };
}