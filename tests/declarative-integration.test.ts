/**
 * 文件名: declarative-integration.test.ts
 * 描述: M2-D04 集成验收：声明式装配、示例插件无任意代码、Resource 只读/分页、UI 动作约束、权限差异与 M1 Demo 不回归。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import {
  activateApplication,
  prepareApplication,
  runDemo
} from "../apps/cli/src/application.js";
import {
  DECLARATIVE_RESOURCE_ERROR_CODES,
  DeclarativeResourceService,
  assertResourceReadOnly
} from "../packages/declarative/src/resources.js";
import {
  DECLARATIVE_UI_ERROR_CODES,
  DeclarativeUiBinder,
  type DeclarativeUiQueryPort
} from "../packages/declarative/src/ui-bindings.js";
import { DECLARATIVE_RUNTIME_ID } from "../packages/spec/src/validate.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { clone, expectCode, readJsonFile, root } from "./helpers.js";

const CATALOG = resolve(root, "examples/catalog.declarative.json");
const PROFILE = resolve(root, "examples/profiles/declarative.profile.json");
const DIGEST_ID = "org.example.plugins.declarative-digest";
const DIGEST_RUN = `${DIGEST_ID}.run`;
const NOTES_TOOL = "org.insertall.plugins.notes.create";
const DIGEST_DIR = resolve(root, "examples/plugins/declarative-digest");

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(absolute)));
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
  return files;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2));
  }
  return false;
}

test("示例声明式插件只包含声明式文件，无 JS/WASM/原生代码", async () => {
  const files = await listFiles(DIGEST_DIR);
  assert.ok(files.length > 0);
  const allowed = new Set([".json", ".txt", ".md"]);
  for (const file of files) {
    assert.ok(
      allowed.has(extname(file)),
      `声明式示例插件不应包含可执行文件：${file}`
    );
    assert.equal(/\.(js|mjs|cjs|node|wasm)$/i.test(file), false, `不应包含代码文件：${file}`);
  }
  const plugin = JSON.parse(await readFile(resolve(DIGEST_DIR, "plugin.json"), "utf8")) as {
    schemaVersion: number;
    tools: Record<string, unknown>;
  };
  assert.equal(plugin.schemaVersion, 1);
  assert.ok(Object.keys(plugin.tools).length >= 1);
  const manifest = await readJsonFile<Manifest>("examples/plugins/declarative-digest/manifest.json");
  assert.equal(manifest.runtime?.id, DECLARATIVE_RUNTIME_ID);
});

test("声明式 runtime 仅在 manifest.runtime=declarative 时启用，M1 local 插件保持原路径", async () => {
  const application = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: PROFILE,
    autoGrant: true
  });
  await activateApplication(application);
  const notesManifest = application.kernel.registry.getPackage("org.insertall.plugins.notes")!;
  const digestManifest = application.kernel.registry.getPackage(DIGEST_ID)!;
  assert.equal(application.kernel.isDeclarativePackage(notesManifest), false);
  assert.equal(application.kernel.isDeclarativePackage(digestManifest), true);
  assert.equal(application.kernel.getState("org.insertall.plugins.notes"), "active");
  assert.equal(application.kernel.getState(DIGEST_ID), "active");
});

test("声明式示例可读取笔记、渲染摘要模板并产出通知", async () => {
  const application = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: PROFILE,
    autoGrant: true
  });
  await activateApplication(application);
  const title = "声明式摘要集成用例";
  await application.kernel.invokeTool({
    toolId: NOTES_TOOL,
    input: { title },
    caller: { kind: "host", id: "host:integration" }
  });
  const output = (await application.kernel.invokeTool({
    toolId: DIGEST_RUN,
    input: {},
    caller: { kind: "host", id: "host:integration" }
  })) as { title: string; body: string; status: string };
  assert.equal(output.title, "每日摘要");
  assert.equal(output.status, "ready");
  assert.match(output.body, /声明式摘要集成用例/);
  assert.match(output.body, /共 1 条笔记/);
});

test("事件触发在授权后自动执行；停用与卸载后不再触发", async () => {
  const application = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: PROFILE,
    autoGrant: true
  });
  await activateApplication(application);

  const beforeCreate = application.kernel.permissions.getAuditTrail().length;
  await application.kernel.invokeTool({
    toolId: NOTES_TOOL,
    input: { title: "触发笔记 A" },
    caller: { kind: "host", id: "host:integration" }
  });
  const triggered = await waitFor(() =>
    application.kernel.permissions
      .getAuditTrail()
      .slice(beforeCreate)
      .some((entry) => entry.action === "notes.read" && entry.resource.includes("notes.list"))
  );
  assert.equal(triggered, true, "创建笔记后事件触发应读取笔记资源");

  await application.kernel.deactivate(DIGEST_ID);
  const beforeDeactivated = application.kernel.permissions.getAuditTrail().length;
  await application.kernel.invokeTool({
    toolId: NOTES_TOOL,
    input: { title: "停用后的笔记" },
    caller: { kind: "host", id: "host:integration" }
  });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  const afterDeactivate = application.kernel.permissions
    .getAuditTrail()
    .slice(beforeDeactivated)
    .filter((entry) => entry.action === "notes.read" && entry.resource.includes("notes.list"));
  assert.equal(afterDeactivate.length, 0, "停用后不应再有触发的资源读取");

  const second = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: PROFILE,
    autoGrant: true
  });
  await activateApplication(second);
  await second.kernel.uninstall(DIGEST_ID);
  const beforeUninstall = second.kernel.permissions.getAuditTrail().length;
  await second.kernel.invokeTool({
    toolId: NOTES_TOOL,
    input: { title: "卸载后的笔记" },
    caller: { kind: "host", id: "host:integration" }
  });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  const afterUninstall = second.kernel.permissions
    .getAuditTrail()
    .slice(beforeUninstall)
    .filter((entry) => entry.action === "notes.read" && entry.resource.includes("notes.list"));
  assert.equal(afterUninstall.length, 0, "卸载后不应再有触发的资源读取");
});

test("权限差异：未授权事件订阅无法激活；部分授权时执行被拒绝", async () => {
  const denied = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: PROFILE,
    autoGrant: false
  });
  await assert.rejects(
    activateApplication(denied),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );

  const partial = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: PROFILE,
    autoGrant: false
  });
  partial.kernel.grantPermission(DIGEST_ID, {
    action: "event.subscribe",
    resource: "event/**",
    reason: "仅授权事件订阅"
  });
  await activateApplication(partial);
  await assert.rejects(
    partial.kernel.invokeTool({
      toolId: DIGEST_RUN,
      input: {},
      caller: { kind: "host", id: "host:integration" }
    }),
    (error) => expectCode(error, "DECLARATIVE_PERMISSION_DENIED")
  );
});

test("Resource 只读、分页与输出大小限制", async () => {
  const service = new DeclarativeResourceService({
    resources: {
      "org.test.res.list": { value: [1, 2, 3, 4, 5] },
      "org.test.res.big": { value: "x".repeat(200) }
    },
    policy: { defaultLimit: 2, maxLimit: 4, maxBytes: 150 }
  });

  const page = await service.query("org.test.res.list", { offset: 1, limit: 2 });
  assert.deepEqual(page.items, [2, 3]);
  assert.equal(page.total, 5);
  assert.equal(page.hasMore, true);

  const slice = await service.read("org.test.res.list", { offset: 1, limit: 2 });
  assert.deepEqual(slice, [2, 3]);

  // 只读：返回值为深拷贝，修改不影响底层数据。
  assert.ok(Array.isArray(slice));
  (slice as unknown[]).push(999);
  const again = await service.read("org.test.res.list", { offset: 0, limit: 2 });
  assert.deepEqual(again, [1, 2]);

  await assert.rejects(
    service.read("org.test.res.big", null),
    (error) => expectCode(error, DECLARATIVE_RESOURCE_ERROR_CODES.OUTPUT_TOO_LARGE)
  );
  await assert.rejects(
    service.read("org.test.res.missing", null),
    (error) => expectCode(error, DECLARATIVE_RESOURCE_ERROR_CODES.UNKNOWN)
  );
  assert.throws(
    () => assertResourceReadOnly("write"),
    (error) => expectCode(error, DECLARATIVE_RESOURCE_ERROR_CODES.READ_ONLY_VIOLATION)
  );
});

test("UI 动作只能调用声明 Tool；脚本注入被拒绝；resource-list 通过 Resource 渲染", async () => {
  const manifest = await readJsonFile<Manifest>("examples/plugins/declarative-digest/manifest.json");
  const rendered = { items: [{ title: "摘要一", status: "ready" }], offset: 0, limit: 10, total: 1, hasMore: false };
  const resources: DeclarativeUiQueryPort = {
    query: async () => rendered
  };
  const binder = new DeclarativeUiBinder({
    manifest,
    resources,
    knownResourceIds: [`${DIGEST_ID}.recent`]
  });
  const bindings = binder.list();
  assert.equal(bindings.length, 1);
  const binding = bindings[0]!;
  assert.equal(binding.view.kind, "resource-list");
  assert.equal(binding.actions.length, 1);
  const action = binding.actions[0]!;
  assert.equal(action.presentation, "prompt-form");
  assert.equal(action.toolId, DIGEST_RUN);
  assert.equal(action.fields.length, 1);

  const request = binder.buildAction(binding.bindingId, action.id, { note: "x" });
  assert.equal(request.toolId, DIGEST_RUN);
  assert.deepEqual(request.input, { note: "x" });

  const view = await binder.renderList(binding.bindingId, { offset: 0, limit: 10 });
  assert.deepEqual(view.items, rendered.items);

  const undeclared = clone(manifest);
  const feed = undeclared.contributes?.["org.insertall.ui.feed@1"];
  assert.ok(feed);
  const value = feed[0]!.value as { actions: Array<{ tool: string }> };
  value.actions[0]!.tool = `${DIGEST_ID}.missing`;
  assert.throws(
    () => new DeclarativeUiBinder({ manifest: undeclared, resources }),
    (error) => expectCode(error, DECLARATIVE_UI_ERROR_CODES.UNDECLARED_TOOL)
  );

  const unsafe = clone(manifest);
  const unsafeFeed = unsafe.contributes?.["org.insertall.ui.feed@1"];
  assert.ok(unsafeFeed);
  (unsafeFeed[0]!.value as Record<string, unknown>)["script"] = "<script>alert(1)</script>";
  assert.throws(
    () => new DeclarativeUiBinder({ manifest: unsafe, resources }),
    (error) => expectCode(error, DECLARATIVE_UI_ERROR_CODES.UNSAFE_CONTENT)
  );
});

test("M1 Demo 不回归：笔记创建与通知链路仍通过", async () => {
  const result = await runDemo({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    profilePath: resolve(root, "examples/profiles/demo.profile.json")
  });
  assert.equal(result.packages.length, 8);
  assert.equal((result.note as { title: string }).title, "来自 MEMA 的第一条笔记");
  assert.ok(Array.isArray(result.notifications));
  assert.ok((result.notifications as unknown[]).length >= 1);
});
