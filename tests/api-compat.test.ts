import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { AiDevGateway } from "../packages/api/src/ai-dev-api.js";
import { HostAdminGateway } from "../packages/api/src/host-admin.js";
import {
  assertManagedApiSupported,
  evaluateCompatPolicy
} from "../packages/api/src/compat-policy.js";
import { evaluatePackageTrust } from "../packages/security/src/trust-store.js";
import { signPackageRelease } from "../packages/security/src/signature.js";
import { createRelease, createTestKeyPair, createTrustStore } from "./security-helpers.js";
import { createPluginManifest, expectCode } from "./helpers.js";

function compatDeclaration(mode: "managed" | "native") {
  return {
    mode,
    hostApi: "vscode",
    hostVersion: "1.90.x",
    adapter: { id: "org.test.adapter.vscode", version: "1.0.0" },
    apiProfile: {
      id: "vscode-core",
      version: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`
    }
  } as const;
}

function fixtureWithTrust(hostSigned: boolean) {
  const publisher = createTestKeyPair();
  const host = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.test"];
  trustStore.keys.push({
    keyId: host.keyId,
    algorithm: "ed25519",
    publicKey: host.publicKeyBase64Url,
    roles: ["host"],
    enabled: true
  });
  trustStore.policy.nativePackages = ["org.test.plugins.sample"];
  const release = createRelease();
  release.signatures = [
    signPackageRelease(release, (hostSigned ? host : publisher).privateKey)
  ];
  return { trustStore, release };
}

test("Host Admin 与 AI Dev 使用不同调用者身份和方法白名单", async () => {
  const admin = new HostAdminGateway({
    apply: async (params) => ({ applied: params.profile }),
    inspectAudit: async () => []
  });
  assert.deepEqual(await admin.dispatch({
    kind: "host-admin",
    id: "host-admin"
  }, "apply", { profile: "demo" }), { applied: "demo" });
  for (const kind of ["shell", "plugin", "ai-dev"] as const) {
    await assert.rejects(
      () => admin.dispatch({ kind, id: "x" }, "apply", {}),
      (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
    );
  }

  const aiDev = new AiDevGateway("/tmp/insertall-ai-workspace", {
    validatePackage: async () => ({ valid: true }),
    resolveWorkspace: async () => ({ lockfileVersion: 2 }),
    inspectPackage: async () => ({}),
    runIsolatedTests: async () => ({ passed: true })
  });
  assert.deepEqual(await aiDev.dispatch({ kind: "ai-dev", id: "agent" }, "validatePackage", {}), {
    valid: true
  });
  await assert.rejects(
    () => aiDev.dispatch({ kind: "ai-dev", id: "agent" }, "publish", {}),
    (error) => expectCode(error, "AI_DEV_METHOD_NOT_ALLOWED")
  );
  await assert.rejects(
    () => aiDev.dispatch({ kind: "host-admin", id: "host" }, "validatePackage", {}),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  assert.throws(
    () => aiDev.assertWorkspacePath("../escape"),
    (error) => expectCode(error, "AI_DEV_WORKSPACE_VIOLATION")
  );
  assert.throws(
    () => aiDev.assertWorkspacePath("/etc/passwd"),
    (error) => expectCode(error, "AI_DEV_WORKSPACE_VIOLATION")
  );
  assert.equal(aiDev.assertWorkspacePath("plugins/demo"), resolve("/tmp/insertall-ai-workspace", "plugins/demo"));
});

test("Managed Compat 可准入，Native Compat 需要本机 host 信任和显式批准", () => {
  const managed = fixtureWithTrust(false);
  const managedResult = evaluateCompatPolicy({
    declaration: compatDeclaration("managed"),
    manifest: createPluginManifest({ compat: compatDeclaration("managed") }),
    release: managed.release,
    trustStore: managed.trustStore,
    adminApprovedNative: false
  });
  assert.deepEqual(managedResult, { runtimeMode: "managed-worker", mode: "managed" });

  const native = fixtureWithTrust(false);
  assert.throws(
    () =>
      evaluateCompatPolicy({
        declaration: compatDeclaration("native"),
        manifest: createPluginManifest({ compat: compatDeclaration("native") }),
        release: native.release,
        trustStore: native.trustStore,
        adminApprovedNative: false
      }),
    (error) => expectCode(error, "NATIVE_MODE_NOT_ENABLED")
  );
  assert.throws(
    () =>
      evaluateCompatPolicy({
        declaration: compatDeclaration("native"),
        manifest: createPluginManifest({ compat: compatDeclaration("native") }),
        release: native.release,
        trustStore: native.trustStore,
        adminApprovedNative: true
      }),
    (error) => expectCode(error, "NATIVE_TRUST_REQUIRED")
  );

  const hostSigned = fixtureWithTrust(true);
  const nativeResult = evaluateCompatPolicy({
    declaration: compatDeclaration("native"),
    manifest: createPluginManifest({ compat: compatDeclaration("native") }),
    release: hostSigned.release,
    trustStore: hostSigned.trustStore,
    adminApprovedNative: true
  });
  assert.deepEqual(nativeResult, { runtimeMode: "native-full-trust", mode: "native" });

  assert.equal(evaluatePackageTrust(hostSigned.release, hostSigned.trustStore).trustLevel, "host");
});

test("Managed Compat 只允许声明的 API Profile", () => {
  const declaration = compatDeclaration("managed");
  assert.doesNotThrow(() => assertManagedApiSupported(declaration, "vscode-core"));
  assert.throws(
    () => assertManagedApiSupported(declaration, "vscode-debug"),
    (error) => expectCode(error, "COMPAT_API_UNSUPPORTED")
  );
});
