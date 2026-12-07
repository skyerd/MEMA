import assert from "node:assert/strict";
import test from "node:test";
import { installBasePackages, activateBuiltinPlugins } from "../apps/cli/src/base-packages.js";
import { PluginKernel } from "../packages/core/src/kernel.js";
import { createDeclarativeRuntimeAdapter } from "../packages/declarative/src/runtime.js";
import type {
  DeclarativePlugin,
  DeclarativeStep,
  Manifest
} from "../packages/spec/src/types.js";
import { expectCode, readJsonFile } from "./helpers.js";

const RESOURCE_ID = "org.example.plugins.declarative-brief.dynamic-summary";

async function fixture(steps?: DeclarativeStep[], resourceId = RESOURCE_ID): Promise<PluginKernel> {
  const kernel = new PluginKernel({ declarativeRuntime: createDeclarativeRuntimeAdapter() });
  const manifests = await installBasePackages(kernel, "contracts/v1");
  await activateBuiltinPlugins(kernel, manifests);
  const manifest = await readJsonFile<Manifest>(
    "examples/plugins/declarative-brief/manifest.json"
  );
  const plugin = await readJsonFile<DeclarativePlugin>(
    "examples/plugins/declarative-brief/plugin.json"
  );
  manifest.provides!.resources!.push({
    id: resourceId,
    capabilityApi: "1.0",
    permission: "tasks.read",
    description: "每次读取时计算的任务统计"
  });
  plugin.resources![resourceId] = {
    schema: { type: "object" },
    read: {
      steps: steps ?? [
        {
          id: "read",
          kind: "resource.read",
          resourceId: "org.insertall.plugins.tasks.summary",
          resource: ""
        }
      ],
      output: { var: `$steps.${steps?.[0]?.id ?? "read"}` },
      timeoutMs: 1000
    }
  };
  kernel.installDeclarative(manifest, { plugin });
  for (const permission of manifest.permissions ?? []) {
    kernel.grantPermission(manifest.id, permission);
  }
  await kernel.activate(manifest.id);
  return kernel;
}

test("动态 Resource 复用声明式计划，每次读取都获得最新任务统计", async () => {
  const kernel = await fixture();
  const read = () =>
    kernel.readResource({
      resourceId: RESOURCE_ID,
      resource: `capability/${RESOURCE_ID}`,
      caller: { kind: "host", id: "host:dynamic-resource-test" }
    }) as Promise<{ total: number; open: number }>;
  assert.equal((await read()).total, 0);
  await kernel.invokeTool({
    toolId: "org.insertall.plugins.tasks.create",
    input: { title: "动态资源" },
    caller: { kind: "host", id: "host:dynamic-resource-test" }
  });
  const updated = await read();
  assert.equal(updated.total, 1);
  assert.equal(updated.open, 1);
});

test("动态 Resource 的 read 计划不能包含写副作用", async () => {
  await assert.rejects(
    () =>
      fixture([
        {
          id: "write",
          kind: "tool.invoke",
          toolId: "org.insertall.plugins.tasks.create",
          input: { object: { title: "不允许" } }
        }
      ]),
    (error) => expectCode(error, "DECLARATIVE_RESOURCE_READ_ONLY")
  );
});

test("Tool 与动态 Resource 同名时编译拒绝，不会发生分派混淆", async () => {
  await assert.rejects(
    () => fixture(undefined, "org.example.plugins.declarative-brief.render"),
    (error) => expectCode(error, "DECLARATIVE_CAPABILITY_ID_CONFLICT")
  );
});
