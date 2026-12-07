/**
 * 文件名: executor.ts
 * 描述: 在 Host 内执行不可变计划；逐步经过权限代理，支持取消、超时、预算、幂等与 unknown。
 */

import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { CoreError } from "../../common/src/errors.js";
import type {
  DeclarativeExpression,
  DeclarativeHttpMethod,
  DeclarativeJsonSchema,
  DeclarativeStep,
  JsonValue
} from "../../spec/src/types.js";
import { assertPlainJsonValue, evaluateExpression } from "./expression.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";
import {
  DeclarativeBudgetTracker,
  type DeclarativeExecutionBudget
} from "./budget.js";
import {
  computeActionRequestDigest,
  deriveIdempotencyKey,
  type DeclarativeIdempotencyLedger,
  type DeclarativeInvocation
} from "./invocation.js";
import type { DeclarativePlan, DeclarativeToolPlan } from "./plan.js";

/* -------------------------------------------------------------------------- */
/* 最小 Host 能力接口                                                        */
/* -------------------------------------------------------------------------- */

export interface DeclarativeCapabilityRequest {
  readonly stepId: string;
  readonly toolId: string;
  readonly input: JsonValue;
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
}

export interface DeclarativeResourceRequest {
  readonly stepId: string;
  readonly resourceId: string;
  readonly resource: JsonValue;
  readonly signal: AbortSignal;
}

export interface DeclarativeNetworkRequest {
  readonly stepId: string;
  readonly method: DeclarativeHttpMethod;
  readonly origin: string;
  readonly pathAndQuery: JsonValue;
  readonly idempotencyKey?: string;
  readonly signal: AbortSignal;
}

export interface DeclarativeEventPublishRequest {
  readonly stepId: string;
  readonly topic: string;
  readonly payload: JsonValue;
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
}

export interface DeclarativeDelegationRequest {
  readonly stepId: string;
  readonly action: string;
  readonly resource: string;
  readonly constraints?: JsonValue;
  readonly signal: AbortSignal;
}

/**
 * Host 只暴露能力代理入口；实际实现应由现有 PermissionBroker/Session/NetworkProxy 适配。
 * capability.invoke / resource.read / network.request / event.publish / delegation。
 */
export interface DeclarativeHost {
  invokeCapability(request: DeclarativeCapabilityRequest): Promise<JsonValue>;
  readResource(request: DeclarativeResourceRequest): Promise<JsonValue>;
  requestNetwork(request: DeclarativeNetworkRequest): Promise<JsonValue>;
  publishEvent(request: DeclarativeEventPublishRequest): Promise<void>;
  /** Provider/委托能力，按需实现。 */
  delegate?(request: DeclarativeDelegationRequest): Promise<JsonValue>;
  /** 模板渲染；缺省时执行器返回确定性结构，避免隐式全局状态。 */
  renderPrompt?(request: {
    readonly stepId: string;
    readonly template: string;
    readonly vars: JsonValue;
    readonly signal: AbortSignal;
  }): Promise<JsonValue>;
}

export interface DeclarativeAuthorizationRequest {
  readonly action: string;
  readonly resource: string;
}

/** 权限/撤销代理视图；任何授权失败都必须抛错（失败即关闭）。 */
export interface DeclarativeGuard {
  getRevocationEpoch(): number;
  authorize(request: DeclarativeAuthorizationRequest): void | Promise<void>;
}

export type DeclarativeLogLevel = "debug" | "info" | "warn" | "error";

export interface DeclarativeLogEntry {
  readonly level: DeclarativeLogLevel;
  readonly event: string;
  /** 只允许放非敏感元数据：不得包含输入/输出 payload。 */
  readonly details: Readonly<Record<string, unknown>>;
}

export interface DeclarativeLogger {
  log(entry: DeclarativeLogEntry): void;
}

export interface DeclarativeExecutorDependencies {
  readonly host: DeclarativeHost;
  readonly guard: DeclarativeGuard;
  readonly ledger: DeclarativeIdempotencyLedger;
  readonly clock?: () => number;
  readonly logger?: DeclarativeLogger;
}

export interface DeclarativeExecuteOptions {
  readonly signal?: AbortSignal;
}

interface ExecutionSession {
  readonly plan: DeclarativePlan;
  readonly invocation: DeclarativeInvocation;
  readonly signal: AbortSignal;
  readonly tracker: DeclarativeBudgetTracker;
  readonly clock: () => number;
  readonly deadlineAt: number;
  readonly occurrence: string[];
  readonly inputs: JsonValue[];
}

const PASSTHROUGH_ERROR_CODES: ReadonlySet<string> = new Set([
  CODES.PERMISSION_DENIED,
  CODES.BUDGET_EXCEEDED,
  CODES.EXECUTION_TIMEOUT,
  CODES.CANCELLED,
  CODES.OUTPUT_INVALID,
  CODES.OPERATION_OUTCOME_UNKNOWN,
  CODES.IDEMPOTENCY_KEY_REQUIRED,
  CODES.IDEMPOTENCY_KEY_REUSED
]);

const SAFE_HTTP_METHODS: ReadonlySet<DeclarativeHttpMethod> = new Set(["GET", "HEAD"]);

/* -------------------------------------------------------------------------- */
/* JSON Schema 运行时校验（输出/输入）                                       */
/* -------------------------------------------------------------------------- */

let runtimeAjv: Ajv2020 | undefined;
const schemaCache = new WeakMap<object, ValidateFunction>();

interface SchemaValidation {
  valid: boolean;
  errors: Array<{ path: string; keyword: string; message: string }>;
}

function validateValueAgainstSchema(
  schema: DeclarativeJsonSchema,
  value: JsonValue
): SchemaValidation {
  if (schema === true) return { valid: true, errors: [] };
  if (schema === false) {
    return { valid: false, errors: [{ path: "/", keyword: "false", message: "schema is false" }] };
  }
  if (typeof schema !== "object" || schema === null) {
    return {
      valid: false,
      errors: [{ path: "/", keyword: "invalid_schema", message: "schema must be object or boolean" }]
    };
  }
  let validate = schemaCache.get(schema);
  if (!validate) {
    try {
      runtimeAjv ??= new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
      validate = runtimeAjv.compile(schema);
    } catch (error) {
      return {
        valid: false,
        errors: [
          {
            path: "/",
            keyword: "compile",
            message: error instanceof Error ? error.message : "invalid schema"
          }
        ]
      };
    }
    schemaCache.set(schema, validate);
  }
  const valid = validate(value) as boolean;
  const errors = valid
    ? []
    : (validate.errors ?? []).map((item) => ({
        path: item.instancePath || "/",
        keyword: item.keyword,
        message: item.message ?? "invalid"
      }));
  return { valid, errors };
}

function errorCode(error: unknown): string {
  if (error instanceof CoreError) return error.code;
  if (error instanceof Error) return error.name;
  return "UNKNOWN";
}

/* -------------------------------------------------------------------------- */
/* 执行器                                                                     */
/* -------------------------------------------------------------------------- */

export class DeclarativeExecutor {
  private readonly host: DeclarativeHost;
  private readonly guard: DeclarativeGuard;
  private readonly ledger: DeclarativeIdempotencyLedger;
  private readonly clock: () => number;
  private readonly logger?: DeclarativeLogger;

  constructor(dependencies: DeclarativeExecutorDependencies) {
    this.host = dependencies.host;
    this.guard = dependencies.guard;
    this.ledger = dependencies.ledger;
    this.clock = dependencies.clock ?? (() => Date.now());
    this.logger = dependencies.logger;
  }

  async execute(
    plan: DeclarativePlan,
    invocation: DeclarativeInvocation,
    options: DeclarativeExecuteOptions = {}
  ): Promise<JsonValue> {
    const controller = new AbortController();
    const external = options.signal;
    const abortFromExternal = (): void => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener("abort", abortFromExternal, { once: true });
    }

    const budget = invocation.budget;
    const now = this.clock();
    const remaining = Math.max(0, invocation.deadlineAt - now);
    const session: ExecutionSession = {
      plan,
      invocation,
      signal: controller.signal,
      tracker: new DeclarativeBudgetTracker(budget, `#/tools/${invocation.toolId}`),
      clock: this.clock,
      deadlineAt: invocation.deadlineAt,
      occurrence: [],
      inputs: [invocation.input]
    };

    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          declarativeError(
            CODES.EXECUTION_TIMEOUT,
            `Execution timed out after ${budget.timeoutMs}ms`,
            "#",
            { timeoutMs: budget.timeoutMs }
          )
        );
      }, remaining);
      timer.unref?.();
    });

    const execution = this.runExecution(session);
    try {
      return await Promise.race([execution, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      external?.removeEventListener("abort", abortFromExternal);
    }
  }

  private async runExecution(session: ExecutionSession): Promise<JsonValue> {
    const { invocation, plan } = session;
    const toolPlan = plan.tools[invocation.toolId] ?? plan.resourcePlans?.[invocation.toolId];
    if (!toolPlan) {
      throw declarativeError(
        CODES.UNKNOWN_TOOL,
        `Unknown declarative tool ${invocation.toolId}`,
        "#",
        { toolId: invocation.toolId }
      );
    }
    // 执行前重查撤销纪元。
    await this.assertEpoch(session, `#/tools/${invocation.toolId}`);
    return this.executeTool(session, invocation.toolId, toolPlan, invocation.input, 0);
  }

  private async executeTool(
    session: ExecutionSession,
    toolId: string,
    toolPlan: DeclarativeToolPlan,
    input: JsonValue,
    depth: number
  ): Promise<JsonValue> {
    const inputPath = `#/tools/${toolId}/input`;
    const inputValidation = validateValueAgainstSchema(toolPlan.inputSchema, input);
    if (!inputValidation.valid) {
      throw declarativeError(
        CODES.INVALID_INVOCATION,
        `Input does not match inputSchema for tool ${toolId}`,
        inputPath,
        { errors: inputValidation.errors }
      );
    }

    const steps: Record<string, JsonValue> = {};
    await this.executeSteps(session, toolId, toolPlan, toolPlan.steps, steps, {}, depth);

    const output = this.evaluate(session, toolPlan.output, steps, {});
    const outputPath = `#/tools/${toolId}/output`;
    session.tracker.assertOutputBytes(output, outputPath);
    const outputValidation = validateValueAgainstSchema(toolPlan.outputSchema, output);
    if (!outputValidation.valid) {
      throw declarativeError(
        CODES.OUTPUT_INVALID,
        `Output does not match outputSchema for tool ${toolId}`,
        outputPath,
        { errors: outputValidation.errors }
      );
    }
    return output;
  }

  private async executeSteps(
    session: ExecutionSession,
    toolId: string,
    toolPlan: DeclarativeToolPlan,
    list: readonly DeclarativeStep[],
    steps: Record<string, JsonValue>,
    variables: Record<string, JsonValue>,
    depth: number
  ): Promise<JsonValue> {
    let last: JsonValue = null;
    for (const step of list) {
      this.assertNotCancelled(session, step.id);
      this.assertNotTimedOut(session, step.id);
      session.tracker.chargeStep(step.id);

      this.log({
        level: "debug",
        event: "declarative.step.start",
        details: { toolId, stepId: step.id, kind: step.kind }
      });

      let value: JsonValue;
      try {
        value = await this.executeStep(session, toolId, toolPlan, step, steps, variables, depth);
      } catch (error) {
        const normalized = this.normalizeStepError(toolId, step, error);
        this.log({
          level: "error",
          event: "declarative.step.error",
          details: { toolId, stepId: step.id, kind: step.kind, code: normalized.code }
        });
        throw normalized;
      }

      steps[step.id] = value;
      last = value;
      this.log({
        level: "debug",
        event: "declarative.step.end",
        details: { toolId, stepId: step.id, kind: step.kind }
      });
    }
    return last;
  }

  private async executeStep(
    session: ExecutionSession,
    toolId: string,
    toolPlan: DeclarativeToolPlan,
    step: DeclarativeStep,
    steps: Record<string, JsonValue>,
    variables: Record<string, JsonValue>,
    depth: number
  ): Promise<JsonValue> {
    const path = `#/tools/${toolId}/steps/${step.id}`;
    switch (step.kind) {
      case "const":
        return this.cloneJson(step.value, path);
      case "transform":
        return this.evaluate(session, step.expression, steps, variables);
      case "if": {
        session.tracker.assertDepth(depth + 1, step.id);
        const condition = this.evaluate(session, step.when, steps, variables);
        if (typeof condition !== "boolean") {
          throw declarativeError(
            CODES.INVALID_OPERAND,
            `if.when must evaluate to boolean in step ${step.id}`,
            path,
            { actualType: condition === null ? "null" : typeof condition }
          );
        }
        const branch = condition ? step.then : step.else;
        if (!branch || branch.length === 0) return null;
        return this.executeSteps(session, toolId, toolPlan, branch, steps, variables, depth + 1);
      }
      case "map": {
        session.tracker.assertDepth(depth + 1, step.id);
        const over = this.evaluate(session, step.over, steps, variables);
        if (!Array.isArray(over)) {
          throw declarativeError(
            CODES.INVALID_OPERAND,
            `map.over must evaluate to an array in step ${step.id}`,
            path,
            { actualType: over === null ? "null" : typeof over }
          );
        }
        session.tracker.assertMapItems(over.length, step.id);
        const collected: JsonValue[] = [];
        for (let index = 0; index < over.length; index += 1) {
          this.assertNotCancelled(session, step.id);
          this.assertNotTimedOut(session, step.id);
          const scoped: Record<string, JsonValue> = { ...variables, [step.as]: over[index] ?? null };
          session.occurrence.push(`map:${step.id}:${index}`);
          let itemValue: JsonValue;
          try {
            itemValue = await this.executeSteps(
              session,
              toolId,
              toolPlan,
              step.steps,
              steps,
              scoped,
              depth + 1
            );
          } finally {
            session.occurrence.pop();
          }
          collected.push(itemValue);
        }
        return collected;
      }
      case "tool.invoke":
        return this.executeToolInvoke(session, toolId, toolPlan, step, steps, variables, depth, path);
      case "resource.read":
        return this.executeResourceRead(session, toolPlan, step, steps, variables, path);
      case "http.request":
        return this.executeHttpRequest(session, toolPlan, step, steps, variables, path);
      case "prompt.render": {
        const vars: Record<string, JsonValue> = {};
        for (const [name, expression] of Object.entries(step.vars)) {
          vars[name] = this.evaluate(session, expression, steps, variables);
        }
        if (this.host.renderPrompt) {
          return this.host.renderPrompt({
            stepId: step.id,
            template: step.template,
            vars,
            signal: session.signal
          });
        }
        return { template: step.template, vars };
      }
      default:
        throw declarativeError(
          CODES.INVALID_PLUGIN,
          "Unknown step kind",
          path,
          { kind: (step as { kind?: unknown }).kind }
        );
    }
  }

  private async executeToolInvoke(
    session: ExecutionSession,
    toolId: string,
    toolPlan: DeclarativeToolPlan,
    step: Extract<DeclarativeStep, { kind: "tool.invoke" }>,
    steps: Record<string, JsonValue>,
    variables: Record<string, JsonValue>,
    depth: number,
    path: string
  ): Promise<JsonValue> {
    const stepInput = this.evaluate(session, step.input, steps, variables);
    const dependency = toolPlan.dependencies.find(
      (item) => item.kind === "tool" && item.id === step.toolId
    );
    const authorization: DeclarativeAuthorizationRequest = {
      action: dependency?.permission ?? "declarative.invoke",
      resource: `capability/${step.toolId}`
    };

    if (Object.prototype.hasOwnProperty.call(session.plan.tools, step.toolId)) {
      const nested = session.plan.tools[step.toolId];
      if (!nested) {
        throw declarativeError(CODES.UNKNOWN_TOOL, `Unknown local tool ${step.toolId}`, path);
      }
      session.tracker.assertDepth(depth + 1, step.id);
      await this.authorize(session, authorization, path);
      session.occurrence.push(`${step.toolId}@${step.id}`);
      session.inputs.push(stepInput);
      try {
        return await this.executeTool(session, step.toolId, nested, stepInput, depth + 1);
      } finally {
        session.inputs.pop();
        session.occurrence.pop();
      }
    }

    const sideEffect = dependency?.sideEffect ?? "none";
    const isSideEffect = sideEffect === "write" || sideEffect === "external";
    if (!isSideEffect) {
      await this.authorize(session, authorization, path);
      return this.host.invokeCapability({
        stepId: step.id,
        toolId: step.toolId,
        input: stepInput,
        idempotencyKey: this.sideEffectKey(session, "tool", step.toolId, step.id),
        signal: session.signal
      });
    }

    const key = this.sideEffectKey(session, "tool", step.toolId, step.id);
    const idempotent = dependency?.idempotent ?? false;
    if (!idempotent && key.length === 0) {
      throw declarativeError(
        CODES.IDEMPOTENCY_KEY_REQUIRED,
        `Non-idempotent tool ${step.toolId} requires an idempotency key`,
        path,
        { stepId: step.id, toolId: step.toolId }
      );
    }
    await this.authorize(session, authorization, path);
    return this.runSideEffect(
      session,
      key,
      { kind: "tool", toolId: step.toolId, input: stepInput },
      step.id,
      path,
      () =>
        this.host.invokeCapability({
          stepId: step.id,
          toolId: step.toolId,
          input: stepInput,
          idempotencyKey: key,
          signal: session.signal
        })
    );
  }

  private async executeResourceRead(
    session: ExecutionSession,
    toolPlan: DeclarativeToolPlan,
    step: Extract<DeclarativeStep, { kind: "resource.read" }>,
    steps: Record<string, JsonValue>,
    variables: Record<string, JsonValue>,
    path: string
  ): Promise<JsonValue> {
    const resource = this.evaluate(session, step.resource, steps, variables);
    const dependency = toolPlan.dependencies.find(
      (item) => item.kind === "resource" && item.id === step.resourceId
    );
    await this.authorize(
      session,
      {
        action: dependency?.permission ?? "resource.read",
        resource: `capability/${step.resourceId}`
      },
      path
    );
    return this.host.readResource({
      stepId: step.id,
      resourceId: step.resourceId,
      resource,
      signal: session.signal
    });
  }

  private async executeHttpRequest(
    session: ExecutionSession,
    toolPlan: DeclarativeToolPlan,
    step: Extract<DeclarativeStep, { kind: "http.request" }>,
    steps: Record<string, JsonValue>,
    variables: Record<string, JsonValue>,
    path: string
  ): Promise<JsonValue> {
    const pathAndQuery = this.evaluate(session, step.pathAndQuery, steps, variables);
    let host: string;
    try {
      host = new URL(step.origin).host;
    } catch {
      throw declarativeError(CODES.INVALID_ORIGIN, "Invalid HTTP origin", path, {
        origin: step.origin
      });
    }
    const authorization: DeclarativeAuthorizationRequest = {
      action: "network.request",
      resource: `network/${host}`
    };

    if (SAFE_HTTP_METHODS.has(step.method)) {
      await this.authorize(session, authorization, path);
      return this.host.requestNetwork({
        stepId: step.id,
        method: step.method,
        origin: step.origin,
        pathAndQuery,
        signal: session.signal
      });
    }

    const dependency = toolPlan.dependencies.find(
      (item) => item.kind === "http" && item.method === step.method && item.origin === step.origin
    );
    const idempotent = dependency?.idempotent ?? false;
    const key = this.sideEffectKey(session, "http", `${step.method} ${step.origin}`, step.id);
    if (!idempotent && key.length === 0) {
      throw declarativeError(
        CODES.IDEMPOTENCY_KEY_REQUIRED,
        `Non-idempotent network request requires an idempotency key`,
        path,
        { stepId: step.id, method: step.method }
      );
    }
    await this.authorize(session, authorization, path);
    return this.runSideEffect(
      session,
      key,
      { kind: "http", method: step.method, origin: step.origin, pathAndQuery },
      step.id,
      path,
      () =>
        this.host.requestNetwork({
          stepId: step.id,
          method: step.method,
          origin: step.origin,
          pathAndQuery,
          idempotencyKey: key,
          signal: session.signal
        })
    );
  }

  private async runSideEffect(
    session: ExecutionSession,
    key: string,
    descriptor: JsonValue,
    stepId: string,
    path: string,
    operation: () => Promise<JsonValue>
  ): Promise<JsonValue> {
    const digest = computeActionRequestDigest(descriptor);
    try {
      return await this.ledger.run(key, digest, operation);
    } catch (error) {
      if (error instanceof CoreError && error.code === CODES.OPERATION_OUTCOME_UNKNOWN) {
        throw declarativeError(
          CODES.OPERATION_OUTCOME_UNKNOWN,
          `Step ${stepId} outcome is unknown`,
          path,
          { stepId, retryable: false }
        );
      }
      throw error;
    }
  }

  private sideEffectKey(
    session: ExecutionSession,
    kind: string,
    id: string,
    stepId: string
  ): string {
    const occurrence = [...session.occurrence, stepId].join("/");
    const explicit = session.invocation.explicitIdempotencyKey;
    if (explicit) return `${explicit}:${kind}:${id}:${occurrence}`;
    return deriveIdempotencyKey(
      session.invocation.planDigest,
      session.invocation.invocationId,
      session.invocation.toolId,
      `${kind}:${id}:${occurrence}`
    );
  }

  private evaluate(
    session: ExecutionSession,
    expression: DeclarativeExpression,
    steps: Record<string, JsonValue>,
    variables: Record<string, JsonValue>
  ): JsonValue {
    return evaluateExpression(
      expression,
      {
        input: session.inputs.at(-1) ?? null,
        steps,
        context: session.invocation.context,
        event: session.invocation.event,
        variables
      },
      { maxDepth: session.invocation.budget.maxExpressionDepth }
    );
  }

  private cloneJson(value: JsonValue, path: string): JsonValue {
    return assertPlainJsonValue(value, path);
  }

  private async assertEpoch(session: ExecutionSession, path: string): Promise<void> {
    let current: number;
    try {
      current = this.guard.getRevocationEpoch();
    } catch (error) {
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        "Revocation epoch is unavailable",
        path,
        { causeCode: errorCode(error) }
      );
    }
    if (current !== session.invocation.revocationEpoch) {
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        "Invocation authorization was revoked",
        path,
        {
          reason: "REVOCATION_EPOCH_CHANGED",
          expected: session.invocation.revocationEpoch,
          actual: current
        }
      );
    }
  }

  private async authorize(
    session: ExecutionSession,
    request: DeclarativeAuthorizationRequest,
    path: string
  ): Promise<void> {
    // 副作用前再次检查撤销纪元，然后经权限代理授权。
    await this.assertEpoch(session, path);
    try {
      await this.guard.authorize(request);
    } catch (error) {
      if (error instanceof CoreError && error.code === CODES.PERMISSION_DENIED) throw error;
      throw declarativeError(
        CODES.PERMISSION_DENIED,
        `Permission denied for ${request.action} on ${request.resource}`,
        path,
        { action: request.action, resource: request.resource, causeCode: errorCode(error) }
      );
    }
  }

  private assertNotCancelled(session: ExecutionSession, stepId: string): void {
    if (session.signal.aborted) {
      throw declarativeError(CODES.CANCELLED, "Execution was cancelled", "#", {
        stepId,
        reason: "ABORTED"
      });
    }
  }

  private assertNotTimedOut(session: ExecutionSession, stepId: string): void {
    if (session.clock() >= session.deadlineAt) {
      throw declarativeError(
        CODES.EXECUTION_TIMEOUT,
        "Execution deadline exceeded",
        "#",
        { stepId, timeoutMs: session.invocation.budget.timeoutMs }
      );
    }
  }

  private normalizeStepError(
    toolId: string,
    step: DeclarativeStep,
    error: unknown
  ): CoreError {
    if (error instanceof CoreError && PASSTHROUGH_ERROR_CODES.has(error.code)) {
      return error;
    }
    return declarativeError(
      CODES.STEP_FAILED,
      `Step ${step.id} failed`,
      `#/tools/${toolId}/steps`,
      {
        stepId: step.id,
        kind: step.kind,
        causeCode: errorCode(error)
      }
    );
  }

  private log(entry: DeclarativeLogEntry): void {
    this.logger?.log(entry);
  }
}
