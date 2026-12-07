/**
 * 文件名: declarative-executor.test.ts
 * 描述: M2-D03 计划执行器正/负向测试：步骤、作用域、预算、取消、授权与撤销、错误路径。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog,
  type CapabilityCatalogTool
} from "../packages/declarative/src/compiler.js";
import {
  DeclarativeExecutor,
  type DeclarativeAuthorizationRequest,
  type DeclarativeCapabilityRequest,
  type DeclarativeGuard,
  type DeclarativeHost,
  type DeclarativeNetworkRequest,
  type DeclarativeResourceRequest
} from "../packages/declarative/src/executor.js";
import {
  createInvocation,
  DeclarativeIdempotencyLedger,
  type DeclarativeInvocation
} from "../packages/declarative/src/invocation.js";
import type { DeclarativePlan } from "../packages/declarative/src/plan.js";
import {
  DeclarativeRuntime,
  type DeclarativeJobContext,
  type DeclarativeScheduler,
  type DeclarativeTaskHandle
} from "../packages/declarative/src/runtime.js";
import { DECLARATIVE_ENTRY_FORMAT, DECLARATIVE_RUNTIME_ID } from "../packages/spec/src/validate.js";
import type {
  DeclarativeExpression,
  DeclarativeJsonSchema,
  DeclarativePlugin,
  DeclarativeStep,
  JsonValue,
  Manifest,
  ToolDefinition
} from "../packages/spec/src/types.js";
import { expectCode, root } from "./helpers.js";

const PKG_ID = "org.test.plugins.exec";
const RUN_TOOL = `${PKG_ID}.run`;
const READ_TOOL = "org.other.tools.read";

const readCatalogTool: CapabilityCatalogTool = {
  id: READ_TOOL,
  capabilityApi: "1.0",
  permission: "notes.read",
  sideEffect: "read",
  idempotent: true,
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};

function catalog(tools: CapabilityCatalogTool[] = []): CapabilityCatalog {
  const map = new Map(tools.map((tool) => [tool.id, tool]));
  return {
    getTool: (id) => map.get(id),
    getResource: () => undefined,
    getEvent: () => undefined
  };
}

interface PlanConfig {
  readonly steps: DeclarativeStep[];
  readonly output: DeclarativeExpression;
  readonly inputSchema?: DeclarativeJsonSchema;
  readonly outputSchema?: DeclarativeJsonSchema;
  readonly idempotency?: "required" | "forbidden";
  readonly runToolSideEffect?: ToolDefinition["sideEffect"];
  readonly runToolIdempotent?: boolean;
  readonly permissions?: Manifest["permissions"];
  readonly catalogTools?: CapabilityCatalogTool[];
  readonly timeoutMs?: number;
}

function permission(action: string, resource: string): NonNullable<Manifest["permissions"]>[number] {
  return { action, resource, reason: "test" };
}

function compilePlan(config: PlanConfig): DeclarativePlan {
  const toolDefinition: ToolDefinition = {
    id: RUN_TOOL,
    capabilityApi: "1.0",
    permission: "declarative.run",
    interaction: "interactive",
    sideEffect: config.runToolSideEffect ?? "none",
    idempotent: config.runToolIdempotent ?? true
  };
  const manifest: Manifest = {
    schemaVersion: 1,
    id: PKG_ID,
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: config.permissions ?? [],
    provides: { tools: [toolDefinition], resources: [], events: [] }
  };
  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: config.inputSchema ?? true,
        outputSchema: config.outputSchema ?? true,
        steps: config.steps,
        output: config.output,
        ...(config.idempotency ? { idempotency: config.idempotency } : {}),
        ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {})
      }
    },
    resources: {},
    triggers: []
  };
  return compileDeclarativePlugin(plugin, {
    manifest,
    catalog: catalog(config.catalogTools ?? [])
  });
}

const CALLER = { subjectId: "subject-test" };

function makeInvocation(
  plan: DeclarativePlan,
  input: JsonValue,
  overrides: Partial<Parameters<typeof createInvocation>[0]> = {}
): DeclarativeInvocation {
  return createInvocation({
    plan,
    toolId: RUN_TOOL,
    input,
    caller: CALLER,
    revocationEpoch: 1,
    ...overrides
  });
}

class FakeGuard implements DeclarativeGuard {
  epoch = 1;
  deny = false;
  readonly authorized: DeclarativeAuthorizationRequest[] = [];

  getRevocationEpoch(): number {
    return this.epoch;
  }

  authorize(request: DeclarativeAuthorizationRequest): void {
    this.authorized.push(request);
    if (this.deny) {
      throw new CoreError("PERMISSION_DENIED", "denied by guard", {});
    }
  }
}

class FakeHost implements DeclarativeHost {
  readonly capabilityCalls: DeclarativeCapabilityRequest[] = [];
  readonly resourceCalls: DeclarativeResourceRequest[] = [];
  readonly networkCalls: DeclarativeNetworkRequest[] = [];
  capabilityHandler: (request: DeclarativeCapabilityRequest) => Promise<JsonValue> = async () => ({
    ok: true
  });
  resourceHandler: (request: DeclarativeResourceRequest) => Promise<JsonValue> = async () => null;
  networkHandler: (request: DeclarativeNetworkRequest) => Promise<JsonValue> = async () => ({
    status: 200
  });

  async invokeCapability(request: DeclarativeCapabilityRequest): Promise<JsonValue> {
    this.capabilityCalls.push(request);
    return this.capabilityHandler(request);
  }

  async readResource(request: DeclarativeResourceRequest): Promise<JsonValue> {
    this.resourceCalls.push(request);
    return this.resourceHandler(request);
  }

  async requestNetwork(request: DeclarativeNetworkRequest): Promise<JsonValue> {
    this.networkCalls.push(request);
    return this.networkHandler(request);
  }

  async publishEvent(): Promise<void> {
    /* unused in D03 */
  }
}

function makeExecutor(
  host: DeclarativeHost,
  guard: DeclarativeGuard,
  ledger: DeclarativeIdempotencyLedger = new DeclarativeIdempotencyLedger()
): DeclarativeExecutor {
  return new DeclarativeExecutor({ host, guard, ledger });
}

test("执行器支持 const/if/map、$steps 与 $input 变量作用域", async () => {
  const plan = compilePlan({
    steps: [
      { id: "seed", kind: "const", value: 5 },
      {
        id: "cond",
        kind: "if",
        when: { op: "gt", args: [{ var: "$steps.seed" }, 3] },
        then: [{ id: "big", kind: "const", value: "big" }],
        else: [{ id: "small", kind: "const", value: "small" }]
      },
      {
        id: "doubled",
        kind: "map",
        over: { var: "$input.items" },
        as: "item",
        steps: [
          {
            id: "double",
            kind: "transform",
            expression: { op: "add", args: [{ var: "$steps.seed" }, 1] }
          }
        ]
      }
    ],
    output: {
      object: { branch: { var: "$steps.cond" }, doubled: { var: "$steps.doubled" } }
    },
    inputSchema: { type: "object" }
  });
  const host = new FakeHost();
  const guard = new FakeGuard();
  const executor = makeExecutor(host, guard);
  const invocation = makeInvocation(plan, { items: [1, 2, 3] });

  const output = await executor.execute(plan, invocation);
  assert.deepEqual(output, { branch: "big", doubled: [6, 6, 6] });
  assert.equal(host.capabilityCalls.length, 0);
});

test("if 的 else 分支在条件为假时执行", async () => {
  const plan = compilePlan({
    steps: [
      { id: "seed", kind: "const", value: 1 },
      {
        id: "cond",
        kind: "if",
        when: { op: "gt", args: [{ var: "$steps.seed" }, 3] },
        then: [{ id: "big", kind: "const", value: "big" }],
        else: [{ id: "small", kind: "const", value: "small" }]
      }
    ],
    output: { var: "$steps.cond" }
  });
  const executor = makeExecutor(new FakeHost(), new FakeGuard());
  const output = await executor.execute(plan, makeInvocation(plan, null));
  assert.equal(output, "small");
});

test("输出不符合 outputSchema 时返回 DECLARATIVE_OUTPUT_INVALID", async () => {
  const plan = compilePlan({
    steps: [{ id: "seed", kind: "const", value: 42 }],
    output: { var: "$steps.seed" },
    outputSchema: { type: "string" }
  });
  const executor = makeExecutor(new FakeHost(), new FakeGuard());
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, null)),
    (error) => expectCode(error, "DECLARATIVE_OUTPUT_INVALID")
  );
});

test("步骤越界返回 DECLARATIVE_BUDGET_EXCEEDED", async () => {
  const plan = compilePlan({
    steps: [
      { id: "a", kind: "const", value: 1 },
      { id: "b", kind: "const", value: 2 },
      { id: "c", kind: "const", value: 3 },
      { id: "d", kind: "const", value: 4 }
    ],
    output: { var: "$steps.d" }
  });
  const executor = makeExecutor(new FakeHost(), new FakeGuard());
  const invocation = makeInvocation(plan, null, { budget: { maxSteps: 2 } });
  await assert.rejects(
    executor.execute(plan, invocation),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
});

test("执行超时返回 DECLARATIVE_EXECUTION_TIMEOUT", async () => {
  const plan = compilePlan({
    steps: [{ id: "call", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }],
    output: { var: "$steps.call" },
    permissions: [permission("notes.read", "capability/**")],
    catalogTools: [readCatalogTool],
    runToolSideEffect: "read"
  });
  const host = new FakeHost();
  host.capabilityHandler = async () => {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
    return { ok: true };
  };
  const executor = makeExecutor(host, new FakeGuard());
  const invocation = makeInvocation(plan, { q: 1 }, { budget: { timeoutMs: 10 } });
  await assert.rejects(
    executor.execute(plan, invocation),
    (error) => expectCode(error, "DECLARATIVE_EXECUTION_TIMEOUT")
  );
});

test("输出超过字节预算返回 DECLARATIVE_BUDGET_EXCEEDED", async () => {
  const plan = compilePlan({
    steps: [{ id: "seed", kind: "const", value: { blob: "x".repeat(200) } }],
    output: { var: "$steps.seed" }
  });
  const executor = makeExecutor(new FakeHost(), new FakeGuard());
  const invocation = makeInvocation(plan, null, { budget: { maxOutputBytes: 16 } });
  await assert.rejects(
    executor.execute(plan, invocation),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
});

test("map 项数超过预算返回 DECLARATIVE_BUDGET_EXCEEDED", async () => {
  const plan = compilePlan({
    steps: [
      {
        id: "loop",
        kind: "map",
        over: { var: "$input.items" },
        as: "item",
        steps: [{ id: "inner", kind: "const", value: 0 }]
      }
    ],
    output: { var: "$steps.loop" },
    inputSchema: { type: "object" }
  });
  const executor = makeExecutor(new FakeHost(), new FakeGuard());
  const items = Array.from({ length: 101 }, (_value, index) => index);
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, { items })),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
});

test("取消后不再开始新步骤", async () => {
  const plan = compilePlan({
    steps: [
      { id: "first", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } },
      { id: "second", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }
    ],
    output: { var: "$steps.second" },
    permissions: [permission("notes.read", "capability/**")],
    catalogTools: [readCatalogTool],
    runToolSideEffect: "read"
  });
  const host = new FakeHost();
  const controller = new AbortController();
  host.capabilityHandler = async () => {
    controller.abort();
    return { ok: true };
  };
  const executor = makeExecutor(host, new FakeGuard());
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, { q: 1 }), { signal: controller.signal }),
    (error) => expectCode(error, "DECLARATIVE_CANCELLED")
  );
  assert.equal(host.capabilityCalls.length, 1);
});

test("未授权调用返回 DECLARATIVE_PERMISSION_DENIED", async () => {
  const plan = compilePlan({
    steps: [{ id: "call", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }],
    output: { var: "$steps.call" },
    permissions: [permission("notes.read", "capability/**")],
    catalogTools: [readCatalogTool],
    runToolSideEffect: "read"
  });
  const host = new FakeHost();
  const guard = new FakeGuard();
  guard.deny = true;
  const executor = makeExecutor(host, guard);
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, { q: 1 })),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_DENIED")
  );
  assert.equal(host.capabilityCalls.length, 0);
});

test("权限撤销后停止执行且不再调用 Host", async () => {
  const plan = compilePlan({
    steps: [
      { id: "first", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } },
      { id: "second", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }
    ],
    output: { var: "$steps.second" },
    permissions: [permission("notes.read", "capability/**")],
    catalogTools: [readCatalogTool],
    runToolSideEffect: "read"
  });
  const host = new FakeHost();
  const guard = new FakeGuard();
  host.capabilityHandler = async () => {
    guard.epoch = 2;
    return { ok: true };
  };
  const executor = makeExecutor(host, guard);
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, { q: 1 })),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_DENIED")
  );
  assert.equal(host.capabilityCalls.length, 1);
});

test("步骤执行错误包装为 DECLARATIVE_STEP_FAILED 并保留 causeCode", async () => {
  const plan = compilePlan({
    steps: [{ id: "boom", kind: "transform", expression: { op: "divide", args: [1, 0] } }],
    output: { var: "$steps.boom" }
  });
  const executor = makeExecutor(new FakeHost(), new FakeGuard());
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, null)),
    (error) => {
      assert.ok(expectCode(error, "DECLARATIVE_STEP_FAILED"));
      assert.equal(
        (error as CoreError).details["causeCode"],
        "DECLARATIVE_DIVIDE_BY_ZERO"
      );
      return true;
    }
  );
});

test("运行时经调度器执行并在出队前重查撤销纪元", async () => {
  const plan = compilePlan({
    steps: [{ id: "call", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }],
    output: { var: "$steps.call" },
    permissions: [permission("notes.read", "capability/**")],
    catalogTools: [readCatalogTool],
    runToolSideEffect: "read"
  });
  const host = new FakeHost();
  const guard = new FakeGuard();
  let trigger: (() => Promise<void>) | undefined;
  const scheduler: DeclarativeScheduler = {
    submit<T>(options: {
      timeoutMs?: number;
      metadata?: Record<string, unknown>;
      run: (context: DeclarativeJobContext) => Promise<T> | T;
    }): DeclarativeTaskHandle<T> {
      let resolveHandle!: (value: T | PromiseLike<T>) => void;
      let rejectHandle!: (reason?: unknown) => void;
      const promise = new Promise<T>((resolveValue, rejectValue) => {
        resolveHandle = resolveValue;
        rejectHandle = rejectValue;
      });
      trigger = () =>
        Promise.resolve()
          .then(() => options.run({ taskId: "task-1", signal: new AbortController().signal }))
          .then(resolveHandle, rejectHandle);
      return { id: "task-1", promise, cancel: () => false };
    }
  };
  const runtime = new DeclarativeRuntime({ plan, host, guard, scheduler });
  const pending = runtime.invoke({ toolId: RUN_TOOL, input: { q: 1 }, caller: CALLER });
  // 调用已创建但尚未出队；此时撤销授权。
  guard.epoch = 2;
  assert.ok(trigger);
  await trigger();
  await assert.rejects(pending, (error) => expectCode(error, "DECLARATIVE_PERMISSION_DENIED"));
  assert.equal(host.capabilityCalls.length, 0);
});

test("运行时无调度器时可直接执行并返回 taskId 缺失", async () => {
  const plan = compilePlan({
    steps: [{ id: "seed", kind: "const", value: "ok" }],
    output: { var: "$steps.seed" }
  });
  const runtime = new DeclarativeRuntime({ plan, host: new FakeHost(), guard: new FakeGuard() });
  const result = await runtime.invoke({ toolId: RUN_TOOL, input: null, caller: CALLER });
  assert.equal(result.output, "ok");
  assert.match(result.invocationId, /^inv-/);
  assert.equal(result.taskId, undefined);
});

test("执行器源码不含 eval/new Function/vm/动态 import", () => {
  const files = ["executor.ts", "runtime.ts", "budget.ts", "invocation.ts"];
  for (const file of files) {
    const text = readFileSync(resolve(root, "packages/declarative/src", file), "utf8");
    assert.equal(/\beval\s*\(/.test(text), false, `${file} contains eval(`);
    assert.equal(/new\s+Function\s*\(/.test(text), false, `${file} contains new Function(`);
    assert.equal(/node:vm|from\s+["']vm["']/.test(text), false, `${file} imports vm`);
    assert.equal(/\bimport\s*\(/.test(text), false, `${file} uses dynamic import()`);
  }
});
