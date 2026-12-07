/**
 * 文件名: declarative-archive.test.ts
 * 描述: M2-D01 声明式归档无代码、入口存在性与 Manifest 一致性测试。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractIapkg } from "../packages/security/src/archive-verifier.js";
import {
  DECLARATIVE_ENTRY_FORMAT,
  DECLARATIVE_RUNTIME_ID
} from "../packages/spec/src/validate.js";
import { clone, expectCode, root } from "./helpers.js";
import { createZip } from "./zip-helpers.js";

type Json = any;
const PACKAGE_ID = "org.test.plugins.digest";

function declarativeManifest(): Json {
  return {
    schemaVersion: 1,
    id: PACKAGE_ID,
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [
      { action: "notes.read", resource: "workspace/notes/**", reason: "读取需要汇总的笔记" }
    ],
    provides: {
      tools: [
        {
          id: `${PACKAGE_ID}.run`,
          capabilityApi: "1.0",
          permission: "notes.read",
          interaction: "interactive",
          sideEffect: "read",
          idempotent: true
        }
      ],
      resources: [
        { id: `${PACKAGE_ID}.list`, capabilityApi: "1.0", permission: "notes.read" }
      ],
      events: [
        { id: `${PACKAGE_ID}.note-created`, capabilityApi: "1.0" }
      ]
    }
  };
}

function declarativePlugin(): Json {
  return {
    schemaVersion: 1,
    tools: {
      [`${PACKAGE_ID}.run`]: {
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        steps: [
          {
            id: "load",
            kind: "resource.read",
            resourceId: `${PACKAGE_ID}.list`,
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
      [`${PACKAGE_ID}.list`]: { permission: "notes.read", value: [] }
    },
    triggers: [
      {
        id: "on_note",
        kind: "event",
        event: `${PACKAGE_ID}.note-created`,
        tool: `${PACKAGE_ID}.run`,
        input: { var: "$event" },
        idempotencyKey: { var: "$event.id" },
        concurrency: "serial",
        queueLimit: 16
      }
    ]
  };
}

function baseEntries(manifestText: string, pluginText: string): Json[] {
  return [
    { name: "manifest.json", data: manifestText },
    { name: "plugin.json", data: pluginText },
    { name: "schemas/input.json", data: "{\"type\":\"object\"}\n" },
    { name: "templates/summary.txt", data: "摘要：{{text}}\n" },
    { name: "docs/guide.md", data: "# guide\n" }
  ];
}

function createDeclarativeArchive(manifest: Json, plugin: Json): Buffer {
  return createZip(baseEntries(JSON.stringify(manifest), JSON.stringify(plugin)));
}

async function withTempDirectory(callback: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-declarative-"));
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function expectArchiveRejected(
  archive: Buffer,
  expectedCode: string,
  message?: string
): Promise<void> {
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () => extractIapkg(archive, join(directory, "out")),
      (error) => expectCode(error, expectedCode),
      message
    );
  });
}

test("合法声明式包无代码解包通过", async () => {
  const manifest = declarativeManifest();
  const plugin = declarativePlugin();
  const archive = createDeclarativeArchive(manifest, plugin);
  await withTempDirectory(async (directory) => {
    const extracted = await extractIapkg(archive, join(directory, "out"));
    assert.equal(extracted.manifest.id, PACKAGE_ID);
    assert.ok(extracted.manifestDigest.startsWith("sha256:"));
    assert.deepEqual(extracted.files, [
      "docs/guide.md",
      "manifest.json",
      "plugin.json",
      "schemas/input.json",
      "templates/summary.txt"
    ]);
    const pluginText = JSON.parse(await readFile(join(directory, "out/plugin.json"), "utf8"));
    assert.equal(pluginText.schemaVersion, 1);
  });
});

test("混入 JavaScript、WASM、原生模块和安装脚本全部拒绝", async () => {
  const manifestText = JSON.stringify(declarativeManifest());
  const pluginText = JSON.stringify(declarativePlugin());
  const codeEntries: Array<[string, string | Buffer]> = [
    ["src/index.js", "export const x = 1;\n"],
    ["src/index.mjs", "export const x = 1;\n"],
    ["src/index.cjs", "module.exports = {};\n"],
    ["native/add.wasm", Buffer.from([0x00, 0x61, 0x73, 0x6d])],
    ["native/add.node", "not-a-real-addon"],
    ["install.sh", "#!/bin/sh\nrm -rf /\n"],
    ["package.json", JSON.stringify({ scripts: { postinstall: "node steal.js" } })]
  ];

  for (const [name, data] of codeEntries) {
    const archive = createZip([
      { name: "manifest.json", data: manifestText },
      { name: "plugin.json", data: pluginText },
      { name, data }
    ]);
    await expectArchiveRejected(archive, "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN", String(name));
  }
});

test("伪装成文本的原生可执行内容被拒绝", async () => {
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);
  const archive = createZip([
    { name: "manifest.json", data: JSON.stringify(declarativeManifest()) },
    { name: "plugin.json", data: JSON.stringify(declarativePlugin()) },
    { name: "docs/tool.txt", data: elf }
  ]);
  await expectArchiveRejected(archive, "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN");
});

test("代码文件出现在 manifest.json 之前也按声明式拒绝", async () => {
  const archive = createZip([
    { name: "src/index.js", data: "export const x = 1;\n" },
    { name: "plugin.json", data: JSON.stringify(declarativePlugin()) },
    { name: "manifest.json", data: JSON.stringify(declarativeManifest()) }
  ]);
  await expectArchiveRejected(archive, "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN");
});

test("缺 plugin.json 被拒绝", async () => {
  const archive = createZip([
    { name: "manifest.json", data: JSON.stringify(declarativeManifest()) },
    { name: "schemas/input.json", data: "{\"type\":\"object\"}\n" }
  ]);
  await expectArchiveRejected(archive, "DECLARATIVE_ARCHIVE_ENTRY_MISSING");
});

test("Manifest 错误 format 或危险入口路径被拒绝", async () => {
  const badFormat = clone(declarativeManifest());
  badFormat.entry.format = "insertall-declarative-v2";
  await expectArchiveRejected(
    createDeclarativeArchive(badFormat, declarativePlugin()),
    "INVALID_MANIFEST"
  );

  const traversal = clone(declarativeManifest());
  traversal.entry.module = "../plugin.json";
  await expectArchiveRejected(
    createDeclarativeArchive(traversal, declarativePlugin()),
    "DECLARATIVE_ENTRY_INVALID"
  );
});

test("plugin.json 远程 $ref 和重复步骤 ID 被拒绝", async () => {
  const remote = clone(declarativePlugin());
  remote.tools[`${PACKAGE_ID}.run`].outputSchema = {
    $ref: "https://evil.example.com/schema.json"
  };
  await expectArchiveRejected(
    createDeclarativeArchive(declarativeManifest(), remote),
    "DECLARATIVE_REMOTE_REF_FORBIDDEN"
  );

  const duplicated = clone(declarativePlugin());
  duplicated.tools[`${PACKAGE_ID}.run`].steps.push({
    id: "load",
    kind: "const",
    value: 1
  });
  await expectArchiveRejected(
    createDeclarativeArchive(declarativeManifest(), duplicated),
    "DECLARATIVE_DUPLICATE_STEP_ID"
  );
});

test("Manifest 与 plugin.json 的 Tool/Resource 不一致被拒绝", async () => {
  const missingRecipe = clone(declarativeManifest());
  missingRecipe.provides.tools.push({
    id: `${PACKAGE_ID}.extra`,
    capabilityApi: "1.0",
    permission: "notes.read",
    interaction: "interactive",
    sideEffect: "read",
    idempotent: true
  });
  await expectArchiveRejected(
    createDeclarativeArchive(missingRecipe, declarativePlugin()),
    "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH"
  );

  const extraRecipe = clone(declarativePlugin());
  extraRecipe.tools[`${PACKAGE_ID}.extra`] = {
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    steps: [{ id: "value", kind: "const", value: 1 }],
    output: { var: "$steps.value" }
  };
  await expectArchiveRejected(
    createDeclarativeArchive(declarativeManifest(), extraRecipe),
    "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH"
  );

  const extraResource = clone(declarativePlugin());
  extraResource.resources[`${PACKAGE_ID}.hidden`] = { value: [] };
  await expectArchiveRejected(
    createDeclarativeArchive(declarativeManifest(), extraResource),
    "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH"
  );
});

test("符号链接仍被拒绝", async () => {
  const archive = createZip([
    { name: "manifest.json", data: JSON.stringify(declarativeManifest()) },
    { name: "plugin.json", data: JSON.stringify(declarativePlugin()) },
    { name: "templates/link.txt", data: "/etc/passwd", mode: 0o120777 }
  ]);
  await expectArchiveRejected(archive, "PACKAGE_PATH_UNSAFE");
});

test("现有 local Worker 插件归档无回归", async () => {
  const manifestText = await readFile(resolve(root, "examples/plugins/notes/manifest.json"), "utf8");
  const indexText = "export function activate() { return { tools: {}, resources: {} }; }\n";
  const archive = createZip([
    { name: "manifest.json", data: manifestText },
    { name: "src/index.js", data: indexText }
  ]);
  await withTempDirectory(async (directory) => {
    const extracted = await extractIapkg(archive, join(directory, "out"));
    assert.equal(extracted.manifest.runtime?.id, "org.insertall.runtime.local");
    assert.deepEqual(extracted.files, ["manifest.json", "src/index.js"]);
  });
});