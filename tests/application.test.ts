import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  installProfile,
  loadCatalogBundle
} from "../apps/cli/src/application.js";
import { root } from "./helpers.js";

test("本地目录可以解析并加载全部示例 Manifest", async () => {
  const loaded = await loadCatalogBundle(resolve(root, "examples/catalog.local.json"));
  assert.equal(loaded.catalog.packages.length, 12);
  assert.equal(loaded.manifests.size, 12);
  assert.ok(loaded.modulePaths.has("org.insertall.plugins.notes@0.1.0"));
  assert.ok(loaded.modulePaths.has("org.insertall.plugins.tasks@1.0.0"));
});

test("installProfile 写出可复现的 Lockfile 与安装状态", async () => {
  const directory = await mkdtemp(join(tmpdir(), "insertall-test-"));
  try {
    const result = await installProfile({
      catalogPath: resolve(root, "examples/catalog.local.json"),
      profilePath: resolve(root, "examples/profiles/demo.profile.json"),
      rootDir: directory
    });
    const lockText = await readFile(result.lockPath, "utf8");
    const stateText = await readFile(result.statePath, "utf8");
    const lock = JSON.parse(lockText) as { snapshotHash: string; packages: unknown[] };
    const state = JSON.parse(stateText) as { status: string; lockfile: { snapshotHash: string } };
    assert.equal(lock.packages.length, 8);
    assert.match(lock.snapshotHash, /^sha256-/);
    assert.equal(state.status, "installed");
    assert.equal(state.lockfile.snapshotHash, lock.snapshotHash);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
