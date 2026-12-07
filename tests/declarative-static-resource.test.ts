/**
 * 声明式资源"只允许静态值"的边界验收。
 *
 * 契约 v1 不做可计算资源：`resources.*.value` 编译期算一次，之后原样展示。
 * 这里锁定两件事：
 * 1. 看起来想被求值的写法（模板占位、`$dynamic` 之类的计算键）必须编译期报错，
 *    而不是当普通字符串存下来、最后在面板上显示字面量；
 * 2. 正常文本（花括号、美元符号、`$` 开头但非占位）不能被误伤。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog
} from "../packages/declarative/src/compiler.js";
import { DECLARATIVE_ERROR_CODES } from "../packages/declarative/src/errors.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID
} from "../packages/spec/src/validate.js";
import type {
  DeclarativePlugin,
  JsonValue,
  Manifest,
  ResourceDefinition,
  ToolDefinition
} from "../packages/spec/src/types.js";
import { expectCode } from "./helpers.js";

const TOOL_ID = "org.test.plugins.report.render";
const RESOURCE_ID = "org.test.plugins.report.items";

const manifest: Manifest = {
  schemaVersion: 1,
  id: "org.test.plugins.report",
  version: "0.1.0",
  kind: "plugin",
  publisher: "org.test",
  coreApi: "1.0",
  runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
  entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
  permissions: [],
  provides: {
    tools: [
      {
        id: TOOL_ID,
        capabilityApi: "1.0",
        permission: "notes.read",
        interaction: "interactive",
        sideEffect: "none",
        idempotent: true
      } satisfies ToolDefinition
    ],
    resources: [
      { id: RESOURCE_ID, capabilityApi: "1.0", permission: "notes.read" } satisfies ResourceDefinition
    ],
    events: []
  }
};

const catalog: CapabilityCatalog = {
  getTool: () => undefined,
  getResource: () => undefined,
  getEvent: () => undefined
};

function pluginWithValue(value: JsonValue): DeclarativePlugin {
  return {
    schemaVersion: 1,
    tools: {
      [TOOL_ID]: {
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        steps: [{ id: "seed", kind: "const", value: { ok: true } }],
        output: { object: { seed: { var: "$steps.seed" } } }
      }
    },
    resources: { [RESOURCE_ID]: { value } },
    triggers: []
  };
}

function compileResources(value: JsonValue) {
  return compileDeclarativePlugin(pluginWithValue(value), { manifest, catalog });
}

function rejects(value: JsonValue, expectedPath: string): void {
  assert.throws(
    () => compileResources(value),
    (error: unknown) => {
      assert.ok(
        expectCode(error, DECLARATIVE_ERROR_CODES.RESOURCE_NOT_STATIC),
        `expected DECLARATIVE_RESOURCE_NOT_STATIC, got ${String(error)}`
      );
      const details = (error as { details: Record<string, unknown> }).details;
      assert.equal(details.path, expectedPath);
      return true;
    }
  );
}

test("静态资源：纯数据编译通过，值原样进入计划", () => {
  const value = [
    { title: "周报", status: "ready" },
    { title: "月报", status: "draft" }
  ];
  const plan = compileResources(value);
  assert.deepEqual(plan.resources[RESOURCE_ID]?.value, value);
});

test("静态资源：模板占位编译期拒绝，不再静默存成字面量", () => {
  rejects("{{ steps.seed.ok }}", `#/resources/${RESOURCE_ID}/value`);
  rejects("生成于 ${today}", `#/resources/${RESOURCE_ID}/value`);
});

test("静态资源：计算键由 Schema 先行拒绝，编译器再兜一层", () => {
  // 第一道：`plugin.json` Schema 的 jsonValue 只允许 [A-Za-z_] 开头的键，
  // `$dynamic` 连 Schema 都过不了，不会走到编译器。
  assert.throws(
    () => compileResources({ $dynamic: "org.test.plugins.report.items" }),
    (error: unknown) => expectCode(error, DECLARATIVE_ERROR_CODES.INVALID_PLUGIN)
  );
});

test("静态资源：模板占位在任意深度都被拒绝，路径精确到位置", () => {
  rejects(
    { list: [{ title: "{{ steps.seed.ok }}" }] },
    `#/resources/${RESOURCE_ID}/value/list/0/title`
  );
  rejects(
    { groups: [["a", "${x}"]] },
    `#/resources/${RESOURCE_ID}/value/groups/0/1`
  );
});

test("静态资源：正常文本不被误伤", () => {
  const value = {
    note: "预算 $5，说明见 {附录}",
    amount: 5,
    tags: ["a$b", "c{d}"],
    nested: { empty: null }
  };
  const plan = compileResources(value);
  assert.deepEqual(plan.resources[RESOURCE_ID]?.value, value);
});

test("静态资源：不写 value 的资源照常通过（只声明描述与权限）", () => {
  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [TOOL_ID]: {
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        steps: [{ id: "seed", kind: "const", value: { ok: true } }],
        output: { object: { seed: { var: "$steps.seed" } } }
      }
    },
    resources: { [RESOURCE_ID]: { description: "只描述，不给值" } },
    triggers: []
  };
  const plan = compileDeclarativePlugin(plugin, { manifest, catalog });
  assert.equal(plan.resources[RESOURCE_ID]?.value, undefined);
});
