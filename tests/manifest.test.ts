import assert from "node:assert/strict";
import test from "node:test";
import { validateManifest, validateProfile } from "../packages/spec/src/validate.js";
import { clone, exampleManifest, expectCode } from "./helpers.js";

test("示例 manifest 全部通过校验", async () => {
  const paths = [
    "examples/specs/tool/manifest.json",
    "examples/specs/event/manifest.json",
    "examples/specs/ui/manifest.json",
    "examples/specs/notes/manifest.json",
    "examples/specs/notification/manifest.json",
    "examples/runtime/local/manifest.json",
    "examples/plugins/notes/manifest.json",
    "examples/plugins/notifier/manifest.json"
  ];
  for (const path of paths) {
    const manifest = await exampleManifest(path);
    assert.equal(validateManifest(manifest).id, manifest.id);
  }
});

test("插件不能声明未定义的权限", async () => {
  const manifest = await exampleManifest("examples/plugins/notes/manifest.json");
  assert.throws(
    () =>
      validateManifest(manifest, {
        permissionCatalog: new Set(["notes.read"])
      }),
    (error) => expectCode(error, "UNKNOWN_PERMISSION")
  );
});

test("能力 ID 必须归插件自己的命名空间所有", async () => {
  const manifest = clone(await exampleManifest("examples/plugins/notes/manifest.json"));
  if (manifest.provides?.tools?.[0]) {
    manifest.provides.tools[0].id = "other.namespace.create";
  }
  assert.throws(
    () => validateManifest(manifest),
    (error) => expectCode(error, "CAPABILITY_NAMESPACE_VIOLATION")
  );
});

test("插件必须声明 runtime 和入口", async () => {
  const manifest = clone(await exampleManifest("examples/plugins/notes/manifest.json"));
  delete manifest.runtime;
  assert.throws(
    () => validateManifest(manifest),
    (error) => expectCode(error, "INVALID_MANIFEST")
  );
});

test("未知 x- 元数据允许透传，未知普通字段拒绝", async () => {
  const manifest = clone(await exampleManifest("examples/plugins/notes/manifest.json")) as unknown as Record<
    string,
    unknown
  >;
  manifest["x-ai"] = { hint: "safe extension" };
  assert.equal(validateManifest(manifest).id, "org.insertall.plugins.notes");

  manifest.unexpected = true;
  assert.throws(
    () => validateManifest(manifest),
    (error) => expectCode(error, "INVALID_MANIFEST")
  );
});

test("Profile 不允许重复包且 coreApi 必须兼容", async () => {
  const profile = {
    schemaVersion: 1,
    name: "bad",
    coreApi: "^2.0",
    packages: [{ id: "org.insertall.plugins.notes", version: "^0.1.0" }]
  };
  assert.throws(
    () => validateProfile(profile, { coreApi: "1.0" }),
    (error) => expectCode(error, "CORE_API_INCOMPATIBLE")
  );

  const duplicate = {
    schemaVersion: 1,
    name: "duplicate",
    coreApi: "^1.0",
    packages: [
      { id: "org.insertall.plugins.notes", version: "^0.1.0" },
      { id: "org.insertall.plugins.notes", version: "^0.1.0" }
    ]
  };
  assert.throws(
    () => validateProfile(duplicate),
    (error) => expectCode(error, "DUPLICATE_PROFILE_PACKAGE")
  );
});
