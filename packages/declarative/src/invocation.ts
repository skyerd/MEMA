/**
 * 文件名: invocation.ts
 * 描述: 声明式调用上下文、幂等键派生、动作摘要与跨重试幂等账本。
 */

import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import { sha256Json, type Sha256Digest } from "../../common/src/digest.js";
import type { JsonValue } from "../../spec/src/types.js";
import { assertPlainJsonValue } from "./expression.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";
import { resolveExecutionBudget, type DeclarativeExecutionBudget } from "./budget.js";
import { verifyPlanDigest, type DeclarativePlan, type DeclarativeToolPlan } from "./plan.js";

/** 调用方身份，绑定到具体安装/实例/代际/主体。 */
export interface DeclarativeCallerIdentity {
  readonly subjectId: string;
  readonly installationId?: string;
  readonly pluginInstanceId?: string;
  readonly generation?: string;
}

export interface CreateInvocationOptions {
  readonly plan: DeclarativePlan;
  readonly toolId: string;
  readonly input: JsonValue;
  readonly caller: DeclarativeCallerIdentity;
  /** 创建调用时捕获的撤销纪元；执行前/出队前/副作用前必须重查。 */
  readonly revocationEpoch: number;
  readonly policyBudget?: Partial<DeclarativeExecutionBudget>;
  readonly budget?: Partial<DeclarativeExecutionBudget>;
  readonly context?: Record<string, JsonValue>;
  readonly event?: JsonValue;
  readonly invocationId?: string;
  /** 外部触发器提供的幂等基键（例如事件 ID），用于跨 invocation 去重。 */
  readonly idempotencyKey?: string;
  readonly deadlineAt?: number;
  readonly clock?: () => number;
  readonly idFactory?: () => string;
}

export interface DeclarativeInvocation {
  readonly invocationId: string;
  readonly planDigest: Sha256Digest;
  readonly packageId: string;
  readonly generation?: string;
  readonly toolId: string;
  readonly input: JsonValue;
  readonly caller: DeclarativeCallerIdentity;
  readonly revocationEpoch: number;
  readonly budget: DeclarativeExecutionBudget;
  readonly context: Record<string, JsonValue>;
  readonly event: JsonValue;
  readonly deadlineAt: number;
  readonly explicitIdempotencyKey?: string;
}

function cloneJson(value: JsonValue, path: string): JsonValue {
  return assertPlainJsonValue(value, path);
}

/**
 * 校验不可变计划后创建调用上下文。
 * planDigest 与计划不一致、未知 Tool、非法输入或调用方身份缺失都会失败关闭。
 */
export function createInvocation(options: CreateInvocationOptions): DeclarativeInvocation {
  const { plan } = options;
  if (!verifyPlanDigest(plan)) {
    throw declarativeError(
      CODES.PLAN_DIGEST_MISMATCH,
      "Plan digest does not match plan body",
      "#",
      { planDigest: plan.planDigest }
    );
  }
  const toolPlan = plan.tools[options.toolId] ?? plan.resourcePlans?.[options.toolId];
  if (!toolPlan) {
    throw declarativeError(
      CODES.UNKNOWN_TOOL,
      `Unknown declarative tool ${options.toolId}`,
      "#",
      { toolId: options.toolId }
    );
  }
  if (typeof options.caller?.subjectId !== "string" || options.caller.subjectId.length === 0) {
    throw declarativeError(
      CODES.INVALID_INVOCATION,
      "Invocation caller subjectId is required",
      "#/caller"
    );
  }
  if (!Number.isSafeInteger(options.revocationEpoch) || options.revocationEpoch < 0) {
    throw declarativeError(
      CODES.INVALID_INVOCATION,
      "Invocation revocation epoch must be a non-negative integer",
      "#/revocationEpoch"
    );
  }

  const input = cloneJson(options.input, "input");
  const budget = resolveExecutionBudget(options.policyBudget, {
    timeoutMs: toolPlan.timeoutMs
  }, options.budget);

  const clock = options.clock ?? (() => Date.now());
  const now = clock();
  const deadlineAt = Math.min(
    now + budget.timeoutMs,
    options.deadlineAt ?? Number.POSITIVE_INFINITY
  );

  const idFactory = options.idFactory ?? randomUUID;
  const invocationId = options.invocationId ?? `inv-${idFactory()}`;

  return Object.freeze({
    invocationId,
    planDigest: plan.planDigest,
    packageId: plan.package.id,
    ...(plan.package.generation ? { generation: plan.package.generation } : {}),
    toolId: options.toolId,
    input,
    caller: Object.freeze({ ...options.caller }),
    revocationEpoch: options.revocationEpoch,
    budget,
    context: cloneJson((options.context ?? {}) as JsonValue, "context") as Record<string, JsonValue>,
    event: cloneJson(options.event ?? null, "event"),
    deadlineAt,
    ...(options.idempotencyKey ? { explicitIdempotencyKey: options.idempotencyKey } : {})
  });
}

/**
 * 默认幂等键：planDigest + invocationId + toolId + stepId。
 * toolId 参与以避免同一 invocation 内本地 Tool 的步骤 ID 碰撞。
 */
export function deriveIdempotencyKey(
  planDigest: string,
  invocationId: string,
  toolId: string,
  stepId: string
): string {
  return `${planDigest}:${invocationId}:${toolId}:${stepId}`;
}

/** 物理动作请求摘要，用于识别“同 key 不同摘要”。 */
export function computeActionRequestDigest(descriptor: JsonValue): Sha256Digest {
  return sha256Json(descriptor);
}

export type DeclarativeActionStatus = "succeeded" | "unknown";

interface IdempotencyRecord {
  requestDigest: string;
  status: DeclarativeActionStatus;
  result?: JsonValue;
}

interface InflightRecord {
  requestDigest: string;
  promise: Promise<JsonValue>;
}

function isOperationOutcomeUnknown(error: unknown): boolean {
  return (
    error instanceof CoreError &&
    (error.code === CODES.OPERATION_OUTCOME_UNKNOWN || error.details["outcome"] === "unknown")
  );
}

/**
 * 幂等账本：
 * - 同 key 同摘要命中已完成记录时复用结果，不产生新物理动作；
 * - 同 key 不同摘要拒绝（IDEMPOTENCY_KEY_REUSED）；
 * - 已分派但失联记为 unknown，之后同 key 直接返回 OPERATION_OUTCOME_UNKNOWN，不自动重试；
 * - 明确失败（未分派）删除记录，允许外层按策略重试。
 */
export class DeclarativeIdempotencyLedger {
  private readonly records = new Map<string, IdempotencyRecord>();
  private readonly inflight = new Map<string, InflightRecord>();

  has(key: string): boolean {
    return this.records.has(key);
  }

  status(key: string): DeclarativeActionStatus | undefined {
    return this.records.get(key)?.status;
  }

  async run(
    key: string,
    requestDigest: string,
    operation: () => Promise<JsonValue>
  ): Promise<JsonValue> {
    if (typeof key !== "string" || key.length === 0) {
      throw declarativeError(
        CODES.IDEMPOTENCY_KEY_REQUIRED,
        "Idempotency key is required for this side-effecting step",
        "#"
      );
    }

    const existing = this.records.get(key);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw declarativeError(
          CODES.IDEMPOTENCY_KEY_REUSED,
          "Idempotency key was reused with a different request",
          "#",
          { key }
        );
      }
      if (existing.status === "unknown") {
        throw declarativeError(
          CODES.OPERATION_OUTCOME_UNKNOWN,
          "Operation outcome is unknown; refusing to retry",
          "#",
          { key, retryable: false }
        );
      }
      return cloneJson(existing.result ?? null, "idempotentResult");
    }

    const running = this.inflight.get(key);
    if (running) {
      if (running.requestDigest !== requestDigest) {
        throw declarativeError(
          CODES.IDEMPOTENCY_KEY_REUSED,
          "Idempotency key was reused with a different request",
          "#",
          { key }
        );
      }
      return running.promise;
    }

    const promise = (async (): Promise<JsonValue> => {
      try {
        const result = await operation();
        this.records.set(key, {
          requestDigest,
          status: "succeeded",
          result: cloneJson(result, "idempotentResult")
        });
        return result;
      } catch (error) {
        if (isOperationOutcomeUnknown(error)) {
          this.records.set(key, { requestDigest, status: "unknown" });
        }
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, { requestDigest, promise });
    return promise;
  }

  snapshot(): Record<string, { requestDigest: string; status: DeclarativeActionStatus }> {
    return Object.fromEntries(
      [...this.records.entries()].map(([key, record]) => [
        key,
        { requestDigest: record.requestDigest, status: record.status }
      ])
    );
  }
}

export function toolSupportsIdempotency(toolPlan: DeclarativeToolPlan): boolean {
  return toolPlan.idempotency === "required";
}
