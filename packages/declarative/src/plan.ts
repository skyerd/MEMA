/**
 * 文件名: plan.ts
 * 描述: 可序列化声明式执行计划类型、JCS 摘要与不可变封装。
 */

import { sha256Json, type Sha256Digest } from "../../common/src/digest.js";
import type {
  DeclarativeExpression,
  DeclarativeJsonSchema,
  DeclarativeResource,
  DeclarativeStep
} from "../../spec/src/types.js";

export const DECLARATIVE_PLAN_SCHEMA_VERSION = 1;
export const DECLARATIVE_PLAN_VERSION = 1;

export type DeclarativeSideEffect = "none" | "read" | "write" | "external";
export type DeclarativeDependencyKind = "tool" | "resource" | "event" | "http" | "prompt";

export interface DeclarativeDependency {
  readonly kind: DeclarativeDependencyKind;
  readonly id: string;
  readonly path: string;
  readonly capabilityApi?: string;
  readonly packageId?: string;
  readonly packageVersion?: string;
  readonly permission?: string;
  readonly sideEffect?: DeclarativeSideEffect;
  readonly idempotent?: boolean;
  readonly method?: string;
  readonly origin?: string;
}

export interface DeclarativePermissionRequirement {
  readonly action: string;
  readonly resource: string;
  readonly path: string;
}

export interface DeclarativeToolPlan {
  readonly id: string;
  readonly inputSchema: DeclarativeJsonSchema;
  readonly outputSchema: DeclarativeJsonSchema;
  readonly steps: readonly DeclarativeStep[];
  readonly output: DeclarativeExpression;
  readonly timeoutMs: number;
  readonly idempotency: "required" | "forbidden";
  readonly sideEffect: DeclarativeSideEffect;
  readonly dependencies: readonly DeclarativeDependency[];
  readonly permissions: readonly DeclarativePermissionRequirement[];
}

export interface DeclarativeTriggerPlan {
  readonly id: string;
  readonly kind: "event" | "schedule";
  readonly event?: string;
  readonly schedule?: string;
  readonly filter?: DeclarativeExpression;
  readonly tool: string;
  readonly input: DeclarativeExpression;
  readonly idempotencyKey: DeclarativeExpression;
  readonly concurrency: "serial" | "latest" | "parallel";
  readonly queueLimit: number;
  readonly dependencies: readonly DeclarativeDependency[];
  readonly permissions: readonly DeclarativePermissionRequirement[];
}

export interface DeclarativePlanPackage {
  readonly id: string;
  readonly version: string;
  readonly coreApi: string;
  readonly digest?: string;
  readonly generation?: string;
}

/** 参与 planDigest 的计划正文；不包含 planDigest 自身。 */
export interface DeclarativePlanBody {
  readonly schemaVersion: typeof DECLARATIVE_PLAN_SCHEMA_VERSION;
  readonly planVersion: typeof DECLARATIVE_PLAN_VERSION;
  readonly package: DeclarativePlanPackage;
  readonly hostApi: string;
  readonly tools: Readonly<Record<string, DeclarativeToolPlan>>;
  readonly resources: Readonly<Record<string, DeclarativeResource>>;
  readonly resourcePlans?: Readonly<Record<string, DeclarativeToolPlan>>;
  readonly triggers: readonly DeclarativeTriggerPlan[];
  readonly dependencies: readonly DeclarativeDependency[];
  readonly permissions: readonly DeclarativePermissionRequirement[];
  readonly warnings: readonly string[];
}

export interface DeclarativePlan extends DeclarativePlanBody {
  readonly planDigest: Sha256Digest;
}

/** 使用 JCS + SHA-256 计算稳定计划摘要。 */
export function computePlanDigest(body: DeclarativePlanBody): Sha256Digest {
  return sha256Json(body);
}

export function planDigestBody(plan: DeclarativePlan): DeclarativePlanBody {
  const { planDigest: _planDigest, ...body } = plan;
  return body;
}

export function recomputePlanDigest(plan: DeclarativePlan): Sha256Digest {
  return computePlanDigest(planDigestBody(plan));
}

export function verifyPlanDigest(plan: DeclarativePlan): boolean {
  return recomputePlanDigest(plan) === plan.planDigest;
}

/** 递归冻结计划，确保执行阶段不能改变 Tool/Origin/Event 等引用。 */
export function deepFreezePlan<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreezePlan(record[key]);
    }
  }
  return value;
}