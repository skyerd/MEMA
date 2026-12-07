/**
 * 文件名: budget.ts
 * 描述: 声明式执行预算常量、解析与运行时计量；插件只能收紧不能放宽上限。
 */

import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";

/** 单次执行步数（含 map 展开）默认上限。 */
export const DECLARATIVE_DEFAULT_MAX_STEPS = 128;
/** map 项数默认上限。 */
export const DECLARATIVE_DEFAULT_MAX_MAP_ITEMS = 100;
/** if/map 嵌套默认上限。 */
export const DECLARATIVE_DEFAULT_MAX_DEPTH = 8;
/** 单次输出默认上限（64 KiB）。 */
export const DECLARATIVE_DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
/** 默认执行超时（5 秒）。 */
export const DECLARATIVE_DEFAULT_TIMEOUT_MS = 5_000;
/** 表达式嵌套默认上限。 */
export const DECLARATIVE_DEFAULT_MAX_EXPRESSION_DEPTH = 16;

export interface DeclarativeExecutionBudget {
  readonly maxSteps: number;
  readonly maxMapItems: number;
  readonly maxDepth: number;
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  readonly maxExpressionDepth: number;
}

const BUDGET_FIELDS: ReadonlyArray<keyof DeclarativeExecutionBudget> = [
  "maxSteps",
  "maxMapItems",
  "maxDepth",
  "maxOutputBytes",
  "timeoutMs",
  "maxExpressionDepth"
];

const DEFAULT_BUDGET: DeclarativeExecutionBudget = {
  maxSteps: DECLARATIVE_DEFAULT_MAX_STEPS,
  maxMapItems: DECLARATIVE_DEFAULT_MAX_MAP_ITEMS,
  maxDepth: DECLARATIVE_DEFAULT_MAX_DEPTH,
  maxOutputBytes: DECLARATIVE_DEFAULT_MAX_OUTPUT_BYTES,
  timeoutMs: DECLARATIVE_DEFAULT_TIMEOUT_MS,
  maxExpressionDepth: DECLARATIVE_DEFAULT_MAX_EXPRESSION_DEPTH
};

/**
 * 逐字段取默认值、Profile/策略与插件请求的较小值。
 * 任何来源都无法提高默认上限，因此插件不能放宽预算。
 */
export function resolveExecutionBudget(
  ...sources: ReadonlyArray<Partial<DeclarativeExecutionBudget> | undefined>
): DeclarativeExecutionBudget {
  const result: Record<string, number> = { ...DEFAULT_BUDGET };
  for (const field of BUDGET_FIELDS) {
    let value = DEFAULT_BUDGET[field];
    for (const source of sources) {
      const candidate = source?.[field];
      if (candidate === undefined) continue;
      // 非有限或非正数视为无效，不得绕过默认上限。
      if (!Number.isFinite(candidate) || candidate <= 0) continue;
      value = Math.min(value, candidate);
    }
    result[field] = value;
  }
  return result as unknown as DeclarativeExecutionBudget;
}

/** 计算输出 JSON 的 UTF-8 字节数；非 JSON 值会在序列化时抛错。 */
export function outputByteLength(value: unknown): number {
  const serialized = JSON.stringify(value ?? null);
  return Buffer.byteLength(serialized ?? "", "utf8");
}

/** 运行期预算计量器；越界统一抛 DECLARATIVE_BUDGET_EXCEEDED。 */
export class DeclarativeBudgetTracker {
  private steps = 0;

  constructor(
    readonly budget: DeclarativeExecutionBudget,
    private readonly rootPath = "#"
  ) {}

  usedSteps(): number {
    return this.steps;
  }

  chargeStep(stepId: string): void {
    this.steps += 1;
    if (this.steps > this.budget.maxSteps) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Execution exceeded ${this.budget.maxSteps} steps`,
        this.rootPath,
        { stepId, steps: this.steps, limit: this.budget.maxSteps }
      );
    }
  }

  assertDepth(depth: number, stepId: string): void {
    if (depth > this.budget.maxDepth) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Nesting depth exceeded ${this.budget.maxDepth}`,
        this.rootPath,
        { stepId, depth, limit: this.budget.maxDepth }
      );
    }
  }

  assertMapItems(count: number, stepId: string): void {
    if (count > this.budget.maxMapItems) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `map over exceeds ${this.budget.maxMapItems} items`,
        this.rootPath,
        { stepId, count, limit: this.budget.maxMapItems }
      );
    }
  }

  assertOutputBytes(value: unknown, path: string): void {
    const bytes = outputByteLength(value);
    if (bytes > this.budget.maxOutputBytes) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Output exceeds ${this.budget.maxOutputBytes} bytes`,
        path,
        { bytes, limit: this.budget.maxOutputBytes }
      );
    }
  }
}
