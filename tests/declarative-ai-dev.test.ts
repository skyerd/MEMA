/**
 * 文件名: declarative-ai-dev.test.ts
 * 描述: M2-D05 AI 声明式开发上下文、脚手架、自动诊断、确定性模拟与权限差异验收。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import { AiDevGateway, DeclarativeAiDevService } from "../packages/api/src/ai-dev-api.js";
import type { LocalApiAuthenticatedCaller } from "../packages/api/src/local-api-channels.js";
import {
  DECLARATIVE_AI_ERROR_CODES,
  assertAiContextSafe,
  assertSafeAiInput,
  buildDeclarativeAiContext,
  capabilityCatalogFromJson,
  createDeclarativePluginScaffold,
  type DeclarativeAiDiagnostic
} from "../packages/declarative/src/ai-context.js";
import { compileDeclarativePlugin } from "../packages/declarative/src/compiler.js";
import {
  parseDeclarativeFixtureSet,
  generateDeclarativeFixtures,
  minimalValueForSchema
} from "../packages/declarative/src/fixtures.js";
import { simulateDeclarativePlugin } from "../packages/declarative/src/simulator.js";
import { DECLARATIVE_ERROR_CODES } from "../packages/declarative/src/errors.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin,
  validateManifest
} from "../packages/spec/src/validate.js";
import type {
  DeclarativePlugin,
  Manifest,
  Profile,
  ToolDefinition
} from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode, readJsonFile, root } from "./helpers.js";

const AI_DIR = "examples/ai/declarative";
const EXAMPLE_TOOL = "org.example.plugins.ai-digest.run";
const EXAMPLE_PING = "org.example.plugins.ai-digest.ping";
const NOTES_RESOURCE = "org.example.providers.notes.list";
const NOTES_EVENT = "org.example.providers.notes.created";

interface ExampleFiles {
  readonly profile: Profile;
  readonly manifests: Manifest[];
  readonly manifest: Manifest;
  readonly plugin: DeclarativePlugin;
  readonly catalogJson: {
    tools: unknown[];
    resources: unknown[];
    events: unknown[];
  };
  readonly fixtures: unknown;
  readonly templates: Record<string, string>;
}

async function loadExample(): Promise<ExampleFiles> {
  const [profile, manifests, manifest, plugin, catalogJson, fixtures, template] =
    await Promise.all([
      readJsonFile<Profile>(`${AI_DIR}/profile.json`),
      readJsonFile<Manifest[]>(`${AI_DIR}/manifests.json`),
      readJsonFile<Manifest>(`${AI_DIR}/manifest.json`),
      readJsonFile<DeclarativePlugin>(`${AI_DIR}/plugin.json`),
      readJsonFile<{ tools: unknown[]; resources: unknown[]; events: unknown[] }>(
        `${AI_DIR}/catalog.json`
      ),
      readJsonFile<unknown>(`${AI_DIR}/fixtures.json`),
      readFile(resolve(root, AI_DIR, "templates/summary.txt"), "utf8")
    ]);
  return {
    profile,
    manifests,
    manifest,
    plugin,
    catalogJson,
    fixtures,
    templates: { "templates/summary.txt": template }
  };
}

function aiDevCaller(): LocalApiAuthenticatedCaller {
  return {
    kind: "ai-dev",
    id: "agent",
    channel: "ai-dev",
    sessionId: "session-ai-d05",
    authenticated: true
  };
}

function exampleCatalog(example: ExampleFiles) {
  return capabilityCatalogFromJson(example.catalogJson);
}

interface ValidateResult {
  ok: boolean;
  valid?: boolean;
  planDigest?: string;
  diagnostics?: DeclarativeAiDiagnostic[];
}

interface ResolveResult {
  ok: boolean;
  context?: {
    profile: { packages: Array<{ id: string }> };
    capabilities: {
      tools: Array<{ id: string }>;
      resources: Array<{ id: string }>;
      events: Array<{ id: string }>;
    };
    safety: { canSign: boolean; canPublish: boolean; nativeEnabled: boolean };
  };
  matches?: { tools: Array<{ id: string }> };
}

function httpManifest(): Manifest {
  const tool: ToolDefinition = {
    id: "org.test.plugins.http-probe.run",
    capabilityApi: "1.0",
    permission: "network.request",
    interaction: "interactive",
    sideEffect: "read",
    idempotent: true
  };
  return createPluginManifest({
    id: "org.test.plugins.http-probe",
    version: "0.1.0",
    publisher: "org.test",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [
      { action: "network.request", resource: "network/api.example", reason: "test probe" }
    ],
    provides: { tools: [tool], resources: [], events: [] }
  });
}

function httpPlugin(): DeclarativePlugin {
  return {
    schemaVersion: 1,
    tools: {
      "org.test.plugins.http-probe.run": {
        inputSchema: { type: "object" },
        outputSchema: true,
        steps: [
          {
            id: "fetch",
            kind: "http.request",
            origin: "https://api.example",
            method: "GET",
            pathAndQuery: "/v1"
          }
        ],
        output: { var: "$steps.fetch" },
        idempotency: "forbidden"
      }
    },
    resources: {},
    triggers: []
  };
}

function httpFixture(status: "ok" | "denied" | "timeout" | "unknown" | "error") {
  return {
    schemaVersion: 1,
    fixtures: [
      {
        id: `http-${status}`,
        toolId: "org.test.plugins.http-probe.run",
        input: {},
        http: {
          "GET https://api.example": {
            status,
            ...(status === "ok" ? { output: { value: 1 } } : {}),
            ...(status === "error"
              ? { errorCode: "UPSTREAM_FAILED", message: "upstream failed" }
              : {})
          }
        },
        expect: { status }
      }
    ]
  };
}

function triggerManifest(): Manifest {
  return createPluginManifest({
    id: "org.test.plugins.event-trigger",
    version: "0.1.0",
    publisher: "org.test",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [
      {
        action: "event.subscribe",
        resource: "event/org.test.plugins.event-trigger.ping",
        reason: "test trigger"
      }
    ],
    provides: {
      tools: [
        {
          id: "org.test.plugins.event-trigger.pong",
          capabilityApi: "1.0",
          permission: "declarative.invoke",
          interaction: "interactive",
          sideEffect: "none",
          idempotent: true
        }
      ],
      resources: [],
      events: [
        {
          id: "org.test.plugins.event-trigger.ping",
          capabilityApi: "1.0",
          description: "test event"
        }
      ]
    }
  });
}

function triggerPlugin(): DeclarativePlugin {
  return {
    schemaVersion: 1,
    tools: {
      "org.test.plugins.event-trigger.pong": {
        inputSchema: { type: "object" },
        outputSchema: { type: "string" },
        steps: [{ id: "value", kind: "const", value: "pong" }],
        output: { var: "$steps.value" },
        idempotency: "forbidden"
      }
    },
    resources: {},
    triggers: [
      {
        id: "on_ping",
        kind: "event",
        event: "org.test.plugins.event-trigger.ping",
        tool: "org.test.plugins.event-trigger.pong",
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: "serial",
        queueLimit: 4
      }
    ]
  };
}

test("AI 上下文只包含当前 Profile 的规范、能力摘要与安全示例", async () => {
  const example = await loadExample();
  const context = buildDeclarativeAiContext({
    profile: example.profile,
    manifests: example.manifests
  });

  assert.equal(context.schemaVersion, 1);
  assert.equal(context.spec.runtimeId, DECLARATIVE_RUNTIME_ID);
  assert.equal(context.spec.entryFormat, DECLARATIVE_ENTRY_FORMAT);
  assert.deepEqual(
    context.profile.packages.map((item) => item.id),
    ["org.example.providers.notes"]
  );
  assert.deepEqual(
    context.capabilities.resources.map((item) => item.id),
    [NOTES_RESOURCE]
  );
  assert.ok(context.capabilities.tools.some((item) => item.id === NOTES_EVENT.replace(".created", ".create")));

  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes("org.example.providers.unrelated"), false);
  assert.equal(context.safety.canSign, false);
  assert.equal(context.safety.canPublish, false);
  assert.equal(context.safety.nativeEnabled, false);
  assert.match(context.capabilities.capabilityDigest, /^sha256:[a-f0-9]{64}$/);
  assert.ok(context.examples.length > 0);
});

test("AI 上下文与诊断不会暴露生产 Root、TrustStore、密钥或宿主路径", async () => {
  const example = await loadExample();
  assert.throws(
    () => assertAiContextSafe({ trustStore: { path: "/root/keys/trust.json" } }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CONTEXT_SENSITIVE_DATA)
  );
  assert.throws(
    () => assertAiContextSafe({ note: "-----BEGIN RSA PRIVATE KEY-----" }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CONTEXT_SENSITIVE_DATA)
  );
  assert.throws(
    () =>
      buildDeclarativeAiContext({
        profile: {
          ...example.profile,
          settings: { trustStore: "/root/keys/trust.json" }
        },
        manifests: example.manifests
      }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID)
  );

  const context = buildDeclarativeAiContext({
    profile: example.profile,
    manifests: example.manifests,
    diagnostics: [
      {
        code: "DECLARATIVE_UNKNOWN_RESOURCE",
        path: "#/tools/demo/steps/0/resourceId",
        message: "Unknown resource",
        actions: [{ action: "fix_field", path: "#/tools/demo/steps/0/resourceId" }],
        details: { trustStore: "/root/keys/trust.json" }
      }
    ]
  });
  assert.equal(JSON.stringify(context).includes("/root/keys"), false);
  assert.equal(JSON.stringify(context).includes("PRIVATE KEY"), false);
  assert.equal(context.redaction.trustStore, "excluded");
  assert.equal(context.diagnostics[0]?.path, "#/tools/demo/steps/0/resourceId");
  assert.equal(context.diagnostics[0]?.code, "DECLARATIVE_UNKNOWN_RESOURCE");
  assert.ok((context.diagnostics[0]?.fixes.length ?? 0) > 0);
});

test("AI 输入守卫拦截代码字段、动态 Origin、超大输入与 Native 开启", () => {
  assert.throws(
    () => assertSafeAiInput({ steps: [{ script: "alert(1)" }] }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN)
  );
  assert.throws(
    () => assertSafeAiInput({ path: "plugin/index.js" }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN)
  );
  assert.throws(
    () => assertSafeAiInput({ origin: { var: "$input.url" } }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN)
  );
  assert.throws(
    () => assertSafeAiInput({ origin: "https://${input.host}" }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN)
  );
  assert.throws(
    () => assertSafeAiInput({ nativeEnabled: true }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.NATIVE_FORBIDDEN)
  );
  const huge: Record<string, string> = {};
  for (let index = 0; index < 8; index += 1) {
    huge[`field${index}`] = "x".repeat(100_000);
  }
  assert.throws(
    () => assertSafeAiInput(huge),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE)
  );
});

test("声明式脚手架返回结构化模板，只使用 Profile 能力且拒绝越权/代码字段", async () => {
  const example = await loadExample();
  const request = {
    packageId: "org.example.plugins.ai-helper",
    version: "0.1.0",
    displayName: "AI Helper",
    description: "Summarize notes through a declarative tool",
    profile: example.profile,
    manifests: example.manifests,
    use: { toolId: "org.example.providers.notes.create" },
    trigger: { kind: "event" as const, event: NOTES_EVENT }
  };
  const scaffold = createDeclarativePluginScaffold(request);
  const runToolId = "org.example.plugins.ai-helper.run";

  assert.equal(scaffold.manifest.runtime?.id, DECLARATIVE_RUNTIME_ID);
  assert.equal(scaffold.manifest.entry?.format, DECLARATIVE_ENTRY_FORMAT);
  assert.ok(scaffold.plugin.tools[runToolId]);
  const step = scaffold.plugin.tools[runToolId]?.steps[0];
  assert.equal(step?.kind, "tool.invoke");
  assert.ok(scaffold.manifest.permissions?.some((item) => item.action === "notes.write"));
  assert.ok(
    scaffold.manifest.permissions?.some(
      (item) => item.action === "event.subscribe" && item.resource === `event/${NOTES_EVENT}`
    )
  );
  assert.equal(scaffold.safety.canSign, false);
  assert.equal(scaffold.safety.canPublish, false);
  assert.equal(scaffold.safety.nativeEnabled, false);
  assert.equal(
    /\.(?:js|mjs|cjs|node|wasm)(?=["/\\]|$)/.test(JSON.stringify(scaffold)),
    false
  );

  const catalog = exampleCatalog(example);
  const plan = compileDeclarativePlugin(scaffold.plugin, {
    manifest: scaffold.manifest,
    catalog
  });
  assert.ok(plan.tools[runToolId]);

  assert.throws(
    () =>
      createDeclarativePluginScaffold({
        ...request,
        use: { toolId: "org.example.providers.unrelated.secret" }
      }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.UNKNOWN_CAPABILITY)
  );
  assert.throws(
    () =>
      createDeclarativePluginScaffold({
        ...request,
        description: "<script>alert(1)</script>"
      }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN)
  );
});

test("编译失败返回字段路径、错误码与可操作修复建议", async () => {
  const example = await loadExample();
  const broken: DeclarativePlugin = structuredClone(example.plugin);
  const tool = broken.tools[EXAMPLE_TOOL]!;
  const step = tool.steps[0]!;
  if (step.kind !== "resource.read") throw new Error("example step must be resource.read");
  step.resourceId = "org.example.providers.notes.missing";

  const service = new DeclarativeAiDevService();
  const result = (await service.validate({
    manifest: example.manifest,
    plugin: broken,
    catalog: example.catalogJson
  })) as ValidateResult;

  assert.equal(result.ok, false);
  const diagnostic = result.diagnostics?.[0];
  assert.equal(diagnostic?.code, DECLARATIVE_ERROR_CODES.UNKNOWN_RESOURCE);
  assert.equal(diagnostic?.path, `#/tools/${EXAMPLE_TOOL}/steps/0/resourceId`);
  assert.ok((diagnostic?.actions.length ?? 0) > 0);
  assert.ok((diagnostic?.fixes.length ?? 0) > 0);
});

test("确定性模拟器支持 resource/capability 夹具、模板与输出断言", async () => {
  const example = await loadExample();
  const report = await simulateDeclarativePlugin({
    manifest: example.manifest,
    plugin: example.plugin,
    catalog: exampleCatalog(example),
    fixtures: example.fixtures,
    templates: example.templates
  });

  assert.equal(report.compiled, true);
  assert.equal(report.blocked, false);
  assert.equal(report.deterministic, true);
  assert.equal(report.safety.realSideEffects, false);
  assert.equal(report.cases.length, 2);
  assert.deepEqual(
    report.cases.map((item) => item.fixtureId),
    ["run-ok", "ping-ok"]
  );
  assert.equal(report.cases[0]?.status, "ok");
  assert.equal(report.cases[0]?.matched, true);
  assert.equal(report.cases[1]?.output, "pong");
  assert.ok(report.calls.some((call) => call.kind === "resource" && call.id === NOTES_RESOURCE));
  assert.ok(report.calls.some((call) => call.kind === "prompt"));

  const second = await simulateDeclarativePlugin({
    manifest: example.manifest,
    plugin: example.plugin,
    catalog: exampleCatalog(example),
    fixtures: example.fixtures,
    templates: example.templates
  });
  assert.equal(second.planDigest, report.planDigest);
  assert.deepEqual(second, report);
});

test("模拟器支持 HTTP 的 ok/denied/timeout/unknown/error 确定性结果", async () => {
  const manifest = httpManifest();
  const plugin = httpPlugin();
  const catalog = capabilityCatalogFromJson({ tools: [], resources: [], events: [] });

  const ok = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog,
    fixtures: httpFixture("ok")
  });
  assert.equal(ok.cases[0]?.status, "ok");
  assert.deepEqual(ok.cases[0]?.output, { value: 1 });

  const denied = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog,
    fixtures: httpFixture("denied")
  });
  assert.equal(denied.cases[0]?.status, "denied");
  assert.equal(denied.cases[0]?.diagnostics[0]?.code, DECLARATIVE_ERROR_CODES.PERMISSION_DENIED);

  const timeout = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog,
    fixtures: httpFixture("timeout")
  });
  assert.equal(timeout.cases[0]?.status, "timeout");
  assert.equal(timeout.cases[0]?.diagnostics[0]?.code, DECLARATIVE_ERROR_CODES.EXECUTION_TIMEOUT);

  const unknown = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog,
    fixtures: httpFixture("unknown")
  });
  assert.equal(unknown.cases[0]?.status, "unknown");
  assert.equal(
    unknown.cases[0]?.diagnostics[0]?.code,
    DECLARATIVE_ERROR_CODES.OPERATION_OUTCOME_UNKNOWN
  );

  const failed = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog,
    fixtures: httpFixture("error")
  });
  assert.equal(failed.cases[0]?.status, "error");
  assert.equal(failed.cases[0]?.diagnostics[0]?.code, DECLARATIVE_ERROR_CODES.STEP_FAILED);
  assert.equal(failed.cases[0]?.diagnostics[0]?.causeCode, "UPSTREAM_FAILED");
  assert.equal(failed.safety.networkAccess, false);
});

test("模拟缺失夹具不会伪造成功，并返回可操作诊断", async () => {
  const example = await loadExample();
  const report = await simulateDeclarativePlugin({
    manifest: example.manifest,
    plugin: example.plugin,
    catalog: exampleCatalog(example),
    fixtures: {
      schemaVersion: 1,
      fixtures: [{ id: "missing-resource", toolId: EXAMPLE_TOOL, input: {} }]
    }
  });
  assert.equal(report.compiled, true);
  assert.equal(report.cases[0]?.status, "error");
  assert.equal(
    report.cases[0]?.diagnostics[0]?.causeCode,
    "DECLARATIVE_SIMULATION_FIXTURE_MISSING"
  );
  assert.ok((report.cases[0]?.diagnostics[0]?.fixes.length ?? 0) > 0);
});

test("模拟器对触发器夹具执行事件过滤、幂等键与本地 Tool", async () => {
  const manifest = triggerManifest();
  const plugin = triggerPlugin();
  const catalog = capabilityCatalogFromJson({ tools: [], resources: [], events: [] });
  const report = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog,
    fixtures: {
      schemaVersion: 1,
      fixtures: [
        {
          id: "trigger-ping",
          triggerId: "on_ping",
          event: { id: "evt-1", title: "hello" },
          expect: { status: "ok", output: "pong" }
        }
      ]
    }
  });
  assert.equal(report.compiled, true);
  assert.equal(report.cases[0]?.status, "ok");
  assert.equal(report.cases[0]?.output, "pong");
  assert.equal(report.cases[0]?.triggerId, "on_ping");
  assert.deepEqual(
    report.permissionDiff.exercised.map((item) => item.action),
    ["event.subscribe"]
  );
});

test("模拟报告输出权限差异，并拦截 Profile 之外的权限", async () => {
  const example = await loadExample();
  const catalog = exampleCatalog(example);

  const denied = await simulateDeclarativePlugin({
    manifest: example.manifest,
    plugin: example.plugin,
    catalog,
    templates: example.templates,
    fixtures: {
      schemaVersion: 1,
      fixtures: [
        {
          id: "run-denied",
          toolId: EXAMPLE_TOOL,
          input: {},
          resources: {
            [NOTES_RESOURCE]: { status: "ok", output: [{ title: "A" }] }
          },
          grants: [{ action: "notes.read", resource: "capability/**" }],
          expect: { status: "denied" }
        }
      ]
    }
  });
  assert.equal(denied.cases[0]?.status, "denied");
  assert.ok(denied.permissionDiff.denied.some((item) => item.action === "declarative.invoke"));
  assert.ok(denied.permissionDiff.exercised.some((item) => item.action === "notes.read"));
  assert.equal(denied.blocked, true);

  const excessiveManifest = structuredClone(example.manifest);
  excessiveManifest.permissions = [
    ...(excessiveManifest.permissions ?? []),
    { action: "notification.write", resource: "capability/**", reason: "unused" }
  ];
  const excessive = await simulateDeclarativePlugin({
    manifest: excessiveManifest,
    plugin: example.plugin,
    catalog,
    templates: example.templates,
    fixtures: {
      schemaVersion: 1,
      fixtures: [{ id: "ping", toolId: EXAMPLE_PING, input: {}, expect: { status: "ok" } }]
    }
  });
  assert.ok(
    excessive.permissionDiff.excessiveDeclarations.some(
      (item) => item.action === "notification.write"
    )
  );
  assert.ok(excessive.permissionDiff.unexercised.length > 0);

  const blocked = await simulateDeclarativePlugin({
    manifest: example.manifest,
    plugin: example.plugin,
    catalog,
    allowedPermissions: [{ action: "notes.read", resource: "capability/**" }],
    fixtures: example.fixtures
  });
  assert.equal(blocked.compiled, true);
  assert.equal(blocked.blocked, true);
  assert.equal(
    blocked.diagnostics[0]?.code,
    DECLARATIVE_AI_ERROR_CODES.PERMISSION_OUT_OF_PROFILE
  );
  assert.equal(blocked.cases.length, 0);
});

test("夹具生成与严格解析拒绝代码字段、重复 ID 和超量输入", async () => {
  const example = await loadExample();
  const generated = generateDeclarativeFixtures(example.plugin);
  assert.equal(generated.fixtures.length, 3);
  assert.deepEqual(
    generated.fixtures.map((item) => item.toolId),
    [
      "org.example.plugins.ai-digest.notify",
      "org.example.plugins.ai-digest.ping",
      EXAMPLE_TOOL
    ].sort()
  );
  assert.deepEqual(minimalValueForSchema({
    type: "object",
    properties: { title: { type: "string" }, count: { type: "integer" } },
    required: ["title", "count"],
    additionalProperties: false
  }), { title: "", count: 0 });

  assert.throws(
    () =>
      parseDeclarativeFixtureSet({
        schemaVersion: 1,
        fixtures: [{ id: "bad", toolId: EXAMPLE_TOOL, input: {}, script: "alert(1)" }]
      }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN)
  );
  assert.throws(
    () =>
      parseDeclarativeFixtureSet({
        schemaVersion: 1,
        fixtures: [
          { id: "same", toolId: EXAMPLE_TOOL },
          { id: "same", toolId: EXAMPLE_TOOL }
        ]
      }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.INPUT_INVALID)
  );
  const many = Array.from({ length: 65 }, (_item, index) => ({
    id: `f-${index}`,
    toolId: EXAMPLE_TOOL
  }));
  assert.throws(
    () => parseDeclarativeFixtureSet({ schemaVersion: 1, fixtures: many }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE)
  );
});

test("AI Dev 认证 Gateway 只开放 validate/resolve/inspect/test 并接入声明式服务", async () => {
  const example = await loadExample();
  let privilegedHandlerCalled = false;
  const gateway = new AiDevGateway("/tmp/insertall-ai-workspace", {
    "sign.package": async () => {
      privilegedHandlerCalled = true;
      return { signed: true };
    }
  });
  const caller = aiDevCaller();

  const resolved = (await gateway.dispatch(caller, "resolve", {
    profile: example.profile,
    manifests: example.manifests
  })) as ResolveResult;
  assert.equal(resolved.ok, true);
  assert.deepEqual(
    resolved.context?.profile.packages.map((item) => item.id),
    ["org.example.providers.notes"]
  );
  assert.equal(resolved.context?.safety.canSign, false);

  const validated = (await gateway.dispatch(caller, "validate", {
    manifest: example.manifest,
    plugin: example.plugin,
    catalog: example.catalogJson
  })) as ValidateResult;
  assert.equal(validated.ok, true);
  assert.equal(validated.valid, true);
  assert.match(validated.planDigest ?? "", /^sha256:[a-f0-9]{64}$/);

  const inspected = (await gateway.dispatch(caller, "inspect", {
    action: "scaffold",
    packageId: "org.example.plugins.ai-helper",
    version: "0.1.0",
    displayName: "AI Helper",
    description: "Declarative helper",
    profile: example.profile,
    manifests: example.manifests
  })) as { manifest?: Manifest; safety?: { canSign: boolean } };
  assert.equal(inspected.manifest?.runtime?.id, DECLARATIVE_RUNTIME_ID);
  assert.equal(inspected.safety?.canSign, false);

  const tested = (await gateway.dispatch(caller, "test", {
    manifest: example.manifest,
    plugin: example.plugin,
    catalog: example.catalogJson,
    fixtures: example.fixtures,
    templates: example.templates
  })) as { compiled?: boolean; cases?: Array<{ status: string }> };
  assert.equal(tested.compiled, true);
  assert.equal(tested.cases?.[0]?.status, "ok");

  for (const method of ["sign", "sign.package", "publish", "install", "root.read", "truststore.read", "native.enable"]) {
    await assert.rejects(
      () => gateway.dispatch(caller, method, {}),
      (error) => expectCode(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
  }
  assert.equal(privilegedHandlerCalled, false);

  await assert.rejects(
    () => gateway.dispatch({ kind: "ai-dev", id: "agent" }, "publish", {}),
    (error) => expectCode(error, "AI_DEV_METHOD_NOT_ALLOWED")
  );
});

test("AI Dev Gateway 在进入服务前拦截超大输入、代码字段与动态 Origin", async () => {
  const example = await loadExample();
  const gateway = new AiDevGateway("/tmp/insertall-ai-workspace", {});
  const caller = aiDevCaller();

  await assert.rejects(
    () =>
      gateway.dispatch(caller, "validate", {
        manifest: example.manifest,
        plugin: example.plugin,
        catalog: example.catalogJson,
        script: "alert(1)"
      }),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.CODE_FIELD_FORBIDDEN)
  );

  const huge: Record<string, string> = {};
  for (let index = 0; index < 8; index += 1) {
    huge[`field${index}`] = "x".repeat(100_000);
  }
  await assert.rejects(
    () => gateway.dispatch(caller, "test", huge),
    (error) => expectCode(error, DECLARATIVE_AI_ERROR_CODES.INPUT_TOO_LARGE)
  );

  // 故意构造非法动态 Origin；以 unknown 载荷交给 Gateway，确保在到达编译器前被拦截。
  const dynamicPlugin = {
    schemaVersion: 1,
    tools: {
      [EXAMPLE_TOOL]: {
        inputSchema: { type: "object" },
        outputSchema: true,
        steps: [
          {
            id: "fetch",
            kind: "http.request",
            origin: { var: "$input.origin" },
            method: "GET",
            pathAndQuery: "/v1"
          }
        ],
        output: { var: "$steps.fetch" },
        idempotency: "forbidden"
      }
    },
    resources: {},
    triggers: []
  };
  await assert.rejects(
    () =>
      gateway.dispatch(caller, "validate", {
        manifest: example.manifest,
        plugin: dynamicPlugin,
        catalog: example.catalogJson
      }),
    (error) =>
      expectCode(error, DECLARATIVE_AI_ERROR_CODES.DYNAMIC_ORIGIN_FORBIDDEN)
  );
});

test("AI 示例目录只含声明式文件且 Manifest/plugin/夹具可编译模拟", async () => {
  const directory = resolve(root, AI_DIR);
  const files: string[] = [];
  const visit = async (path: string): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = resolve(path, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else files.push(absolute);
    }
  };
  await visit(directory);
  assert.ok(files.length > 0);
  for (const file of files) {
    assert.ok([".json", ".txt", ".md"].includes(extname(file)), `unexpected file: ${file}`);
    assert.equal(/\.(?:js|mjs|cjs|node|wasm)$/i.test(file), false);
  }

  const example = await loadExample();
  const manifest = validateManifest(example.manifest);
  const plugin = validateDeclarativePlugin(example.plugin, { packageId: manifest.id });
  const report = await simulateDeclarativePlugin({
    manifest,
    plugin,
    catalog: exampleCatalog(example),
    fixtures: example.fixtures,
    templates: example.templates
  });
  assert.equal(report.compiled, true);
  assert.equal(report.cases.length, 2);
  assert.ok(report.cases.every((item) => item.status === "ok" && item.matched));
});

test("模拟器构造失败时返回非零诊断而不是抛出任意执行", async () => {
  const example = await loadExample();
  const report = await simulateDeclarativePlugin({
    manifest: example.manifest,
    plugin: {
      schemaVersion: 1,
      tools: {
        [EXAMPLE_TOOL]: {
          inputSchema: { type: "object" },
          outputSchema: true,
          steps: [{ id: "bad", kind: "tool.invoke", toolId: "org.example.missing", input: null }],
          output: { var: "$steps.bad" },
          idempotency: "forbidden"
        }
      },
      resources: {},
      triggers: []
    },
    catalog: exampleCatalog(example),
    fixtures: example.fixtures
  });
  assert.equal(report.compiled, false);
  assert.ok(report.diagnostics.length > 0);
  assert.equal(report.cases.length, 0);
  assert.equal(report.safety.realSideEffects, false);
  assert.ok(report.diagnostics.every((item) => typeof item.code === "string"));
});