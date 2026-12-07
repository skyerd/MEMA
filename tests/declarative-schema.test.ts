/**
 * 文件名: declarative-schema.test.ts
 * 描述: M2-D01 声明式包 Manifest 与 plugin.json Schema/一致性负向测试。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin,
  validateManifest
} from "../packages/spec/src/validate.js";
import { clone, expectCode, root } from "./helpers.js";

type Json = any;

function createDeclarativeManifest(): Json {
  return {
    schemaVersion: 1,
    id: "org.test.plugins.digest",
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: {
      id: DECLARATIVE_RUNTIME_ID,
      version: "^1.0.0"
    },
    entry: {
      module: "plugin.json",
      format: DECLARATIVE_ENTRY_FORMAT
    },
    permissions: [
      {
        action: "notes.read",
        resource: "workspace/notes/**",
        reason: "读取需要汇总的笔记"
      }
    ],
    provides: {
      tools: [
        {
          id: "org.test.plugins.digest.run",
          capabilityApi: "1.0",
          permission: "notes.read",
          interaction: "interactive",
          sideEffect: "read",
          idempotent: true
        }
      ],
      resources: [
        {
          id: "org.test.plugins.digest.list",
          capabilityApi: "1.0",
          permission: "notes.read"
        }
      ],
      events: []
    }
  };
}

function createDeclarativePlugin(): Json {
  return {
    schemaVersion: 1,
    tools: {
      "org.test.plugins.digest.run": {
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        steps: [
          {
            id: "load",
            kind: "resource.read",
            resourceId: "org.test.plugins.digest.list",
            resource: ""
          },
          {
            id: "render",
            kind: "prompt.render",
            template: "templates/summary.txt",
            vars: { text: { var: "$steps.load" } }
          }
        ],
        output: { var: "$steps.render" }
      }
    },
    resources: {
      "org.test.plugins.digest.list": {
        permission: "notes.read",
        value: []
      }
    },
    triggers: [
      {
        id: "on_note",
        kind: "event",
        event: "org.test.plugins.digest.note-created",
        tool: "org.test.plugins.digest.run",
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: "serial",
        queueLimit: 16
      }
    ]
  };
}

const PACKAGE_ID = "org.test.plugins.digest";

function validatePlugin(input: unknown): Json {
  return validateDeclarativePlugin(input, { packageId: PACKAGE_ID });
}

test("合法声明式 Manifest 与 plugin.json 通过", () => {
  const manifest = createDeclarativeManifest();
  const plugin = createDeclarativePlugin();
  assert.equal(validateManifest(manifest).id, manifest.id);
  assert.equal(validatePlugin(plugin).schemaVersion, 1);
});

test("现有 local Worker 插件 Manifest 保持通过", () => {
  const local = {
    schemaVersion: 1,
    id: "org.test.plugins.local",
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: "org.insertall.runtime.local", version: "^1.0.0" },
    entry: { module: "src/index.js" },
    provides: { tools: [], resources: [], events: [] }
  };
  assert.equal(validateManifest(local).runtime?.id, "org.insertall.runtime.local");
});

test("声明式 Manifest 缺 plugin.json 或错误 format 被拒绝", () => {
  const notJson = clone(createDeclarativeManifest());
  notJson.entry.module = "src/index.js";
  assert.throws(() => validateManifest(notJson), (error) => expectCode(error, "DECLARATIVE_ENTRY_INVALID"));

  const nestedJson = clone(createDeclarativeManifest());
  nestedJson.entry.module = "src/plugin.json";
  assert.throws(() => validateManifest(nestedJson), (error) => expectCode(error, "DECLARATIVE_ENTRY_INVALID"));

  const badFormat = clone(createDeclarativeManifest());
  badFormat.entry.format = "insertall-declarative-v2";
  assert.throws(() => validateManifest(badFormat), (error) => expectCode(error, "INVALID_MANIFEST"));

  const missingFormat = clone(createDeclarativeManifest());
  delete missingFormat.entry.format;
  assert.throws(() => validateManifest(missingFormat), (error) => expectCode(error, "DECLARATIVE_FORMAT_INVALID"));

  const localWithDeclarativeFormat = clone(createDeclarativeManifest());
  localWithDeclarativeFormat.runtime.id = "org.insertall.runtime.local";
  assert.throws(
    () => validateManifest(localWithDeclarativeFormat),
    (error) => expectCode(error, "DECLARATIVE_RUNTIME_MISMATCH")
  );
});

test("声明式入口不允许路径穿越", () => {
  const traversal = clone(createDeclarativeManifest());
  traversal.entry.module = "../plugin.json";
  assert.throws(() => validateManifest(traversal), (error) => expectCode(error, "DECLARATIVE_ENTRY_INVALID"));
});

test("重复步骤 ID 被拒绝且跨嵌套步骤全局唯一", () => {
  const duplicated = clone(createDeclarativePlugin());
  duplicated.tools[`${PACKAGE_ID}.run`].steps.push({
    id: "load",
    kind: "const",
    value: 1
  });
  assert.throws(
    () => validatePlugin(duplicated),
    (error) => expectCode(error, "DECLARATIVE_DUPLICATE_STEP_ID")
  );

  const nestedDuplicate = clone(createDeclarativePlugin());
  nestedDuplicate.tools[`${PACKAGE_ID}.run`].steps.push({
    id: "branch",
    kind: "if",
    when: true,
    then: [{ id: "load", kind: "const", value: 2 }]
  });
  assert.throws(
    () => validatePlugin(nestedDuplicate),
    (error) => expectCode(error, "DECLARATIVE_DUPLICATE_STEP_ID")
  );
});

test("远程 $ref 被拒绝，本地 $ref 不拦截", () => {
  const remote = clone(createDeclarativePlugin());
  remote.tools[`${PACKAGE_ID}.run`].outputSchema = {
    $ref: "https://evil.example.com/schema.json"
  };
  assert.throws(
    () => validatePlugin(remote),
    (error) => expectCode(error, "DECLARATIVE_REMOTE_REF_FORBIDDEN")
  );

  const relative = clone(createDeclarativePlugin());
  relative.tools[`${PACKAGE_ID}.run`].inputSchema = { $ref: "schemas/input.json" };
  assert.throws(
    () => validatePlugin(relative),
    (error) => expectCode(error, "DECLARATIVE_REMOTE_REF_FORBIDDEN")
  );

  const localRef = clone(createDeclarativePlugin());
  localRef.tools[`${PACKAGE_ID}.run`].inputSchema = { $ref: "#/$defs/input" };
  assert.doesNotThrow(() => validatePlugin(localRef));
});

test("动态 Tool/Resource/Origin 与非法 origin 被拒绝", () => {
  const dynamicTool = clone(createDeclarativePlugin());
  dynamicTool.tools[`${PACKAGE_ID}.run`].steps = [
    { id: "call", kind: "tool.invoke", toolId: { var: "$input.tool" }, input: "" }
  ];
  assert.throws(
    () => validatePlugin(dynamicTool),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const dynamicResource = clone(createDeclarativePlugin());
  dynamicResource.tools[`${PACKAGE_ID}.run`].steps = [
    {
      id: "read",
      kind: "resource.read",
      resourceId: { var: "$input.resource" },
      resource: ""
    }
  ];
  assert.throws(
    () => validatePlugin(dynamicResource),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const badOrigin = clone(createDeclarativePlugin());
  badOrigin.tools[`${PACKAGE_ID}.run`].steps = [
    {
      id: "fetch",
      kind: "http.request",
      origin: "https://user:pass@example.com",
      pathAndQuery: "",
      method: "GET"
    }
  ];
  assert.throws(
    () => validatePlugin(badOrigin),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );
});

test("静态 origin 合法时通过", () => {
  const plugin = clone(createDeclarativePlugin());
  plugin.tools[`${PACKAGE_ID}.run`].steps = [
    {
      id: "fetch",
      kind: "http.request",
      origin: "https://api.example.com",
      pathAndQuery: "/v1/items",
      method: "GET"
    }
  ];
  assert.doesNotThrow(() => validatePlugin(plugin));
});

test("预算字段与步骤/表达式上限生效，且不发生类型强转", () => {
  const tooLongTimeout = clone(createDeclarativePlugin());
  tooLongTimeout.tools[`${PACKAGE_ID}.run`].timeoutMs = 6000;
  assert.throws(
    () => validatePlugin(tooLongTimeout),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const stringTimeout = clone(createDeclarativePlugin());
  stringTimeout.tools[`${PACKAGE_ID}.run`].timeoutMs = "1000";
  assert.throws(
    () => validatePlugin(stringTimeout),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const tooManySteps = clone(createDeclarativePlugin());
  tooManySteps.tools[`${PACKAGE_ID}.run`].steps = Array.from({ length: 33 }, (_, index) => ({
    id: `s${index}`,
    kind: "const",
    value: index
  }));
  assert.throws(
    () => validatePlugin(tooManySteps),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );

  let expression: Json = { var: "$input" };
  for (let index = 0; index < 17; index += 1) {
    expression = { get: expression, path: ["a"] };
  }
  const deepExpression = clone(createDeclarativePlugin());
  deepExpression.tools[`${PACKAGE_ID}.run`].steps = [
    { id: "deep", kind: "transform", expression }
  ];
  assert.throws(
    () => validatePlugin(deepExpression),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
});

test("if 嵌套超过 8 层被拒绝", () => {
  let step: Json = { id: "leaf", kind: "const", value: 0 };
  for (let index = 0; index < 9; index += 1) {
    step = { id: `if${index}`, kind: "if", when: true, then: [step] };
  }
  const plugin = clone(createDeclarativePlugin());
  plugin.tools[`${PACKAGE_ID}.run`].steps = [step];
  assert.throws(
    () => validatePlugin(plugin),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
});

test("输出 Schema 基本校验与默认值不注入", () => {
  const badOutput = clone(createDeclarativePlugin());
  badOutput.tools[`${PACKAGE_ID}.run`].outputSchema = "object";
  assert.throws(
    () => validatePlugin(badOutput),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const badType = clone(createDeclarativePlugin());
  badType.tools[`${PACKAGE_ID}.run`].outputSchema = { type: 123 };
  assert.throws(
    () => validatePlugin(badType),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );

  const validated = validatePlugin(clone(createDeclarativePlugin()));
  assert.equal("timeoutMs" in validated.tools[`${PACKAGE_ID}.run`], false);
  assert.equal("idempotency" in validated.tools[`${PACKAGE_ID}.run`], false);
});

test("危险属性访问和模板路径被拒绝", () => {
  const proto = clone(createDeclarativePlugin());
  proto.tools[`${PACKAGE_ID}.run`].steps = [
    { id: "danger", kind: "transform", expression: { var: "$input.__proto__.polluted" } }
  ];
  assert.throws(
    () => validatePlugin(proto),
    (error) => expectCode(error, "DECLARATIVE_UNSAFE_PROPERTY")
  );

  const traversalTemplate = clone(createDeclarativePlugin());
  traversalTemplate.tools[`${PACKAGE_ID}.run`].steps = [
    {
      id: "render",
      kind: "prompt.render",
      template: "templates/a/../../secrets.txt",
      vars: {}
    }
  ];
  assert.throws(
    () => validatePlugin(traversalTemplate),
    (error) => expectCode(error, "DECLARATIVE_UNSAFE_PATH")
  );

  const dangerousGet = clone(createDeclarativePlugin());
  dangerousGet.tools[`${PACKAGE_ID}.run`].steps = [
    {
      id: "danger",
      kind: "transform",
      expression: { get: { var: "$input" }, path: ["constructor"] }
    }
  ];
  assert.throws(
    () => validatePlugin(dangerousGet),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );
});

test("Trigger 引用未知 tool 或事件/定时字段混用被拒绝", () => {
  const unknownTool = clone(createDeclarativePlugin());
  unknownTool.triggers[0].tool = "org.test.plugins.digest.missing";
  assert.throws(
    () => validatePlugin(unknownTool),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_TRIGGER_TOOL")
  );

  const mixed = clone(createDeclarativePlugin());
  mixed.triggers[0].schedule = "0 * * * *";
  assert.throws(
    () => validatePlugin(mixed),
    (error) => expectCode(error, "INVALID_DECLARATIVE_PLUGIN")
  );
});

test("declarative-plugin.schema.json 自身只使用本地 $ref", async () => {
  const schema = JSON.parse(
    await readFile(resolve(root, "packages/spec/schemas/declarative-plugin.schema.json"), "utf8")
  ) as Json;
  const refs: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") refs.push(child);
      else walk(child);
    }
  };
  walk(schema);
  assert.ok(refs.length > 0);
  for (const ref of refs) assert.ok(ref.startsWith("#/"), ref);
});
