import assert from "node:assert/strict";
import test from "node:test";
import { resolveProfile } from "../packages/core/src/resolver.js";
import { validateProfile } from "../packages/spec/src/validate.js";
import { loadCatalogBundle } from "../apps/cli/src/application.js";
import { expectCode, readJsonFile, root } from "./helpers.js";
import { resolve } from "node:path";

test("示例 Profile 解析出完整依赖闭包且可重复", async () => {
  const catalogPath = resolve(root, "examples/catalog.local.json");
  const loaded = await loadCatalogBundle(catalogPath);
  const profileInput = await readJsonFile("examples/profiles/demo.profile.json");
  const profile = validateProfile(profileInput);

  const first = resolveProfile(profile, loaded.catalog, {
    coreApi: "1.0",
    manifests: loaded.manifests
  });
  const second = resolveProfile(profile, loaded.catalog, {
    coreApi: "1.0",
    manifests: loaded.manifests
  });

  assert.deepEqual(
    first.lockfile.packages.map((item) => item.id),
    [
      "org.insertall.plugins.notes",
      "org.insertall.plugins.notifier",
      "org.insertall.runtime.local",
      "org.insertall.spec.event",
      "org.insertall.spec.notes",
      "org.insertall.spec.notification",
      "org.insertall.spec.tool",
      "org.insertall.spec.ui"
    ]
  );
  assert.equal(first.lockfile.snapshotHash, second.lockfile.snapshotHash);
  assert.ok(first.lockfile.packages.every((item) => item.requestedBy.length > 0));
});

test("依赖缺失返回可操作诊断", async () => {
  const catalogPath = resolve(root, "examples/catalog.local.json");
  const loaded = await loadCatalogBundle(catalogPath);
  const profile = validateProfile({
    schemaVersion: 1,
    name: "missing",
    coreApi: "^1.0",
    packages: [{ id: "missing.plugin", version: "^1.0.0" }]
  });

  assert.throws(
    () =>
      resolveProfile(profile, loaded.catalog, {
        coreApi: "1.0",
        manifests: loaded.manifests
      }),
    (error) => {
      assert.equal(expectCode(error, "DEPENDENCY_MISSING"), true);
      if (error instanceof Error && "actions" in error) {
        const actions = (error as { actions: unknown[] }).actions;
        assert.ok(actions.length > 0);
      }
      return true;
    }
  );
});
