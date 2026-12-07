import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import type { LoadedCatalog } from "../apps/cli/src/application.js";
import { loadCatalogBundle, loadRepositorySnapshot } from "../apps/cli/src/application.js";
import {
  buildRepositoryIndex,
  classifyExecutionChannel
} from "../apps/cli/src/repository-index.js";
import { validateManifest } from "../packages/spec/src/validate.js";
import type { Manifest, PackageRelease } from "../packages/spec/src/types.js";
import { root } from "./helpers.js";

function makeManifest(overrides: Record<string, unknown> = {}): Manifest {
  const runtimeOverride = overrides.runtime as { id?: unknown } | undefined;
  const runtimeId =
    typeof runtimeOverride?.id === "string"
      ? runtimeOverride.id
      : "org.insertall.runtime.declarative";
  const entry =
    runtimeId === "org.insertall.runtime.declarative"
      ? { module: "plugin.json", format: "insertall-declarative-v1" }
      : { module: "src/index.js" };
  return validateManifest({
    schemaVersion: 1,
    id: "org.example.plugins.alpha",
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.example",
    coreApi: "1.0",
    runtime: { id: runtimeId, version: "^1.0.0" },
    entry,
    ...overrides
  });
}

function makeBundle(
  file: string,
  manifests: readonly Manifest[]
): { file: string; loaded: LoadedCatalog } {
  const map = new Map<string, Manifest>();
  for (const manifest of manifests) {
    map.set(`${manifest.id}@${manifest.version}`, manifest);
  }
  return {
    file,
    loaded: {
      catalogPath: resolve(root, file),
      catalog: { schemaVersion: 1, name: file, packages: [] },
      manifests: map,
      manifestPaths: new Map(),
      modulePaths: new Map()
    }
  };
}

function makeRelease(overrides: Partial<PackageRelease> = {}): PackageRelease {
  return {
    schemaVersion: 1,
    trustDomain: "insertall",
    id: "org.example.plugins.alpha",
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.example",
    artifact: {
      uri: "alpha-0.1.0.iapkg",
      digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      sizeBytes: 2048
    },
    manifestDigest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    signatures: [
      {
        algorithm: "ed25519",
        keyId: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        signature: "c2ln"
      }
    ],
    ...overrides
  };
}

test("执行渠道按 runtime 判定，非插件不猜测", () => {
  assert.equal(classifyExecutionChannel(makeManifest()), "declarative");
  assert.equal(
    classifyExecutionChannel(
      makeManifest({ runtime: { id: "org.insertall.runtime.local", version: "^1.0.0" } })
    ),
    "legacy-local"
  );
  assert.equal(
    classifyExecutionChannel(makeManifest({ runtime: { id: "vendor.runtime.other", version: "1.0.0" } })),
    "unknown"
  );
  const spec = validateManifest({
    schemaVersion: 1,
    id: "org.example.spec.alpha",
    version: "1.0.0",
    kind: "spec",
    publisher: "org.example",
    coreApi: "1.0",
    defines: { permissions: [{ action: "alpha.read", description: "读取", risk: "low" }] }
  });
  assert.equal(classifyExecutionChannel(spec), "unknown");
});

test("重复 id@version 保留文件名字典序首个，并记录冲突", () => {
  const first = makeManifest({ description: "来自 a catalog" });
  const second = makeManifest({ description: "来自 b catalog" });
  const index = buildRepositoryIndex({
    catalogs: [
      makeBundle("catalog.b.json", [second]),
      makeBundle("catalog.a.json", [first])
    ],
    releases: [],
    activeIds: []
  });

  assert.equal(index.packages.length, 1);
  assert.equal(index.packages[0]?.description, "来自 a catalog");
  assert.equal(index.conflicts.length, 1);
  assert.equal(index.conflicts[0]?.keptFrom, "catalog.a.json");
  assert.equal(index.conflicts[0]?.skippedFrom, "catalog.b.json");
});

test("内容一致的重复条目只合并来源，不记为冲突", () => {
  const manifest = makeManifest();
  const index = buildRepositoryIndex({
    catalogs: [
      makeBundle("catalog.a.json", [manifest]),
      makeBundle("catalog.b.json", [makeManifest()])
    ],
    releases: [],
    activeIds: []
  });
  assert.equal(index.packages.length, 1);
  assert.equal(index.conflicts.length, 0);
  assert.deepEqual(index.packages[0]?.sourceCatalogs, ["catalog.a.json", "catalog.b.json"]);
});

test("同 id@version 内容不一致才记为冲突，保留首个且不合并字段", () => {
  const index = buildRepositoryIndex({
    catalogs: [
      makeBundle("catalog.a.json", [makeManifest({ description: "A 版本" })]),
      makeBundle("catalog.b.json", [makeManifest({ description: "B 版本" })])
    ],
    releases: [],
    activeIds: []
  });
  assert.equal(index.packages.length, 1);
  assert.equal(index.packages[0]?.description, "A 版本");
  assert.equal(index.conflicts.length, 1);
  assert.match(index.conflicts[0]?.reason ?? "", /different manifest content/);
});

test("包顺序与 catalog 输入顺序无关，重复来源被合并记录", () => {
  const alpha = makeManifest({ id: "org.example.plugins.alpha", version: "0.1.0" });
  const beta = makeManifest({ id: "org.example.plugins.beta", version: "0.2.0" });
  const forward = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [alpha, beta])],
    releases: [],
    activeIds: [],
    generatedAt: "2026-01-01T00:00:00.000Z"
  });
  const backward = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [beta, alpha])],
    releases: [],
    activeIds: [],
    generatedAt: "2026-01-01T00:00:00.000Z"
  });
  assert.deepEqual(
    forward.packages.map((item) => item.id),
    ["org.example.plugins.alpha", "org.example.plugins.beta"]
  );
  assert.deepEqual(forward, backward);
});

test("权限、依赖与状态被完整投影，可选依赖单独标记", () => {
  const manifest = makeManifest({
    permissions: [
      { action: "notes.read", resource: "capability/**", reason: "读取笔记" },
      { action: "notes.write", resource: "capability/**", reason: "写入笔记" }
    ],
    requires: [
      { id: "org.insertall.runtime.declarative", version: "^1.0.0" },
      { id: "org.insertall.spec.notes", version: "^1.0.0" }
    ],
    optional: [{ id: "org.insertall.spec.ui", version: "^1.0.0" }]
  });
  const index = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [manifest])],
    releases: [],
    activeIds: ["org.example.plugins.alpha"]
  });

  const pkg = index.packages[0];
  assert.ok(pkg);
  assert.equal(pkg.status, "active");
  assert.equal(pkg.permissions.length, 2);
  assert.equal(pkg.permissions[1]?.reason, "写入笔记");
  assert.deepEqual(
    pkg.dependencies.map((item) => [item.id, item.optional]),
    [
      ["org.insertall.runtime.declarative", false],
      ["org.insertall.spec.notes", false],
      ["org.insertall.spec.ui", true]
    ]
  );
  assert.equal(index.summary.active, 1);
  assert.equal(index.summary.declarative, 1);
});

test("未激活包为 available，installedIds 可区分已安装未激活", () => {
  const manifest = makeManifest();
  const available = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [manifest])],
    releases: [],
    activeIds: []
  });
  assert.equal(available.packages[0]?.status, "available");

  const installed = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [manifest])],
    releases: [],
    activeIds: [],
    installedIds: ["org.example.plugins.alpha"]
  });
  assert.equal(installed.packages[0]?.status, "installed");
});

test("有发布签名时投影 publisher 信任与制品信息，无签名保持 none", () => {
  const manifest = makeManifest();
  const signed = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [manifest])],
    releases: [{ file: "releases/alpha.release.json", release: makeRelease() }],
    activeIds: []
  });
  assert.equal(signed.packages[0]?.trust.level, "publisher");
  assert.match(signed.packages[0]?.trust.keyId ?? "", /^sha256:a{64}$/);
  assert.equal(signed.packages[0]?.trust.artifactSizeBytes, 2048);
  assert.equal(signed.summary.unsigned, 0);

  const unsigned = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [manifest])],
    releases: [],
    activeIds: []
  });
  assert.equal(unsigned.packages[0]?.trust.level, "none");
  assert.equal(unsigned.summary.unsigned, 1);
});

test("legacy-local 包带警告，声明式包不带执行风险警告", () => {
  const legacy = makeManifest({
    id: "org.example.plugins.legacy",
    runtime: { id: "org.insertall.runtime.local", version: "^1.0.0" }
  });
  const declarative = makeManifest({ id: "org.example.plugins.decl" });
  const index = buildRepositoryIndex({
    catalogs: [makeBundle("catalog.a.json", [legacy, declarative])],
    releases: [],
    activeIds: []
  });
  const legacyView = index.packages.find((item) => item.id === "org.example.plugins.legacy");
  const declarativeView = index.packages.find((item) => item.id === "org.example.plugins.decl");
  assert.equal(legacyView?.warnings.length, 1);
  assert.match(legacyView?.warnings[0] ?? "", /legacy-local/);
  assert.equal(declarativeView?.warnings.length, 0);
});

test("变更能力默认全部关闭并给出原因，防止 UI 出现假按钮", () => {
  const index = buildRepositoryIndex({
    catalogs: [],
    releases: [],
    activeIds: []
  });
  assert.equal(index.capabilities.install, false);
  assert.equal(index.capabilities.activate, false);
  assert.equal(index.capabilities.revoke, false);
  assert.ok(index.capabilities.reason.length > 0);
  assert.equal(index.packages.length, 0);
  assert.equal(index.summary.total, 0);
});

test("真实示例 Catalog 聚合：声明式与受信任本地可区分", async () => {
  const snapshot = await loadRepositorySnapshot({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    repositoryDir: resolve(root, "examples"),
    activeIds: []
  });
  assert.ok(snapshot.packages.length >= 8);
  assert.ok(snapshot.sources.catalogs.length >= 2);
  const notes = snapshot.packages.find((item) => item.id === "org.insertall.plugins.notes");
  assert.equal(notes?.executionChannel, "legacy-local");
  const digest = snapshot.packages.find(
    (item) => item.id === "org.example.plugins.declarative-digest"
  );
  assert.equal(digest?.executionChannel, "declarative");
  const report = snapshot.packages.find(
    (item) => item.id === "org.example.plugins.declarative-report"
  );
  assert.equal(report?.trust.level, "publisher");
});

test("快照对同一输入可重复，generatedAt 可控", async () => {
  const first = await loadRepositorySnapshot({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    repositoryDir: resolve(root, "examples"),
    activeIds: []
  });
  const second = await loadRepositorySnapshot({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    repositoryDir: resolve(root, "examples"),
    activeIds: []
  });
  assert.deepEqual(
    first.packages.map((item) => `${item.id}@${item.version}`),
    second.packages.map((item) => `${item.id}@${item.version}`)
  );
  assert.equal(first.summary.total, second.summary.total);
});

test("目录不存在时退化为单 Catalog，不抛错", async () => {
  const loaded = await loadCatalogBundle(resolve(root, "examples/catalog.local.json"));
  const snapshot = await loadRepositorySnapshot({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    repositoryDir: resolve(root, "examples/does-not-exist"),
    activeIds: []
  });
  assert.equal(snapshot.packages.length, loaded.manifests.size);
});
