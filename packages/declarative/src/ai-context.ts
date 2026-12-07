/**
 * 文件名: ai-context.ts
 * 描述: AI 声明式开发上下文、输入安全边界与结构化脚手架生成辅助。
 *
 * 约束：
 * - 上下文只包含当前 Profile 选中的规范、能力摘要、示例与诊断；
 * - 不暴露生产 Root、TrustStore、密钥或绝对路径；
 * - 生成辅助只返回结构化模板，不执行任意代码；
 * - AI 输入仍按不可信数据处理：原型键、代码字段、动态 Origin、超大输入均失败关闭。
 */

import { CoreError } from "../../common/src/errors.js";
import type { SuggestedAction } from "../../common/src/errors.js";
import { sha256Json } from "../../common/src/digest.js";
import {
  DECLARATIVE_OPERATORS,
  type DeclarativeExpression,
  type DeclarativePlugin,
  type DeclarativeStep,
  type JsonValue,
  type Manifest,
  type Profile,
  type ToolDefinition
} from "../../spec/src/types.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_PLUGIN_FILE,
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin,
  validateManifest,
  validateProfile
} from "../../spec/src/validate.js";
import {
  DECLARATIVE_DEFAULT_MAX_DEPTH,
  DECLARATIVE_DEFAULT_MAX_EXPRESSION_DEPTH,
  DECLARATIVE_DEFAULT_MAX_MAP_ITEMS,
  DECLARATIVE_DEFAULT_MAX_OUTPUT_BYTES,
  DECLARATIVE_DEFAULT_MAX_STEPS,
  DECLARATIVE_DEFAULT_TIMEOUT_MS
} from "./budget.js";
import type {
  CapabilityCatalog,
  CapabilityCatalogEvent,
  CapabilityCatalogResource,
  CapabilityCatalogTool
} from "./compiler.js";
import {
  DECLARATIVE_ERROR_CODES,
  declarativeError,
  toDeclarativeDiagnostic
} from "./errors.js";
import { assertPlainJsonValue, isPlainObjectValue } from "./expression.js";
import type { DeclarativeSideEffect } from "./plan.js";
import { parseScheduleIntervalMs } from "./triggers.js";

export const DECLARATIVE_AI_ERROR_CODES = {
  INPUT_INVALID: "AI_DEV_INVALID_INPUT",
  INPUT_TOO_LARGE: "AI_DEV_INPUT_TOO_LARGE",
  CODE_FIELD_FORBIDDEN: "AI_DEV_CODE_FIELD_FORBIDDEN",
  DYNAMIC_ORIGIN_FORBIDDEN: "AI_DEV_DYNAMIC_ORIGIN_FORBIDDEN",
  NATIVE_FORBIDDEN: "AI_DEV_NATIVE_FORBIDDEN",
  PERMISSION_OUT_OF_PROFILE: "AI_DEV_PERMISSION_OUT_OF_PROFILE",
  CONTEXT_SENSITIVE_DATA: "AI_DEV_CONTEXT_SENSITIVE_DATA",
  CONTEXT_TOO_LARGE: "AI_DEV_CONTEXT_TOO_LARGE",
  UNKNOWN_CAPABILITY: "AI_DEV_UNKNOWN_CAPABILITY",
  EXAMPLE_INVALID: "AI_DEV_EXAMPLE_INVALID"
} as const;

export type DeclarativeAiErrorCode =
  (typeof DECLARATIVE_AI_ERROR_CODES)[keyof typeof DECLARATIVE_AI_ERROR_CODES];

/** AI 输入总字节上限；超出后拒绝，避免用超大对象拖垮编译/模拟。 */
export const DECLARATIVE_AI_MAX_INPUT_BYTES = 512 * 1024;
/** AI 上下文总字节上限；上下文应小到可放进一次模型请求。 */
export const DECLARATIVE_AI_MAX_CONTEXT_BYTES = 256 * 1024;
const AI_MAX_INPUT_DEPTH = 16;
const AI_MAX_INPUT_STRING = 128 * 1024;
const AI_MAX_INPUT_ARRAY = 2_048;
const AI_MAX_INPUT_KEYS = 2_048;
const AI_MAX_EXAMPLES = 16;
const AI_MAX_DIAGNOSTICS = 32;

const SENSITIVE_KEY_NORMALIZED: ReadonlySet<string> = new Set([
  "root",
  "roots",
  "productionroot",
  "productionroots",
  "rootpath",
  "truststore",
  "truststores",
  "truststorepath",
  "signingkey",
  "signingkeys",
  "privatekey",
  "privatekeypem",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "password",
  "passwd",
  "apikey",
  "accesstoken",
  "authtoken",
  "bearertoken",
  "refreshtoken",
  "token",
  "keymaterial",
  "wrappingkey"
]);

/** 明确禁止的“可执行内容”字段；`code` 是合法错误码字段，`description` 不得误伤。 */
const CODE_FIELD_KEYS: ReadonlySet<string> = new Set([
  "script",
  "scripts",
  "scripttext",
  "scriptsrc",
  "sourcetext",
  "sourcecode",
  "executable",
  "executables",
  "binary",
  "binaries",
  "wasm",
  "eval",
  "function",
  "functions",
  "require",
  "dynamicimport",
  "codefile",
  "codefiles"
]);

const NATIVE_ENABLE_KEYS: ReadonlySet<string> = new Set([
  "native",
  "nativeenabled",
  "enablenative",
  "allownative",
  "nativecode",
  "nativepackages"
]);

const CODE_VALUE_PATTERNS: readonly RegExp[] = [
  /\bnew\s+Function\s*\(/,
  /\beval\s*\(/,
  /\brequire\s*\(\s*["']/,
  /\bimport\s*\(\s*["']/,
  /\bfunction\s*[\w$]*\s*\(/,
  /=>\s*\{/,
  /<script\b/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/
];

const CODE_FILE_PATTERN = /\.(?:js|mjs|cjs|node|wasm)$/i;
const SENSITIVE_STRING_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^\/(?:root|etc\/shadow|etc\/passwd|home\/[^/]+\/\.ssh)(?:\/|$)/i,
  /file:\/\/\/(?:root|etc|home)\b/i
];

export interface AiInputGuardOptions {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxStringLength?: number;
  readonly maxArrayLength?: number;
  readonly maxObjectKeys?: number;
}

function assertNoSensitiveKey(key: string, path: string): void {
  const normalized = key.toLowerCase().replace(/[._-]/g, "");
  if (SENSITIVE_KEY_NORMALIZED.has(normalized)) {
    // 不回显值，避免诊断本身泄露秘密。
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      `AI input must not contain production secret field "${key}"`,
      path,
      { field: key }
    );
  }
}

function assertNoCodeField(key: string, value: JsonValue, path: string): void {
  const normalized = key.toLowerCase().replace(/[._-]/g, "");
  if (CODE_FIELD_KEYS.has(normalized)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN,
      `AI input must not contain executable code field "${key}"`,
      path,
      { field: key }
    );
  }
  if (NATIVE_ENABLE_KEYS.has(normalized) && value !== false && value !== null) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.NATIVE_FORBIDDEN,
      "AI Dev cannot enable native execution",
      path,
      { field: key }
    );
  }
}

function assertSafeOrigin(value: JsonValue, path: string): void {
  if (typeof value !== "string") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN,
      "Origin must be a static absolute http(s) string",
      path,
      { actualType: value === null ? "null" : typeof value }
    );
  }
  if (/(\$\{|\{\{|%\{|<%)/.test(value)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN,
      "Dynamic or templated Origin is forbidden",
      path,
      { origin: value }
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN,
      "Origin must be an absolute URL",
      path,
      { origin: value }
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN,
      "Origin must use http or https",
      path,
      { origin: value }
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN,
      "Origin must not contain credentials",
      path
    );
  }
}

function assertSafeString(value: string, path: string, allowModulePath = false): void {
  if (
    (!allowModulePath && CODE_FILE_PATTERN.test(value)) ||
    CODE_VALUE_PATTERNS.some((pattern) => pattern.test(value))
  ) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN,
      "AI input must not contain executable code or code file references",
      path,
      { reason: "EXECUTABLE_CONTENT" }
    );
  }
  if (SENSITIVE_STRING_PATTERNS.some((pattern) => pattern.test(value))) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "AI input must not contain production paths or private keys",
      path,
      { reason: "SENSITIVE_CONTENT" }
    );
  }
}

function walkJson(
  value: JsonValue,
  path: string,
  visit: (key: string, child: JsonValue, childPath: string) => void
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkJson(item, `${path}/${index}`, visit));
    return;
  }
  if (!isPlainObjectValue(value)) return;
  for (const key of Object.keys(value).sort()) {
    const child = value[key] ?? null;
    const childPath = `${path}/${key}`;
    visit(key, child, childPath);
    walkJson(child, childPath, visit);
  }
}

/**
 * 校验并返回严格的 plain JSON 副本。
 * 所有 AI 入口都必须先调用它，不允许把任意对象直接交给编译器或模拟器。
 */
export function assertSafeAiInput(
  input: unknown,
  options: AiInputGuardOptions = {}
): JsonValue {
  const maxBytes = options.maxBytes ?? DECLARATIVE_AI_MAX_INPUT_BYTES;
  const cloned = assertPlainJsonValue(input, "#/ai-input", {
    maxDepth: options.maxDepth ?? AI_MAX_INPUT_DEPTH,
    maxStringLength: options.maxStringLength ?? AI_MAX_INPUT_STRING,
    maxArrayLength: options.maxArrayLength ?? AI_MAX_INPUT_ARRAY,
    maxObjectKeys: options.maxObjectKeys ?? AI_MAX_INPUT_KEYS
  });
  const bytes = Buffer.byteLength(JSON.stringify(cloned), "utf8");
  if (bytes > maxBytes) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE,
      `AI input exceeds ${maxBytes} bytes`,
      "#/ai-input",
      { bytes, limit: maxBytes }
    );
  }
  walkJson(cloned, "#/ai-input", (key, child, childPath) => {
    assertNoSensitiveKey(key, childPath);
    assertNoCodeField(key, child, childPath);
    if (key.toLowerCase() === "origin") assertSafeOrigin(child, childPath);
    if (typeof child === "string") {
      // Manifest 的 entry.module 由宿主解析，不是 AI 生成代码；其余字符串一律禁止代码文件引用。
      const normalizedKey = key.toLowerCase().replace(/[._-]/g, "");
      assertSafeString(child, childPath, normalizedKey === "module");
    }
  });
  return cloned;
}

/**
 * 检查上下文/诊断输出中不含生产 Root、TrustStore、密钥、PEM 或敏感路径。
 * 失败即关闭，且诊断只携带字段路径，不回显值。
 */
export function assertAiContextSafe(value: unknown): void {
  const cloned = assertPlainJsonValue(value, "#/ai-context", {
    maxDepth: 24,
    maxArrayLength: 8_192,
    maxObjectKeys: 8_192,
    maxStringLength: DECLARATIVE_AI_MAX_CONTEXT_BYTES
  });
  walkJson(cloned, "#/ai-context", (key, child, childPath) => {
    const normalized = key.toLowerCase().replace(/[._-]/g, "");
    const redactionMarker = childPath.startsWith("#/ai-context/redaction/");
    if (!redactionMarker && SENSITIVE_KEY_NORMALIZED.has(normalized)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.CONTEXT_SENSITIVE_DATA,
        "AI context would expose a production secret field",
        childPath,
        { field: key, reason: "SENSITIVE_FIELD" }
      );
    }
    if (typeof child !== "string") return;
    if (SENSITIVE_STRING_PATTERNS.some((pattern) => pattern.test(child))) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.CONTEXT_SENSITIVE_DATA,
        "AI context would expose production secrets or host paths",
        childPath,
        { reason: "SENSITIVE_CONTENT" }
      );
    }
  });
}

export interface DeclarativeAiActionSuggestion extends SuggestedAction {
  readonly action: string;
  readonly path?: string;
  readonly message?: string;
}

export interface DeclarativeAiDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity: "error";
  readonly actions: readonly DeclarativeAiActionSuggestion[];
  /** 面向 AI 的可操作修复说明，不包含敏感 payload。 */
  readonly fixes: readonly string[];
  /** 仅暴露安全的原因码，例如被包装步骤失败的真实 causeCode。 */
  readonly causeCode?: string;
}

function fixesFor(code: string, path: string): string[] {
  switch (code) {
    case DECLARATIVE_ERROR_CODES.INVALID_ORIGIN:
    case DECLARATIVE_ERROR_CODES.INVALID_STATIC_REFERENCE:
      return [
        "Write http.request.origin as a static absolute http(s) literal; expressions or templates are not allowed.",
        `Fix the value at ${path} and keep hosts restricted to the current Profile.`
      ];
    case DECLARATIVE_ERROR_CODES.PERMISSION_MISSING:
      return [
        "Declare the exact action/resource pair in manifest.permissions with a clear reason.",
        "Only request capabilities that exist in the current Profile; do not broaden the resource pattern."
      ];
    case DECLARATIVE_ERROR_CODES.UNKNOWN_TOOL:
    case DECLARATIVE_ERROR_CODES.UNKNOWN_RESOURCE:
    case DECLARATIVE_ERROR_CODES.UNKNOWN_EVENT:
      return [
        "Reference only capability ids listed in the AI context for this Profile.",
        "Check the id spelling or add the provider package to the Profile instead of hard-coding it."
      ];
    case DECLARATIVE_ERROR_CODES.OUTPUT_SCHEMA_MISMATCH:
      return [
        "Make the output expression produce every required field.",
        "When additionalProperties is false, remove extra fields or relax outputSchema explicitly."
      ];
    case DECLARATIVE_ERROR_CODES.IDEMPOTENCY_REQUIRED:
      return [
        "Declare idempotency: \"required\" for write/external side effects.",
        "Provide a stable idempotencyKey derived from input or event identity."
      ];
    case DECLARATIVE_ERROR_CODES.UNSAFE_PROPERTY:
      return [
        "Remove __proto__, prototype, constructor and dynamic property access.",
        "Use explicit object construction or get with a fixed path."
      ];
    case DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN:
      return [
        "Remove script/code/native/executable fields.",
        "Declarative packages may only contain manifests, schemas, templates and data."
      ];
    case DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN:
      return [
        "Replace the dynamic Origin with a static http(s) literal.",
        "Do not interpolate input, event or metadata into network destinations."
      ];
    case DECLARATIVE_AI_ERROR_CODES.PERMISSION_OUT_OF_PROFILE:
      return [
        "Remove permissions that are not granted by the current Profile.",
        "Use only capability summaries returned by ai-dev resolve."
      ];
    case DECLARATIVE_AI_ERROR_CODES.NATIVE_FORBIDDEN:
      return [
        "AI Dev cannot enable native or WASM execution.",
        "Keep the package declarative; native code requires a separate trusted channel."
      ];
    default:
      return [`Fix ${path} according to the diagnostic message.`];
  }
}

/** 将任意错误转换为 AI 可消费的诊断（字段路径 + 错误码 + 修复建议）。 */
export function toAiDiagnostic(error: unknown): DeclarativeAiDiagnostic {
  if (error instanceof CoreError) {
    const base = toDeclarativeDiagnostic(error);
    const causeCode = error.details["causeCode"];
    return {
      code: base.code,
      path: base.path,
      message: base.message,
      severity: "error",
      actions: base.actions,
      fixes: fixesFor(base.code, base.path),
      ...(typeof causeCode === "string" ? { causeCode } : {})
    };
  }
  const base = toDeclarativeDiagnostic(error);
  return {
    code: base.code,
    path: base.path,
    message: base.message,
    severity: "error",
    actions: base.actions,
    fixes: fixesFor(base.code, base.path)
  };
}

export interface DeclarativeAiCapabilitySummary {
  readonly id: string;
  readonly kind: "tool" | "resource" | "event";
  readonly capabilityApi: string;
  readonly packageId: string;
  readonly packageVersion: string;
  readonly permission?: string;
  readonly sideEffect?: DeclarativeSideEffect;
  readonly idempotent?: boolean;
}

export interface DeclarativeAiExample {
  readonly id: string;
  readonly description: string;
  readonly steps: readonly DeclarativeStep[];
  readonly output: DeclarativeExpression;
}

export function normalizeAiDiagnostic(item: unknown): DeclarativeAiDiagnostic {
  if (item instanceof CoreError || item instanceof Error) return toAiDiagnostic(item);
  if (
    isPlainObjectValue(item) &&
    typeof item["code"] === "string" &&
    typeof item["message"] === "string"
  ) {
    const path = typeof item["path"] === "string" && item["path"].length > 0
      ? item["path"]
      : "#";
    const actions = Array.isArray(item["actions"])
      ? item["actions"].filter(isPlainObjectValue)
      : [];
    return {
      code: item["code"],
      path,
      message: item["message"],
      severity: "error",
      actions: actions.map((action) => ({
        action: typeof action["action"] === "string" ? action["action"] : "fix_field",
        ...(typeof action["path"] === "string" ? { path: action["path"] } : {}),
        ...(typeof action["message"] === "string" ? { message: action["message"] } : {})
      })),
      fixes: fixesFor(item["code"], path),
      ...(typeof item["causeCode"] === "string" ? { causeCode: item["causeCode"] } : {})
    };
  }
  return toAiDiagnostic(item);
}

export interface DeclarativeAiContextRequest {
  readonly profile: Profile;
  readonly manifests: readonly Manifest[];
  readonly examples?: readonly DeclarativeAiExample[];
  readonly diagnostics?: readonly unknown[];
  readonly allowedHttpOrigins?: readonly string[];
  readonly coreApi?: string;
}

export interface DeclarativeAiSpecSummary {
  readonly runtimeId: string;
  readonly entryFormat: string;
  readonly pluginFile: string;
  readonly stepKinds: readonly string[];
  readonly operators: readonly string[];
  readonly expressionRoots: readonly string[];
  readonly limits: {
    readonly maxSteps: number;
    readonly maxMapItems: number;
    readonly maxDepth: number;
    readonly maxExpressionDepth: number;
    readonly timeoutMs: number;
    readonly outputBytes: number;
  };
  readonly rules: readonly string[];
}

export interface DeclarativeAiContext {
  readonly schemaVersion: 1;
  readonly profile: {
    readonly name: string;
    readonly coreApi: string;
    readonly packages: ReadonlyArray<{ readonly id: string; readonly version: string }>;
    readonly missingPackages: readonly string[];
  };
  readonly spec: DeclarativeAiSpecSummary;
  readonly capabilities: {
    readonly tools: readonly DeclarativeAiCapabilitySummary[];
    readonly resources: readonly DeclarativeAiCapabilitySummary[];
    readonly events: readonly DeclarativeAiCapabilitySummary[];
    readonly capabilityDigest: string;
  };
  readonly examples: readonly DeclarativeAiExample[];
  readonly diagnostics: readonly DeclarativeAiDiagnostic[];
  readonly redaction: {
    readonly productionRoot: "excluded";
    readonly trustStore: "excluded";
    readonly secrets: "excluded";
    readonly hostPaths: "excluded";
  };
  readonly safety: {
    readonly aiInputTrusted: false;
    readonly requiresReview: true;
    readonly canSign: false;
    readonly canPublish: false;
    readonly nativeEnabled: false;
  };
}

const AI_STEP_KINDS: readonly string[] = [
  "const",
  "tool.invoke",
  "resource.read",
  "http.request",
  "transform",
  "prompt.render",
  "if",
  "map"
];

function selectedPackageIds(profile: Profile): Set<string> {
  return new Set(profile.packages.map((item) => item.id));
}

function capabilitySummary(
  kind: DeclarativeAiCapabilitySummary["kind"],
  manifest: Manifest,
  id: string,
  capabilityApi: string,
  permission?: string,
  sideEffect?: DeclarativeSideEffect,
  idempotent?: boolean
): DeclarativeAiCapabilitySummary {
  return {
    id,
    kind,
    capabilityApi,
    packageId: manifest.id,
    packageVersion: manifest.version,
    ...(permission ? { permission } : {}),
    ...(sideEffect ? { sideEffect } : {}),
    ...(idempotent !== undefined ? { idempotent } : {})
  };
}

function compareById<T extends { readonly id: string }>(left: T, right: T): number {
  return left.id.localeCompare(right.id);
}

/**
 * 从当前 Profile 选中的 Manifest 提取能力摘要。
 * 未选中的包不会出现在上下文中，因此不会向 AI 暴露整个宿主能力面。
 */
export function listProfileCapabilities(
  profile: Profile,
  manifests: readonly Manifest[]
): {
  readonly tools: DeclarativeAiCapabilitySummary[];
  readonly resources: DeclarativeAiCapabilitySummary[];
  readonly events: DeclarativeAiCapabilitySummary[];
  readonly missingPackages: string[];
} {
  const selected = selectedPackageIds(profile);
  const manifestById = new Map<string, Manifest>();
  for (const manifest of manifests) {
    if (!selected.has(manifest.id)) continue;
    if (manifestById.has(manifest.id)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        `Duplicate manifest for profile package ${manifest.id}`,
        "#/manifests",
        { packageId: manifest.id }
      );
    }
    manifestById.set(manifest.id, manifest);
  }

  const tools: DeclarativeAiCapabilitySummary[] = [];
  const resources: DeclarativeAiCapabilitySummary[] = [];
  const events: DeclarativeAiCapabilitySummary[] = [];
  for (const manifest of [...manifestById.values()].sort((left, right) => left.id.localeCompare(right.id))) {
    for (const tool of manifest.provides?.tools ?? []) {
      tools.push(
        capabilitySummary(
          "tool",
          manifest,
          tool.id,
          tool.capabilityApi,
          tool.permission,
          tool.sideEffect,
          tool.idempotent
        )
      );
    }
    for (const resource of manifest.provides?.resources ?? []) {
      resources.push(
        capabilitySummary("resource", manifest, resource.id, resource.capabilityApi, resource.permission)
      );
    }
    for (const event of manifest.provides?.events ?? []) {
      events.push(capabilitySummary("event", manifest, event.id, event.capabilityApi));
    }
  }

  const missingPackages = profile.packages
    .filter((item) => !manifestById.has(item.id))
    .map((item) => item.id)
    .sort();

  return {
    tools: tools.sort(compareById),
    resources: resources.sort(compareById),
    events: events.sort(compareById),
    missingPackages
  };
}

function specSummary(): DeclarativeAiSpecSummary {
  return {
    runtimeId: DECLARATIVE_RUNTIME_ID,
    entryFormat: DECLARATIVE_ENTRY_FORMAT,
    pluginFile: DECLARATIVE_PLUGIN_FILE,
    stepKinds: AI_STEP_KINDS,
    operators: [...DECLARATIVE_OPERATORS],
    expressionRoots: ["$input", "$steps", "$context", "$event"],
    limits: {
      maxSteps: DECLARATIVE_DEFAULT_MAX_STEPS,
      maxMapItems: DECLARATIVE_DEFAULT_MAX_MAP_ITEMS,
      maxDepth: DECLARATIVE_DEFAULT_MAX_DEPTH,
      maxExpressionDepth: DECLARATIVE_DEFAULT_MAX_EXPRESSION_DEPTH,
      timeoutMs: DECLARATIVE_DEFAULT_TIMEOUT_MS,
      outputBytes: DECLARATIVE_DEFAULT_MAX_OUTPUT_BYTES
    },
    rules: [
      "Packages contain only manifest.json, plugin.json, schemas, templates and docs; no JS/WASM/native code.",
      "Every tool/resource/event/http reference must be static and listed in the current Profile.",
      "All side effects require a declared permission and the host permission proxy.",
      "AI output is untrusted: compile, simulate and review before packaging.",
      "AI Dev cannot sign, publish, grant production permissions or enable native execution."
    ]
  };
}

function defaultExamples(capabilities: {
  readonly tools: readonly DeclarativeAiCapabilitySummary[];
  readonly resources: readonly DeclarativeAiCapabilitySummary[];
}): DeclarativeAiExample[] {
  const examples: DeclarativeAiExample[] = [];
  const tool = capabilities.tools[0];
  if (tool) {
    examples.push({
      id: "invoke-profile-tool",
      description: `Invoke Profile capability ${tool.id} and return its result.`,
      steps: [
        {
          id: "call",
          kind: "tool.invoke",
          toolId: tool.id,
          input: { var: "$input" }
        }
      ],
      output: { var: "$steps.call" }
    });
  }
  const resource = capabilities.resources[0];
  if (resource) {
    examples.push({
      id: "read-profile-resource",
      description: `Read read-only Profile resource ${resource.id}.`,
      steps: [
        {
          id: "items",
          kind: "resource.read",
          resourceId: resource.id,
          resource: ""
        }
      ],
      output: { var: "$steps.items" }
    });
  }
  examples.push({
    id: "render-template",
    description: "Render a declarative prompt template; no host globals are exposed.",
    steps: [
      {
        id: "summary",
        kind: "prompt.render",
        template: "templates/summary.txt",
        vars: {
          input: { var: "$input" }
        }
      }
    ],
    output: { var: "$steps.summary" }
  });
  return examples;
}

function assertExampleReferences(
  example: DeclarativeAiExample,
  capabilities: {
    readonly tools: readonly DeclarativeAiCapabilitySummary[];
    readonly resources: readonly DeclarativeAiCapabilitySummary[];
    readonly events: readonly DeclarativeAiCapabilitySummary[];
  },
  allowedHttpOrigins: ReadonlySet<string>,
  path: string
): void {
  if (typeof example.id !== "string" || example.id.length === 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.EXAMPLE_INVALID,
      "Example id is required",
      `${path}/id`
    );
  }
  if (typeof example.description !== "string") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.EXAMPLE_INVALID,
      "Example description is required",
      `${path}/description`
    );
  }
  if (!Array.isArray(example.steps) || example.steps.length === 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.EXAMPLE_INVALID,
      "Example steps must be a non-empty array",
      `${path}/steps`
    );
  }
  const toolIds = new Set(capabilities.tools.map((item) => item.id));
  const resourceIds = new Set(capabilities.resources.map((item) => item.id));
  const eventIds = new Set(capabilities.events.map((item) => item.id));

  const visit = (steps: readonly DeclarativeStep[], stepPath: string): void => {
    steps.forEach((step, index) => {
      const current = `${stepPath}/${index}`;
      switch (step.kind) {
        case "tool.invoke":
          if (!toolIds.has(step.toolId)) {
            throw declarativeError(
              DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
              `Example references a tool outside the current Profile: ${step.toolId}`,
              `${current}/toolId`
            );
          }
          break;
        case "resource.read":
          if (!resourceIds.has(step.resourceId)) {
            throw declarativeError(
              DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
              `Example references a resource outside the current Profile: ${step.resourceId}`,
              `${current}/resourceId`
            );
          }
          break;
        case "http.request":
          if (typeof step.origin !== "string") {
            throw declarativeError(
              DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN,
              "Example origin must be a static string",
              `${current}/origin`
            );
          }
          if (!allowedHttpOrigins.has(step.origin)) {
            throw declarativeError(
              DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
              "Example HTTP origin is not allowed by the current Profile",
              `${current}/origin`,
              { origin: step.origin }
            );
          }
          break;
        case "if":
          visit(step.then, `${current}/then`);
          visit(step.else ?? [], `${current}/else`);
          break;
        case "map":
          visit(step.steps, `${current}/steps`);
          break;
        default:
          break;
      }
    });
  };
  visit(example.steps, `${path}/steps`);

  // 触发事件示例可选：通过 output 中的 $event 引用不做静态追踪，
  // 事件 ID 的合法性由编译器和 Profile 能力摘要共同保证。
  void eventIds;
}

/**
 * 构建只属于当前 Profile 的 AI 开发上下文。
 * 不读取未选中包的 manifest，也不透传 Profile settings。
 */
export function buildDeclarativeAiContext(
  request: DeclarativeAiContextRequest
): DeclarativeAiContext {
  // 只守卫会进入上下文的结构化字段；诊断统一裁剪为 code/path/message/actions。
  assertSafeAiInput(
    {
      profile: request.profile,
      manifests: request.manifests,
      ...(request.examples ? { examples: request.examples } : {}),
      ...(request.allowedHttpOrigins ? { allowedHttpOrigins: request.allowedHttpOrigins } : {})
    },
    { maxBytes: DECLARATIVE_AI_MAX_INPUT_BYTES }
  );
  const profile = validateProfile(request.profile as unknown, {
    ...(request.coreApi ? { coreApi: request.coreApi } : {})
  });
  const capabilities = listProfileCapabilities(profile, request.manifests);
  const allowedHttpOrigins = new Set(request.allowedHttpOrigins ?? []);

  let examples: DeclarativeAiExample[];
  if (request.examples) {
    examples = request.examples.slice(0, AI_MAX_EXAMPLES);
    examples.forEach((example, index) => {
      assertExampleReferences(example, capabilities, allowedHttpOrigins, `#/examples/${index}`);
    });
  } else {
    examples = defaultExamples(capabilities);
  }

  const diagnostics = (request.diagnostics ?? [])
    .slice(0, AI_MAX_DIAGNOSTICS)
    .map((item) => normalizeAiDiagnostic(item));

  const capabilityDigest = sha256Json({
    tools: capabilities.tools,
    resources: capabilities.resources,
    events: capabilities.events
  });

  const context: DeclarativeAiContext = {
    schemaVersion: 1,
    profile: {
      name: profile.name,
      coreApi: profile.coreApi,
      packages: profile.packages.map((item) => ({ id: item.id, version: item.version })),
      missingPackages: capabilities.missingPackages
    },
    spec: specSummary(),
    capabilities: {
      tools: capabilities.tools,
      resources: capabilities.resources,
      events: capabilities.events,
      capabilityDigest
    },
    examples,
    diagnostics,
    redaction: {
      productionRoot: "excluded",
      trustStore: "excluded",
      secrets: "excluded",
      hostPaths: "excluded"
    },
    safety: {
      aiInputTrusted: false,
      requiresReview: true,
      canSign: false,
      canPublish: false,
      nativeEnabled: false
    }
  };

  assertAiContextSafe(context);
  const bytes = Buffer.byteLength(JSON.stringify(context), "utf8");
  if (bytes > DECLARATIVE_AI_MAX_CONTEXT_BYTES) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.CONTEXT_TOO_LARGE,
      `AI context exceeds ${DECLARATIVE_AI_MAX_CONTEXT_BYTES} bytes`,
      "#/context",
      { bytes, limit: DECLARATIVE_AI_MAX_CONTEXT_BYTES }
    );
  }
  return context;
}

export interface DeclarativeScaffoldUse {
  readonly toolId?: string;
  readonly resourceId?: string;
  readonly eventId?: string;
}

export interface DeclarativeScaffoldTrigger {
  readonly kind: "event" | "schedule";
  readonly event?: string;
  readonly schedule?: string;
  readonly concurrency?: "serial" | "latest" | "parallel";
  readonly queueLimit?: number;
}

export interface DeclarativeScaffoldRequest {
  readonly packageId: string;
  readonly version: string;
  readonly publisher?: string;
  readonly displayName: string;
  readonly description: string;
  readonly profile: Profile;
  readonly manifests: readonly Manifest[];
  readonly use?: DeclarativeScaffoldUse;
  readonly trigger?: DeclarativeScaffoldTrigger;
  readonly coreApi?: string;
}

export interface DeclarativePluginScaffold {
  readonly manifest: Manifest;
  readonly plugin: DeclarativePlugin;
  readonly notes: readonly string[];
  readonly safety: {
    readonly noExecutableCode: true;
    readonly aiInputTrusted: false;
    readonly requiresHumanReview: true;
    readonly signing: "external-only";
    readonly canSign: false;
    readonly canPublish: false;
    readonly nativeEnabled: false;
  };
}

const PACKAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

function requireString(value: unknown, field: string, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      `${field} is required`,
      path
    );
  }
  return value;
}

function normalizeCoreApi(value: string): string {
  const trimmed = value.replace(/^[\^~]/, "");
  return /^\d+\.\d+$/.test(trimmed) ? trimmed : "1.0";
}

function defaultPublisher(packageId: string): string {
  const parts = packageId.split(".");
  return parts.length >= 3 ? `${parts[0]}.${parts[1]}` : parts[0] ?? "org.example";
}

function highestSideEffect(
  capabilities: readonly DeclarativeAiCapabilitySummary[]
): DeclarativeSideEffect {
  const rank: Record<DeclarativeSideEffect, number> = { none: 0, read: 1, write: 2, external: 3 };
  let highest: DeclarativeSideEffect = "none";
  for (const capability of capabilities) {
    const value = capability.sideEffect ?? "none";
    if (rank[value] > rank[highest]) highest = value;
  }
  return highest;
}

/**
 * 生成声明式插件脚手架。只返回纯 JSON 模板，不执行、不加载、不写入任何代码。
 * 生成能力只允许来自当前 Profile；未选中能力会被拒绝。
 */
export function createDeclarativePluginScaffold(
  request: DeclarativeScaffoldRequest
): DeclarativePluginScaffold {
  const guarded = assertSafeAiInput(request as unknown);
  if (!isPlainObjectValue(guarded)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Scaffold request must be an object",
      "#"
    );
  }
  const packageId = requireString(request.packageId, "packageId", "#/packageId");
  if (!PACKAGE_ID_PATTERN.test(packageId)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "packageId must match a safe reverse-DNS identifier",
      "#/packageId"
    );
  }
  const version = requireString(request.version, "version", "#/version");
  if (!VERSION_PATTERN.test(version)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "version must be a semantic version",
      "#/version"
    );
  }
  const displayName = requireString(request.displayName, "displayName", "#/displayName");
  const description = requireString(request.description, "description", "#/description");
  const publisher = request.publisher ?? defaultPublisher(packageId);
  if (!packageId.startsWith(`${publisher}.`)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "packageId must start with the publisher namespace",
      "#/packageId",
      { publisher }
    );
  }

  const profile = validateProfile(request.profile as unknown, {
    ...(request.coreApi ? { coreApi: request.coreApi } : {})
  });
  const capabilities = listProfileCapabilities(profile, request.manifests);
  const ownCapabilities = [
    ...capabilities.tools,
    ...capabilities.resources,
    ...capabilities.events
  ].filter((item) => item.packageId !== packageId);

  const pickTool = (id: string | undefined): DeclarativeAiCapabilitySummary | undefined => {
    if (!id) return ownCapabilities.find((item) => item.kind === "tool" && item.packageId !== packageId);
    const found = ownCapabilities.find((item) => item.kind === "tool" && item.id === id);
    if (!found) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
        `Tool ${id} is not available in the current Profile`,
        "#/use/toolId",
        { toolId: id }
      );
    }
    return found;
  };
  const pickResource = (id: string | undefined): DeclarativeAiCapabilitySummary | undefined => {
    if (!id) return ownCapabilities.find((item) => item.kind === "resource");
    const found = ownCapabilities.find((item) => item.kind === "resource" && item.id === id);
    if (!found) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
        `Resource ${id} is not available in the current Profile`,
        "#/use/resourceId",
        { resourceId: id }
      );
    }
    return found;
  };

  const tool = pickTool(request.use?.toolId);
  const resource = pickResource(request.use?.resourceId);
  const triggerEventId = request.trigger?.kind === "event"
    ? requireString(request.trigger.event, "trigger.event", "#/trigger/event")
    : undefined;
  if (triggerEventId) {
    const exists = capabilities.events.some((item) => item.id === triggerEventId);
    if (!exists) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
        `Event ${triggerEventId} is not available in the current Profile`,
        "#/trigger/event",
        { eventId: triggerEventId }
      );
    }
  }
  if (request.trigger?.kind === "schedule") {
    const schedule = requireString(request.trigger.schedule, "trigger.schedule", "#/trigger/schedule");
    if (parseScheduleIntervalMs(schedule) === null) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "schedule must look like 'every 5m' or '30s'",
        "#/trigger/schedule",
        { schedule }
      );
    }
  }

  const runToolId = `${packageId}.run`;
  const capabilityApi = "1.0";
  const steps: DeclarativeStep[] = [];
  if (tool) {
    steps.push({
      id: "call",
      kind: "tool.invoke",
      toolId: tool.id,
      input: { var: "$input" }
    });
  } else if (resource) {
    steps.push({
      id: "items",
      kind: "resource.read",
      resourceId: resource.id,
      resource: ""
    });
  } else {
    steps.push({ id: "seed", kind: "const", value: null });
  }

  const outputExpression: DeclarativeExpression = tool
    ? { var: "$steps.call" }
    : resource
      ? { var: "$steps.items" }
      : { var: "$steps.seed" };

  const usedCapabilities = [tool, resource].filter(
    (item): item is DeclarativeAiCapabilitySummary => item !== undefined
  );
  const sideEffect = highestSideEffect(usedCapabilities);

  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [runToolId]: {
        inputSchema: { type: "object" },
        outputSchema: true,
        steps,
        output: outputExpression,
        timeoutMs: DECLARATIVE_DEFAULT_TIMEOUT_MS,
        idempotency: sideEffect === "write" || sideEffect === "external" ? "required" : "forbidden"
      }
    },
    resources: {},
    triggers: []
  };

  if (request.trigger) {
    plugin.triggers = [
      {
        id: request.trigger.kind === "event" ? "on_event" : "on_schedule",
        kind: request.trigger.kind,
        ...(triggerEventId ? { event: triggerEventId } : {}),
        ...(request.trigger.schedule ? { schedule: request.trigger.schedule } : {}),
        tool: runToolId,
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: request.trigger.concurrency ?? "serial",
        queueLimit: request.trigger.queueLimit ?? 16
      }
    ];
  }

  const permissionRequests = new Map<string, { action: string; resource: string; reason: string }>();
  const addPermission = (action: string, resource: string, reason: string): void => {
    permissionRequests.set(`${action}\u0000${resource}`, { action, resource, reason });
  };
  addPermission("declarative.invoke", "capability/**", "Expose the generated declarative tool");
  for (const capability of usedCapabilities) {
    if (!capability.permission) continue;
    addPermission(capability.permission, "capability/**", `Call Profile capability ${capability.id}`);
  }
  if (triggerEventId) {
    addPermission("event.subscribe", `event/${triggerEventId}`, `Subscribe to ${triggerEventId}`);
  }

  const manifest: Manifest = {
    schemaVersion: 1,
    id: packageId,
    version,
    kind: "plugin",
    publisher,
    coreApi: normalizeCoreApi(request.coreApi ?? profile.coreApi),
    displayName,
    description,
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: DECLARATIVE_PLUGIN_FILE, format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [...permissionRequests.values()].sort((left, right) => {
      const byAction = left.action.localeCompare(right.action);
      return byAction !== 0 ? byAction : left.resource.localeCompare(right.resource);
    }),
    provides: {
      tools: [
        {
          id: runToolId,
          capabilityApi,
          permission: "declarative.invoke",
          interaction: sideEffect === "external" ? "long-running" : "interactive",
          sideEffect,
          idempotent: true,
          description
        } satisfies ToolDefinition
      ],
      resources: [],
      events: []
    }
  };

  validateManifest(manifest);
  validateDeclarativePlugin(plugin, { packageId });

  const scaffold: DeclarativePluginScaffold = {
    manifest,
    plugin,
    notes: [
      "Generated structure only: write manifest.json, plugin.json and templates; never add JS/WASM/native files.",
      "All referenced capabilities must stay inside the current Profile.",
      "Run ai-dev validate, then ai-dev test with fixtures before asking for independent signing.",
      "AI Dev cannot sign, publish, grant production permissions or enable native execution."
    ],
    safety: {
      noExecutableCode: true,
      aiInputTrusted: false,
      requiresHumanReview: true,
      signing: "external-only",
      canSign: false,
      canPublish: false,
      nativeEnabled: false
    }
  };

  assertSafeAiInput(scaffold as unknown);
  return scaffold;
}

function requireCatalogTool(value: unknown, path: string): CapabilityCatalogTool {
  if (!isPlainObjectValue(value)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Capability tool must be an object",
      path
    );
  }
  const id = requireString(value["id"], "tool id", `${path}/id`);
  const capabilityApi = requireString(value["capabilityApi"], "capabilityApi", `${path}/capabilityApi`);
  const permission = requireString(value["permission"], "permission", `${path}/permission`);
  const packageId = requireString(value["packageId"], "packageId", `${path}/packageId`);
  const packageVersion = requireString(value["packageVersion"], "packageVersion", `${path}/packageVersion`);
  const sideEffect = value["sideEffect"];
  if (
    sideEffect !== "none" &&
    sideEffect !== "read" &&
    sideEffect !== "write" &&
    sideEffect !== "external"
  ) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "sideEffect must be none/read/write/external",
      `${path}/sideEffect`
    );
  }
  const idempotent = value["idempotent"];
  if (typeof idempotent !== "boolean") {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "idempotent must be boolean",
      `${path}/idempotent`
    );
  }
  return { id, capabilityApi, permission, sideEffect, idempotent, packageId, packageVersion };
}

function requireCatalogResource(value: unknown, path: string): CapabilityCatalogResource {
  if (!isPlainObjectValue(value)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Capability resource must be an object",
      path
    );
  }
  return {
    id: requireString(value["id"], "resource id", `${path}/id`),
    capabilityApi: requireString(value["capabilityApi"], "capabilityApi", `${path}/capabilityApi`),
    permission: requireString(value["permission"], "permission", `${path}/permission`),
    packageId: requireString(value["packageId"], "packageId", `${path}/packageId`),
    packageVersion: requireString(value["packageVersion"], "packageVersion", `${path}/packageVersion`)
  };
}

function requireCatalogEvent(value: unknown, path: string): CapabilityCatalogEvent {
  if (!isPlainObjectValue(value)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Capability event must be an object",
      path
    );
  }
  return {
    id: requireString(value["id"], "event id", `${path}/id`),
    capabilityApi: requireString(value["capabilityApi"], "capabilityApi", `${path}/capabilityApi`),
    packageId: requireString(value["packageId"], "packageId", `${path}/packageId`),
    packageVersion: requireString(value["packageVersion"], "packageVersion", `${path}/packageVersion`)
  };
}

function indexCatalog<T extends { readonly id: string }>(
  items: readonly T[],
  path: string
): Map<string, T> {
  const map = new Map<string, T>();
  items.forEach((item, index) => {
    if (map.has(item.id)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        `Duplicate capability id: ${item.id}`,
        `${path}/${index}/id`,
        { id: item.id }
      );
    }
    map.set(item.id, item);
  });
  return map;
}

/**
 * 从 AI 提供的 JSON 构造只读能力目录。
 * 只接受结构化描述，不读取宿主 Registry，也不执行任何能力。
 */
export function capabilityCatalogFromJson(input: unknown): CapabilityCatalog {
  const guarded = assertSafeAiInput(input);
  if (!isPlainObjectValue(guarded)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Capability catalog must be an object",
      "#/catalog"
    );
  }
  const rawTools = guarded["tools"] ?? [];
  const rawResources = guarded["resources"] ?? [];
  const rawEvents = guarded["events"] ?? [];
  if (!Array.isArray(rawTools) || !Array.isArray(rawResources) || !Array.isArray(rawEvents)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "Capability catalog arrays are required",
      "#/catalog"
    );
  }
  const tools = indexCatalog(
    rawTools.map((item, index) => requireCatalogTool(item, `#/catalog/tools/${index}`)),
    "#/catalog/tools"
  );
  const resources = indexCatalog(
    rawResources.map((item, index) => requireCatalogResource(item, `#/catalog/resources/${index}`)),
    "#/catalog/resources"
  );
  const events = indexCatalog(
    rawEvents.map((item, index) => requireCatalogEvent(item, `#/catalog/events/${index}`)),
    "#/catalog/events"
  );
  return {
    getTool: (id: string) => tools.get(id),
    getResource: (id: string) => resources.get(id),
    getEvent: (id: string) => events.get(id)
  };
}

/** 供 API/测试断言：能力 ID 必须存在于当前 Profile 摘要。 */
export function assertCapabilityInProfile(
  kind: "tool" | "resource" | "event",
  id: string,
  capabilities: ReturnType<typeof listProfileCapabilities>
): void {
  const list = capabilities[`${kind}s`] as readonly DeclarativeAiCapabilitySummary[];
  if (!list.some((item) => item.id === id)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY,
      `${kind} ${id} is not available in the current Profile`,
      `#/use/${kind}Id`,
      { id }
    );
  }
}