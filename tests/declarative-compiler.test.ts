/**
 * 文件名: declarative-compiler.test.ts
 * 描述: M2-D02 静态编译器、能力/权限/副作用推导与 planDigest 稳定性测试。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { CapabilityRegistry } from "../packages/core/src/registry.js";
import {
  capabilityCatalogFromRegistry,
  compileDeclarativePlugin,
  type CapabilityCatalog,
  type CapabilityCatalogEvent,
  type CapabilityCatalogResource,
  type CapabilityCatalogTool,
  type CompileOptions
} from "../packages/declarative/src/compiler.js";
import { verifyPlanDigest, type DeclarativePlan } from "../packages/declarative/src/plan.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID
} from "../packages/spec/src/validate.js";
import type {
  DeclarativePlugin,
  DeclarativeStep,
  DeclarativeTool,
  EventDefinition,
  Manifest,
  ResourceDefinition,
  ToolDefinition
} from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

const RUN_TOOL = "org.test.plugins.digest.run";
const INNER_TOOL = "org.test.plugins.digest.inner";
const RESOURCE_ID = "org.test.plugins.digest.list";
const READ_TOOL = "org.other.tools.read";
const WRITE_TOOL = "org.other.tools.write";
const EXTERNAL_RESOURCE = "org.other.resources.notes";
const EXTERNAL_EVENT = "org.other.events.note";

function baseToolDefinition(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    id: RUN_TOOL,
    capabilityApi: "1.0",
    permission: "notes.read",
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
  resources?: ResourceDefinition[];
  events?: EventDefinition[];
}

function declarativeManifest(options: ManifestOptions = {}): Manifest {
  return {
    schemaVersion: 1,
    id: "org.test.plugins.digest",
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

function permission(action: string, resource: string): NonNullable<Manifest["permissions"]>[number] {
  return { action, resource, reason: "test" };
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
  idempotent: false,
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};

const externalResource: CapabilityCatalogResource = {
  id: EXTERNAL_RESOURCE,
  capabilityApi: "1.0",
  permission: "notes.read",
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};

const externalEvent: CapabilityCatalogEvent = {
  id: EXTERNAL_EVENT,
  capabilityApi: "1.0",
  packageId: "org.other.provider",
  packageVersion: "1.0.0"
};

interface CatalogParts {
  tools?: CapabilityCatalogTool[];
  resources?: CapabilityCatalogResource[];
  events?: CapabilityCatalogEvent[];
}

function catalog(parts: CatalogParts = {}): CapabilityCatalog {
  const tools = new Map((parts.tools ?? []).map((item) => [item.id, item]));
  const resources = new Map((parts.resources ?? []).map((item) => [item.id, item]));
  const events = new Map((parts.events ?? []).map((item) => [item.id, item]));
  return {
    getTool: (id) => tools.get(id),
    getResource: (id) => resources.get(id),
    getEvent: (id) => events.get(id)
  };
}

type CompileOverrides = Partial<Omit<CompileOptions, "manifest" | "catalog">>;

function compile(
  plugin: DeclarativePlugin,
  manifest: Manifest = declarativeManifest(),
  capabilities: CapabilityCatalog = catalog(),
  overrides: CompileOverrides = {}
): DeclarativePlan {
  return compileDeclarativePlugin(plugin, {
    manifest,
    catalog: capabilities,
    ...overrides
  });
}

function toolInvoke(toolId: string): DeclarativeStep {
  return { id: "call", kind: "tool.invoke", toolId, input: { var: "$input" } };
}

test("合法声明式插件生成不可变计划与稳定 planDigest", () => {
  const plugin = declarativePlugin();
  const plan = compile(plugin);

  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.tools), true);
  const tool = plan.tools[RUN_TOOL];
  assert.ok(tool);
  assert.equal(Object.isFrozen(tool), true);
  assert.equal(Object.isFrozen(tool.steps), true);
  assert.match(plan.planDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(verifyPlanDigest(plan), true);
  assert.equal(plan.planVersion, 1);
  assert.equal(tool.timeoutMs, 5000);
  assert.equal(tool.idempotency, "forbidden");

  assert.throws(() => {
    (plan as unknown as { hostApi: string }).hostApi = "2.0";
  }, TypeError);

  const originalStepCount = plugin.tools[RUN_TOOL]?.steps.length ?? -1;
  plugin.tools[RUN_TOOL]?.steps.push({ id: "extra", kind: "const", value: 2 });
  assert.equal(plan.tools[RUN_TOOL]?.steps.length, originalStepCount);
});

test("对象键顺序变化不改变 planDigest，篡改计划会被摘要校验发现", () => {
  const tool = baseDeclarativeTool();
  const pluginA = declarativePlugin({}, {
    tools: { [RUN_TOOL]: tool, [INNER_TOOL]: baseDeclarativeTool() }
  });
  const pluginB = declarativePlugin({}, {
    tools: { [INNER_TOOL]: baseDeclarativeTool(), [RUN_TOOL]: tool }
  });
  const manifestA = declarativeManifest({
    tools: [baseToolDefinition(), baseToolDefinition({ id: INNER_TOOL })]
  });
  const manifestB = declarativeManifest({
    tools: [baseToolDefinition({ id: INNER_TOOL }), baseToolDefinition()]
  });

  const planA = compile(pluginA, manifestA);
  const planB = compile(pluginB, manifestB);
  assert.equal(planA.planDigest, planB.planDigest);

  const repeated = compile(pluginA, manifestA);
  assert.equal(repeated.planDigest, planA.planDigest);

  const tampered = { ...planA, hostApi: "2.0" } as DeclarativePlan;
  assert.equal(verifyPlanDigest(tampered), false);
});

test("未注册 Tool 能力被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke("org.other.tools.missing")],
    output: { var: "$steps.call" }
  });

  assert.throws(
    () => compile(plugin, manifest),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_TOOL")
  );
});

test("未注册 Resource 能力被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plugin = declarativePlugin({
    steps: [
      { id: "load", kind: "resource.read", resourceId: "org.other.resources.missing", resource: "" }
    ],
    output: { var: "$steps.load" }
  });

  assert.throws(
    () => compile(plugin, manifest),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_RESOURCE")
  );
});

test("未注册 Event 主题被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [permission("event.subscribe", "event/**")]
  });
  const plugin = declarativePlugin({}, {
    triggers: [
      {
        id: "on_note",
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
    () => compile(plugin, manifest),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_EVENT")
  );
});

test("能力 Major 版本与宿主不兼容被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke(READ_TOOL)],
    output: { var: "$steps.call" }
  });

  assert.throws(
    () => compile(plugin, manifest, catalog({ tools: [{ ...readTool, capabilityApi: "2.0" }] })),
    (error) => expectCode(error, "DECLARATIVE_CAPABILITY_VERSION_INCOMPATIBLE")
  );
});

test("声明权限少于实际依赖被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke(READ_TOOL)],
    output: { var: "$steps.call" }
  });

  assert.throws(
    () => compile(plugin, manifest, catalog({ tools: [readTool] })),
    (error) => {
      assert.ok(expectCode(error, "DECLARATIVE_PERMISSION_MISSING"));
      assert.equal(typeof (error as { details?: { path?: unknown } }).details?.path, "string");
      return true;
    }
  );
});

test("严格模式下声明权限多于实际依赖被拒绝，非严格模式给警告", () => {
  const manifest = declarativeManifest({
    permissions: [
      permission("notes.read", "capability/**"),
      permission("event.subscribe", "event/**")
    ],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke(READ_TOOL)],
    output: { var: "$steps.call" }
  });

  assert.throws(
    () =>
      compile(plugin, manifest, catalog({ tools: [readTool] }), {
        strictPermissions: true
      }),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_EXCESSIVE")
  );

  const plan = compile(plugin, manifest, catalog({ tools: [readTool] }));
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0] ?? "", /event\.subscribe/);
});

test("未声明副作用却调用写能力被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.write", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "none" })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke(WRITE_TOOL)],
    output: { var: "$steps.call" },
    idempotency: "required"
  });

  assert.throws(
    () =>
      compile(plugin, manifest, catalog({ tools: [{ ...writeTool, idempotent: true }] })),
    (error) => expectCode(error, "DECLARATIVE_SIDE_EFFECT_UNDECLARED")
  );
});

test("写/外部副作用必须声明幂等要求", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.write", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "external", idempotent: false })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke(WRITE_TOOL)],
    output: { var: "$steps.call" }
  });

  assert.throws(
    () => compile(plugin, manifest, catalog({ tools: [writeTool] })),
    (error) => expectCode(error, "DECLARATIVE_IDEMPOTENCY_REQUIRED")
  );

  const plan = compile(
    declarativePlugin({
      steps: [toolInvoke(WRITE_TOOL)],
      output: { var: "$steps.call" },
      idempotency: "required"
    }),
    manifest,
    catalog({ tools: [writeTool] })
  );
  assert.equal(plan.tools[RUN_TOOL]?.idempotency, "required");
  assert.equal(plan.tools[RUN_TOOL]?.sideEffect, "write");
});

test("未知步骤引用和前向引用被拒绝", () => {
  const unknown = declarativePlugin({
    steps: [{ id: "render", kind: "transform", expression: { var: "$steps.missing" } }],
    output: { var: "$steps.render" }
  });
  assert.throws(
    () => compile(unknown),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_STEP_REFERENCE")
  );

  const forward = declarativePlugin({
    steps: [
      { id: "first", kind: "transform", expression: { var: "$steps.second" } },
      { id: "second", kind: "const", value: 2 }
    ],
    output: { var: "$steps.first" }
  });
  assert.throws(
    () => compile(forward),
    (error) => expectCode(error, "DECLARATIVE_STEP_REFERENCE_ORDER")
  );
});

test("输出表达式静态类型不匹配 outputSchema 被拒绝", () => {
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

test("远程 $ref 被拒绝且不会由编译器重新解释", () => {
  const plugin = declarativePlugin({
    outputSchema: {
      type: "object",
      properties: {
        value: { $ref: "https://evil.example/schema.json" }
      }
    }
  });
  assert.throws(
    () => compile(plugin),
    (error) => expectCode(error, "DECLARATIVE_REMOTE_REF_FORBIDDEN")
  );
});

test("动态、远程路径和非 HTTP Origin 均被拒绝", () => {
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

  const pathOrigin = {
    id: "req",
    kind: "http.request",
    origin: "https://api.example.com/v1",
    pathAndQuery: "/",
    method: "GET"
  } satisfies DeclarativeStep;
  assert.throws(
    () => compile(declarativePlugin({ steps: [pathOrigin], output: { var: "$steps.req" } })),
    (error) => expectCode(error, "DECLARATIVE_INVALID_PLUGIN")
  );

  const ftpOrigin = {
    id: "req",
    kind: "http.request",
    origin: "ftp://api.example.com",
    pathAndQuery: "/",
    method: "GET"
  } satisfies DeclarativeStep;
  assert.throws(
    () => compile(declarativePlugin({ steps: [ftpOrigin], output: { var: "$steps.req" } })),
    (error) => expectCode(error, "DECLARATIVE_INVALID_PLUGIN")
  );
});

test("HTTP 写步骤推导外部副作用与网络权限", () => {
  const manifest = declarativeManifest({
    permissions: [permission("network.request", "network/**")],
    tools: [baseToolDefinition({ sideEffect: "external", idempotent: true })]
  });
  const plugin = declarativePlugin({
    steps: [
      {
        id: "req",
        kind: "http.request",
        origin: "https://api.example.com",
        pathAndQuery: "/v1/items?q=1",
        method: "POST"
      }
    ],
    output: { var: "$steps.req" },
    idempotency: "required"
  });

  const plan = compile(plugin, manifest);
  const tool = plan.tools[RUN_TOOL];
  assert.ok(tool);
  assert.equal(tool.sideEffect, "external");
  const httpDependency = tool.dependencies.find((item) => item.kind === "http");
  assert.equal(httpDependency?.method, "POST");
  assert.equal(httpDependency?.origin, "https://api.example.com");
  assert.equal(tool.permissions[0]?.action, "network.request");
  assert.equal(tool.permissions[0]?.resource, "network/api.example.com");
});

test("本地声明式 Resource 可被读取并推导权限", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })],
    resources: [{ id: RESOURCE_ID, capabilityApi: "1.0", permission: "notes.read" }]
  });
  const plugin = declarativePlugin(
    {
      steps: [{ id: "load", kind: "resource.read", resourceId: RESOURCE_ID, resource: "" }],
      output: { var: "$steps.load" }
    },
    { resources: { [RESOURCE_ID]: { permission: "notes.read", value: [] } } }
  );

  const plan = compile(plugin, manifest);
  const dependency = plan.tools[RUN_TOOL]?.dependencies.find((item) => item.kind === "resource");
  assert.equal(dependency?.id, RESOURCE_ID);
  assert.equal(dependency?.sideEffect, "read");
});

test("合法事件 Trigger 推导主题依赖与订阅权限", () => {
  const manifest = declarativeManifest({
    permissions: [permission("event.subscribe", "event/**")]
  });
  const plugin = declarativePlugin({}, {
    triggers: [
      {
        id: "on_note",
        kind: "event",
        event: EXTERNAL_EVENT,
        filter: { op: "eq", args: [{ var: "$event.type" }, "note"] },
        tool: RUN_TOOL,
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: "serial",
        queueLimit: 16
      }
    ]
  });

  const plan = compile(plugin, manifest, catalog({ events: [externalEvent] }));
  assert.equal(plan.triggers.length, 1);
  assert.equal(plan.triggers[0]?.event, EXTERNAL_EVENT);
  assert.equal(plan.triggers[0]?.permissions[0]?.action, "event.subscribe");
  assert.equal(plan.triggers[0]?.permissions[0]?.resource, `event/${EXTERNAL_EVENT}`);
});

test("最小 CapabilityCatalog 可适配现有 CapabilityRegistry", () => {
  const registry = new CapabilityRegistry();
  registry.register(
    createPluginManifest({
      id: "org.other.provider",
      publisher: "org.other",
      provides: {
        tools: [
          {
            id: READ_TOOL,
            capabilityApi: "1.0",
            permission: "notes.read",
            interaction: "interactive",
            sideEffect: "read",
            idempotent: true
          }
        ],
        resources: [],
        events: []
      }
    })
  );

  const adapted = capabilityCatalogFromRegistry(registry);
  assert.equal(adapted.getTool(READ_TOOL)?.packageId, "org.other.provider");
  assert.equal(adapted.getResource(READ_TOOL), undefined);

  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [baseToolDefinition({ sideEffect: "read" })]
  });
  const plugin = declarativePlugin({
    steps: [toolInvoke(READ_TOOL)],
    output: { var: "$steps.call" }
  });
  assert.equal(compile(plugin, manifest, adapted).tools[RUN_TOOL]?.sideEffect, "read");
});

test("特性协商缺失被拒绝", () => {
  assert.throws(
    () =>
      compile(declarativePlugin(), declarativeManifest(), catalog(), {
        requiredFeatures: ["declarative-ui"],
        hostFeatures: ["other-feature"]
      }),
    (error) => expectCode(error, "DECLARATIVE_FEATURE_UNSUPPORTED")
  );
});

test("声明式 Tool 相互调用形成递归时被拒绝", () => {
  const manifest = declarativeManifest({
    permissions: [permission("notes.read", "capability/**")],
    tools: [
      baseToolDefinition(),
      baseToolDefinition({ id: INNER_TOOL })
    ]
  });
  const plugin = declarativePlugin({}, {
    tools: {
      [RUN_TOOL]: baseDeclarativeTool({
        steps: [toolInvoke(INNER_TOOL)],
        output: { var: "$steps.call" }
      }),
      [INNER_TOOL]: baseDeclarativeTool({
        steps: [toolInvoke(RUN_TOOL)],
        output: { var: "$steps.call" }
      })
    }
  });

  assert.throws(
    () => compile(plugin, manifest),
    (error) => expectCode(error, "DECLARATIVE_TOOL_RECURSION")
  );
});

test("声明式 Tool 与 Manifest 能力清单不一致被拒绝", () => {
  const manifest = declarativeManifest({
    tools: [baseToolDefinition({ id: INNER_TOOL })]
  });
  assert.throws(
    () => compile(declarativePlugin(), manifest),
    (error) => expectCode(error, "DECLARATIVE_TOOL_NOT_DECLARED")
  );
});