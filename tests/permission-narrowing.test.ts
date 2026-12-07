import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { PluginKernel } from "../packages/core/src/kernel.js";
import { PermissionBroker } from "../packages/core/src/permissions.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { expectCode, root } from "./helpers.js";

async function readManifest(path: string): Promise<Manifest> {
  return JSON.parse(await readFile(resolve(root, path), "utf8")) as Manifest;
}

test("Kernel 授权只能落在 Manifest 的资源、约束与有效期交集内", async () => {
  const now = 1_700_000_000_000;
  const permissions = new PermissionBroker({ clock: () => now, defaultGrantTtlMs: 60_000 });
  const kernel = new PluginKernel({ permissions });
  kernel.install(await readManifest("examples/specs/tool/manifest.json"));
  kernel.install(await readManifest("examples/specs/event/manifest.json"));
  kernel.install(await readManifest("examples/specs/notes/manifest.json"));
  kernel.install(await readManifest("examples/runtime/local/manifest.json"));
  const manifest: Manifest = {
    schemaVersion: 1,
    id: "org.example.plugins.limited",
    version: "1.0.0",
    kind: "plugin",
    publisher: "org.example",
    coreApi: "1.0",
    requires: [
      { id: "org.insertall.spec.notes", version: "^1.0.0" },
      { id: "org.insertall.runtime.local", version: "^1.0.0" }
    ],
    runtime: { id: "org.insertall.runtime.local", version: "^1.0.0" },
    entry: { module: "src/index.js" },
    permissions: [
      {
        action: "notes.write",
        resource: "capability/**",
        reason: "测试授权上界",
        constraints: { maxBytes: 100 },
        validity: { uses: 1, expiresAt: now + 5_000, durationMs: 5_000 }
      }
    ]
  };
  kernel.install(manifest, {});

  kernel.grantPermission(manifest.id, {
    action: "notes.write",
    resource: "capability/org.example.plugins.limited.run",
    reason: "合法收窄",
    constraints: { maxBytes: 50 },
    validity: { uses: 1, expiresAt: now + 1_000, durationMs: 1_000 }
  });
  const grants = permissions.listGrants(manifest.id);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.remainingUses, 1);
  assert.equal(grants[0]?.expiresAt, now + 1_000);

  const invalid = [
    { resource: "outside/**", constraints: { maxBytes: 50 } },
    { resource: "capability/**", constraints: { maxBytes: 200 } },
    { resource: "capability/**", constraints: {} },
    { resource: "capability/**", constraints: { maxBytes: 50 }, validity: { uses: 2 } },
    {
      resource: "capability/**",
      constraints: { maxBytes: 50 },
      validity: { expiresAt: now + 6_000 }
    },
    {
      resource: "capability/**",
      constraints: { maxBytes: 50 },
      validity: { durationMs: 6_000 }
    }
  ];
  for (const request of invalid) {
    assert.throws(
      () =>
        kernel.grantPermission(manifest.id, {
          action: "notes.write",
          reason: "越界请求",
          ...request
        }),
      (error) => expectCode(error, "PERMISSION_NOT_DECLARED")
    );
  }
  assert.equal(permissions.listGrants(manifest.id).length, 1);
});
