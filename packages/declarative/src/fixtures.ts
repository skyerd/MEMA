/**
 * 文件名: fixtures.ts
 * 描述: 声明式插件测试夹具的生成、严格解析与最小输入推导。
 *
 * 夹具是不可信 AI 输入：本模块只返回结构化数据，不执行夹具中的任何内容。
 */

import type {
  DeclarativeJsonSchema,
  DeclarativePlugin,
  JsonValue
} from "../../spec/src/types.js";
import { DECLARATIVE_AI_ERROR_CODES, assertSafeAiInput } from "./ai-context.js";
import { declarativeError } from "./errors.js";
import { isPlainObjectValue } from "./expression.js";

export const DECLARATIVE_FIXTURE_LIMITS = {
  maxFixtures: 64,
  maxBytes: 1024 * 1024,
  maxOutputBytes: 256 * 1024
} as const;

export type DeclarativeFixtureStatus = "ok" | "error" | "denied" | "timeout" | "unknown";
export type DeclarativeSimulationStatus =
  | DeclarativeFixtureStatus
  | "skipped"
  | "expectation_mismatch";

const FIXTURE_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "error",
  "denied",
  "timeout",
  "unknown"
]);

export interface DeclarativeFixtureResponse {
  readonly status: DeclarativeFixtureStatus;
  readonly output?: JsonValue;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface DeclarativeFixtureGrant {
  readonly action: string;
  readonly resource: string;
  readonly revoked?: boolean;
  readonly expiresAt?: number;
}

export interface DeclarativeFixtureExpectation {
  readonly status?: DeclarativeSimulationStatus;
  readonly output?: JsonValue;
  readonly errorCode?: string;
}

export interface DeclarativeFixture {
  readonly id: string;
  readonly description?: string;
  readonly toolId?: string;
  readonly triggerId?: string;
  readonly input?: JsonValue;
  readonly event?: JsonValue;
  readonly capabilities?: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly resources?: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly http?: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly events?: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly delegations?: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly grants?: readonly DeclarativeFixtureGrant[];
  readonly expect?: DeclarativeFixtureExpectation;
}

export interface DeclarativeFixtureSet {
  readonly schemaVersion: 1;
  readonly fixtures: readonly DeclarativeFixture[];
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,80}$/;

function requireString(value: unknown, field: string, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      `${field} is required`,
      path
    );
  }
  return value;
}

function parseResponseMap(
  input: unknown,
  path: string
): Record<string, DeclarativeFixtureResponse> {
  if (input === undefined) return {};
  if (!isPlainObjectValue(input)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture response map must be an object",
      path
    );
  }
  const result: Record<string, DeclarativeFixtureResponse> = {};
  for (const key of Object.keys(input).sort()) {
    const raw = input[key];
    const responsePath = `${path}/${key}`;
    if (!isPlainObjectValue(raw)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "Fixture response must be an object",
        responsePath
      );
    }
    const status = raw["status"] ?? "ok";
    if (typeof status !== "string" || !FIXTURE_STATUSES.has(status)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "Fixture response status must be ok/error/denied/timeout/unknown",
        `${responsePath}/status`
      );
    }
    const errorCode = raw["errorCode"];
    if (errorCode !== undefined) {
      if (typeof errorCode !== "string" || !ERROR_CODE_PATTERN.test(errorCode)) {
        throw declarativeError(
          DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
          "errorCode must be an uppercase identifier",
          `${responsePath}/errorCode`
        );
      }
    }
    const message = raw["message"];
    if (message !== undefined && typeof message !== "string") {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "message must be a string",
        `${responsePath}/message`
      );
    }
    const output = raw["output"] ?? null;
    if (output !== null) {
      const bytes = Buffer.byteLength(JSON.stringify(output), "utf8");
      if (bytes > DECLARATIVE_FIXTURE_LIMITS.maxOutputBytes) {
        throw declarativeError(
          DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE,
          "Fixture output is too large",
          `${responsePath}/output`,
          { bytes, limit: DECLARATIVE_FIXTURE_LIMITS.maxOutputBytes }
        );
      }
    }
    result[key] = {
      status: status as DeclarativeFixtureStatus,
      ...(output !== null ? { output: output as JsonValue } : {}),
      ...(typeof errorCode === "string" ? { errorCode } : {}),
      ...(typeof message === "string" ? { message } : {})
    };
  }
  return result;
}

function parseGrant(input: unknown, path: string): DeclarativeFixtureGrant {
  if (!isPlainObjectValue(input)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Grant must be an object",
      path
    );
  }
  const action = requireString(input["action"], "grant.action", `${path}/action`);
  const resource = requireString(input["resource"], "grant.resource", `${path}/resource`);
  const revoked = input["revoked"];
  if (revoked !== undefined && typeof revoked !== "boolean") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "grant.revoked must be boolean",
      `${path}/revoked`
    );
  }
  const expiresAt = input["expiresAt"];
  if (
    expiresAt !== undefined &&
    (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0)
  ) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "grant.expiresAt must be a non-negative integer",
      `${path}/expiresAt`
    );
  }
  return {
    action,
    resource,
    ...(typeof revoked === "boolean" ? { revoked } : {}),
    ...(typeof expiresAt === "number" ? { expiresAt } : {})
  };
}

function parseExpectation(input: unknown, path: string): DeclarativeFixtureExpectation {
  if (!isPlainObjectValue(input)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "expect must be an object",
      path
    );
  }
  const status = input["status"];
  if (status !== undefined) {
    if (
      typeof status !== "string" ||
      (!FIXTURE_STATUSES.has(status) && status !== "skipped" && status !== "expectation_mismatch")
    ) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "expect.status is invalid",
        `${path}/status`
      );
    }
  }
  const errorCode = input["errorCode"];
  if (errorCode !== undefined && (typeof errorCode !== "string" || !ERROR_CODE_PATTERN.test(errorCode))) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "expect.errorCode must be an uppercase identifier",
      `${path}/errorCode`
    );
  }
  return {
    ...(typeof status === "string" ? { status: status as DeclarativeSimulationStatus } : {}),
    ...(input["output"] !== undefined ? { output: input["output"] as JsonValue } : {}),
    ...(typeof errorCode === "string" ? { errorCode } : {})
  };
}

function parseFixture(input: unknown, index: number): DeclarativeFixture {
  const path = `#/fixtures/${index}`;
  if (!isPlainObjectValue(input)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture must be an object",
      path
    );
  }
  const id = requireString(input["id"], "fixture id", `${path}/id`);
  if (!ID_PATTERN.test(id)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "fixture id contains forbidden characters",
      `${path}/id`
    );
  }
  const toolId = input["toolId"];
  const triggerId = input["triggerId"];
  if (typeof toolId !== "string" && typeof triggerId !== "string") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture requires toolId or triggerId",
      path
    );
  }
  if (typeof toolId === "string" && typeof triggerId === "string") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture cannot specify both toolId and triggerId",
      path
    );
  }
  const grantsRaw = input["grants"];
  let grants: DeclarativeFixtureGrant[] | undefined;
  if (grantsRaw !== undefined) {
    if (!Array.isArray(grantsRaw) || grantsRaw.length > 128) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "grants must be an array of at most 128 entries",
        `${path}/grants`
      );
    }
    grants = grantsRaw.map((item, grantIndex) =>
      parseGrant(item, `${path}/grants/${grantIndex}`)
    );
  }
  const expectRaw = input["expect"];
  return {
    id,
    ...(typeof input["description"] === "string" ? { description: input["description"] } : {}),
    ...(typeof toolId === "string" ? { toolId } : {}),
    ...(typeof triggerId === "string" ? { triggerId } : {}),
    ...(input["input"] !== undefined ? { input: input["input"] as JsonValue } : {}),
    ...(input["event"] !== undefined ? { event: input["event"] as JsonValue } : {}),
    capabilities: parseResponseMap(input["capabilities"], `${path}/capabilities`),
    resources: parseResponseMap(input["resources"], `${path}/resources`),
    http: parseResponseMap(input["http"], `${path}/http`),
    events: parseResponseMap(input["events"], `${path}/events`),
    delegations: parseResponseMap(input["delegations"], `${path}/delegations`),
    ...(grants ? { grants } : {}),
    ...(expectRaw !== undefined
      ? { expect: parseExpectation(expectRaw, `${path}/expect`) }
      : {})
  };
}

/**
 * 严格解析夹具集。所有内容先经过 AI 输入守卫（代码字段、动态 Origin、超大、秘密字段）。
 */
export function parseDeclarativeFixtureSet(input: unknown): DeclarativeFixtureSet {
  const guarded = assertSafeAiInput(input, {
    maxBytes: DECLARATIVE_FIXTURE_LIMITS.maxBytes
  });
  if (!isPlainObjectValue(guarded)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture set must be an object",
      "#"
    );
  }
  if (guarded["schemaVersion"] !== 1) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture set schemaVersion must be 1",
      "#/schemaVersion"
    );
  }
  const rawFixtures = guarded["fixtures"];
  if (!Array.isArray(rawFixtures) || rawFixtures.length === 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Fixture set requires at least one fixture",
      "#/fixtures"
    );
  }
  if (rawFixtures.length > DECLARATIVE_FIXTURE_LIMITS.maxFixtures) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE,
      `Fixture set exceeds ${DECLARATIVE_FIXTURE_LIMITS.maxFixtures} fixtures`,
      "#/fixtures",
      { count: rawFixtures.length, limit: DECLARATIVE_FIXTURE_LIMITS.maxFixtures }
    );
  }
  const fixtures = rawFixtures.map((item, index) => parseFixture(item, index));
  const seen = new Set<string>();
  for (const fixture of fixtures) {
    if (seen.has(fixture.id)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        `Duplicate fixture id: ${fixture.id}`,
        "#/fixtures",
        { id: fixture.id }
      );
    }
    seen.add(fixture.id);
  }
  return { schemaVersion: 1, fixtures };
}

function schemaConst(schema: DeclarativeJsonSchema): JsonValue | undefined {
  if (typeof schema === "boolean") return undefined;
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    return (schema["const"] ?? null) as JsonValue;
  }
  const values = schema["enum"];
  if (Array.isArray(values) && values.length > 0) {
    return (values[0] ?? null) as JsonValue;
  }
  if (Object.prototype.hasOwnProperty.call(schema, "default")) {
    return (schema["default"] ?? null) as JsonValue;
  }
  return undefined;
}

function minimalValueForSchemaInternal(
  schema: DeclarativeJsonSchema,
  depth: number
): JsonValue {
  if (schema === true || schema === false) return null;
  const constant = schemaConst(schema);
  if (constant !== undefined) return constant;
  if (depth > 4) return null;

  const composed = schema["oneOf"] ?? schema["anyOf"];
  if (Array.isArray(composed) && composed.length > 0) {
    const first = composed[0];
    if (typeof first === "boolean" || isPlainObjectValue(first)) {
      return minimalValueForSchemaInternal(first as DeclarativeJsonSchema, depth + 1);
    }
    return null;
  }
  if (isPlainObjectValue(schema["allOf"])) {
    return minimalValueForSchemaInternal(schema["allOf"] as DeclarativeJsonSchema, depth + 1);
  }

  const type = schema["type"];
  const typeList = Array.isArray(type)
    ? type.filter((item): item is string => typeof item === "string")
    : typeof type === "string"
      ? [type]
      : [];
  const primary = typeList[0];

  if (primary === "string") return "";
  if (primary === "number" || primary === "integer") return 0;
  if (primary === "boolean") return false;
  if (primary === "array") return [];
  if (primary === "null") return null;

  if (primary === "object" || isPlainObjectValue(schema["properties"])) {
    const result: Record<string, JsonValue> = {};
    const properties = schema["properties"];
    const required = schema["required"];
    const requiredNames = Array.isArray(required)
      ? required.filter((item): item is string => typeof item === "string")
      : [];
    if (isPlainObjectValue(properties)) {
      for (const name of requiredNames) {
        const property = properties[name];
        if (typeof property === "boolean" || isPlainObjectValue(property)) {
          result[name] = minimalValueForSchemaInternal(
            property as DeclarativeJsonSchema,
            depth + 1
          );
        }
      }
    }
    return result;
  }

  return null;
}

/** 根据输入 Schema 生成最小合法输入；仅用于夹具骨架，不运行 Schema。 */
export function minimalValueForSchema(schema: DeclarativeJsonSchema): JsonValue {
  return minimalValueForSchemaInternal(schema, 0);
}

export interface GenerateFixtureOptions {
  readonly idPrefix?: string;
  readonly description?: string;
}

/**
 * 为插件中的每个 Tool 生成一条夹具骨架。
 * 外部能力/HTTP/事件响应默认为空，需要开发者显式补齐，模拟器不会伪造成功。
 */
export function generateDeclarativeFixtures(
  plugin: DeclarativePlugin,
  options: GenerateFixtureOptions = {}
): DeclarativeFixtureSet {
  const prefix = options.idPrefix ?? "fixture";
  const fixtures = Object.keys(plugin.tools)
    .sort((left, right) => left.localeCompare(right))
    .map((toolId, index) => {
      const tool = plugin.tools[toolId];
      const fixture: DeclarativeFixture = {
        id: `${prefix}-${index}`,
        description: options.description ?? `Generated fixture for ${toolId}`,
        toolId,
        input: tool ? minimalValueForSchema(tool.inputSchema) : {},
        capabilities: {},
        resources: {},
        http: {},
        events: {},
        delegations: {}
      };
      return fixture;
    });
  if (fixtures.length === 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Plugin has no tools to generate fixtures for",
      "#/tools"
    );
  }
  return { schemaVersion: 1, fixtures };
}