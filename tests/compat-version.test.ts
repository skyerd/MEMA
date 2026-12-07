/**
 * 兼容性验收：宿主升级不打断旧插件，插件也不能越界使用宿主没有的能力。
 *
 * 这里只测"跨版本"这一件事，不重复测编译器的常规行为：
 * 1. 旧插件（coreApi 1.0）在新宿主（hostApi 1.1）上照常编译。
 * 2. 插件引用比宿主更新的能力（能力 1.2 / 宿主 1.0）必须被拒，
 *    否则插件会按新语义调用、宿主按旧语义执行。
 * 3. `x-` 元数据可以随便带，且不改变编译产物。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog,
  type CapabilityCatalogTool
} from "../packages/declarative/src/compiler.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin
} from "../packages/spec/src/validate.js";
import type { DeclarativePlugin, Manifest, ToolDefinition } from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

const RUN_TOOL = "org.test.plugins.compat.run";
const EXTERNAL_TOOL = "org.other.tools.counter";

function manifest(overrides: Partial<Manifest> = {}): Manifest {
  const tool: ToolDefinition = {
    id: RUN_TOOL,
    capabilityApi: "1.0",
    permission: "notes.read",
    interaction: "interactive",
    sideEffect: "read",
    idempotent: true
  };
  return createPluginManifest({
    id: "org.test.plugins.compat",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [{ action: "notes.read", resource: "capability/**", reason: "调用计数工具" }],
    provides: { tools: [tool], resources: [], events: [] },
    ...overrides
  });
}

function plugin(extra: Record<string, unknown> = {}): DeclarativePlugin {
  return {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        steps: [{ id: "call", kind: "tool.invoke", toolId: EXTERNAL_TOOL, input: { var: "$input" } }],
        output: { object: { value: { var: "$steps.call" } } }
      }
    },
    resources: {},
    triggers: [],
    ...(extra as Partial<DeclarativePlugin>)
  } as DeclarativePlugin;
}

function catalog(capabilityApi: string): CapabilityCatalog {
  const tool: CapabilityCatalogTool = {
    id: EXTERNAL_TOOL,
    capabilityApi,
    permission: "notes.read",
    sideEffect: "read",
    idempotent: true,
    packageId: "org.other.provider",
    packageVersion: "1.0.0"
  };
  const tools = new Map([[tool.id, tool]]);
  return {
    getTool: (id) => tools.get(id),
    getResource: () => undefined,
    getEvent: () => undefined
  };
}

test("旧插件在新宿主上照常编译：coreApi 1.0 不因宿主升到 1.1 失效", () => {
  const plan = compileDeclarativePlugin(plugin(), {
    manifest: manifest({ coreApi: "1.0" }),
    catalog: catalog("1.0"),
    hostApi: "1.1"
  });
  assert.ok(plan.tools[RUN_TOOL]);
  assert.equal(plan.hostApi, "1.1");
});

test("能力接口比宿主新时拒绝：插件不能按没实现过的语义调用", () => {
  assert.throws(
    () =>
      compileDeclarativePlugin(plugin(), {
        manifest: manifest(),
        catalog: catalog("1.2"),
        hostApi: "1.0"
      }),
    (error: unknown) => expectCode(error, "DECLARATIVE_CAPABILITY_VERSION_INCOMPATIBLE")
  );
});

test("能力接口与宿主同版本时通过，主版本不同则拒绝", () => {
  const ok = compileDeclarativePlugin(plugin(), {
    manifest: manifest(),
    catalog: catalog("1.1"),
    hostApi: "1.1"
  });
  assert.ok(ok.tools[RUN_TOOL]);

  assert.throws(
    () =>
      compileDeclarativePlugin(plugin(), {
        manifest: manifest(),
        catalog: catalog("2.0"),
        hostApi: "1.0"
      }),
    (error: unknown) => expectCode(error, "DECLARATIVE_CAPABILITY_VERSION_INCOMPATIBLE")
  );
});

test("x- 元数据在 plugin.json 任意层级都被接受，且不改变编译产物", () => {
  const withMeta = plugin({
    "x-author-note": "给我自己看的备注",
    tools: {
      [RUN_TOOL]: {
        "x-why": "调用外部计数器",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        steps: [{ id: "call", kind: "tool.invoke", toolId: EXTERNAL_TOOL, input: { var: "$input" } }],
        output: { object: { value: { var: "$steps.call" } } }
      }
    }
  });

  // Schema 层接受
  assert.doesNotThrow(() => validateDeclarativePlugin(withMeta));

  const base = compileDeclarativePlugin(plugin(), {
    manifest: manifest(),
    catalog: catalog("1.0"),
    hostApi: "1.0"
  });
  const annotated = compileDeclarativePlugin(withMeta, {
    manifest: manifest(),
    catalog: catalog("1.0"),
    hostApi: "1.0"
  });
  assert.equal(
    annotated.planDigest,
    base.planDigest,
    "元数据不参与编译，planDigest 必须一致（否则同一份逻辑会因注释产生不同指纹）"
  );
});

test("拼错的字段仍然被拒：放宽 x- 不等于放过手误", () => {
  const typo = plugin({ resource: {} } as unknown as Record<string, unknown>);
  assert.throws(
    () => validateDeclarativePlugin(typo),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      return true;
    }
  );
});
