/**
 * 文件名: declarative-side-effects.test.ts
 * 描述: M2-D03 副作用边界测试：幂等键、重复执行去重、摘要冲突、unknown 与敏感日志。
 */

import assert from "node:assert/strict";
import test from "node:test";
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
  type DeclarativeLogEntry,
  type DeclarativeLogger,
  type DeclarativeNetworkRequest,
  type DeclarativeResourceRequest
} from "../packages/declarative/src/executor.js";
import {
  createInvocation,
  DeclarativeIdempotencyLedger,
  type DeclarativeInvocation
} from "../packages/declarative/src/invocation.js";
import type { DeclarativePlan } from "../packages/declarative/src/plan.js";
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
import { expectCode } from "./helpers.js";

const PKG_ID = "org.test.plugins.side";
const RUN_TOOL = `${PKG_ID}.run`;
const READ_TOOL = "org.other.tools.read";
const WRITE_TOOL = "org.other.tools.write";

const readCatalogTool: CapabilityCatalogTool = {
  id: READ_TOOL,
  capabilityApi: "1.0",
  permission: "notes.read",
  sideEffect: "read",
  idempotent: true,
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};

const writeCatalogTool: CapabilityCatalogTool = {
  id: WRITE_TOOL,
  capabilityApi: "1.0",
  permission: "notes.write",
  sideEffect: "write",
  idempotent: false,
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
  readonly outputSchema?: DeclarativeJsonSchema;
  readonly idempotency?: "required" | "forbidden";
  readonly runToolSideEffect?: ToolDefinition["sideEffect"];
  readonly runToolIdempotent?: boolean;
  readonly permissions?: Manifest["permissions"];
  readonly catalogTools?: CapabilityCatalogTool[];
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
        inputSchema: true,
        outputSchema: config.outputSchema ?? true,
        steps: config.steps,
        output: config.output,
        ...(config.idempotency ? { idempotency: config.idempotency } : {})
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
  readonly authorized: DeclarativeAuthorizationRequest[] = [];

  getRevocationEpoch(): number {
    return this.epoch;
  }

  authorize(request: DeclarativeAuthorizationRequest): void {
    this.authorized.push(request);
  }
}

class FakeHost implements DeclarativeHost {
  readonly capabilityCalls: DeclarativeCapabilityRequest[] = [];
  readonly networkCalls: DeclarativeNetworkRequest[] = [];
  capabilityHandler: (request: DeclarativeCapabilityRequest) => Promise<JsonValue> = async () => ({
    ok: true
  });
  networkHandler: (request: DeclarativeNetworkRequest) => Promise<JsonValue> = async () => ({
    status: 200
  });

  async invokeCapability(request: DeclarativeCapabilityRequest): Promise<JsonValue> {
    this.capabilityCalls.push(request);
    return this.capabilityHandler(request);
  }

  async readResource(_request: DeclarativeResourceRequest): Promise<JsonValue> {
    return null;
  }

  async requestNetwork(request: DeclarativeNetworkRequest): Promise<JsonValue> {
    this.networkCalls.push(request);
    return this.networkHandler(request);
  }

  async publishEvent(): Promise<void> {
    /* unused in D03 */
  }
}

function makeExecutor(host: DeclarativeHost, guard: DeclarativeGuard, ledger: DeclarativeIdempotencyLedger): DeclarativeExecutor {
  return new DeclarativeExecutor({ host, guard, ledger });
}

function writePlan(): DeclarativePlan {
  return compilePlan({
    steps: [{ id: "write", kind: "tool.invoke", toolId: WRITE_TOOL, input: { var: "$input" } }],
    output: { var: "$steps.write" },
    permissions: [permission("notes.write", "capability/**")],
    catalogTools: [writeCatalogTool],
    runToolSideEffect: "external",
    runToolIdempotent: true,
    idempotency: "required"
  });
}

test("非幂等 Tool 自动生成幂等键，同 invocation 重复执行不产生新动作", async () => {
  const plan = writePlan();
  const host = new FakeHost();
  let calls = 0;
  host.capabilityHandler = async () => {
    calls += 1;
    return { ok: true, call: calls };
  };
  const ledger = new DeclarativeIdempotencyLedger();
  const executor = makeExecutor(host, new FakeGuard(), ledger);
  const invocation = makeInvocation(plan, { value: "A" });

  const first = await executor.execute(plan, invocation);
  const second = await executor.execute(plan, invocation);

  assert.equal(calls, 1);
  assert.equal(host.capabilityCalls.length, 1);
  assert.deepEqual(first, second);
  const request = host.capabilityCalls[0];
  assert.ok(request);
  assert.equal(typeof request.idempotencyKey, "string");
  assert.ok(request.idempotencyKey.length > 0);
});

test("同幂等键不同请求摘要被拒绝", async () => {
  const plan = writePlan();
  const host = new FakeHost();
  const ledger = new DeclarativeIdempotencyLedger();
  const executor = makeExecutor(host, new FakeGuard(), ledger);
  const first = makeInvocation(plan, { value: "A" }, { invocationId: "fixed-inv" });
  const second = makeInvocation(plan, { value: "B" }, { invocationId: "fixed-inv" });

  await executor.execute(plan, first);
  await assert.rejects(
    executor.execute(plan, second),
    (error) => expectCode(error, "DECLARATIVE_IDEMPOTENCY_KEY_REUSED")
  );
  assert.equal(host.capabilityCalls.length, 1);
});

test("已分派失联返回 OPERATION_OUTCOME_UNKNOWN 且不自动重试", async () => {
  const plan = writePlan();
  const host = new FakeHost();
  let calls = 0;
  host.capabilityHandler = async () => {
    calls += 1;
    throw new CoreError("OPERATION_OUTCOME_UNKNOWN", "connection lost after dispatch", {
      outcome: "unknown"
    });
  };
  const ledger = new DeclarativeIdempotencyLedger();
  const executor = makeExecutor(host, new FakeGuard(), ledger);
  const invocation = makeInvocation(plan, { value: "A" });

  await assert.rejects(
    executor.execute(plan, invocation),
    (error) => expectCode(error, "OPERATION_OUTCOME_UNKNOWN")
  );
  await assert.rejects(
    executor.execute(plan, invocation),
    (error) => expectCode(error, "OPERATION_OUTCOME_UNKNOWN")
  );
  assert.equal(calls, 1);
  assert.equal(ledger.status(host.capabilityCalls[0]?.idempotencyKey ?? ""), "unknown");
});

test("HTTP 写步骤使用幂等键且重复执行只发送一次", async () => {
  const plan = compilePlan({
    steps: [
      {
        id: "req",
        kind: "http.request",
        origin: "https://api.example.com",
        pathAndQuery: "/v1/items",
        method: "POST"
      }
    ],
    output: { var: "$steps.req" },
    permissions: [permission("network.request", "network/**")],
    runToolSideEffect: "external",
    runToolIdempotent: true,
    idempotency: "required"
  });
  const host = new FakeHost();
  host.networkHandler = async () => ({ status: 201 });
  const ledger = new DeclarativeIdempotencyLedger();
  const executor = makeExecutor(host, new FakeGuard(), ledger);
  const invocation = makeInvocation(plan, null);

  const first = await executor.execute(plan, invocation);
  const second = await executor.execute(plan, invocation);

  assert.deepEqual(first, { status: 201 });
  assert.deepEqual(first, second);
  assert.equal(host.networkCalls.length, 1);
  assert.ok((host.networkCalls[0]?.idempotencyKey ?? "").length > 0);
});

test("权限在副作用前被撤销时停止且不调用写 Host", async () => {
  class RevokingGuard extends FakeGuard {
    override authorize(request: DeclarativeAuthorizationRequest): void {
      super.authorize(request);
      if (request.action === "notes.read") this.epoch = 2;
    }
  }
  const plan = compilePlan({
    steps: [
      { id: "load", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } },
      { id: "write", kind: "tool.invoke", toolId: WRITE_TOOL, input: { var: "$input" } }
    ],
    output: { var: "$steps.write" },
    permissions: [
      permission("notes.read", "capability/**"),
      permission("notes.write", "capability/**")
    ],
    catalogTools: [readCatalogTool, writeCatalogTool],
    runToolSideEffect: "external",
    runToolIdempotent: true,
    idempotency: "required"
  });
  const host = new FakeHost();
  const guard = new RevokingGuard();
  const executor = makeExecutor(host, guard, new DeclarativeIdempotencyLedger());

  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, { value: "A" })),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_DENIED")
  );
  assert.equal(host.capabilityCalls.length, 1);
  assert.equal(host.capabilityCalls[0]?.toolId, READ_TOOL);
});

test("执行日志不包含敏感输入 payload", async () => {
  const plan = writePlan();
  const host = new FakeHost();
  host.capabilityHandler = async () => ({ ok: true });
  const entries: DeclarativeLogEntry[] = [];
  const logger: DeclarativeLogger = {
    log(entry) {
      entries.push(entry);
    }
  };
  const executor = new DeclarativeExecutor({
    host,
    guard: new FakeGuard(),
    ledger: new DeclarativeIdempotencyLedger(),
    logger
  });
  const secret = "s3cr3t-token-value";
  await executor.execute(plan, makeInvocation(plan, { secret }));

  assert.ok(entries.length > 0);
  const serialized = JSON.stringify(entries);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes("\"secret\""), false);
  assert.ok(entries.some((entry) => entry.event === "declarative.step.start"));
});

test("同一局部 Tool 的多次写调用使用不同 occurrence，重放分别命中各自结果", async () => {
  const localTool = `${PKG_ID}.write-local`;
  const definition = (id: string): ToolDefinition => ({
    id,
    capabilityApi: "1.0",
    permission: "declarative.run",
    interaction: "interactive",
    sideEffect: "external",
    idempotent: true
  });
  const manifest: Manifest = {
    schemaVersion: 1,
    id: PKG_ID,
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [
      permission("declarative.run", "capability/**"),
      permission("notes.write", "capability/**")
    ],
    provides: {
      tools: [definition(RUN_TOOL), definition(localTool)],
      resources: [],
      events: []
    }
  };
  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: true,
        outputSchema: true,
        steps: [
          { id: "first", kind: "tool.invoke", toolId: localTool, input: "A" },
          { id: "second", kind: "tool.invoke", toolId: localTool, input: "B" }
        ],
        output: { var: "$steps.second" },
        idempotency: "required"
      },
      [localTool]: {
        inputSchema: true,
        outputSchema: true,
        steps: [
          { id: "write", kind: "tool.invoke", toolId: WRITE_TOOL, input: { var: "$input" } }
        ],
        output: { var: "$steps.write" },
        idempotency: "required"
      }
    },
    resources: {},
    triggers: []
  };
  const plan = compileDeclarativePlugin(plugin, {
    manifest,
    catalog: catalog([writeCatalogTool])
  });
  const host = new FakeHost();
  host.capabilityHandler = async (request) => ({ value: request.input });
  const executor = makeExecutor(host, new FakeGuard(), new DeclarativeIdempotencyLedger());
  const invocation = makeInvocation(plan, null);

  const first = await executor.execute(plan, invocation);
  const second = await executor.execute(plan, invocation);

  assert.equal(host.capabilityCalls.length, 2);
  assert.deepEqual(host.capabilityCalls.map((call) => call.input), ["A", "B"]);
  assert.notEqual(
    host.capabilityCalls[0]?.idempotencyKey,
    host.capabilityCalls[1]?.idempotencyKey
  );
  assert.deepEqual(first, { value: "B" });
  assert.deepEqual(second, first);
});
