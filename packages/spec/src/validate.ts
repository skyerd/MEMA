/**
 * 文件名: validate.ts
 * 描述: Ajv 校验、Manifest 业务规则，以及 M2-D 声明式插件包结构与一致性校验。
 */

import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import { CoreError } from "../../common/src/errors.js";
import { apiVersionSatisfies, parseVersion, satisfies } from "../../common/src/semver.js";
import type {
  Catalog,
  DeclarativeExpression,
  DeclarativeJsonSchema,
  DeclarativePlugin,
  DeclarativeStep,
  DeclarativeTrigger,
  Manifest,
  Profile,
  RuntimeMode,
  ToolDefinition
} from "./types.js";

/** 声明式运行时标识。 */
export const DECLARATIVE_RUNTIME_ID = "org.insertall.runtime.declarative";

/** 声明式入口格式标识。 */
export const DECLARATIVE_ENTRY_FORMAT = "insertall-declarative-v1";

/** 声明式插件固定入口文件名。 */
export const DECLARATIVE_PLUGIN_FILE = "plugin.json";

/**
 * 当前**开放**的运行时通道。
 *
 * `host-in-process` 同时覆盖宿主内置的 local 插件与由宿主解释执行的声明式插件：
 * 两者的代码都只有内核自己会跑，包本身不含任意代码。
 *
 * `managed-worker` 与 `native-full-trust` 需要 OS 级隔离（cgroup v2 / namespace /
 * seccomp），当前环境不具备，因此保持关闭。这条判定放在安装与装配路径上，
 * 而不是 Manifest 校验里：作者仍然可以对一个 Worker 包做 `plugin test` 静态检查，
 * 只是它装不进来。
 */
export const OPEN_RUNTIME_CHANNELS: readonly RuntimeMode[] = ["host-in-process"];

export function isRuntimeChannelOpen(mode: RuntimeMode): boolean {
  return OPEN_RUNTIME_CHANNELS.includes(mode);
}

/**
 * Manifest → 运行时通道。这是唯一实现，CLI、解析器、安装器都必须走这里，
 * 否则同一种包在不同入口会被判成不同通道。
 */
export function runtimeModeForManifest(manifest: Manifest): RuntimeMode {
  if (manifest.kind !== "plugin") return "host-in-process";
  const runtimeId = manifest.runtime?.id;
  if (runtimeId === "org.insertall.runtime.local") return "host-in-process";
  if (runtimeId === DECLARATIVE_RUNTIME_ID) return "host-in-process";
  if (runtimeId?.endsWith(".worker") || runtimeId === "org.insertall.runtime.worker") {
    return "managed-worker";
  }
  throw new CoreError(
    "RUNTIME_UNSUPPORTED",
    `Unsupported runtime: ${runtimeId ?? "none"}`,
    { packageId: manifest.id, runtime: runtimeId ?? null }
  );
}

/**
 * 把"通道关闭"变成一条明确的拒绝，而不是让包继续往装配器里走、
 * 最后报一个语义不相干的错误（例如"声明式入口不匹配"）。
 */
export function assertRuntimeChannelOpen(mode: RuntimeMode, packageId: string): void {
  if (isRuntimeChannelOpen(mode)) return;
  throw new CoreError(
    "RUNTIME_CHANNEL_CLOSED",
    `Runtime channel ${mode} is closed in this build; only ${OPEN_RUNTIME_CHANNELS.join(", ")} is enabled`,
    { packageId, mode, openChannels: [...OPEN_RUNTIME_CHANNELS] },
    [
      {
        action: "use_declarative_runtime",
        message: `改用 ${DECLARATIVE_RUNTIME_ID}（纯声明式，无任意代码）或宿主内置实现`
      }
    ]
  );
}

const MAX_STATIC_STEPS = 32;
const MAX_STEP_COUNT = 128;
const MAX_IF_DEPTH = 8;
const MAX_EXPRESSION_DEPTH = 16;
const MAX_TRIGGERS = 128;

const DANGEROUS_PROPERTY_NAMES = new Set(["__proto__", "prototype", "constructor"]);

const LOCAL_REF_PREFIX = "#/";

function loadSchema(name: string): object {
  const path = new URL(`../schemas/${name}`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")) as object;
}

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  allowUnionTypes: true
});

const validateManifestSchema: ValidateFunction = ajv.compile(loadSchema("manifest.schema.json"));
const validateProfileSchema: ValidateFunction = ajv.compile(loadSchema("profile.schema.json"));
const validateCatalogSchema: ValidateFunction = ajv.compile(loadSchema("catalog.schema.json"));
const validateLockfileSchema: ValidateFunction = ajv.compile(loadSchema("lockfile.schema.json"));
const validateDeclarativePluginSchema: ValidateFunction = ajv.compile(
  loadSchema("declarative-plugin.schema.json")
);

export interface ManifestValidationOptions {
  permissionCatalog?: ReadonlySet<string>;
  packageVersions?: ReadonlyMap<string, string[]>;
}

export interface ProfileValidationOptions {
  coreApi?: string;
}

export interface DeclarativeValidationOptions {
  packageId?: string;
}

function schemaError(
  kind: string,
  errors: ErrorObject[] | null | undefined,
  code = "INVALID_MANIFEST"
): CoreError {
  const detail = (errors ?? []).map((item) => ({
    path: item.instancePath || "/",
    keyword: item.keyword,
    message: item.message ?? "invalid"
  }));
  return new CoreError(code, `${kind} does not match its schema`, { errors: detail }, detail[0]
    ? [{ action: "fix_field", path: detail[0].path, message: detail[0].message }]
    : []);
}

function declarativeError(code: string, message: string, details: Record<string, unknown>): CoreError {
  return new CoreError(code, message, details);
}

function assertUniqueDependencies(
  dependencies: Manifest["requires"],
  field: string,
  packageId: string
): void {
  if (!dependencies) return;
  const seen = new Set<string>();
  for (const dependency of dependencies) {
    if (seen.has(dependency.id)) {
      throw new CoreError("DUPLICATE_DEPENDENCY", `Duplicate dependency ${dependency.id}`, {
        packageId,
        field
      });
    }
    seen.add(dependency.id);
  }
}

function assertContributionKeys(manifest: Manifest): void {
  for (const key of Object.keys(manifest.contributes ?? {})) {
    const [extensionPointId, majorText] = key.split("@");
    if (!extensionPointId || !majorText || !/^\d+$/.test(majorText)) {
      throw new CoreError("INVALID_CONTRIBUTION_KEY", `Invalid contribution key: ${key}`, {
        packageId: manifest.id,
        key
      });
    }
  }
}

function assertCapabilityOwnership(manifest: Manifest): void {
  const prefix = `${manifest.id}.`;
  const capabilities = [
    ...(manifest.provides?.tools ?? []).map((item) => item.id),
    ...(manifest.provides?.resources ?? []).map((item) => item.id),
    ...(manifest.provides?.events ?? []).map((item) => item.id)
  ];
  for (const capabilityId of capabilities) {
    if (!capabilityId.startsWith(prefix)) {
      throw new CoreError(
        "CAPABILITY_NAMESPACE_VIOLATION",
        `Capability ${capabilityId} must be owned by ${manifest.id}`,
        { packageId: manifest.id, capabilityId, requiredPrefix: prefix }
      );
    }
  }
}

function assertToolPermissions(
  tools: ToolDefinition[] | undefined,
  packageId: string,
  permissionCatalog: ReadonlySet<string> | undefined
): void {
  if (!permissionCatalog) return;
  for (const tool of tools ?? []) {
    if (!permissionCatalog.has(tool.permission)) {
      throw new CoreError(
        "UNKNOWN_PERMISSION",
        `Tool ${tool.id} requires unknown permission ${tool.permission}`,
        { packageId, toolId: tool.id, permission: tool.permission },
        [{ action: "install_spec_pack", permission: tool.permission }]
      );
    }
  }
}

function assertDelegationDeclarations(manifest: Manifest): void {
  const accepts = manifest.acceptsDelegations ?? [];
  for (const tool of manifest.provides?.tools ?? []) {
    const mode = tool.delegationMode ?? "forbidden";
    if (mode === "forbidden") continue;
    if (!accepts.some((request) => request.action === tool.permission)) {
      throw new CoreError(
        "DELEGATION_NOT_DECLARED",
        `Tool ${tool.id} accepts delegated permission ${tool.permission} but manifest does not declare it`,
        { packageId: manifest.id, toolId: tool.id, permission: tool.permission }
      );
    }
  }
}

function assertKindFields(manifest: Manifest): void {
  if (manifest.kind === "plugin") {
    if (!manifest.runtime) {
      throw new CoreError("INVALID_MANIFEST", "Plugin must declare runtime", {
        packageId: manifest.id
      });
    }
    if (!manifest.entry?.module) {
      throw new CoreError("INVALID_MANIFEST", "Plugin must declare entry.module", {
        packageId: manifest.id
      });
    }
  }
  if (manifest.kind === "spec" && !manifest.defines) {
    throw new CoreError("INVALID_MANIFEST", "Spec package must declare defines", {
      packageId: manifest.id
    });
  }
}

function assertIdPrefix(manifest: Manifest): void {
  if (!manifest.id.startsWith(`${manifest.publisher}.`)) {
    throw new CoreError(
      "PACKAGE_NAMESPACE_VIOLATION",
      `Package id ${manifest.id} must start with publisher namespace ${manifest.publisher}.`,
      { packageId: manifest.id, publisher: manifest.publisher }
    );
  }
}

/**
 * 校验 Manifest 与声明式入口的一致性。
 * 非声明式包（如 `org.insertall.runtime.local`）保持原有语义，不受入口格式约束。
 */
function assertDeclarativeManifest(manifest: Manifest): void {
  const isDeclarative = manifest.runtime?.id === DECLARATIVE_RUNTIME_ID;
  const declaredFormat = manifest.entry?.format;

  if (!isDeclarative) {
    if (declaredFormat === DECLARATIVE_ENTRY_FORMAT) {
      throw declarativeError(
        "DECLARATIVE_RUNTIME_MISMATCH",
        `Entry format ${DECLARATIVE_ENTRY_FORMAT} requires runtime ${DECLARATIVE_RUNTIME_ID}`,
        { packageId: manifest.id, runtimeId: manifest.runtime?.id, format: declaredFormat }
      );
    }
    return;
  }

  if (manifest.kind !== "plugin") {
    throw declarativeError(
      "DECLARATIVE_ENTRY_INVALID",
      "Declarative runtime is only valid for plugin packages",
      { packageId: manifest.id, kind: manifest.kind }
    );
  }
  if (manifest.entry?.module !== DECLARATIVE_PLUGIN_FILE) {
    throw declarativeError(
      "DECLARATIVE_ENTRY_INVALID",
      `Declarative plugin entry.module must be ${DECLARATIVE_PLUGIN_FILE}`,
      { packageId: manifest.id, module: manifest.entry?.module }
    );
  }
  if (declaredFormat !== DECLARATIVE_ENTRY_FORMAT) {
    throw declarativeError(
      "DECLARATIVE_FORMAT_INVALID",
      `Declarative plugin entry.format must be ${DECLARATIVE_ENTRY_FORMAT}`,
      { packageId: manifest.id, format: declaredFormat }
    );
  }
}

export function validateManifest(
  input: unknown,
  options: ManifestValidationOptions = {}
): Manifest {
  const validator = validateManifestSchema;
  if (!validator(input)) {
    throw schemaError("Manifest", validator.errors);
  }
  const manifest = input as Manifest;
  parseVersion(manifest.version);
  assertIdPrefix(manifest);
  assertUniqueDependencies(manifest.requires, "requires", manifest.id);
  assertUniqueDependencies(manifest.optional, "optional", manifest.id);
  assertUniqueDependencies(manifest.conflicts, "conflicts", manifest.id);
  assertContributionKeys(manifest);
  assertCapabilityOwnership(manifest);
  assertKindFields(manifest);
  assertDeclarativeManifest(manifest);
  assertToolPermissions(manifest.provides?.tools, manifest.id, options.permissionCatalog);
  assertDelegationDeclarations(manifest);
  return manifest;
}

export function validateProfile(input: unknown, options: ProfileValidationOptions = {}): Profile {
  const validator = validateProfileSchema;
  if (!validator(input)) {
    throw schemaError("Profile", validator.errors);
  }
  const profile = input as Profile;
  const seen = new Set<string>();
  for (const selection of profile.packages) {
    if (seen.has(selection.id)) {
      throw new CoreError("DUPLICATE_PROFILE_PACKAGE", `Duplicate package in profile: ${selection.id}`, {
        profile: profile.name,
        packageId: selection.id
      });
    }
    seen.add(selection.id);
    parseVersionRangeLoose(selection.version);
  }
  if (options.coreApi && !apiVersionSatisfies(options.coreApi, profile.coreApi)) {
    throw new CoreError(
      "CORE_API_INCOMPATIBLE",
      `Profile requires coreApi ${profile.coreApi}, host provides ${options.coreApi}`,
      { required: profile.coreApi, host: options.coreApi }
    );
  }
  return profile;
}

function parseVersionRangeLoose(range: string): void {
  if (range.trim() === "*") return;
  const token = range.replace(/^[\^~<>=]+/, "");
  const base = token.split(" ")[0] ?? token;
  const normalized = base.split(".").length === 3 ? base : `${base}.0.0`;
  try {
    parseVersion(normalized);
  } catch {
    throw new CoreError("INVALID_VERSION_RANGE", `Invalid version range: ${range}`, { range });
  }
}

export function validateCatalog(input: unknown): Catalog {
  const validator = validateCatalogSchema;
  if (!validator(input)) {
    throw schemaError("Catalog", validator.errors);
  }
  const catalog = input as Catalog;
  const identities = new Set<string>();
  for (const item of catalog.packages) {
    parseVersion(item.version);
    const identity = `${item.id}@${item.version}`;
    if (identities.has(identity)) {
      throw new CoreError("DUPLICATE_CATALOG_ENTRY", `Duplicate catalog entry: ${identity}`, {
        packageId: item.id,
        version: item.version
      });
    }
    identities.add(identity);
  }
  return catalog;
}

export function validateLockfile(input: unknown): void {
  const validator = validateLockfileSchema;
  if (!validator(input)) {
    throw schemaError("Lockfile", validator.errors);
  }
}

export function dependencySatisfied(actualVersion: string, range: string): boolean {
  return satisfies(actualVersion, range);
}

/* -------------------------------------------------------------------------- */
/* Declarative plugin validation                                              */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExpressionObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

/** 递归拒绝任何非本地 `$ref`，防止远程 Schema 拉取和隐式依赖。 */
function assertNoRemoteRefs(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoRemoteRefs(item, `${path}/${index}`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref") {
      if (typeof child !== "string" || !child.startsWith(LOCAL_REF_PREFIX)) {
        throw declarativeError(
          "DECLARATIVE_REMOTE_REF_FORBIDDEN",
          "Only local JSON Pointer $ref values are allowed",
          { path: `${path}/$ref`, value: child }
        );
      }
      continue;
    }
    assertNoRemoteRefs(child, `${path}/${key}`);
  }
}

function expressionDepth(expression: DeclarativeExpression | unknown): number {
  if (!isExpressionObject(expression)) return 1;
  if ("var" in expression) return 1;
  if ("get" in expression) {
    return 1 + expressionDepth((expression as { get: unknown }).get);
  }
  if ("op" in expression) {
    const args = (expression as { args?: unknown }).args;
    const depths = Array.isArray(args) ? args.map((arg) => expressionDepth(arg)) : [0];
    return 1 + Math.max(0, ...depths);
  }
  if ("object" in expression) {
    const entries = (expression as { object?: unknown }).object;
    const depths = isRecord(entries) ? Object.values(entries).map((v) => expressionDepth(v)) : [0];
    return 1 + Math.max(0, ...depths);
  }
  if ("array" in expression) {
    const items = (expression as { array?: unknown }).array;
    const depths = Array.isArray(items) ? items.map((item) => expressionDepth(item)) : [0];
    return 1 + Math.max(0, ...depths);
  }
  return 1;
}

function assertExpression(expression: unknown, path: string): void {
  const depth = expressionDepth(expression);
  if (depth > MAX_EXPRESSION_DEPTH) {
    throw declarativeError(
      "DECLARATIVE_BUDGET_EXCEEDED",
      `Expression nesting exceeds ${MAX_EXPRESSION_DEPTH}`,
      { path, depth, limit: MAX_EXPRESSION_DEPTH }
    );
  }
  if (isExpressionObject(expression) && typeof expression.var === "string") {
    for (const segment of expression.var.split(".").filter(Boolean)) {
      if (DANGEROUS_PROPERTY_NAMES.has(segment)) {
        throw declarativeError(
          "DECLARATIVE_UNSAFE_PROPERTY",
          `Dangerous property access in variable ${expression.var}`,
          { path, segment }
        );
      }
    }
  }
}

function assertSafeRelativePath(value: string, field: string): void {
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /^[A-Za-z]:/.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw declarativeError("DECLARATIVE_UNSAFE_PATH", `Unsafe path in ${field}`, { field, value });
  }
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw declarativeError("DECLARATIVE_UNSAFE_PATH", `Unsafe path segment in ${field}`, {
        field,
        value,
        segment
      });
    }
  }
}

function assertStaticOrigin(origin: string, path: string): void {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw declarativeError("DECLARATIVE_INVALID_ORIGIN", "Origin must be an absolute URL", {
      path,
      origin
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw declarativeError("DECLARATIVE_INVALID_ORIGIN", "Origin must use http or https", {
      path,
      origin,
      protocol: parsed.protocol
    });
  }
  if (parsed.username || parsed.password) {
    throw declarativeError("DECLARATIVE_INVALID_ORIGIN", "Origin must not contain credentials", {
      path,
      origin
    });
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw declarativeError(
      "DECLARATIVE_INVALID_ORIGIN",
      "Origin must not contain path, query or fragment",
      { path, origin }
    );
  }
}

function assertStaticString(value: unknown, field: string, path: string): string {
  if (typeof value !== "string") {
    throw declarativeError(
      "DECLARATIVE_INVALID_STATIC_REFERENCE",
      `${field} must be a static string`,
      { path, field }
    );
  }
  return value;
}

function assertJsonSchemaBasic(schema: DeclarativeJsonSchema, path: string): void {
  if (typeof schema === "boolean") return;
  if (!isRecord(schema)) {
    throw declarativeError("INVALID_DECLARATIVE_PLUGIN", "JSON Schema must be boolean or object", {
      path
    });
  }
  if ("type" in schema && schema.type !== undefined) {
    const type = schema.type;
    const allowed =
      typeof type === "string" ||
      (Array.isArray(type) && type.every((item) => typeof item === "string"));
    if (!allowed) {
      throw declarativeError("INVALID_DECLARATIVE_PLUGIN", "JSON Schema type must be string or string[]", {
        path: `${path}/type`
      });
    }
  }
}

interface StepWalkState {
  ids: Set<string>;
  count: number;
}

function walkSteps(steps: DeclarativeStep[], state: StepWalkState, depth: number, path: string): void {
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] as DeclarativeStep;
    const stepPath = `${path}/${index}`;
    state.count += 1;
    if (state.count > MAX_STATIC_STEPS) {
      throw declarativeError(
        "DECLARATIVE_BUDGET_EXCEEDED",
        `Static steps exceed ${MAX_STATIC_STEPS}`,
        { path: stepPath, count: state.count, limit: MAX_STATIC_STEPS }
      );
    }
    if (typeof step.id !== "string" || step.id.length === 0) {
      throw declarativeError("INVALID_DECLARATIVE_PLUGIN", "Step id is required", { path: stepPath });
    }
    if (state.ids.has(step.id)) {
      throw declarativeError("DECLARATIVE_DUPLICATE_STEP_ID", `Duplicate step id ${step.id}`, {
        id: step.id,
        path: stepPath
      });
    }
    state.ids.add(step.id);

    switch (step.kind) {
      case "const":
        break;
      case "tool.invoke":
        assertStaticString(step.toolId, "toolId", stepPath);
        assertExpression(step.input, `${stepPath}/input`);
        break;
      case "resource.read":
        assertStaticString(step.resourceId, "resourceId", stepPath);
        assertExpression(step.resource, `${stepPath}/resource`);
        break;
      case "http.request":
        assertStaticOrigin(assertStaticString(step.origin, "origin", stepPath), stepPath);
        assertExpression(step.pathAndQuery, `${stepPath}/pathAndQuery`);
        break;
      case "transform":
        assertExpression(step.expression, `${stepPath}/expression`);
        break;
      case "prompt.render":
        assertSafeRelativePath(step.template, "template");
        for (const [name, value] of Object.entries(step.vars)) {
          assertExpression(value, `${stepPath}/vars/${name}`);
        }
        break;
      case "if": {
        const ifDepth = depth + 1;
        if (ifDepth > MAX_IF_DEPTH) {
          throw declarativeError(
            "DECLARATIVE_BUDGET_EXCEEDED",
            `if nesting exceeds ${MAX_IF_DEPTH}`,
            { path: stepPath, depth: ifDepth, limit: MAX_IF_DEPTH }
          );
        }
        assertExpression(step.when, `${stepPath}/when`);
        walkSteps(step.then, state, ifDepth, `${stepPath}/then`);
        if (step.else) walkSteps(step.else, state, ifDepth, `${stepPath}/else`);
        break;
      }
      case "map":
        assertExpression(step.over, `${stepPath}/over`);
        if (DANGEROUS_PROPERTY_NAMES.has(step.as)) {
          throw declarativeError("DECLARATIVE_UNSAFE_PROPERTY", `Unsafe map alias ${step.as}`, {
            path: stepPath,
            alias: step.as
          });
        }
        walkSteps(step.steps, state, depth, `${stepPath}/steps`);
        break;
      default:
        throw declarativeError(
          "INVALID_DECLARATIVE_PLUGIN",
          "Unknown step kind",
          { path: stepPath, kind: (step as { kind?: unknown }).kind }
        );
    }
    if (state.count > MAX_STEP_COUNT) {
      throw declarativeError(
        "DECLARATIVE_BUDGET_EXCEEDED",
        `Step count exceeds ${MAX_STEP_COUNT}`,
        { path: stepPath, count: state.count, limit: MAX_STEP_COUNT }
      );
    }
  }
}

function assertDeclarativePluginSemantics(
  plugin: DeclarativePlugin,
  options: DeclarativeValidationOptions
): void {
  assertNoRemoteRefs(plugin, "#");

  const namespacePrefix = options.packageId ? `${options.packageId}.` : undefined;
  for (const [toolId, tool] of Object.entries(plugin.tools)) {
    if (namespacePrefix && !toolId.startsWith(namespacePrefix)) {
      throw new CoreError(
        "CAPABILITY_NAMESPACE_VIOLATION",
        `Declarative tool ${toolId} must be owned by ${options.packageId}`,
        { packageId: options.packageId, toolId, requiredPrefix: namespacePrefix }
      );
    }
    assertJsonSchemaBasic(tool.inputSchema, `#/tools/${toolId}/inputSchema`);
    assertJsonSchemaBasic(tool.outputSchema, `#/tools/${toolId}/outputSchema`);
    const state: StepWalkState = { ids: new Set<string>(), count: 0 };
    walkSteps(tool.steps, state, 0, `#/tools/${toolId}/steps`);
    assertExpression(tool.output, `#/tools/${toolId}/output`);
  }

  for (const [resourceId, resource] of Object.entries(plugin.resources ?? {})) {
    if (namespacePrefix && !resourceId.startsWith(namespacePrefix)) {
      throw new CoreError(
        "CAPABILITY_NAMESPACE_VIOLATION",
        `Declarative resource ${resourceId} must be owned by ${options.packageId}`,
        { packageId: options.packageId, resourceId, requiredPrefix: namespacePrefix }
      );
    }
    if (resource.schema !== undefined) {
      assertJsonSchemaBasic(resource.schema, `#/resources/${resourceId}/schema`);
    }
  }

  const triggerIds = new Set<string>();
  const triggers: DeclarativeTrigger[] = plugin.triggers ?? [];
  if (triggers.length > MAX_TRIGGERS) {
    throw declarativeError("DECLARATIVE_BUDGET_EXCEEDED", `Triggers exceed ${MAX_TRIGGERS}`, {
      count: triggers.length,
      limit: MAX_TRIGGERS
    });
  }
  for (let index = 0; index < triggers.length; index += 1) {
    const trigger = triggers[index]!;
    const path = `#/triggers/${index}`;
    if (triggerIds.has(trigger.id)) {
      throw declarativeError("DECLARATIVE_DUPLICATE_TRIGGER_ID", `Duplicate trigger id ${trigger.id}`, {
        id: trigger.id,
        path
      });
    }
    triggerIds.add(trigger.id);
    if (!(trigger.tool in plugin.tools)) {
      throw declarativeError(
        "DECLARATIVE_UNKNOWN_TRIGGER_TOOL",
        `Trigger ${trigger.id} references unknown tool ${trigger.tool}`,
        { path, tool: trigger.tool }
      );
    }
    if (trigger.kind === "event" && trigger.schedule !== undefined) {
      throw declarativeError(
        "INVALID_DECLARATIVE_PLUGIN",
        "Event trigger must not declare schedule",
        { path }
      );
    }
    if (trigger.kind === "schedule" && trigger.event !== undefined) {
      throw declarativeError(
        "INVALID_DECLARATIVE_PLUGIN",
        "Schedule trigger must not declare event",
        { path }
      );
    }
    if (trigger.filter !== undefined) assertExpression(trigger.filter, `${path}/filter`);
    assertExpression(trigger.input, `${path}/input`);
    assertExpression(trigger.idempotencyKey, `${path}/idempotencyKey`);
  }
}

/**
 * 校验 `plugin.json` 声明式能力图。
 * 只做 M2-D01 结构、静态引用、预算和输出 Schema 基本校验；
 * 完整依赖图、权限推导和模拟执行属于 M2-D02。
 */
export function validateDeclarativePlugin(
  input: unknown,
  options: DeclarativeValidationOptions = {}
): DeclarativePlugin {
  const validator = validateDeclarativePluginSchema;
  if (!validator(input)) {
    throw schemaError("DeclarativePlugin", validator.errors, "INVALID_DECLARATIVE_PLUGIN");
  }
  const plugin = input as DeclarativePlugin;
  assertDeclarativePluginSemantics(plugin, options);
  return plugin;
}