import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { installBasePackages } from "../apps/cli/src/base-packages.js";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { testPlugin } from "../apps/cli/src/plugin-kit/test.js";
import { PluginKernel } from "../packages/core/src/kernel.js";
import { root } from "./helpers.js";

test("契约 v1.2 注册 core.invoke 与 event.subscribe，纯计算骨架不再借用笔记权限", async () => {
  const capabilities = JSON.parse(
    await readFile(resolve(root, "contracts/v1/capabilities.json"), "utf8")
  ) as {
    contractVersion: string;
    permissions: Array<{ action: string; risk: string }>;
  };
  assert.equal(capabilities.contractVersion, "1.2.0");
  assert.equal(
    capabilities.permissions.find((item) => item.action === "core.invoke")?.risk,
    "none"
  );
  assert.ok(capabilities.permissions.some((item) => item.action === "event.subscribe"));

  const kernel = new PluginKernel();
  await installBasePackages(kernel, resolve(root, "contracts/v1"));
  assert.equal(kernel.registry.getPermission("core.invoke")?.risk, "none");
  assert.equal(kernel.registry.getPermission("event.subscribe")?.risk, "low");
  assert.equal(kernel.registry.getPackage("org.insertall.spec.tool")?.version, "1.1.0");
  assert.equal(kernel.registry.getPackage("org.insertall.spec.event")?.version, "1.1.0");

  const directory = await mkdtemp(join(tmpdir(), "mema-core-invoke-"));
  try {
    const pluginDirectory = join(directory, "hello");
    await scaffoldPlugin({ directory: pluginDirectory, publisher: "org.example" });
    const manifest = JSON.parse(
      await readFile(join(pluginDirectory, "manifest.json"), "utf8")
    ) as { permissions: unknown[]; provides: { tools: Array<{ permission: string }> } };
    assert.equal(manifest.provides.tools[0]?.permission, "core.invoke");
    assert.deepEqual(manifest.permissions, []);
    assert.equal((await testPlugin({ directory: pluginDirectory })).ok, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("core.invoke 不能掩盖外部资源读取", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-core-invoke-invalid-"));
  try {
    const pluginDirectory = join(directory, "invalid");
    await scaffoldPlugin({ directory: pluginDirectory, publisher: "org.example", name: "invalid" });
    const pluginPath = join(pluginDirectory, "plugin.json");
    const plugin = JSON.parse(await readFile(pluginPath, "utf8")) as {
      tools: Record<string, { steps: unknown[] }>;
    };
    const tool = plugin.tools["org.example.plugins.invalid.greet"];
    assert.ok(tool);
    tool.steps.unshift({
      id: "read",
      kind: "resource.read",
      resourceId: "org.insertall.plugins.notes.list",
      resource: "capability/org.insertall.plugins.notes.list"
    });
    await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`);

    const manifestPath = join(pluginDirectory, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      requires: Array<{ id: string; version: string }>;
      permissions: unknown[];
      provides: { tools: Array<{ sideEffect: string }> };
    };
    manifest.requires.push(
      { id: "org.insertall.spec.notes", version: "^1.0.0" },
      { id: "org.insertall.plugins.notes", version: "^0.1.0" }
    );
    manifest.permissions = [
      { action: "notes.read", resource: "capability/**", reason: "测试外部读取" }
    ];
    manifest.provides.tools[0]!.sideEffect = "read";
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = await testPlugin({ directory: pluginDirectory });
    const compile = report.checks.find((check) => check.name === "compile");
    assert.equal(compile?.status, "fail");
    assert.match(String(compile?.detail), /DECLARATIVE_CORE_INVOCATION_NOT_PURE/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
