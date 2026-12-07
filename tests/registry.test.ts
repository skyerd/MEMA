import assert from "node:assert/strict";
import test from "node:test";
import { CapabilityRegistry } from "../packages/core/src/registry.js";
import { createPluginManifest, createSpecManifest, expectCode } from "./helpers.js";

const uiSpec = createSpecManifest({
  id: "org.test.spec.ui",
  defines: {
    permissions: [],
    events: [],
    extensionPoints: [
      {
        id: "org.test.ui.feed",
        capabilityApi: "1.0",
        cardinality: "multiple",
        conflictPolicy: "all"
      },
      {
        id: "org.test.ui.single",
        capabilityApi: "1.0",
        cardinality: "single",
        conflictPolicy: "single"
      }
    ]
  }
});

function pluginWithContributions(id: string, contributions: Record<string, unknown>): ReturnType<typeof createPluginManifest> {
  return createPluginManifest({
    id,
    publisher: "org.test",
    contributes: contributions as never
  });
}

test("扩展点贡献顺序确定且遵循显式 before 关系", () => {
  const registry = new CapabilityRegistry();
  registry.register(uiSpec);
  const alpha = pluginWithContributions("org.test.plugins.alpha", {
    "org.test.ui.feed@1": [
      {
        id: "alpha",
        value: { name: "alpha" },
        priority: 1,
        before: ["org.test.plugins.beta/beta"]
      }
    ]
  });
  const beta = pluginWithContributions("org.test.plugins.beta", {
    "org.test.ui.feed@1": [
      {
        id: "beta",
        value: { name: "beta" },
        priority: 100
      }
    ]
  });

  registry.register(beta);
  registry.register(alpha);
  const result = registry.resolveExtensionPoint("org.test.ui.feed", 1);
  assert.deepEqual(
    result.contributions.map((item) => item.stableId),
    ["org.test.plugins.alpha/alpha", "org.test.plugins.beta/beta"]
  );
});

test("single 扩展点在无显式选择时冲突，有选择时只保留选择项", () => {
  const registry = new CapabilityRegistry();
  registry.register(uiSpec);
  registry.register(
    pluginWithContributions("org.test.plugins.alpha", {
      "org.test.ui.single@1": [{ id: "alpha", value: "alpha" }]
    })
  );
  registry.register(
    pluginWithContributions("org.test.plugins.beta", {
      "org.test.ui.single@1": [{ id: "beta", value: "beta" }]
    })
  );

  assert.throws(
    () => registry.resolveExtensionPoint("org.test.ui.single", 1),
    (error) => expectCode(error, "EXTENSION_CONFLICT")
  );
  const selected = registry.resolveExtensionPoint("org.test.ui.single", 1, {
    selection: "org.test.plugins.beta"
  });
  assert.deepEqual(selected.value, "beta");
});

test("重复能力与未知扩展点引用会被拒绝", () => {
  const registry = new CapabilityRegistry();
  registry.register(uiSpec);
  registry.register(
    pluginWithContributions("org.test.plugins.alpha", {
      "org.test.ui.feed@1": [
        { id: "alpha", value: "a", before: ["missing/value"] }
      ]
    })
  );
  assert.throws(
    () => registry.resolveExtensionPoint("org.test.ui.feed", 1),
    (error) => expectCode(error, "UNKNOWN_CONTRIBUTION_REFERENCE")
  );

  const duplicate = pluginWithContributions("org.test.plugins.beta", {});
  duplicate.provides = {
    tools: [
      {
        id: "org.test.plugins.beta.tool",
        capabilityApi: "1.0",
        permission: "notes.write",
        interaction: "interactive",
        sideEffect: "read",
        idempotent: true
      }
    ]
  };
  registry.register(duplicate);
  assert.throws(() => registry.register(duplicate), (error) =>
    expectCode(error, "PACKAGE_ALREADY_REGISTERED")
  );
});

test("卸载会移除包提供的权限定义", () => {
  const registry = new CapabilityRegistry();
  const spec = createSpecManifest({
    id: "org.test.spec.notes",
    defines: {
      permissions: [
        {
          action: "test.notes.read",
          description: "read",
          risk: "low"
        }
      ],
      events: [],
      extensionPoints: []
    }
  });
  registry.register(spec);
  assert.ok(registry.getPermission("test.notes.read"));
  registry.unregister("org.test.spec.notes");
  assert.equal(registry.getPermission("test.notes.read"), undefined);
});
