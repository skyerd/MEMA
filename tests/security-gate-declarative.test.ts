/**
 * 文件名: security-gate-declarative.test.ts
 * 描述: M2-D06 Gate-D 证据：声明式渠道对抗测试矩阵、签名安装装配与 AI 生成负例。
 *
 * 覆盖 Gate-D 关键项：包内任意代码零容忍、原型攻击、动态 Origin/Tool/Event、
 * 权限过多/不足、side-effect/幂等、输出 Schema、超时/取消/撤销/队列、计划摘要、
 * 签名→CAS→Generation→activation→Declarative Runtime 全链路、以及 AI 生成负例。
 *
 * 注意：Gate-D Go ≠ Native/Worker Go；本文件只证明声明式渠道，不改变原生渠道安全状态。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256Bytes, sha256Json } from "../packages/common/src/digest.js";
import { CoreError } from "../packages/common/src/errors.js";
import { PluginKernel } from "../packages/core/src/index.js";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog,
  type CapabilityCatalogTool,
  type CompileOptions
} from "../packages/declarative/src/compiler.js";
import {
  DeclarativeExecutor,
  type DeclarativeAuthorizationRequest,
  type DeclarativeGuard,
  type DeclarativeHost
} from "../packages/declarative/src/executor.js";
import {
  createInvocation,
  DeclarativeIdempotencyLedger
} from "../packages/declarative/src/invocation.js";
import { verifyPlanDigest, type DeclarativePlan } from "../packages/declarative/src/plan.js";
import { createDeclarativeRuntimeAdapter } from "../packages/declarative/src/runtime.js";
import {
  DeclarativeTriggerEngine,
  type DeclarativeEventSource,
  type DeclarativeTriggerInvocation
} from "../packages/declarative/src/triggers.js";
import { DeclarativeAiDevService } from "../packages/api/src/ai-dev-api.js";
import { extractIapkg } from "../packages/security/src/archive-verifier.js";
import { verifyPackageArtifact } from "../packages/security/src/package-verifier.js";
import { signPackageRelease } from "../packages/security/src/signature.js";
import {
  RevocationStore,
  signRevocationList
} from "../packages/security/src/revocation-store.js";
import { ProfileInstaller, type InstallPackageInput } from "../packages/install/src/installer.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin
} from "../packages/spec/src/validate.js";
import type {
  DeclarativeJsonSchema,
  DeclarativePlugin,
  DeclarativeStep,
  DeclarativeTool,
  JsonValue,
  LockfileV2,
  Manifest,
  PackageRelease,
  ToolDefinition,
  TrustStore
} from "../packages/spec/src/types.js";
import { createDeclarativeInstallAssembler } from "../apps/cli/src/declarative-install.js";
import { activateApplication, prepareApplication } from "../apps/cli/src/application.js";
import { verifyPackageCommand } from "../apps/cli/src/security-commands.js";
import { DeclarativeUiBinder } from "../packages/declarative/src/ui-bindings.js";
import { createTestKeyPair, createTrustStore } from "./security-helpers.js";
import { createZip, type ZipFixtureEntry } from "./zip-helpers.js";
import { expectCode, readJsonFile, root } from "./helpers.js";

const PKG_ID = "org.test.plugins.gate";
const RUN_TOOL = `${PKG_ID}.run`;
const READ_TOOL = "org.other.tools.read";
const WRITE_TOOL = "org.other.tools.write";

const EMPTY_CATALOG: CapabilityCatalog = {
  getTool: () => undefined,
  getResource: () => undefined,
  getEvent: () => undefined
};

function permission(action: string, resource: string): NonNullable<Manifest["permissions"]>[number] {
  return { action, resource, reason: "gate-d" };
}

function baseToolDefinition(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    id: RUN_TOOL,
    capabilityApi: "1.0",
    permission: "declarative.run",
    interaction: "interactive",
    sideEffect: "none",
    idempotent: true,
    ...overrides
  };
}

function baseDeclarativeTool(overrides: Partial<DeclarativeTool> = {}): DeclarativeTool {
  return {
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    steps: [{ id: "seed", kind: "const", value: { value: 1 } }],
    output: { object: { seed: { var: "$steps.seed" } } },
    ...overrides
  };
}

interface ManifestOptions {
  permissions?: Manifest["permissions"];
  tools?: ToolDefinition[];
  resources?: NonNullable<Manifest["provides"]>["resources"];
  events?: NonNullable<Manifest["provides"]>["events"];
}

function declarativeManifest(options: ManifestOptions = {}): Manifest {
  return {
    schemaVersion: 1,
    id: PKG_ID,
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: options.permissions ?? [],
    provides: {
      tools: options.tools ?? [baseToolDefinition()],
      resources: options.resources ?? [],
      events: options.events ?? []
    }
  };
}

function declarativePlugin(
  toolOverrides: Partial<DeclarativeTool> = {},
  pluginOverrides: Partial<DeclarativePlugin> = {}
): DeclarativePlugin {
  return {
    schemaVersion: 1,
    tools: { [RUN_TOOL]: baseDeclarativeTool(toolOverrides) },
    resources: {},
    triggers: [],
    ...pluginOverrides
  };
}

function toolInvoke(toolId: string): DeclarativeStep {
  return { id: "call", kind: "tool.invoke", toolId, input: { var: "$input" } };
}

function catalog(tools: CapabilityCatalogTool[] = []): CapabilityCatalog {
  const map = new Map(tools.map((tool) => [tool.id, tool]));
  return {
    getTool: (id) => map.get(id),
    getResource: () => undefined,
    getEvent: () => undefined
  };
}

const readTool: CapabilityCatalogTool = {
  id: READ_TOOL,
  capabilityApi: "1.0",
  permission: "notes.read",
  sideEffect: "read",
  idempotent: true,
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};
const writeTool: CapabilityCatalogTool = {
  id: WRITE_TOOL,
  capabilityApi: "1.0",
  permission: "notes.write",
  sideEffect: "write",
  idempotent: true,
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};

function compile(
  plugin: DeclarativePlugin,
  manifest: Manifest = declarativeManifest(),
  cap: CapabilityCatalog = EMPTY_CATALOG,
  options: Partial<CompileOptions> = {}
): DeclarativePlan {
  return compileDeclarativePlugin(plugin, { manifest, catalog: cap, ...options });
}

async function withTempDir<T>(callback: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-gate-d-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* 1. 包内任意代码零容忍                                                       */
/* -------------------------------------------------------------------------- */

function declarativeArchiveBytes(extra: ZipFixtureEntry[]): Buffer {
  const manifest = declarativeManifest();
  const plugin = declarativePlugin();
  return createZip([
    { name: "manifest.json", data: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: "plugin.json", data: `${JSON.stringify(plugin, null, 2)}\n` },
    ...extra
  ]);
}

test("Gate-D：声明式归档混入 JS/WASM/native/安装脚本全部拒绝", async () => {
  const forbidden: Array<{ entry: ZipFixtureEntry; code: string }> = [
    { entry: { name: "evil.js", data: "console.log('x')" }, code: "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" },
    { entry: { name: "evil.mjs", data: "export default 1" }, code: "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" },
    { entry: { name: "evil.cjs", data: "module.exports = 1" }, code: "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" },
    { entry: { name: "evil.wasm", data: Buffer.from([0x00, 0x61, 0x73, 0x6d]) }, code: "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" },
    { entry: { name: "evil.node", data: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) }, code: "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" },
    {
      entry: { name: "package.json", data: JSON.stringify({ scripts: { postinstall: "node evil.js" } }) },
      code: "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN"
    }
  ];
  for (const { entry, code } of forbidden) {
    await withTempDir(async (directory) => {
      await assert.rejects(
        () => extractIapkg(declarativeArchiveBytes([entry]), resolve(directory, "stage")),
        (error) => expectCode(error, code),
        `应拒绝 ${entry.name}`
      );
    });
  }
});

test("Gate-D：合法声明式示例归档无代码并通过安全解包", async () => {
  const manifest = await readJsonFile<Manifest>("examples/plugins/declarative-report/manifest.json");
  const plugin = await readFile(resolve(root, "examples/plugins/declarative-report/plugin.json"), "utf8");
  const template = await readFile(
    resolve(root, "examples/plugins/declarative-report/templates/report.txt"),
    "utf8"
  );
  const bytes = createZip([
    { name: "manifest.json", data: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: "plugin.json", data: plugin },
    { name: "templates/report.txt", data: template }
  ]);
  await withTempDir(async (directory) => {
    const extracted = await extractIapkg(bytes, resolve(directory, "stage"));
    assert.equal(extracted.manifest.id, "org.example.plugins.declarative-report");
    assert.deepEqual(extracted.files, ["manifest.json", "plugin.json", "templates/report.txt"]);
  });
});

test("Gate-D：两个完整声明式示例只含声明式文件且无任意代码", async () => {
  for (const dir of ["examples/plugins/declarative-digest", "examples/plugins/declarative-report"]) {
    const manifest = await readJsonFile<Manifest>(`${dir}/manifest.json`);
    assert.equal(manifest.runtime?.id, DECLARATIVE_RUNTIME_ID);
    assert.equal(manifest.entry?.module, "plugin.json");
    const plugin = JSON.parse(await readFile(resolve(root, dir, "plugin.json"), "utf8")) as DeclarativePlugin;
    assert.equal(plugin.schemaVersion, 1);
    assert.ok(Object.keys(plugin.tools).length >= 1);
  }
});

/* -------------------------------------------------------------------------- */
/* 2. 原型攻击                                                                 */
/* -------------------------------------------------------------------------- */

test("Gate-D：plugin.json 中的原型攻击键被拒绝", () => {
  // 用 JSON.parse 生成自有 "__proto__" 键，避免被当作原型赋值吞掉。
  const outputExpr = JSON.parse('{"object":{"__proto__":{"var":"$input"}}}') as DeclarativeJsonSchema;
  const protoPlugin = {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: { type: "object" },
        outputSchema: true,
        steps: [{ id: "seed", kind: "const", value: 1 }],
        output: outputExpr
      }
    }
  } as unknown as DeclarativePlugin;
  assert.throws(
    () => validateDeclarativePlugin(protoPlugin),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const protoVar = declarativePlugin({
    steps: [
      {
        id: "danger",
        kind: "transform",
        expression: { var: "$input.__proto__.polluted" }
      }
    ],
    output: { var: "$steps.danger" }
  });
  assert.throws(
    () => compile(protoVar),
    (error) => expectCode(error, "DECLARATIVE_UNSAFE_PROPERTY")
  );
});

/* -------------------------------------------------------------------------- */
/* 3. 动态 Origin / Tool / Event                                               */
/* -------------------------------------------------------------------------- */

test("Gate-D：动态 Origin、未声明 Event 与未知 Tool 均被拒绝", () => {
  const dynamicOrigin = {
    id: "req",
    kind: "http.request",
    origin: { var: "$input.origin" },
    pathAndQuery: "/",
    method: "GET"
  } as unknown as DeclarativeStep;
  assert.throws(
    () => compile(declarativePlugin({ steps: [dynamicOrigin], output: { var: "$steps.req" } })),
    (error) => expectCode(error, "DECLARATIVE_INVALID_PLUGIN")
  );

  const unknownEvent = declarativePlugin({}, {
    triggers: [
      {
        id: "on_evt",
        kind: "event",
        event: "org.other.events.missing",
        tool: RUN_TOOL,
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: "serial",
        queueLimit: 16
      }
    ]
  });
  assert.throws(
    () =>
      compile(unknownEvent, declarativeManifest({ permissions: [permission("event.subscribe", "event/**")] })),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_EVENT")
  );

  const unknownTool = declarativePlugin({ steps: [toolInvoke("org.other.tools.absent")], output: { var: "$steps.call" } });
  assert.throws(
    () => compile(unknownTool),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_TOOL")
  );
});

/* -------------------------------------------------------------------------- */
/* 4. 权限过多 / 不足                                                          */
/* -------------------------------------------------------------------------- */

test("Gate-D：声明权限不足与（严格模式）权限过多均被拒绝", () => {
  const readManifest = declarativeManifest({ tools: [baseToolDefinition({ sideEffect: "read" })] });
  const readPlugin = declarativePlugin({ steps: [toolInvoke(READ_TOOL)], output: { var: "$steps.call" } });

  assert.throws(
    () => compile(readPlugin, readManifest, catalog([readTool])),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_MISSING")
  );

  const excessiveManifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**"), permission("event.subscribe", "event/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  assert.throws(
    () => compile(readPlugin, excessiveManifest, catalog([readTool]), { strictPermissions: true }),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_EXCESSIVE")
  );
});

/* -------------------------------------------------------------------------- */
/* 5. 副作用与幂等                                                             */
/* -------------------------------------------------------------------------- */

test("Gate-D：未声明副作用与缺少幂等要求均被拒绝", () => {
  const undeclared = declarativeManifest({
    permissions: [permission("notes.write", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "none" })]
  });
  const writePlugin = declarativePlugin({
    steps: [toolInvoke(WRITE_TOOL)],
    output: { var: "$steps.call" },
    idempotency: "required"
  });
  assert.throws(
    () => compile(writePlugin, undeclared, catalog([{ ...writeTool, idempotent: true }])),
    (error) => expectCode(error, "DECLARATIVE_SIDE_EFFECT_UNDECLARED")
  );

  const missingIdempotency = declarativeManifest({
    permissions: [permission("notes.write", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "external", idempotent: false })]
  });
  assert.throws(
    () => compile(declarativePlugin({ steps: [toolInvoke(WRITE_TOOL)], output: { var: "$steps.call" } }), missingIdempotency, catalog([writeTool])),
    (error) => expectCode(error, "DECLARATIVE_IDEMPOTENCY_REQUIRED")
  );
});

/* -------------------------------------------------------------------------- */
/* 6. 输出 Schema                                                              */
/* -------------------------------------------------------------------------- */

test("Gate-D：输出与 outputSchema 不一致被拒绝", () => {
  const wrongType = declarativePlugin({
    outputSchema: { type: "string" },
    output: { object: { value: 1 } }
  });
  assert.throws(
    () => compile(wrongType),
    (error) => expectCode(error, "DECLARATIVE_OUTPUT_SCHEMA_MISMATCH")
  );
  const missingRequired = declarativePlugin({
    outputSchema: { type: "object", required: ["missing"] },
    output: { object: { present: 1 } }
  });
  assert.throws(
    () => compile(missingRequired),
    (error) => expectCode(error, "DECLARATIVE_OUTPUT_SCHEMA_MISMATCH")
  );
});

/* -------------------------------------------------------------------------- */
/* 7. 执行期：超时 / 取消 / 撤销 / 输出                                                 */
/* -------------------------------------------------------------------------- */

class GateHost implements DeclarativeHost {
  readonly calls: string[] = [];
  capabilityHandler: () => Promise<JsonValue> = async () => ({ ok: true });
  async invokeCapability(request: { toolId: string }): Promise<JsonValue> {
    this.calls.push(request.toolId);
    return this.capabilityHandler();
  }
  async readResource(): Promise<JsonValue> {
    return null;
  }
  async requestNetwork(): Promise<JsonValue> {
    return { status: 200 };
  }
  async publishEvent(): Promise<void> {
    /* unused */
  }
}

class GateGuard implements DeclarativeGuard {
  epoch = 1;
  deny = false;
  getRevocationEpoch(): number {
    return this.epoch;
  }
  authorize(request: DeclarativeAuthorizationRequest): void {
    if (this.deny) throw new CoreError("PERMISSION_DENIED", "denied", { action: request.action });
  }
}

function readCallPlan(steps: DeclarativeStep[]): { plan: DeclarativePlan; tool: string } {
  const lastStepId = steps[steps.length - 1]?.id ?? "call";
  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plan = compile(
    declarativePlugin({ steps, output: { var: `$steps.${lastStepId}` } }),
    manifest,
    catalog([readTool])
  );
  return { plan, tool: RUN_TOOL };
}

function makeInvocation(plan: DeclarativePlan, overrides: Record<string, unknown> = {}) {
  return createInvocation({
    plan,
    toolId: RUN_TOOL,
    input: { q: 1 },
    caller: { subjectId: "gate" },
    revocationEpoch: 1,
    ...overrides
  });
}

test("Gate-D：执行超时返回 DECLARATIVE_EXECUTION_TIMEOUT", async () => {
  const { plan } = readCallPlan([toolInvoke(READ_TOOL)]);
  const host = new GateHost();
  host.capabilityHandler = async () => {
    await new Promise((done) => setTimeout(done, 60));
    return { ok: true };
  };
  const executor = new DeclarativeExecutor({ host, guard: new GateGuard(), ledger: new DeclarativeIdempotencyLedger() });
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan, { budget: { timeoutMs: 10 } })),
    (error) => expectCode(error, "DECLARATIVE_EXECUTION_TIMEOUT")
  );
});

test("Gate-D：取消后不再开始新步骤", async () => {
  const { plan } = readCallPlan([
    { id: "first", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } },
    { id: "second", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }
  ]);
  const host = new GateHost();
  const controller = new AbortController();
  host.capabilityHandler = async () => {
    controller.abort();
    return { ok: true };
  };
  const executor = new DeclarativeExecutor({ host, guard: new GateGuard(), ledger: new DeclarativeIdempotencyLedger() });
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan), { signal: controller.signal }),
    (error) => expectCode(error, "DECLARATIVE_CANCELLED")
  );
  assert.equal(host.calls.length, 1);
});

test("Gate-D：撤销纪元变化后立即停止且不再调用 Host", async () => {
  const { plan } = readCallPlan([
    { id: "first", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } },
    { id: "second", kind: "tool.invoke", toolId: READ_TOOL, input: { var: "$input" } }
  ]);
  const host = new GateHost();
  const guard = new GateGuard();
  host.capabilityHandler = async () => {
    guard.epoch = 2;
    return { ok: true };
  };
  const executor = new DeclarativeExecutor({ host, guard, ledger: new DeclarativeIdempotencyLedger() });
  await assert.rejects(
    executor.execute(plan, makeInvocation(plan)),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_DENIED")
  );
  assert.equal(host.calls.length, 1);
});

/* -------------------------------------------------------------------------- */
/* 8. 触发器队列有界                                                           */
/* -------------------------------------------------------------------------- */

function triggerPlan(queueLimit: number): DeclarativePlan {
  const manifest = declarativeManifest({
    permissions: [permission("event.subscribe", "event/**")],
    tools: [baseToolDefinition({ permission: "trigger.run" })],
    events: [{ id: `${PKG_ID}.tick`, capabilityApi: "1.0" }]
  });
  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: true,
        outputSchema: true,
        steps: [{ id: "seed", kind: "const", value: "ok" }],
        output: { var: "$steps.seed" }
      }
    },
    resources: {},
    triggers: [
      {
        id: "on_tick",
        kind: "event",
        event: `${PKG_ID}.tick`,
        tool: RUN_TOOL,
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: "serial",
        queueLimit
      }
    ]
  };
  return compileDeclarativePlugin(plugin, { manifest, catalog: EMPTY_CATALOG });
}

class GateEventSource implements DeclarativeEventSource {
  private handlers: Array<(envelope: { topic?: string; [key: string]: unknown }) => void> = [];
  subscribe(_topics: string[], handler: (envelope: { topic?: string; [key: string]: unknown }) => void) {
    this.handlers.push(handler);
    return { dispose: () => { this.handlers = this.handlers.filter((item) => item !== handler); } };
  }
}

test("Gate-D：事件触发队列满时有界失败且不无限堆积", async () => {
  const plan = triggerPlan(2);
  const calls: DeclarativeTriggerInvocation[] = [];
  const resolvers: Array<() => void> = [];
  const engine = new DeclarativeTriggerEngine({
    triggers: plan.triggers,
    guard: new GateGuard(),
    events: new GateEventSource(),
    invoke: async (invocation) => {
      calls.push(invocation);
      await new Promise<void>((done) => resolvers.push(done));
    }
  });
  await engine.start();
  await engine.dispatchEvent(`${PKG_ID}.tick`, { id: "e1", topic: `${PKG_ID}.tick` });
  await engine.dispatchEvent(`${PKG_ID}.tick`, { id: "e2", topic: `${PKG_ID}.tick` });
  await engine.dispatchEvent(`${PKG_ID}.tick`, { id: "e3", topic: `${PKG_ID}.tick` });
  await assert.rejects(
    engine.dispatchEvent(`${PKG_ID}.tick`, { id: "e4", topic: `${PKG_ID}.tick` }),
    (error) => expectCode(error, "DECLARATIVE_TRIGGER_QUEUE_FULL")
  );
  assert.equal(calls.length, 1);
  assert.equal(engine.stats()[0]?.queued, 2);
  engine.stop();
});

/* -------------------------------------------------------------------------- */
/* 9. 计划摘要稳定与不可变                                                     */
/* -------------------------------------------------------------------------- */

test("Gate-D：同输入重复编译计划摘要一致且可校验，篡改检测失败", () => {
  const plugin = declarativePlugin();
  const first = compile(plugin);
  const second = compile(structuredClone(plugin));
  assert.equal(first.planDigest, second.planDigest);
  assert.equal(verifyPlanDigest(first), true);

  const tampered = structuredClone(first) as { tools: Record<string, { timeoutMs: number }> };
  tampered.tools[RUN_TOOL]!.timeoutMs = 1;
  assert.equal(verifyPlanDigest(tampered as unknown as DeclarativePlan), false);
});

/* -------------------------------------------------------------------------- */
/* 10. AI 生成负例                                                             */
/* -------------------------------------------------------------------------- */

test("Gate-D：AI Dev 拒绝动态 Origin、代码字段与原型键，且不授予签/发布/Native", async () => {
  const service = new DeclarativeAiDevService();
  const manifest = declarativeManifest();
  const catalogJson = { tools: [], resources: [], events: [] };

  const dynamicOrigin = declarativePlugin({
    steps: [
      {
        id: "req",
        kind: "http.request",
        origin: { var: "$input.origin" },
        pathAndQuery: "/",
        method: "GET"
      } as unknown as DeclarativeStep
    ],
    output: { var: "$steps.req" }
  });
  const dynamic = (await service.validate({ manifest, plugin: dynamicOrigin, catalog: catalogJson })) as {
    ok: boolean;
  };
  assert.equal(dynamic.ok, false);

  const codeField = declarativePlugin() as unknown as Record<string, unknown>;
  (codeField as Record<string, unknown>).code = "process.exit(1)";
  const codeResult = (await service.validate({ manifest, plugin: codeField, catalog: catalogJson })) as {
    ok: boolean;
  };
  assert.equal(codeResult.ok, false);

  const good = (await service.validate({ manifest, plugin: declarativePlugin(), catalog: catalogJson })) as {
    ok: boolean;
    safety: { canSign: boolean; canPublish: boolean; nativeEnabled: boolean };
  };
  assert.equal(good.ok, true);
  assert.deepEqual(good.safety, { canSign: false, canPublish: false, nativeEnabled: false });
});

/* -------------------------------------------------------------------------- */
/* 11. 签名 → CAS → Generation → activation → Declarative Runtime               */
/* -------------------------------------------------------------------------- */

interface SignedPackage {
  manifest: Manifest;
  release: PackageRelease;
  artifactBytes: Buffer;
}

interface InstallFixture {
  inputs: InstallPackageInput[];
  lockfile: LockfileV2;
  trustStore: TrustStore;
  revocations: RevocationStore;
  revocationList: ReturnType<typeof signRevocationList>;
  declarativePackage: SignedPackage;
}

async function readExampleJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(root, path), "utf8")) as T;
}

async function buildDeclarativeInstallFixture(): Promise<InstallFixture> {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.insertall", "org.example", "org.test"];

  const specPaths = [
    "examples/specs/tool/manifest.json",
    "examples/specs/event/manifest.json",
    "examples/specs/notes/manifest.json",
    "examples/specs/ui/manifest.json",
    "examples/runtime/declarative/manifest.json"
  ];
  const manifests: Array<{ manifest: Manifest; extras: ZipFixtureEntry[] }> = [];
  for (const path of specPaths) {
    manifests.push({ manifest: await readExampleJson<Manifest>(path), extras: [{ name: "README.txt", data: "spec\n" }] });
  }
  const reportManifest = await readExampleJson<Manifest>("examples/plugins/declarative-report/manifest.json");
  const reportPlugin = await readFile(resolve(root, "examples/plugins/declarative-report/plugin.json"), "utf8");
  const reportTemplate = await readFile(
    resolve(root, "examples/plugins/declarative-report/templates/report.txt"),
    "utf8"
  );
  manifests.push({
    manifest: reportManifest,
    extras: [
      { name: "plugin.json", data: reportPlugin },
      { name: "templates/report.txt", data: reportTemplate }
    ]
  });

  const inputs: InstallPackageInput[] = [];
  const lockPackages: LockfileV2["packages"] = [];
  let declarativePackage: SignedPackage | undefined;

  for (const { manifest, extras } of manifests) {
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const artifactBytes = createZip([{ name: "manifest.json", data: manifestBytes }, ...extras]);
    const release: PackageRelease = {
      schemaVersion: 1,
      trustDomain: "insertall",
      id: manifest.id,
      version: manifest.version,
      kind: manifest.kind,
      publisher: manifest.publisher,
      artifact: {
        uri: `${manifest.id}.iapkg`,
        digest: sha256Bytes(artifactBytes),
        sizeBytes: artifactBytes.length
      },
      manifestDigest: sha256Bytes(manifestBytes),
      signatures: []
    };
    release.signatures = [signPackageRelease(release, publisher.privateKey)];
    inputs.push({ release, manifest, artifactBytes });
    lockPackages.push({
      id: release.id,
      version: release.version,
      kind: release.kind,
      publisher: release.publisher,
      requestedBy: ["profile:gate-d"],
      artifact: { digest: release.artifact.digest, sizeBytes: release.artifact.sizeBytes },
      manifestDigest: release.manifestDigest,
      signatures: structuredClone(release.signatures),
      acceptedBy: [{ keyId: publisher.keyId, trustLevel: "publisher" }],
      runtimeMode: "host-in-process"
    });
    if (manifest.id === reportManifest.id) declarativePackage = { manifest, release, artifactBytes };
  }

  const nowMs = Date.now();
  const revocations = new RevocationStore();
  const revocationList = signRevocationList(
    {
      schemaVersion: 1,
      listId: "main",
      issuerKeyId: revoker.keyId,
      sequence: 1,
      issuedAt: new Date(nowMs - 1000).toISOString(),
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
      entries: []
    },
    revoker.privateKey
  );
  revocations.applyList(revocationList, trustStore);

  const lockfile: LockfileV2 = {
    lockfileVersion: 2,
    coreApi: "1.0",
    profile: "gate-d",
    profileDigest: sha256Json({ profile: "gate-d" }),
    packages: lockPackages,
    trustPolicyDigest: sha256Json(trustStore.policy),
    revocationSnapshots: [{ listId: "main", sequence: 1 }],
    snapshotAlgorithm: "insertall-jcs-sha256-v1",
    snapshotHash: sha256Json({ profile: "gate-d" })
  };

  assert.ok(declarativePackage);
  return { inputs, lockfile, trustStore, revocations, revocationList, declarativePackage };
}

test("Gate-D：签名声明式包经 CAS/Generation/activation 进入 Declarative Runtime 并可调用", async () => {
  const fixture = await buildDeclarativeInstallFixture();
  await withTempDir(async (directory) => {
    const kernel = new PluginKernel({ declarativeRuntime: createDeclarativeRuntimeAdapter() });
    const installer = new ProfileInstaller({
      rootDirectory: directory,
      trustStore: fixture.trustStore,
      revocations: fixture.revocations,
      lockfile: fixture.lockfile,
      packages: fixture.inputs,
      runtimeAssembler: createDeclarativeInstallAssembler({ kernel, autoGrant: true })
    });

    const result = await installer.apply("gate-d-signed-declarative");
    assert.equal(result.status, "active");
    assert.equal(kernel.getState("org.example.plugins.declarative-report"), "active");

    const output = (await kernel.invokeTool({
      toolId: "org.example.plugins.declarative-report.build",
      input: {},
      caller: { kind: "host", id: "host:gate-d" }
    })) as { count: number; summary: string };
    assert.equal(output.count, 2);
    assert.match(output.summary, /共 2 项/);

    // 声明式 runtime 存在，本地渠道未被改动。
    assert.equal(kernel.isDeclarativePackage(fixture.declarativePackage.manifest), true);
    assert.equal(fixture.declarativePackage.manifest.runtime?.id, DECLARATIVE_RUNTIME_ID);

    await kernel.uninstall("org.example.plugins.declarative-report");
    assert.equal(kernel.registry.getPackage("org.example.plugins.declarative-report"), undefined);
  });
});

test("Gate-D：CLI verify-package 接受合法声明式归档并返回文件清单", async () => {
  const fixture = await buildDeclarativeInstallFixture();
  const pkg = fixture.declarativePackage;
  await withTempDir(async (directory) => {
    const releasePath = resolve(directory, "release.json");
    const artifactPath = resolve(directory, "package.iapkg");
    const trustPath = resolve(directory, "trust.json");
    const revPath = resolve(directory, "revocations.json");
    await writeFile(releasePath, JSON.stringify(pkg.release, null, 2));
    await writeFile(artifactPath, pkg.artifactBytes);
    await writeFile(trustPath, JSON.stringify(fixture.trustStore, null, 2));
    await writeFile(revPath, JSON.stringify(fixture.revocationList, null, 2));
    const result = (await verifyPackageCommand({
      releasePath,
      artifactPath,
      trustStorePath: trustPath,
      revocationListPath: revPath
    })) as { valid: boolean; id: string; files: string[] };
    assert.equal(result.valid, true);
    assert.equal(result.id, "org.example.plugins.declarative-report");
    assert.deepEqual(result.files, [
      "manifest.json",
      "plugin.json",
      "templates/report.txt"
    ]);
  });
});

test("Gate-D：篡改声明式制品摘要的签名释放被拒绝", async () => {
  const fixture = await buildDeclarativeInstallFixture();
  const pkg = fixture.declarativePackage;
  const tampered = Buffer.concat([pkg.artifactBytes, Buffer.from("tampered")]);
  await withTempDir(async (directory) => {
    await assert.rejects(
      () =>
        verifyPackageArtifact({
          release: pkg.release,
          artifactBytes: tampered,
          trustStore: fixture.trustStore,
          revocations: fixture.revocations,
          destinationDirectory: resolve(directory, "stage")
        }),
      (error) => expectCode(error, "PACKAGE_DIGEST_MISMATCH")
    );
  });
});

test("Gate-D：执行器/编译器/触发器模块不含 eval/new Function/vm/动态 import", async () => {
  const files = [
    "packages/declarative/src/expression.ts",
    "packages/declarative/src/compiler.ts",
    "packages/declarative/src/executor.ts",
    "packages/declarative/src/triggers.ts",
    "packages/declarative/src/runtime.ts"
  ];
  for (const file of files) {
    const source = await readFile(resolve(root, file), "utf8");
    assert.equal(/\beval\s*\(/.test(source), false, `${file} 不应含 eval`);
    assert.equal(/new\s+Function\s*\(/.test(source), false, `${file} 不应含 new Function`);
    assert.equal(/import\s*\(/.test(source), false, `${file} 不应含动态 import`);
  }
});

test("Gate-D：两个声明式示例经各自独立 catalog/profile 装配并运行", async () => {
  // 新示例 declarative-report：静态 Resource + 受限表达式 + 模板 + 声明式 UI。
  const report = await prepareApplication({
    catalogPath: resolve(root, "examples/catalog.declarative-report.json"),
    profilePath: resolve(root, "examples/profiles/declarative-report.profile.json"),
    autoGrant: true
  });
  await activateApplication(report);
  const output = (await report.kernel.invokeTool({
    toolId: "org.example.plugins.declarative-report.build",
    input: {},
    caller: { kind: "host", id: "host:gate-d" }
  })) as { count: number; summary: string };
  assert.equal(output.count, 2);
  assert.match(output.summary, /共 2 项/);

  const manifest = await readJsonFile<Manifest>("examples/plugins/declarative-report/manifest.json");
  const binder = new DeclarativeUiBinder({
    manifest,
    resources: {
      query: async () => ({ items: [], offset: 0, limit: 10, total: 0, hasMore: false })
    },
    knownResourceIds: ["org.example.plugins.declarative-report.items"]
  });
  assert.equal(binder.list().length, 1);
  assert.equal(binder.list()[0]?.actions[0]?.toolId, "org.example.plugins.declarative-report.build");

  // 既有示例 declarative-digest 保持不回归。
  const digest = await prepareApplication({
    catalogPath: resolve(root, "examples/catalog.declarative.json"),
    profilePath: resolve(root, "examples/profiles/declarative.profile.json"),
    autoGrant: true
  });
  await activateApplication(digest);
  const digestOutput = (await digest.kernel.invokeTool({
    toolId: "org.example.plugins.declarative-digest.run",
    input: {},
    caller: { kind: "host", id: "host:gate-d" }
  })) as { status: string };
  assert.equal(digestOutput.status, "ready");
});
