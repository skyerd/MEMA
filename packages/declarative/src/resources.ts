/**
 * 文件名: resources.ts
 * 描述: 声明式 Resource 只读取数服务；支持静态数据、计划查询与 Provider 代理，带输出/分页/大小限制。
 */

import type { DeclarativeResource, JsonValue } from "../../spec/src/types.js";
import { assertPlainJsonValue, isPlainObjectValue } from "./expression.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";

export const DECLARATIVE_RESOURCE_ERROR_CODES = {
  UNKNOWN: "DECLARATIVE_UNKNOWN_RESOURCE",
  PAGINATION_INVALID: "DECLARATIVE_RESOURCE_PAGINATION_INVALID",
  OUTPUT_TOO_LARGE: "DECLARATIVE_RESOURCE_OUTPUT_TOO_LARGE",
  READ_ONLY_VIOLATION: "DECLARATIVE_RESOURCE_READ_ONLY"
} as const;

export interface DeclarativeResourcePolicy {
  /** 未指定 limit 时的默认页大小。 */
  readonly defaultLimit?: number;
  /** 单页最大条数，插件不能突破。 */
  readonly maxLimit?: number;
  /** 单次返回序列化后的最大字节数。 */
  readonly maxBytes?: number;
}

export const DECLARATIVE_RESOURCE_DEFAULT_LIMIT = 100;
export const DECLARATIVE_RESOURCE_MAX_LIMIT = 1_000;
export const DECLARATIVE_RESOURCE_MAX_BYTES = 256 * 1024;

export interface DeclarativeResourceQuery {
  readonly offset?: number;
  readonly limit?: number;
}

export interface DeclarativeResourcePage {
  readonly items: readonly JsonValue[];
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
  readonly hasMore: boolean;
}

interface PaginationSlice {
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
  readonly hasMore: boolean;
}

/** 外部数据源：计划查询或 Provider 代理；返回原始 JSON，服务负责分页与裁剪。 */
export type DeclarativeResourceResolver = (
  resourceId: string,
  query: DeclarativeResourceQuery
) => Promise<JsonValue>;

export interface DeclarativeResourceServiceOptions {
  readonly resources: Readonly<Record<string, DeclarativeResource>>;
  /** 针对本地声明式 Resource 的计划查询/Provider 代理。 */
  readonly resolvers?: Readonly<Record<string, DeclarativeResourceResolver>>;
  /** 未在本地声明的 Resource 一律经此外部代理读取（跨插件/Provider）。 */
  readonly external?: DeclarativeResourceResolver;
  readonly policy?: DeclarativeResourcePolicy;
}

const MAX_TOTAL_ITEMS_FOR_SCAN = 100_000;

/**
 * 声明式 Resource 服务。
 * - 只读：任何读取都返回深拷贝，调用方无法改动底层数据或宿主对象；
 * - 分页：数组按 offset/limit 切片，limit 受策略上限约束；
 * - 大小：单次输出序列化字节超过上限即失败关闭；
 * - 不暴露任何写接口，写操作必须回到 Tool。
 */
export class DeclarativeResourceService {
  private readonly resources: Readonly<Record<string, DeclarativeResource>>;
  private readonly resolvers: Readonly<Record<string, DeclarativeResourceResolver>>;
  private readonly external?: DeclarativeResourceResolver;
  private readonly defaultLimit: number;
  private readonly maxLimit: number;
  private readonly maxBytes: number;

  constructor(options: DeclarativeResourceServiceOptions) {
    this.resources = options.resources;
    this.resolvers = options.resolvers ?? {};
    this.external = options.external;
    this.defaultLimit = normalizeLimit(
      options.policy?.defaultLimit,
      DECLARATIVE_RESOURCE_DEFAULT_LIMIT
    );
    this.maxLimit = Math.max(
      this.defaultLimit,
      normalizeLimit(options.policy?.maxLimit, DECLARATIVE_RESOURCE_MAX_LIMIT)
    );
    this.maxBytes = options.policy?.maxBytes ?? DECLARATIVE_RESOURCE_MAX_BYTES;
  }

  /** 已声明（本地）Resource ID 列表。 */
  localResourceIds(): string[] {
    return Object.keys(this.resources).sort((left, right) => left.localeCompare(right));
  }

  /**
   * 执行器取数入口：返回数据本身（数组已分页切片）。
   * `resource` 是 `resource.read` 步骤求值后的选择值，可为空。
   */
  async read(resourceId: string, resource: JsonValue): Promise<JsonValue> {
    const query = parseQuery(resource);
    const raw = await this.resolve(resourceId, query);
    if (Array.isArray(raw)) {
      const page = this.paginate(raw, query);
      const items = raw.slice(page.offset, page.offset + page.limit).map((item, index) => {
        return assertPlainJsonValue(item, `resource/${resourceId}/${page.offset + index}`, {
          maxArrayLength: this.maxLimit
        });
      });
      this.assertSize(resourceId, items);
      return items;
    }
    const value = assertPlainJsonValue(raw, `resource/${resourceId}`, {
      maxArrayLength: this.maxLimit
    });
    this.assertSize(resourceId, value);
    return value;
  }

  /** UI/参考宿主取数入口：返回带分页元信息的页对象。 */
  async query(resourceId: string, query: DeclarativeResourceQuery = {}): Promise<DeclarativeResourcePage> {
    const normalized = normalizeQuery(query);
    const raw = await this.resolve(resourceId, normalized);
    if (Array.isArray(raw)) {
      const page = this.paginate(raw, normalized);
      const items = raw.slice(page.offset, page.offset + page.limit).map((item, index) => {
        return assertPlainJsonValue(item, `resource/${resourceId}/${page.offset + index}`, {
          maxArrayLength: this.maxLimit
        });
      });
      this.assertSize(resourceId, items);
      return { ...page, items };
    }
    const value = assertPlainJsonValue(raw, `resource/${resourceId}`, {
      maxArrayLength: this.maxLimit
    });
    this.assertSize(resourceId, value);
    return {
      items: [value],
      offset: 0,
      limit: this.defaultLimit,
      total: 1,
      hasMore: false
    };
  }

  private async resolve(
    resourceId: string,
    query: DeclarativeResourceQuery
  ): Promise<JsonValue> {
    const declared = Object.prototype.hasOwnProperty.call(this.resources, resourceId)
      ? this.resources[resourceId]
      : undefined;
    if (declared) {
      const resolver = this.resolvers[resourceId];
      if (resolver) {
        return resolver(resourceId, query);
      }
      return declared.value ?? null;
    }
    if (this.external) {
      return this.external(resourceId, query);
    }
    throw declarativeError(
      DECLARATIVE_RESOURCE_ERROR_CODES.UNKNOWN,
      `Unknown declarative resource ${resourceId}`,
      "#/resources",
      { resourceId }
    );
  }

  private paginate(raw: JsonValue[], query: DeclarativeResourceQuery): PaginationSlice {
    if (raw.length > MAX_TOTAL_ITEMS_FOR_SCAN) {
      throw declarativeError(
        DECLARATIVE_RESOURCE_ERROR_CODES.OUTPUT_TOO_LARGE,
        "Resource exceeds scannable item limit",
        "#/resources",
        { total: raw.length, limit: MAX_TOTAL_ITEMS_FOR_SCAN }
      );
    }
    const total = raw.length;
    const offset = Math.min(query.offset ?? 0, total);
    const requested = query.limit ?? this.defaultLimit;
    const capped = Math.max(0, Math.min(requested, this.maxLimit));
    const limit = Math.max(0, Math.min(capped, total - offset));
    return {
      offset,
      limit,
      total,
      hasMore: offset + limit < total
    };
  }

  private assertSize(resourceId: string, value: JsonValue): void {
    const serialized = JSON.stringify(value ?? null);
    const bytes = Buffer.byteLength(serialized ?? "", "utf8");
    if (bytes > this.maxBytes) {
      throw declarativeError(
        DECLARATIVE_RESOURCE_ERROR_CODES.OUTPUT_TOO_LARGE,
        `Resource ${resourceId} output exceeds ${this.maxBytes} bytes`,
        "#/resources",
        { resourceId, bytes, limit: this.maxBytes }
      );
    }
  }
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return value;
}

function parseQuery(resource: JsonValue): DeclarativeResourceQuery {
  if (isPlainObjectValue(resource)) {
    const query: { offset?: number; limit?: number } = {};
    if (resource["offset"] !== undefined) query.offset = readNonNegativeInteger(resource["offset"], "offset");
    if (resource["limit"] !== undefined) query.limit = readPositiveInteger(resource["limit"], "limit");
    return query;
  }
  return {};
}

function normalizeQuery(query: DeclarativeResourceQuery): DeclarativeResourceQuery {
  const normalized: { offset?: number; limit?: number } = {};
  if (query.offset !== undefined) normalized.offset = readNonNegativeInteger(query.offset, "offset");
  if (query.limit !== undefined) normalized.limit = readPositiveInteger(query.limit, "limit");
  return normalized;
}

function readNonNegativeInteger(value: unknown, field: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw declarativeError(
      DECLARATIVE_RESOURCE_ERROR_CODES.PAGINATION_INVALID,
      `Resource ${field} must be a non-negative integer`,
      "#/resources",
      { field, value: typeof value === "number" ? value : typeof value }
    );
  }
  return value;
}

function readPositiveInteger(value: unknown, field: string): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw declarativeError(
      DECLARATIVE_RESOURCE_ERROR_CODES.PAGINATION_INVALID,
      `Resource ${field} must be a positive integer`,
      "#/resources",
      { field, value: typeof value === "number" ? value : typeof value }
    );
  }
  return value;
}

/** 只读辅助：当调用方尝试借用服务写资源时给出稳定错误。 */
export function assertResourceReadOnly(operation: string): never {
  throw declarativeError(
    DECLARATIVE_RESOURCE_ERROR_CODES.READ_ONLY_VIOLATION,
    `Resources are read-only; use a Tool for ${operation}`,
    "#/resources"
  );
}

export { CODES as DECLARATIVE_RESOURCE_CODES };
