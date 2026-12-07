/**
 * 文件名: simulator.ts
 * 描述: 声明式插件的确定性模拟器。Fake Host 只返回夹具结果，绝不产生真实外部副作用。
 */

import { CoreError } from "../../common/src/errors.js";
import { sha256Json } from "../../common/src/digest.js";
import { resourceMatches } from "../../core/src/permissions.js";
import type { DeclarativePlugin, JsonValue, Manifest } from "../../spec/src/types.js";
import {
  validateDeclarativePlugin,
  validateManifest
} from "../../spec/src/validate.js";
import {
  DECLARATIVE_AI_ERROR_CODES,
  assertSafeAiInput,
  toAiDiagnostic,
  type DeclarativeAiDiagnostic
} from "./ai-context.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";
import { assertPlainJsonValue, evaluateExpression, isPlainObjectValue } from "./expression.js";
import {
  parseDeclarativeFixtureSet,
  type DeclarativeFixture,
  type DeclarativeFixtureGrant,
  type DeclarativeFixtureResponse,
  type DeclarativeFixtureSet,
  type DeclarativeFixtureStatus
} from "./fixtures.js";
import { DeclarativeIdempotencyLedger } from "./invocation.js";
import { compileDeclarativePlugin, type CapabilityCatalog } from "./compiler.js";
import type { DeclarativePlan } from "./plan.js";
import {
  DeclarativeResourceService,
  type DeclarativeResourceResolver
} from "./resources.js";
import { DeclarativeRuntime } from "./runtime.js";
import type {
  DeclarativeCapabilityRequest,
  DeclarativeDelegationRequest,
  DeclarativeEventPublishRequest,
  DeclarativeGuard,
  DeclarativeHost,
  DeclarativeNetworkRequest,
  DeclarativeResourceRequest
} from "./executor.js";

export interface DeclarativeSimulationRequest {
  readonly manifest: Manifest;
  readonly plugin: DeclarativePlugin;
  readonly catalog: CapabilityCatalog;
  readonly fixtures?: unknown;
  readonly grants?: unknown;
  readonly allowedPermissions?: unknown;
  readonly templates?: unknown;
  readonly hostApi?: string;
  readonly clock?: () => number;
}

export interface DeclarativePermissionView {
  readonly action: string;
  readonly resource: string;
}

export interface DeclarativeSimulationCall {
  readonly kind: "capability" | "resource" | "http" | "event" | "delegation" | "prompt";
  readonly id: string;
  readonly status: DeclarativeFixtureStatus;
}

export type DeclarativeCaseStatus =
  | DeclarativeFixtureStatus
  | "skipped"
  | "expectation_mismatch";

export interface DeclarativeSimulationCaseResult {
  readonly fixtureId: string;
  readonly toolId?: string;
  readonly triggerId?: string;
  readonly status: DeclarativeCaseStatus;
  readonly output?: JsonValue;
  readonly outputDigest?: string;
  readonly matched: boolean;
  readonly exercised: readonly DeclarativePermissionView[];
  readonly deniedRequests: readonly DeclarativePermissionView[];
  readonly diagnostics: readonly DeclarativeAiDiagnostic[];
  readonly calls: readonly DeclarativeSimulationCall[];
}

export interface DeclarativePermissionDiff {
  readonly declared: readonly DeclarativePermissionView[];
  readonly required: readonly DeclarativePermissionView[];
  readonly granted: readonly DeclarativePermissionView[];
  readonly denied: readonly DeclarativePermissionView[];
  readonly missingDeclarations: readonly DeclarativePermissionView[];
  readonly excessiveDeclarations: readonly DeclarativePermissionView[];
  readonly exercised: readonly DeclarativePermissionView[];
  readonly unexercised: readonly DeclarativePermissionView[];
}

export interface DeclarativeSimulationReport {
  readonly schemaVersion: 1;
  readonly compiled: boolean;
  readonly blocked: boolean;
  readonly package: { readonly id: string; readonly version: string };
  readonly planDigest?: string;
  readonly diagnostics: readonly DeclarativeAiDiagnostic[];
  readonly permissionDiff: DeclarativePermissionDiff;
  readonly cases: readonly DeclarativeSimulationCaseResult[];
  readonly calls: readonly DeclarativeSimulationCall[];
  readonly deterministic: true;
  readonly safety: {
    readonly realSideEffects: false;
    readonly networkAccess: false;
    readonly filesystemAccess: false;
    readonly canSign: false;
    readonly canPublish: false;
    readonly nativeEnabled: false;
  };
}

const FIXED_CLOCK = 1_700_000_000_000;
const SIMULATED_FAILURE_CODE = "SIMULATED_DEPENDENCY_FAILURE";
const FIXTURE_MISSING_CODE = "DECLARATIVE_SIMULATION_FIXTURE_MISSING";
const UNKNOWN_TRIGGER_CODE = "DECLARATIVE_SIMULATION_UNKNOWN_TRIGGER";
const EXPECTATION_MISMATCH_CODE = "AI_DEV_FIXTURE_EXPECTATION_MISMATCH";

function permissionView(value: {
  readonly action: string;
  readonly resource: string;
}): DeclarativePermissionView {
  return { action: value.action, resource: value.resource };
}

function safeMatches(pattern: string, resource: string): boolean {
  try {
    return resourceMatches(pattern, resource);
  } catch {
    return false;
  }
}

function covers(
  grant: { readonly action: string; readonly resource: string },
  request: DeclarativePermissionView
): boolean {
  return grant.action === request.action && safeMatches(grant.resource, request.resource);
}

function dedupePermissions(
  values: readonly DeclarativePermissionView[]
): DeclarativePermissionView[] {
  const map = new Map<string, DeclarativePermissionView>();
  for (const value of values) {
    map.set(`${value.action}\u0000${value.resource}`, value);
  }
  return [...map.values()].sort((left, right) => {
    const byAction = left.action.localeCompare(right.action);
    return byAction !== 0 ? byAction : left.resource.localeCompare(right.resource);
  });
}

function computePermissionDiff(
  declared: readonly DeclarativePermissionView[],
  required: readonly DeclarativePermissionView[],
  grants: readonly DeclarativeFixtureGrant[],
  exercised: readonly DeclarativePermissionView[],
  deniedRequests: readonly DeclarativePermissionView[]
): DeclarativePermissionDiff {
  const activeGrants = grants
    .filter((grant) => grant.revoked !== true)
    .map((grant) => permissionView(grant));
  const normalizedDeclared = dedupePermissions(declared);
  // 运行期真实授权请求（成功与失败）也参与差异，避免“本地 Tool 未出现在计划权限”时漏报。
  const normalizedRequired = dedupePermissions([...required, ...exercised, ...deniedRequests]);
  const normalizedGranted = dedupePermissions(activeGrants);
  const normalizedExercised = dedupePermissions(exercised);
  return {
    declared: normalizedDeclared,
    required: normalizedRequired,
    granted: normalizedGranted,
    denied: dedupePermissions([
      ...normalizedRequired.filter(
        (request) => !activeGrants.some((grant) => covers(grant, request))
      ),
      ...deniedRequests
    ]),
    missingDeclarations: normalizedRequired.filter(
      (request) => !normalizedDeclared.some((grant) => covers(grant, request))
    ),
    excessiveDeclarations: normalizedDeclared.filter(
      (request) => !normalizedRequired.some((grant) => covers(grant, request))
    ),
    exercised: normalizedExercised,
    unexercised: normalizedRequired.filter(
      (request) => !normalizedExercised.some((grant) => covers(grant, request))
    )
  };
}

function emptyPermissionDiff(): DeclarativePermissionDiff {
  return {
    declared: [],
    required: [],
    granted: [],
    denied: [],
    missingDeclarations: [],
    excessiveDeclarations: [],
    exercised: [],
    unexercised: []
  };
}

function classifyError(error: unknown): DeclarativeFixtureStatus {
  if (error instanceof CoreError) {
    if (error.code === CODES.PERMISSION_DENIED) return "denied";
    if (error.code === CODES.EXECUTION_TIMEOUT) return "timeout";
    if (error.code === CODES.OPERATION_OUTCOME_UNKNOWN) return "unknown";
  }
  return "error";
}

function errorCodeOf(error: unknown): string {
  if (error instanceof CoreError) {
    const cause = error.details["causeCode"];
    return typeof cause === "string" ? cause : error.code;
  }
  if (error instanceof Error) return error.name;
  return "UNKNOWN";
}

interface FixtureResponseMaps {
  readonly capabilities: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly resources: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly http: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly events: Readonly<Record<string, DeclarativeFixtureResponse>>;
  readonly delegations: Readonly<Record<string, DeclarativeFixtureResponse>>;
}

function responseFor(
  map: Readonly<Record<string, DeclarativeFixtureResponse>>,
  key: string
): DeclarativeFixtureResponse | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

async function applyResponse(
  response: DeclarativeFixtureResponse,
  kind: DeclarativeSimulationCall["kind"],
  id: string,
  path: string,
  record: (call: DeclarativeSimulationCall) => void
): Promise<JsonValue> {
  record({ kind, id, status: response.status });
  switch (response.status) {
    case "ok":
      return response.output ?? null;
    case "denied":
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        `Simulated permission denial for ${kind} ${id}`,
        path,
        { kind, id, reason: "SIMULATED_DENIED" }
      );
    case "timeout":
      throw declarativeError(
        CODES.EXECUTION_TIMEOUT,
        `Simulated timeout for ${kind} ${id}`,
        path,
        { kind, id, reason: "SIMULATED_TIMEOUT" }
      );
    case "unknown":
      throw declarativeError(
        CODES.OPERATION_OUTCOME_UNKNOWN,
        `Simulated unknown outcome for ${kind} ${id}`,
        path,
        { kind, id, reason: "SIMULATED_UNKNOWN" }
      );
    case "error":
      throw new CoreError(
        response.errorCode ?? SIMULATED_FAILURE_CODE,
        response.message ?? `Simulated failure for ${kind} ${id}`,
        { path, kind, id }
      );
    default:
      throw new CoreError(SIMULATED_FAILURE_CODE, "Unsupported simulated status", {
        path,
        kind,
        id
      });
  }
}

class SimulationHost implements DeclarativeHost {
  readonly calls: DeclarativeSimulationCall[] = [];
  private readonly fixture: DeclarativeFixture;
  private readonly templates: Readonly<Record<string, string>>;
  private readonly responses: FixtureResponseMaps;
  private readonly resources: DeclarativeResourceService;

  constructor(
    plan: DeclarativePlan,
    fixture: DeclarativeFixture,
    templates: Readonly<Record<string, string>>
  ) {
    this.fixture = fixture;
    this.templates = templates;
    this.responses = {
      capabilities: fixture.capabilities ?? {},
      resources: fixture.resources ?? {},
      http: fixture.http ?? {},
      events: fixture.events ?? {},
      delegations: fixture.delegations ?? {}
    };

    const resolvers: Record<string, DeclarativeResourceResolver> = {};
    for (const resourceId of Object.keys(this.responses.resources).sort()) {
      if (!Object.prototype.hasOwnProperty.call(plan.resources, resourceId)) continue;
      const response = this.responses.resources[resourceId];
      if (!response) continue;
      resolvers[resourceId] = async () => applyResponseNoRecord(response);
    }
    this.resources = new DeclarativeResourceService({
      resources: plan.resources,
      resolvers,
      external: async (resourceId) => {
        const response = responseFor(this.responses.resources, resourceId);
        if (!response) throw this.missing("resource", resourceId);
        return applyResponseNoRecord(response);
      }
    });
  }

  private missing(kind: DeclarativeSimulationCall["kind"], id: string): CoreError {
    this.calls.push({ kind, id, status: "error" });
    return declarativeError(
      FIXTURE_MISSING_CODE,
      `No fixture response for ${kind} ${id}`,
      `#/fixtures/${this.fixture.id}/${kind}/${id}`,
      { kind, id, fixtureId: this.fixture.id }
    );
  }

  async invokeCapability(request: DeclarativeCapabilityRequest): Promise<JsonValue> {
    const response = responseFor(this.responses.capabilities, request.toolId);
    if (!response) throw this.missing("capability", request.toolId);
    return applyResponse(
      response,
      "capability",
      request.toolId,
      `#/simulation/${request.stepId}`,
      (call) => this.calls.push(call)
    );
  }

  async readResource(request: DeclarativeResourceRequest): Promise<JsonValue> {
    try {
      const value = await this.resources.read(request.resourceId, request.resource);
      this.calls.push({ kind: "resource", id: request.resourceId, status: "ok" });
      return value;
    } catch (error) {
      this.calls.push({
        kind: "resource",
        id: request.resourceId,
        status: classifyError(error)
      });
      throw error;
    }
  }

  async requestNetwork(request: DeclarativeNetworkRequest): Promise<JsonValue> {
    const key = `${request.method} ${request.origin}`;
    const response = responseFor(this.responses.http, key);
    if (!response) throw this.missing("http", key);
    return applyResponse(response, "http", key, `#/simulation/${request.stepId}`, (call) =>
      this.calls.push(call)
    );
  }

  async publishEvent(request: DeclarativeEventPublishRequest): Promise<void> {
    const response = responseFor(this.responses.events, request.topic) ?? { status: "ok" };
    await applyResponse(response, "event", request.topic, `#/simulation/${request.stepId}`, (call) =>
      this.calls.push(call)
    );
  }

  async delegate(request: DeclarativeDelegationRequest): Promise<JsonValue> {
    const key = `${request.action} ${request.resource}`;
    const response =
      responseFor(this.responses.delegations, request.action) ??
      responseFor(this.responses.delegations, key);
    if (!response) throw this.missing("delegation", key);
    return applyResponse(response, "delegation", key, `#/simulation/${request.stepId}`, (call) =>
      this.calls.push(call)
    );
  }

  async renderPrompt(request: {
    readonly stepId: string;
    readonly template: string;
    readonly vars: JsonValue;
    readonly signal: AbortSignal;
  }): Promise<JsonValue> {
    this.calls.push({ kind: "prompt", id: request.template, status: "ok" });
    const template = this.templates[request.template];
    if (template === undefined) return { template: request.template, vars: request.vars };
    const vars = isPlainObjectValue(request.vars) ? request.vars : {};
    return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, key: string) => {
      const value = vars[key];
      if (value === undefined || value === null) return "";
      return typeof value === "string" ? value : JSON.stringify(value);
    });
  }
}

function applyResponseNoRecord(response: DeclarativeFixtureResponse): JsonValue {
  switch (response.status) {
    case "ok":
      return response.output ?? null;
    case "denied":
      throw declarativeError(CODES.PERMISSION_DENIED, "Simulated resource denial", "#/resources", {
        reason: "SIMULATED_DENIED"
      });
    case "timeout":
      throw declarativeError(CODES.EXECUTION_TIMEOUT, "Simulated resource timeout", "#/resources", {
        reason: "SIMULATED_TIMEOUT"
      });
    case "unknown":
      throw declarativeError(
        CODES.OPERATION_OUTCOME_UNKNOWN,
        "Simulated resource unknown outcome",
        "#/resources",
        { reason: "SIMULATED_UNKNOWN" }
      );
    case "error":
      throw new CoreError(
        response.errorCode ?? SIMULATED_FAILURE_CODE,
        response.message ?? "Simulated resource failure",
        { path: "#/resources" }
      );
    default:
      throw new CoreError(SIMULATED_FAILURE_CODE, "Unsupported simulated status", {
        path: "#/resources"
      });
  }
}

interface RecordingGuard extends DeclarativeGuard {
  readonly exercised: DeclarativePermissionView[];
  readonly deniedRequests: DeclarativePermissionView[];
}

function createGuard(
  grants: readonly DeclarativeFixtureGrant[],
  clock: () => number
): RecordingGuard {
  const exercised: DeclarativePermissionView[] = [];
  const deniedRequests: DeclarativePermissionView[] = [];
  return {
    exercised,
    deniedRequests,
    getRevocationEpoch: () => 1,
    authorize(request) {
      const now = clock();
      const allowed = grants.some((grant) => {
        if (grant.revoked === true) return false;
        if ((grant.expiresAt ?? Number.POSITIVE_INFINITY) <= now) return false;
        return covers(grant, request);
      });
      if (!allowed) {
        deniedRequests.push(permissionView(request));
        throw declarativeError(
          CODES.PERMISSION_DENIED,
          `Simulated grant does not allow ${request.action} on ${request.resource}`,
          "#/simulation/permissions",
          { action: request.action, resource: request.resource }
        );
      }
      exercised.push(permissionView(request));
    }
  };
}

function normalizeGrants(
  grants: readonly DeclarativeFixtureGrant[] | undefined,
  manifest: Manifest
): DeclarativeFixtureGrant[] {
  if (grants) return grants.map((grant) => ({ ...grant }));
  return (manifest.permissions ?? []).map((permission) => ({
    action: permission.action,
    resource: permission.resource
  }));
}

function fixtureGrants(
  fixture: DeclarativeFixture,
  defaults: readonly DeclarativeFixtureGrant[]
): readonly DeclarativeFixtureGrant[] {
  return fixture.grants ?? defaults;
}

function parseGrantsInput(
  input: unknown,
  path: string
): DeclarativeFixtureGrant[] | undefined {
  if (input === undefined) return undefined;
  const guarded = assertSafeAiInput(input);
  if (!Array.isArray(guarded)) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      `${path} must be an array`,
      path
    );
  }
  if (guarded.length > 128) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE,
      "Too many permission grants",
      path,
      { count: guarded.length, limit: 128 }
    );
  }
  return guarded.map((item, index) => {
    if (!isPlainObjectValue(item)) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "Permission grant must be an object",
        `${path}/${index}`
      );
    }
    const action = item["action"];
    const resource = item["resource"];
    if (typeof action !== "string" || action.length === 0) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "grant.action is required",
        `${path}/${index}/action`
      );
    }
    if (typeof resource !== "string" || resource.length === 0) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "grant.resource is required",
        `${path}/${index}/resource`
      );
    }
    const revoked = item["revoked"];
    const expiresAt = item["expiresAt"];
    if (
      expiresAt !== undefined &&
      (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0)
    ) {
      throw declarativeError(
        DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
        "grant.expiresAt must be a non-negative integer",
        `${path}/${index}/expiresAt`
      );
    }
    return {
      action,
      resource,
      ...(typeof revoked === "boolean" ? { revoked } : {}),
      ...(typeof expiresAt === "number" ? { expiresAt } : {})
    };
  });
}

function normalizeFixtureInput(input: unknown): DeclarativeFixtureSet {
  if (input === undefined) {
    throw declarativeError(
      DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
      "At least one fixture is required",
      "#/fixtures"
    );
  }
  if (Array.isArray(input)) {
    return parseDeclarativeFixtureSet({ schemaVersion: 1, fixtures: input });
  }
  return parseDeclarativeFixtureSet(input);
}

function expectationDiagnostic(
  fixture: DeclarativeFixture,
  message: string
): DeclarativeAiDiagnostic {
  return {
    code: EXPECTATION_MISMATCH_CODE,
    path: `#/fixtures/${fixture.id}/expect`,
    message,
    severity: "error",
    actions: [{ action: "fix_field", path: `#/fixtures/${fixture.id}/expect`, message }],
    fixes: [
      "Align the fixture expectation with the simulated result.",
      "If a dependency response is missing, add it under capabilities/resources/http/events."
    ]
  };
}

function matchExpectation(
  fixture: DeclarativeFixture,
  status: DeclarativeCaseStatus,
  output: JsonValue | undefined,
  errorCode: string | undefined
): DeclarativeAiDiagnostic | undefined {
  const expectation = fixture.expect;
  if (!expectation) return undefined;
  if (expectation.status !== undefined && expectation.status !== status) {
    return expectationDiagnostic(
      fixture,
      `Expected status ${expectation.status} but simulation returned ${status}`
    );
  }
  if (expectation.errorCode !== undefined && expectation.errorCode !== errorCode) {
    return expectationDiagnostic(
      fixture,
      `Expected error ${expectation.errorCode} but simulation returned ${errorCode ?? "none"}`
    );
  }
  if (expectation.output !== undefined) {
    if (output === undefined) {
      return expectationDiagnostic(fixture, "Expected output but simulation produced none");
    }
    if (sha256Json(expectation.output) !== sha256Json(output)) {
      return expectationDiagnostic(fixture, "Simulated output does not match fixture expectation");
    }
  }
  return undefined;
}

interface CaseOutcome {
  readonly result: DeclarativeSimulationCaseResult;
  readonly exercised: readonly DeclarativePermissionView[];
  readonly deniedRequests: readonly DeclarativePermissionView[];
}

async function runSingleFixture(
  plan: DeclarativePlan,
  fixture: DeclarativeFixture,
  manifest: Manifest,
  templates: Readonly<Record<string, string>>,
  grants: readonly DeclarativeFixtureGrant[],
  clock: () => number
): Promise<CaseOutcome> {
  const host = new SimulationHost(plan, fixture, templates);
  const guard = createGuard(fixtureGrants(fixture, grants), clock);

  try {
    let output: JsonValue;
    let toolId: string | undefined;
    let triggerId: string | undefined;

    if (fixture.triggerId !== undefined) {
      const trigger = plan.triggers.find((item) => item.id === fixture.triggerId);
      if (!trigger) {
        throw declarativeError(
          UNKNOWN_TRIGGER_CODE,
          `Unknown declarative trigger ${fixture.triggerId}`,
          `#/fixtures/${fixture.id}/triggerId`,
          { triggerId: fixture.triggerId }
        );
      }
      triggerId = trigger.id;
      if (trigger.kind === "event" && trigger.event) {
        await guard.authorize({
          action: "event.subscribe",
          resource: `event/${trigger.event}`
        });
      }
      const event = fixture.event ?? null;
      if (trigger.filter) {
        const filter = evaluateExpression(trigger.filter, { event });
        if (filter !== true) {
          const skippedMismatch = fixture.expect?.status !== undefined
            ? expectationDiagnostic(
                fixture,
                `Expected status ${fixture.expect.status} but trigger filter skipped the run`
              )
            : undefined;
          return {
            exercised: guard.exercised,
            deniedRequests: guard.deniedRequests,
            result: {
              fixtureId: fixture.id,
              triggerId: trigger.id,
              status: "skipped",
              matched: skippedMismatch === undefined,
              exercised: guard.exercised,
              deniedRequests: guard.deniedRequests,
              diagnostics: skippedMismatch ? [skippedMismatch] : [],
              calls: host.calls
            }
          };
        }
      }
      const input = evaluateExpression(trigger.input, { event });
      const idempotencyValue = evaluateExpression(trigger.idempotencyKey, { event });
      const runtime = new DeclarativeRuntime({
        plan,
        host,
        guard,
        ledger: new DeclarativeIdempotencyLedger(),
        clock
      });
      const result = await runtime.invoke({
        toolId: trigger.tool,
        input,
        event,
        caller: { subjectId: manifest.id },
        invocationId: `sim-${fixture.id}`,
        ...(typeof idempotencyValue === "string"
          ? { idempotencyKey: idempotencyValue }
          : {})
      });
      output = assertPlainJsonValue(result.output, `#/fixtures/${fixture.id}/output`);
    } else {
      toolId = fixture.toolId;
      if (!toolId) {
        throw declarativeError(
          DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
          "Fixture requires toolId or triggerId",
          `#/fixtures/${fixture.id}`
        );
      }
      const runtime = new DeclarativeRuntime({
        plan,
        host,
        guard,
        ledger: new DeclarativeIdempotencyLedger(),
        clock
      });
      const result = await runtime.invoke({
        toolId,
        input: fixture.input ?? {},
        caller: { subjectId: manifest.id },
        invocationId: `sim-${fixture.id}`,
        ...(fixture.event !== undefined ? { event: fixture.event } : {})
      });
      output = assertPlainJsonValue(result.output, `#/fixtures/${fixture.id}/output`);
    }

    const mismatch = matchExpectation(fixture, "ok", output, undefined);
    return {
      exercised: guard.exercised,
      deniedRequests: guard.deniedRequests,
      result: {
        fixtureId: fixture.id,
        ...(toolId ? { toolId } : {}),
        ...(triggerId ? { triggerId } : {}),
        status: "ok",
        output,
        outputDigest: sha256Json(output),
        matched: mismatch === undefined,
        exercised: guard.exercised,
        deniedRequests: guard.deniedRequests,
        diagnostics: mismatch ? [mismatch] : [],
        calls: host.calls
      }
    };
  } catch (error) {
    const status = classifyError(error);
    const errorCode = errorCodeOf(error);
    const mismatch = matchExpectation(fixture, status, undefined, errorCode);
    const diagnostic = toAiDiagnostic(error);
    return {
      exercised: guard.exercised,
      deniedRequests: guard.deniedRequests,
      result: {
        fixtureId: fixture.id,
        ...(fixture.toolId ? { toolId: fixture.toolId } : {}),
        ...(fixture.triggerId ? { triggerId: fixture.triggerId } : {}),
        status,
        matched: mismatch === undefined,
        exercised: guard.exercised,
        deniedRequests: guard.deniedRequests,
        diagnostics: mismatch ? [diagnostic, mismatch] : [diagnostic],
        calls: host.calls
      }
    };
  }
}

function manifestIdentity(manifest: Manifest): { id: string; version: string } {
  return {
    id: typeof manifest.id === "string" ? manifest.id : "<unknown>",
    version: typeof manifest.version === "string" ? manifest.version : "<unknown>"
  };
}

function baseReport(
  manifest: Manifest,
  diagnostics: readonly DeclarativeAiDiagnostic[],
  permissionDiff: DeclarativePermissionDiff,
  compiled: boolean,
  blocked: boolean,
  planDigest?: string,
  cases: readonly DeclarativeSimulationCaseResult[] = []
): DeclarativeSimulationReport {
  return {
    schemaVersion: 1,
    compiled,
    blocked,
    package: manifestIdentity(manifest),
    ...(planDigest ? { planDigest } : {}),
    diagnostics,
    permissionDiff,
    cases,
    calls: cases.flatMap((item) => item.calls),
    deterministic: true,
    safety: {
      realSideEffects: false,
      networkAccess: false,
      filesystemAccess: false,
      canSign: false,
      canPublish: false,
      nativeEnabled: false
    }
  };
}

/**
 * 编译并模拟声明式插件。
 * 编译失败返回字段路径 + 错误码 + 修复建议；成功时对每个夹具运行确定性 Fake Host。
 */
export async function simulateDeclarativePlugin(
  request: DeclarativeSimulationRequest
): Promise<DeclarativeSimulationReport> {
  const clock = request.clock ?? (() => FIXED_CLOCK);

  let plugin: DeclarativePlugin;
  let manifest: Manifest;
  let fixtureSet: DeclarativeFixtureSet;
  let templates: Readonly<Record<string, string>> = {};
  let grants: readonly DeclarativeFixtureGrant[];
  let allowed: readonly DeclarativeFixtureGrant[] | undefined;

  try {
    const guardedPlugin = validateDeclarativePlugin(assertSafeAiInput(request.plugin));
    const guardedManifest = validateManifest(assertSafeAiInput(request.manifest));
    plugin = guardedPlugin;
    manifest = guardedManifest;
    fixtureSet = normalizeFixtureInput(request.fixtures);
    if (request.templates !== undefined) {
      const guardedTemplates = assertSafeAiInput(request.templates);
      if (!isPlainObjectValue(guardedTemplates)) {
        throw declarativeError(
          DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
          "templates must be an object",
          "#/templates"
        );
      }
      const record: Record<string, string> = {};
      for (const key of Object.keys(guardedTemplates).sort()) {
        const value = guardedTemplates[key];
        if (typeof value !== "string") {
          throw declarativeError(
            DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID,
            "template must be a string",
            `#/templates/${key}`
          );
        }
        record[key] = value;
      }
      templates = record;
    }
    grants = normalizeGrants(parseGrantsInput(request.grants, "#/grants"), manifest);
    allowed = parseGrantsInput(request.allowedPermissions, "#/allowedPermissions");
  } catch (error) {
    return baseReport(
      request.manifest,
      [toAiDiagnostic(error)],
      emptyPermissionDiff(),
      false,
      true
    );
  }

  let plan: DeclarativePlan;
  try {
    plan = compileDeclarativePlugin(plugin, {
      manifest,
      catalog: request.catalog,
      ...(request.hostApi ? { hostApi: request.hostApi } : {})
    });
  } catch (error) {
    return baseReport(manifest, [toAiDiagnostic(error)], emptyPermissionDiff(), false, false);
  }

  const declared = (manifest.permissions ?? []).map((permission) => permissionView(permission));
  if (allowed) {
    const violations: DeclarativeAiDiagnostic[] = [];
    declared.forEach((permission, index) => {
      if (!allowed.some((grant) => covers(grant, permission))) {
        violations.push({
          code: DECLARATIVE_AI_ERROR_CODES.PERMISSION_OUT_OF_PROFILE,
          path: `#/permissions/${index}`,
          message: `Declared permission ${permission.action} on ${permission.resource} is outside the current Profile`,
          severity: "error",
          actions: [
            {
              action: "fix_field",
              path: `#/permissions/${index}`,
              message: "Remove or narrow the out-of-profile permission"
            }
          ],
          fixes: [
            "Use only permissions implied by ai-dev resolve capability summaries.",
            "Remove permissions that the current Profile cannot grant."
          ]
        });
      }
    });
    if (violations.length > 0) {
      return baseReport(
        manifest,
        violations,
        computePermissionDiff(declared, plan.permissions, grants, [], []),
        true,
        true,
        plan.planDigest
      );
    }
  }

  const outcomes: CaseOutcome[] = [];
  for (const fixture of fixtureSet.fixtures) {
    outcomes.push(await runSingleFixture(plan, fixture, manifest, templates, grants, clock));
  }
  const cases = outcomes.map((item) => item.result);
  const exercised = outcomes.flatMap((item) => item.exercised);
  const deniedRequests = outcomes.flatMap((item) => item.deniedRequests);
  const diff = computePermissionDiff(declared, plan.permissions, grants, exercised, deniedRequests);
  return baseReport(manifest, [], diff, true, diff.denied.length > 0, plan.planDigest, cases);
}