/**
 * 文件名: compiler.ts
 * 描述: 将 D01 声明式插件静态编译为不可变计划，推导能力、权限、副作用与摘要。
 */

import { CoreError } from "../../common/src/errors.js";
import { capabilityApiCompatible, isFeatureSubset } from "../../common/src/semver.js";
import { resourceMatches } from "../../core/src/permissions.js";
import {
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin,
  validateManifest
} from "../../spec/src/validate.js";
import type {
  DeclarativeExpression,
  DeclarativeJsonSchema,
  DeclarativePlugin,
  DeclarativeResource,
  DeclarativeStep,
  DeclarativeTool,
  DeclarativeTrigger,
  EventDefinition,
  Manifest,
  ResourceDefinition,
  ToolDefinition
} from "../../spec/src/types.js";
import {
  assertExpression,
  assertPlainJsonValue,
  collectExpressionReferences,
  isPlainObjectValue
} from "./expression.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";
import {
  computePlanDigest,
  deepFreezePlan,
  DECLARATIVE_PLAN_SCHEMA_VERSION,
  DECLARATIVE_PLAN_VERSION,
  type DeclarativeDependency,
  type DeclarativePermissionRequirement,
  type DeclarativePlan,
  type DeclarativePlanBody,
  type DeclarativePlanPackage,
  type DeclarativeSideEffect,
  type DeclarativeToolPlan,
  type DeclarativeTriggerPlan
} from "./plan.js";

export interface CapabilityCatalogTool {
  readonly id: string;
  readonly capabilityApi: string;
  readonly permission: string;
  readonly sideEffect: DeclarativeSideEffect;
  readonly idempotent: boolean;
  readonly packageId: string;
  readonly packageVersion: string;
}

export interface CapabilityCatalogResource {
  readonly id: string;
  readonly capabilityApi: string;
  readonly permission: string;
  readonly packageId: string;
  readonly packageVersion: string;
}

export interface CapabilityCatalogEvent {
  readonly id: string;
  readonly capabilityApi: string;
  readonly packageId: string;
  readonly packageVersion: string;
}

/** 最小只读能力目录；可由现有 CapabilityRegistry 通过适配器接入。 */
export interface CapabilityCatalog {
  getTool(id: string): CapabilityCatalogTool | undefined;
  getResource(id: string): CapabilityCatalogResource | undefined;
  getEvent(id: string): CapabilityCatalogEvent | undefined;
}

export interface CapabilityRegistryView {
  getTool(id: string): { manifest: Manifest; definition: ToolDefinition } | undefined;
  getResource(id: string): { manifest: Manifest; definition: ResourceDefinition } | undefined;
  getEvent(id: string): { manifest: Manifest; definition: EventDefinition } | undefined;
}

export function capabilityCatalogFromRegistry(
  registry: CapabilityRegistryView
): CapabilityCatalog {
  return {
    getTool(id: string): CapabilityCatalogTool | undefined {
      const binding = registry.getTool(id);
      if (!binding) return undefined;
      return {
        id: binding.definition.id,
        capabilityApi: binding.definition.capabilityApi,
        permission: binding.definition.permission,
        sideEffect: binding.definition.sideEffect,
        idempotent: binding.definition.idempotent,
        packageId: binding.manifest.id,
        packageVersion: binding.manifest.version
      };
    },
    getResource(id: string): CapabilityCatalogResource | undefined {
      const binding = registry.getResource(id);
      if (!binding) return undefined;
      return {
        id: binding.definition.id,
        capabilityApi: binding.definition.capabilityApi,
        permission: binding.definition.permission,
        packageId: binding.manifest.id,
        packageVersion: binding.manifest.version
      };
    },
    getEvent(id: string): CapabilityCatalogEvent | undefined {
      const binding = registry.getEvent(id);
      if (!binding) return undefined;
      return {
        id: binding.definition.id,
        capabilityApi: binding.definition.capabilityApi,
        packageId: binding.manifest.id,
        packageVersion: binding.manifest.version
      };
    }
  };
}

export interface CompileOptions {
  readonly manifest: Manifest;
  readonly catalog: CapabilityCatalog;
  readonly hostApi?: string;
  readonly packageDigest?: string;
  readonly generation?: string;
  readonly strictPermissions?: boolean;
  readonly requiredFeatures?: readonly string[];
  readonly hostFeatures?: readonly string[];
}

interface Accumulator {
  readonly dependencies: DeclarativeDependency[];
  readonly permissions: DeclarativePermissionRequirement[];
}

interface CompilerState {
  readonly manifest: Manifest;
  readonly plugin: DeclarativePlugin;
  readonly catalog: CapabilityCatalog;
  readonly hostApi: string;
}

interface ToolState extends CompilerState {
  readonly toolId: string;
  readonly toolPath: string;
  readonly allStepIds: ReadonlySet<string>;
  readonly localCalls: Set<string>;
}

interface ResolvedTool extends CapabilityCatalogTool {
  readonly local: boolean;
}

interface ResolvedResource extends CapabilityCatalogResource {
  readonly local: boolean;
}

interface ResolvedEvent extends CapabilityCatalogEvent {
  readonly local: boolean;
}

const TOOL_PATH_PREFIX = "#/tools/";
const DEFAULT_TOOL_TIMEOUT_MS = 5000;
const MAX_MAP_ITEMS = 100;

const HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD"
]);
const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const IDEMPOTENT_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "PUT", "DELETE"]);

const SIDE_EFFECT_RANK: Record<DeclarativeSideEffect, number> = {
  none: 0,
  read: 1,
  write: 2,
  external: 3
};

export function compileDeclarativePlugin(
  pluginInput: DeclarativePlugin,
  options: CompileOptions
): DeclarativePlan {
  const { manifest, plugin } = validateForCompile(options.manifest, pluginInput);
  const hostApi = options.hostApi ?? manifest.coreApi;

  assertFeatureNegotiation(manifest, options);
  assertDeclarations(manifest, plugin);

  const state: CompilerState = {
    manifest,
    plugin,
    catalog: options.catalog,
    hostApi
  };

  const toolPlans: Record<string, DeclarativeToolPlan> = {};
  const localEdges = new Map<string, Set<string>>();
  for (const toolId of Object.keys(plugin.tools).sort(compareText)) {
    const tool = plugin.tools[toolId];
    if (!tool) continue;
    const compiled = compileTool(toolId, tool, state);
    toolPlans[toolId] = compiled.plan;
    localEdges.set(toolId, compiled.localCalls);
  }
  assertNoToolCycles(localEdges);

  const resources: Record<string, DeclarativeResource> = {};
  const resourcePlans: Record<string, DeclarativeToolPlan> = {};
  for (const resourceId of Object.keys(plugin.resources ?? {}).sort(compareText)) {
    const resource = plugin.resources?.[resourceId];
    if (!resource) continue;
    assertStaticResourceValue(
      resource.value,
      `#/resources/${resourceId}/value`,
      manifest.id,
      resourceId
    );
    resources[resourceId] = resource;
    if (!resource.read) continue;
    const declared = (manifest.provides?.resources ?? []).find(
      (item) => item.id === resourceId
    );
    if (!declared) {
      throw declarativeError(
        CODES.RESOURCE_NOT_DECLARED,
        `Declarative resource ${resourceId} is not declared in manifest`,
        `#/resources/${resourceId}`
      );
    }
    const definition: ToolDefinition = {
      id: resourceId,
      capabilityApi: declared.capabilityApi,
      permission: resource.permission ?? declared.permission,
      interaction: "deferred",
      sideEffect: "read",
      idempotent: true
    };
    const compiled = compileTool(
      resourceId,
      {
        inputSchema: {
          type: "object",
          properties: {
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 1000 }
          },
          additionalProperties: false
        },
        outputSchema: resource.schema ?? true,
        steps: resource.read.steps,
        output: resource.read.output,
        ...(resource.read.timeoutMs !== undefined
          ? { timeoutMs: resource.read.timeoutMs }
          : {}),
        idempotency: "forbidden"
      },
      state,
      { path: `#/resources/${resourceId}/read`, definition, readOnlyResource: true }
    );
    const invalidDependency = compiled.plan.dependencies.find(
      (dependency) =>
        dependency.kind === "http" ||
        ((dependency.kind === "tool" || dependency.kind === "resource") &&
          dependency.packageId === manifest.id)
    );
    if (invalidDependency) {
      throw declarativeError(
        CODES.RESOURCE_READ_INVALID,
        `Resource ${resourceId} cannot call local tools/resources or HTTP in its read plan`,
        invalidDependency.path,
        { resourceId, dependency: invalidDependency.kind }
      );
    }
    resourcePlans[resourceId] = compiled.plan;
  }

  const triggers: DeclarativeTriggerPlan[] = [];
  (plugin.triggers ?? []).forEach((trigger, index) => {
    triggers.push(compileTrigger(trigger, index, state));
  });

  const dependencies = sortAndDedupeDependencies([
    ...Object.values(toolPlans).flatMap((tool) => tool.dependencies),
    ...Object.values(resourcePlans).flatMap((resource) => resource.dependencies),
    ...triggers.flatMap((trigger) => trigger.dependencies)
  ]);
  const permissions = sortAndDedupePermissions([
    ...Object.values(toolPlans).flatMap((tool) => tool.permissions),
    ...Object.values(resourcePlans).flatMap((resource) => resource.permissions),
    ...triggers.flatMap((trigger) => trigger.permissions)
  ]);
  const warnings = assertPermissionsCovered(
    manifest,
    permissions,
    options.strictPermissions === true
  );

  const planPackage: DeclarativePlanPackage = {
    id: manifest.id,
    version: manifest.version,
    coreApi: manifest.coreApi,
    ...(options.packageDigest ? { digest: options.packageDigest } : {}),
    ...(options.generation ? { generation: options.generation } : {})
  };

  const body: DeclarativePlanBody = {
    schemaVersion: DECLARATIVE_PLAN_SCHEMA_VERSION,
    planVersion: DECLARATIVE_PLAN_VERSION,
    package: planPackage,
    hostApi,
    tools: toolPlans,
    resources,
    ...(Object.keys(resourcePlans).length > 0 ? { resourcePlans } : {}),
    triggers,
    dependencies,
    permissions,
    warnings: [...warnings].sort(compareText)
  };

  const cloned = structuredClone(body);
  const planDigest = computePlanDigest(cloned);
  return deepFreezePlan({ ...cloned, planDigest });
}

function validateForCompile(
  manifestInput: Manifest,
  pluginInput: DeclarativePlugin
): { manifest: Manifest; plugin: DeclarativePlugin } {
  try {
    const manifest = validateManifest(manifestInput);
    if (manifest.runtime?.id !== DECLARATIVE_RUNTIME_ID) {
      throw declarativeError(
        CODES.INVALID_PLUGIN,
        `Declarative compiler requires runtime ${DECLARATIVE_RUNTIME_ID}`,
        "#/runtime/id",
        { runtimeId: manifest.runtime?.id }
      );
    }
    const plugin = validateDeclarativePlugin(pluginInput, { packageId: manifest.id });
    return { manifest, plugin };
  } catch (error) {
    if (error instanceof CoreError) {
      if (error.code.startsWith("DECLARATIVE_")) throw error;
      throw declarativeError(
        CODES.INVALID_PLUGIN,
        error.message,
        firstDiagnosticPath(error.details),
        { causeCode: error.code, causeDetails: error.details }
      );
    }
    throw error;
  }
}

function firstDiagnosticPath(details: Record<string, unknown>): string {
  const errors = details["errors"];
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    if (isPlainObjectValue(first) && typeof first["path"] === "string") {
      return first["path"];
    }
  }
  return "#";
}

function assertFeatureNegotiation(manifest: Manifest, options: CompileOptions): void {
  const required = options.requiredFeatures ?? metadataFeatures(manifest);
  if (options.hostFeatures === undefined) return;
  const available = [...options.hostFeatures];
  if (!isFeatureSubset([...required], available)) {
    throw declarativeError(
      CODES.FEATURE_UNSUPPORTED,
      "Required declarative features are not supported by the host",
      "#/metadata/features",
      { required: [...required], available }
    );
  }
}

function metadataFeatures(manifest: Manifest): string[] {
  const raw = manifest.metadata?.["features"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

/**
 * 声明式资源只承载**静态值**：编译期算一次，之后原样展示。
 *
 * 这里刻意拒绝"看起来想被求值"的写法，而不是把 `{"$dynamic": ...}` 当普通对象存下来。
 * 静默通过的话，作者会以为运行期会展开，最后在面板上看到字面量 `{"$dynamic":...}`，
 * 排查成本远高于现在直接报错。
 *
 * 真正的动态数据有两条合法路径（见 docs/KNOWN_LIMITS.md）：
 * 1. 用 Tool 读领域能力或宿主资源，返回值直接喂给模板输出 / UI 动作；
 * 2. 由领域插件把自己的数据写进持久存储，再经 `resource.read` 暴露。
 */
/**
 * 计算键的兜底名单。
 *
 * `plugin.json` 的 Schema 已经把**所有** `$` 开头的键挡在外面（`jsonValue` 的
 * `propertyNames` 只允许 `[A-Za-z_]` 开头），所以这几项正常情况下走不到这里；
 * 保留是为了在 Schema 将来放松时仍然失败关闭，而不是静默变成普通字段。
 *
 * 刻意**不**收录 `from`/`query`/`when`/`template` 这类普通英文词：静态数据里
 * 完全可能出现同名字段，误伤比漏报更糟。这类写法由文档约束，不靠猜测拦截。
 */
const RESOURCE_DYNAMIC_KEYS: ReadonlySet<string> = new Set([
  "$expr",
  "$expression",
  "$ref",
  "$dynamic",
  "$compute",
  "$from",
  "$template",
  "$query",
  "$when"
]);

/** 形如 `{{ ... }}` 或 `${ ... }` 的模板占位。 */
const RESOURCE_TEMPLATE_PATTERN = /\{\{[\s\S]*?\}\}|\$\{[\s\S]*?\}/;

function assertStaticResourceValue(
  value: unknown,
  path: string,
  packageId: string,
  resourceId: string
): void {
  if (value === undefined) return;
  if (typeof value === "string") {
    const matched = RESOURCE_TEMPLATE_PATTERN.exec(value);
    if (matched) {
      throw declarativeError(
        CODES.RESOURCE_NOT_STATIC,
        `Declarative resource ${resourceId} must be static, found template placeholder ${JSON.stringify(matched[0])}`,
        path,
        { packageId, resourceId, matched: matched[0] }
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertStaticResourceValue(item, `${path}/${index}`, packageId, resourceId)
    );
    return;
  }
  if (!isPlainObjectValue(value)) return;

  for (const [key, nested] of Object.entries(value)) {
    if (RESOURCE_DYNAMIC_KEYS.has(key)) {
      throw declarativeError(
        CODES.RESOURCE_NOT_STATIC,
        `Declarative resource ${resourceId} must be static, found computed key "${key}"`,
        `${path}/${key}`,
        { packageId, resourceId, key }
      );
    }
    assertStaticResourceValue(nested, `${path}/${key}`, packageId, resourceId);
  }
}

function assertDeclarations(manifest: Manifest, plugin: DeclarativePlugin): void {
  const declaredTools = new Set((manifest.provides?.tools ?? []).map((tool) => tool.id));
  for (const toolId of Object.keys(plugin.tools)) {
    if (!declaredTools.has(toolId)) {
      throw declarativeError(
        CODES.TOOL_NOT_DECLARED,
        `Declarative tool ${toolId} is not declared in manifest`,
        `${TOOL_PATH_PREFIX}${toolId}`,
        { toolId, packageId: manifest.id }
      );
    }
  }
  for (const toolId of declaredTools) {
    if (!(toolId in plugin.tools)) {
      throw declarativeError(
        CODES.TOOL_NOT_DECLARED,
        `Manifest tool ${toolId} has no declarative recipe`,
        `${TOOL_PATH_PREFIX}${toolId}`,
        { toolId, packageId: manifest.id }
      );
    }
  }

  const declaredResources = new Set(
    (manifest.provides?.resources ?? []).map((resource) => resource.id)
  );
  const eventIds = new Set(
    [
      ...(manifest.provides?.events ?? []),
      ...(manifest.defines?.events ?? [])
    ].map((event) => event.id)
  );
  for (const toolId of declaredTools) {
    if (declaredResources.has(toolId) || eventIds.has(toolId)) {
      throw declarativeError(
        CODES.CAPABILITY_ID_CONFLICT,
        `Capability ID ${toolId} is reused across tool/resource/event kinds`,
        "#/provides",
        { capabilityId: toolId }
      );
    }
  }
  for (const resourceId of declaredResources) {
    if (eventIds.has(resourceId)) {
      throw declarativeError(
        CODES.CAPABILITY_ID_CONFLICT,
        `Capability ID ${resourceId} is reused across resource/event kinds`,
        "#/provides",
        { capabilityId: resourceId }
      );
    }
  }
  for (const resourceId of Object.keys(plugin.resources ?? {})) {
    if (!declaredResources.has(resourceId)) {
      throw declarativeError(
        CODES.RESOURCE_NOT_DECLARED,
        `Declarative resource ${resourceId} is not declared in manifest`,
        `#/resources/${resourceId}`,
        { resourceId, packageId: manifest.id }
      );
    }
  }
}

function compileTool(
  toolId: string,
  tool: DeclarativeTool,
  state: CompilerState,
  override?: { path: string; definition: ToolDefinition; readOnlyResource?: boolean }
): { plan: DeclarativeToolPlan; localCalls: Set<string> } {
  const toolPath = override?.path ?? `${TOOL_PATH_PREFIX}${toolId}`;
  const allStepIds = new Set<string>();
  collectStepIds(tool.steps, `${toolPath}/steps`, allStepIds);

  const accumulator: Accumulator = { dependencies: [], permissions: [] };
  const localCalls = new Set<string>();
  const toolState: ToolState = {
    ...state,
    toolId,
    toolPath,
    allStepIds,
    localCalls
  };

  const available = new Set<string>();
  walkSteps(tool.steps, `${toolPath}/steps`, available, new Set<string>(), toolState, accumulator);
  checkExpression(tool.output, `${toolPath}/output`, available, new Set<string>(), toolState);
  assertOutputMatchesSchema(tool.output, tool.outputSchema, `${toolPath}/output`);

  const manifestTool =
    override?.definition ??
    (state.manifest.provides?.tools ?? []).find((item) => item.id === toolId);
  if (!manifestTool) {
    throw declarativeError(
      CODES.TOOL_NOT_DECLARED,
      `Manifest tool ${toolId} is missing`,
      toolPath,
      { toolId }
    );
  }

  if (
    manifestTool.permission === "core.invoke" &&
    accumulator.dependencies.some((dependency) => dependency.kind !== "prompt")
  ) {
    throw declarativeError(
      CODES.CORE_INVOCATION_NOT_PURE,
      `Tool ${toolId} uses core.invoke but contains external capability, resource, HTTP or tool dependencies`,
      toolPath,
      { toolId, permission: manifestTool.permission }
    );
  }

  const sideEffect = highestSideEffect(accumulator.dependencies);
  if (override?.readOnlyResource && SIDE_EFFECT_RANK[sideEffect] > SIDE_EFFECT_RANK.read) {
    throw declarativeError(
      CODES.RESOURCE_READ_ONLY,
      `Resource ${toolId} cannot execute write or external side effects`,
      toolPath,
      { resourceId: toolId, sideEffect }
    );
  }
  if (SIDE_EFFECT_RANK[sideEffect] > SIDE_EFFECT_RANK[manifestTool.sideEffect]) {
    throw declarativeError(
      CODES.SIDE_EFFECT_UNDECLARED,
      `Tool ${toolId} requires sideEffect ${sideEffect} but manifest declares ${manifestTool.sideEffect}`,
      toolPath,
      { toolId, required: sideEffect, declared: manifestTool.sideEffect }
    );
  }

  const idempotency = tool.idempotency ?? "forbidden";
  if (SIDE_EFFECT_RANK[sideEffect] >= SIDE_EFFECT_RANK.write && idempotency !== "required") {
    throw declarativeError(
      CODES.IDEMPOTENCY_REQUIRED,
      `Tool ${toolId} performs write/external side effects and must declare idempotency required`,
      `${toolPath}/idempotency`,
      { toolId, sideEffect, idempotency }
    );
  }

  return {
    plan: {
      id: toolId,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      steps: tool.steps,
      output: tool.output,
      timeoutMs: tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      idempotency,
      sideEffect,
      dependencies: sortAndDedupeDependencies(accumulator.dependencies),
      permissions: sortAndDedupePermissions(accumulator.permissions)
    },
    localCalls
  };
}

function collectStepIds(
  steps: readonly DeclarativeStep[],
  path: string,
  ids: Set<string>
): void {
  steps.forEach((step, index) => {
    const stepPath = `${path}/${index}`;
    if (typeof step.id !== "string" || step.id.length === 0) {
      throw declarativeError(CODES.INVALID_PLUGIN, "Step id is required", stepPath);
    }
    if (ids.has(step.id)) {
      throw declarativeError(
        CODES.DUPLICATE_STEP_ID,
        `Duplicate step id ${step.id}`,
        stepPath,
        { stepId: step.id }
      );
    }
    ids.add(step.id);
    if (step.kind === "if") {
      collectStepIds(step.then, `${stepPath}/then`, ids);
      if (step.else) collectStepIds(step.else, `${stepPath}/else`, ids);
    } else if (step.kind === "map") {
      collectStepIds(step.steps, `${stepPath}/steps`, ids);
    }
  });
}

function walkSteps(
  steps: readonly DeclarativeStep[],
  stepsPath: string,
  available: Set<string>,
  aliases: ReadonlySet<string>,
  state: ToolState,
  accumulator: Accumulator
): void {
  steps.forEach((step, index) => {
    const stepPath = `${stepsPath}/${index}`;

    switch (step.kind) {
      case "const":
        assertPlainJsonValue(step.value, `${stepPath}/value`);
        break;
      case "tool.invoke": {
        const toolId = staticString(step.toolId, "toolId", `${stepPath}/toolId`);
        checkExpression(step.input, `${stepPath}/input`, available, aliases, state);
        const resolved = resolveTool(toolId, state, `${stepPath}/toolId`);
        assertCapabilityVersion(resolved.capabilityApi, state.hostApi, stepPath, toolId);
        if (Object.prototype.hasOwnProperty.call(state.plugin.tools, toolId)) {
          state.localCalls.add(toolId);
        }
        addDependency(accumulator, {
          kind: "tool",
          id: toolId,
          path: stepPath,
          capabilityApi: resolved.capabilityApi,
          packageId: resolved.packageId,
          packageVersion: resolved.packageVersion,
          permission: resolved.permission,
          sideEffect: resolved.sideEffect,
          idempotent: resolved.idempotent
        });
        addPermission(accumulator, resolved.permission, `capability/${toolId}`, stepPath);
        break;
      }
      case "resource.read": {
        const resourceId = staticString(step.resourceId, "resourceId", `${stepPath}/resourceId`);
        checkExpression(step.resource, `${stepPath}/resource`, available, aliases, state);
        const resolved = resolveResource(resourceId, state, `${stepPath}/resourceId`);
        assertCapabilityVersion(resolved.capabilityApi, state.hostApi, stepPath, resourceId);
        addDependency(accumulator, {
          kind: "resource",
          id: resourceId,
          path: stepPath,
          capabilityApi: resolved.capabilityApi,
          packageId: resolved.packageId,
          packageVersion: resolved.packageVersion,
          permission: resolved.permission,
          sideEffect: "read",
          idempotent: true
        });
        addPermission(accumulator, resolved.permission, `capability/${resourceId}`, stepPath);
        break;
      }
      case "http.request": {
        const origin = staticString(step.origin, "origin", `${stepPath}/origin`);
        const parsed = parseStaticOrigin(origin, `${stepPath}/origin`);
        const method = staticString(step.method, "method", `${stepPath}/method`);
        if (!HTTP_METHODS.has(method)) {
          throw declarativeError(
            CODES.INVALID_STATIC_REFERENCE,
            `Unsupported HTTP method ${method}`,
            `${stepPath}/method`,
            { method, allowed: [...HTTP_METHODS] }
          );
        }
        checkExpression(step.pathAndQuery, `${stepPath}/pathAndQuery`, available, aliases, state);
        addDependency(accumulator, {
          kind: "http",
          id: `${method} ${origin}`,
          path: stepPath,
          method,
          origin,
          sideEffect: SAFE_HTTP_METHODS.has(method) ? "read" : "external",
          idempotent: IDEMPOTENT_HTTP_METHODS.has(method)
        });
        addPermission(accumulator, "network.request", `network/${parsed.host}`, stepPath);
        break;
      }
      case "transform":
        checkExpression(step.expression, `${stepPath}/expression`, available, aliases, state);
        break;
      case "prompt.render": {
        const template = staticString(step.template, "template", `${stepPath}/template`);
        assertSafeTemplate(template, `${stepPath}/template`);
        for (const [name, value] of Object.entries(step.vars)) {
          checkExpression(value, `${stepPath}/vars/${name}`, available, aliases, state);
        }
        addDependency(accumulator, {
          kind: "prompt",
          id: template,
          path: stepPath,
          sideEffect: "none",
          idempotent: true
        });
        break;
      }
      case "if": {
        checkExpression(step.when, `${stepPath}/when`, available, aliases, state);
        walkSteps(step.then, `${stepPath}/then`, new Set(available), aliases, state, accumulator);
        if (step.else) {
          walkSteps(step.else, `${stepPath}/else`, new Set(available), aliases, state, accumulator);
        }
        break;
      }
      case "map": {
        checkExpression(step.over, `${stepPath}/over`, available, aliases, state);
        assertMapLimit(step.over, `${stepPath}/over`);
        const nestedAliases = new Set(aliases);
        nestedAliases.add(step.as);
        walkSteps(
          step.steps,
          `${stepPath}/steps`,
          new Set(available),
          nestedAliases,
          state,
          accumulator
        );
        break;
      }
      default:
        throw declarativeError(
          CODES.INVALID_PLUGIN,
          "Unknown step kind",
          stepPath,
          { kind: (step as { kind?: unknown }).kind }
        );
    }

    available.add(step.id);
  });
}

function checkExpression(
  expression: DeclarativeExpression,
  path: string,
  available: ReadonlySet<string>,
  aliases: ReadonlySet<string>,
  state: ToolState
): void {
  assertExpression(expression, path);
  for (const reference of collectExpressionReferences(expression)) {
    if (reference.root === "steps") {
      const stepId = reference.segments[0];
      if (!stepId) {
        throw declarativeError(
          CODES.INVALID_EXPRESSION,
          "$steps requires a step id",
          path,
          { var: reference.raw }
        );
      }
      if (!state.allStepIds.has(stepId)) {
        throw declarativeError(
          CODES.UNKNOWN_STEP_REFERENCE,
          `Unknown step reference $steps.${stepId}`,
          path,
          { var: reference.raw, stepId }
        );
      }
      if (!available.has(stepId)) {
        throw declarativeError(
          CODES.STEP_REFERENCE_ORDER,
          `Step reference $steps.${stepId} is not available before this point`,
          path,
          { var: reference.raw, stepId }
        );
      }
      continue;
    }
    if (
      reference.root !== "input" &&
      reference.root !== "event" &&
      reference.root !== "context" &&
      !aliases.has(reference.root)
    ) {
      throw declarativeError(
        CODES.INVALID_EXPRESSION,
        `Unknown variable root $${reference.root}`,
        path,
        { var: reference.raw }
      );
    }
  }
}

function checkTriggerExpression(expression: DeclarativeExpression, path: string): void {
  assertExpression(expression, path);
  for (const reference of collectExpressionReferences(expression)) {
    if (
      reference.root !== "input" &&
      reference.root !== "event" &&
      reference.root !== "context"
    ) {
      throw declarativeError(
        CODES.INVALID_TRIGGER_REFERENCE,
        `Trigger expression cannot reference $${reference.root}`,
        path,
        { var: reference.raw }
      );
    }
  }
}

function assertMapLimit(expression: DeclarativeExpression, path: string): void {
  if (!isPlainObjectValue(expression)) return;
  const items = expression["array"];
  if (Array.isArray(items) && items.length > MAX_MAP_ITEMS) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `map over exceeds ${MAX_MAP_ITEMS} static items`,
      path,
      { length: items.length, limit: MAX_MAP_ITEMS }
    );
  }
}

function staticString(value: unknown, field: string, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw declarativeError(
      CODES.INVALID_STATIC_REFERENCE,
      `${field} must be a static string`,
      path,
      { field, valueType: typeof value }
    );
  }
  return value;
}

function parseStaticOrigin(origin: string, path: string): { host: string } {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw declarativeError(CODES.INVALID_ORIGIN, "Origin must be an absolute URL", path, { origin });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw declarativeError(CODES.INVALID_ORIGIN, "Origin must use http or https", path, {
      origin,
      protocol: parsed.protocol
    });
  }
  if (parsed.username || parsed.password) {
    throw declarativeError(CODES.INVALID_ORIGIN, "Origin must not contain credentials", path, {
      origin
    });
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw declarativeError(
      CODES.INVALID_ORIGIN,
      "Origin must not contain path, query or fragment",
      path,
      { origin }
    );
  }
  return { host: parsed.host };
}

function assertSafeTemplate(template: string, path: string): void {
  if (
    !template.startsWith("templates/") ||
    template.includes("\\") ||
    template.includes("\0") ||
    /[\u0000-\u001f\u007f]/.test(template)
  ) {
    throw declarativeError(CODES.INVALID_STATIC_REFERENCE, "Unsafe prompt template path", path, {
      template
    });
  }
  for (const segment of template.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw declarativeError(CODES.INVALID_STATIC_REFERENCE, "Unsafe prompt template path", path, {
        template,
        segment
      });
    }
  }
}

function resolveTool(toolId: string, state: CompilerState, path = "#"): ResolvedTool {
  const fromCatalog = state.catalog.getTool(toolId);
  if (fromCatalog) return { ...fromCatalog, local: fromCatalog.packageId === state.manifest.id };
  const localDefinition = (state.manifest.provides?.tools ?? []).find(
    (tool) => tool.id === toolId
  );
  if (localDefinition) {
    return {
      id: localDefinition.id,
      capabilityApi: localDefinition.capabilityApi,
      permission: localDefinition.permission,
      sideEffect: localDefinition.sideEffect,
      idempotent: localDefinition.idempotent,
      packageId: state.manifest.id,
      packageVersion: state.manifest.version,
      local: true
    };
  }
  throw declarativeError(CODES.UNKNOWN_TOOL, `Unknown tool capability ${toolId}`, path, {
    toolId
  });
}

function resolveResource(resourceId: string, state: CompilerState, path = "#"): ResolvedResource {
  const localDefinition = state.plugin.resources?.[resourceId];
  if (localDefinition) {
    const declared = (state.manifest.provides?.resources ?? []).find(
      (resource) => resource.id === resourceId
    );
    if (!declared) {
      throw declarativeError(
        CODES.RESOURCE_NOT_DECLARED,
        `Declarative resource ${resourceId} is not declared in manifest`,
        `#/resources/${resourceId}`,
        { resourceId }
      );
    }
    return {
      id: resourceId,
      capabilityApi: declared.capabilityApi,
      permission: localDefinition.permission ?? declared.permission,
      packageId: state.manifest.id,
      packageVersion: state.manifest.version,
      local: true
    };
  }
  const fromCatalog = state.catalog.getResource(resourceId);
  if (fromCatalog) return { ...fromCatalog, local: false };
  throw declarativeError(
    CODES.UNKNOWN_RESOURCE,
    `Unknown resource capability ${resourceId}`,
    path,
    { resourceId }
  );
}

function resolveEvent(eventId: string, state: CompilerState, path = "#"): ResolvedEvent {
  const fromCatalog = state.catalog.getEvent(eventId);
  if (fromCatalog) return { ...fromCatalog, local: fromCatalog.packageId === state.manifest.id };
  const provided = (state.manifest.provides?.events ?? []).find((event) => event.id === eventId);
  const defined = (state.manifest.defines?.events ?? []).find((event) => event.id === eventId);
  const localDefinition = provided ?? defined;
  if (localDefinition) {
    return {
      id: localDefinition.id,
      capabilityApi: localDefinition.capabilityApi,
      packageId: state.manifest.id,
      packageVersion: state.manifest.version,
      local: true
    };
  }
  throw declarativeError(CODES.UNKNOWN_EVENT, `Unknown event capability ${eventId}`, path, {
    eventId
  });
}

function assertCapabilityVersion(
  capabilityApi: string,
  hostApi: string,
  path: string,
  capabilityId: string
): void {
  let compatible: boolean;
  try {
    // 方向：宿主协议版本必须 ≥ 能力接口版本。
    // 反过来（能力版本 ≥ 宿主版本）会把"宿主只支持 1.0、插件引用 1.2 能力"判成兼容。
    compatible = capabilityApiCompatible(hostApi, capabilityApi);
  } catch (error) {
    throw declarativeError(
      CODES.CAPABILITY_VERSION_INCOMPATIBLE,
      `Invalid capability API version for ${capabilityId}`,
      path,
      { capabilityId, capabilityApi, hostApi, cause: error instanceof Error ? error.message : String(error) }
    );
  }
  if (!compatible) {
    throw declarativeError(
      CODES.CAPABILITY_VERSION_INCOMPATIBLE,
      `Capability ${capabilityId} version ${capabilityApi} is incompatible with host ${hostApi}`,
      path,
      { capabilityId, capabilityApi, hostApi }
    );
  }
}

function compileTrigger(
  trigger: DeclarativeTrigger,
  index: number,
  state: CompilerState
): DeclarativeTriggerPlan {
  const path = `#/triggers/${index}`;
  const tool = staticString(trigger.tool, "tool", `${path}/tool`);
  if (!(tool in state.plugin.tools)) {
    throw declarativeError(
      CODES.UNKNOWN_TOOL,
      `Trigger ${trigger.id} references unknown declarative tool ${tool}`,
      `${path}/tool`,
      { triggerId: trigger.id, tool }
    );
  }

  const accumulator: Accumulator = { dependencies: [], permissions: [] };
  if (trigger.filter !== undefined) {
    checkTriggerExpression(trigger.filter, `${path}/filter`);
  }
  checkTriggerExpression(trigger.input, `${path}/input`);
  checkTriggerExpression(trigger.idempotencyKey, `${path}/idempotencyKey`);

  let event: string | undefined;
  let schedule: string | undefined;
  if (trigger.kind === "event") {
    event = staticString(trigger.event, "event", `${path}/event`);
    const resolved = resolveEvent(event, state, `${path}/event`);
    assertCapabilityVersion(resolved.capabilityApi, state.hostApi, path, event);
    addDependency(accumulator, {
      kind: "event",
      id: event,
      path,
      capabilityApi: resolved.capabilityApi,
      packageId: resolved.packageId,
      packageVersion: resolved.packageVersion,
      sideEffect: "none",
      idempotent: true
    });
    addPermission(accumulator, "event.subscribe", `event/${event}`, path);
  } else {
    schedule = staticString(trigger.schedule, "schedule", `${path}/schedule`);
  }

  return {
    id: trigger.id,
    kind: trigger.kind,
    ...(event ? { event } : {}),
    ...(schedule ? { schedule } : {}),
    ...(trigger.filter !== undefined ? { filter: trigger.filter } : {}),
    tool,
    input: trigger.input,
    idempotencyKey: trigger.idempotencyKey,
    concurrency: trigger.concurrency,
    queueLimit: trigger.queueLimit,
    dependencies: sortAndDedupeDependencies(accumulator.dependencies),
    permissions: sortAndDedupePermissions(accumulator.permissions)
  };
}

function addDependency(accumulator: Accumulator, dependency: DeclarativeDependency): void {
  accumulator.dependencies.push(dependency);
}

function addPermission(
  accumulator: Accumulator,
  action: string,
  resource: string,
  path: string
): void {
  accumulator.permissions.push({ action, resource, path });
}

function highestSideEffect(dependencies: readonly DeclarativeDependency[]): DeclarativeSideEffect {
  let highest: DeclarativeSideEffect = "none";
  for (const dependency of dependencies) {
    if (!dependency.sideEffect) continue;
    if (SIDE_EFFECT_RANK[dependency.sideEffect] > SIDE_EFFECT_RANK[highest]) {
      highest = dependency.sideEffect;
    }
  }
  return highest;
}

function sortAndDedupeDependencies(
  dependencies: readonly DeclarativeDependency[]
): DeclarativeDependency[] {
  const unique = new Map<string, DeclarativeDependency>();
  for (const dependency of dependencies) {
    const key = [
      dependency.kind,
      dependency.id,
      dependency.path,
      dependency.method ?? "",
      dependency.origin ?? ""
    ].join("\u0000");
    if (!unique.has(key)) unique.set(key, dependency);
  }
  return [...unique.values()].sort((left, right) => {
    const byKind = compareText(left.kind, right.kind);
    if (byKind !== 0) return byKind;
    const byId = compareText(left.id, right.id);
    if (byId !== 0) return byId;
    const byPath = compareText(left.path, right.path);
    if (byPath !== 0) return byPath;
    return compareText(left.method ?? "", right.method ?? "");
  });
}

function sortAndDedupePermissions(
  permissions: readonly DeclarativePermissionRequirement[]
): DeclarativePermissionRequirement[] {
  const unique = new Map<string, DeclarativePermissionRequirement>();
  for (const permission of permissions) {
    const key = `${permission.action}\u0000${permission.resource}`;
    const existing = unique.get(key);
    if (!existing || compareText(permission.path, existing.path) < 0) {
      unique.set(key, permission);
    }
  }
  return [...unique.values()].sort((left, right) => {
    const byAction = compareText(left.action, right.action);
    if (byAction !== 0) return byAction;
    return compareText(left.resource, right.resource);
  });
}

function assertPermissionsCovered(
  manifest: Manifest,
  requirements: readonly DeclarativePermissionRequirement[],
  strict: boolean
): string[] {
  const declared = manifest.permissions ?? [];
  const used = new Set<number>();

  for (const requirement of requirements) {
    let matched = false;
    declared.forEach((permission, index) => {
      if (permission.action !== requirement.action) return;
      let covers: boolean;
      try {
        covers = resourceMatches(permission.resource, requirement.resource);
      } catch (error) {
        throw declarativeError(
          CODES.PERMISSION_INVALID,
          `Invalid declared permission resource pattern: ${permission.resource}`,
          `#/permissions/${index}/resource`,
          { action: permission.action, resource: permission.resource, cause: error instanceof Error ? error.message : String(error) }
        );
      }
      if (covers) {
        matched = true;
        used.add(index);
      }
    });
    if (!matched) {
      throw declarativeError(
        CODES.PERMISSION_MISSING,
        `Required permission ${requirement.action} on ${requirement.resource} is not declared`,
        requirement.path,
        { action: requirement.action, resource: requirement.resource }
      );
    }
  }

  const warnings: string[] = [];
  declared.forEach((permission, index) => {
    if (used.has(index)) return;
    const message = `Unused declared permission ${permission.action} on ${permission.resource}`;
    if (strict) {
      throw declarativeError(
        CODES.PERMISSION_EXCESSIVE,
        message,
        `#/permissions/${index}`,
        { action: permission.action, resource: permission.resource }
      );
    }
    warnings.push(`${message} at #/permissions/${index}`);
  });
  return warnings;
}

function assertNoToolCycles(edges: ReadonlyMap<string, ReadonlySet<string>>): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (toolId: string): void => {
    if (visited.has(toolId)) return;
    if (visiting.has(toolId)) {
      const start = stack.indexOf(toolId);
      const cycle = [...stack.slice(start >= 0 ? start : 0), toolId];
      throw declarativeError(
        CODES.TOOL_RECURSION,
        `Declarative tool recursion is forbidden: ${cycle.join(" -> ")}`,
        `${TOOL_PATH_PREFIX}${toolId}`,
        { cycle }
      );
    }
    visiting.add(toolId);
    stack.push(toolId);
    const targets = [...(edges.get(toolId) ?? [])].sort(compareText);
    for (const target of targets) {
      if (edges.has(target)) visit(target);
    }
    stack.pop();
    visiting.delete(toolId);
    visited.add(toolId);
  };

  for (const toolId of [...edges.keys()].sort(compareText)) {
    visit(toolId);
  }
}

type InferredType = "string" | "number" | "boolean" | "null" | "object" | "array" | "unknown";

function inferExpressionType(expression: DeclarativeExpression): InferredType {
  if (expression === null) return "null";
  if (typeof expression === "string") return "string";
  if (typeof expression === "number") return "number";
  if (typeof expression === "boolean") return "boolean";
  if (!isPlainObjectValue(expression)) return "unknown";
  if (Object.prototype.hasOwnProperty.call(expression, "object")) return "object";
  if (Object.prototype.hasOwnProperty.call(expression, "array")) return "array";
  if (Object.prototype.hasOwnProperty.call(expression, "var")) return "unknown";
  if (Object.prototype.hasOwnProperty.call(expression, "get")) return "unknown";
  const operator = expression["op"];
  switch (operator) {
    case "eq":
    case "ne":
    case "lt":
    case "le":
    case "gt":
    case "ge":
    case "and":
    case "or":
    case "not":
      return "boolean";
    case "add":
    case "subtract":
    case "multiply":
    case "divide":
    case "modulo":
    case "length":
      return "number";
    case "concat":
    case "trim":
    case "lower":
    case "upper":
      return "string";
    case "split":
      return "array";
    default:
      return "unknown";
  }
}

function assertOutputMatchesSchema(
  output: DeclarativeExpression,
  schema: DeclarativeJsonSchema,
  path: string
): void {
  if (schema === true) return;
  if (schema === false) {
    throw declarativeError(
      CODES.OUTPUT_SCHEMA_MISMATCH,
      "outputSchema false rejects every output",
      path
    );
  }
  if (!isPlainObjectValue(schema)) {
    throw declarativeError(CODES.INVALID_PLUGIN, "outputSchema must be an object or boolean", path);
  }

  const inferred = inferExpressionType(output);
  const typeConstraint = schema["type"];
  if (typeConstraint !== undefined && inferred !== "unknown") {
    const allowed = typeof typeConstraint === "string"
      ? [typeConstraint]
      : Array.isArray(typeConstraint)
        ? typeConstraint.filter((item): item is string => typeof item === "string")
        : [];
    if (allowed.length > 0 && !allowed.includes(inferred)) {
      throw declarativeError(
        CODES.OUTPUT_SCHEMA_MISMATCH,
        `Output type ${inferred} does not match outputSchema type ${allowed.join("|")}`,
        path,
        { inferredType: inferred, expectedTypes: allowed }
      );
    }
  }

  if (output === null || typeof output === "string" || typeof output === "number" || typeof output === "boolean") {
    if (Object.prototype.hasOwnProperty.call(schema, "const")) {
      if (schema["const"] !== output) {
        throw declarativeError(
          CODES.OUTPUT_SCHEMA_MISMATCH,
          "Literal output does not match outputSchema const",
          path,
          { expected: schema["const"], actual: output }
        );
      }
    }
    const enumValues = schema["enum"];
    if (Array.isArray(enumValues) && !enumValues.includes(output)) {
      throw declarativeError(
        CODES.OUTPUT_SCHEMA_MISMATCH,
        "Literal output is not in outputSchema enum",
        path,
        { actual: output }
      );
    }
  }

  if (!isPlainObjectValue(output) || !Object.prototype.hasOwnProperty.call(output, "object")) {
    return;
  }
  const entries = output["object"];
  if (!isPlainObjectValue(entries)) return;
  const outputKeys = Object.getOwnPropertyNames(entries);

  const required = schema["required"];
  if (Array.isArray(required)) {
    const missing = required.filter(
      (item): item is string => typeof item === "string" && !outputKeys.includes(item)
    );
    if (missing.length > 0) {
      throw declarativeError(
        CODES.OUTPUT_SCHEMA_MISMATCH,
        `Output is missing required fields: ${missing.join(", ")}`,
        path,
        { missing }
      );
    }
  }

  const properties = schema["properties"];
  if (isPlainObjectValue(properties)) {
    if (schema["additionalProperties"] === false) {
      const extra = outputKeys.filter((key) => !Object.prototype.hasOwnProperty.call(properties, key));
      if (extra.length > 0) {
        throw declarativeError(
          CODES.OUTPUT_SCHEMA_MISMATCH,
          `Output has fields not allowed by outputSchema: ${extra.join(", ")}`,
          path,
          { extra }
        );
      }
    }
    for (const key of outputKeys) {
      const propertySchema = properties[key];
      if (propertySchema === undefined) continue;
      if (typeof propertySchema !== "boolean" && !isPlainObjectValue(propertySchema)) continue;
      const child = entries[key];
      if (!isPlainObjectValue(child)) continue;
      assertOutputMatchesSchema(
        child as unknown as DeclarativeExpression,
        propertySchema as DeclarativeJsonSchema,
        `${path}/object/${key}`
      );
    }
  }
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}