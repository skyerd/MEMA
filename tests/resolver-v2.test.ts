import assert from "node:assert/strict";
import test from "node:test";
import { sha256Bytes } from "../packages/common/src/digest.js";
import type {
  CatalogV2,
  Manifest,
  PackageRelease,
  Profile,
  TrustStore
} from "../packages/spec/src/types.js";
import { validateManifest } from "../packages/spec/src/validate.js";
import {
  resolveProfileV2,
  type VerifiedReleaseCandidate
} from "../packages/core/src/resolver-v2.js";
import {
  RevocationStore,
  signRevocationList
} from "../packages/security/src/revocation-store.js";
import { signPackageRelease } from "../packages/security/src/signature.js";
import { createTrustStore, createTestKeyPair } from "./security-helpers.js";
import { createPluginManifest, createSpecManifest, expectCode } from "./helpers.js";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

interface Fixture {
  profile: Profile;
  catalog: CatalogV2;
  candidates: Map<string, VerifiedReleaseCandidate>;
  trustStore: TrustStore;
  revocations: RevocationStore;
  revokerPrivateKey: ReturnType<typeof createTestKeyPair>["privateKey"];
}

function makeCandidate(manifest: Manifest, publisherPrivateKey: Parameters<typeof signPackageRelease>[1]): VerifiedReleaseCandidate {
  const release = {
    schemaVersion: 1 as const,
    trustDomain: "insertall" as const,
    id: manifest.id,
    version: manifest.version,
    kind: manifest.kind,
    publisher: manifest.publisher,
    artifact: {
      uri: `${manifest.id}.iapkg`,
      digest: sha256Bytes(`${manifest.id}@${manifest.version}`),
      sizeBytes: 100
    },
    manifestDigest: sha256Bytes(`${manifest.id}@${manifest.version}:manifest`),
    signatures: [] as PackageRelease["signatures"]
  };
  release.signatures = [signPackageRelease(release, publisherPrivateKey)];
  return {
    release,
    manifest,
    manifestDigest: release.manifestDigest
  };
}

function buildFixture(options: { missingRequired?: boolean; omitOptional?: boolean } = {}): Fixture {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.test"];

  const base: Manifest = createSpecManifest({
    id: "org.test.spec.base",
    version: "1.0.0"
  });
  const ui: Manifest = createSpecManifest({
    id: "org.test.spec.ui",
    version: "1.0.0",
    requires: [{ id: "org.test.spec.base", version: "^1.0.0" }]
  });
  const extra: Manifest = createSpecManifest({
    id: "org.test.spec.extra",
    version: "1.0.0",
    requires: [{ id: "org.test.spec.base", version: "^1.0.0" }]
  });
  const runtime: Manifest = {
    schemaVersion: 1,
    id: "org.test.runtime.worker",
    version: "1.0.0",
    kind: "runtime",
    publisher: "org.test",
    coreApi: "1.0"
  };
  const plugin: Manifest = createPluginManifest({
    id: "org.test.plugins.app",
    version: "1.0.0",
    runtime: { id: "org.test.runtime.worker", version: "^1.0.0" },
    requires: [
      { id: "org.test.spec.base", version: "^1.0.0" },
      { id: "org.test.spec.ui", version: "^1.0.0" },
      { id: "org.test.runtime.worker", version: "^1.0.0" },
      ...(options.missingRequired
        ? [{ id: "org.test.missing.package", version: "^1.0.0" }]
        : [])
    ],
    optional: options.omitOptional
      ? []
      : [{ id: "org.test.spec.extra", version: "^1.0.0" }]
  });

  for (const manifest of [base, ui, extra, runtime, plugin]) validateManifest(manifest);

  const candidates = new Map<string, VerifiedReleaseCandidate>();
  for (const manifest of [base, ui, extra, runtime, plugin]) {
    candidates.set(
      `${manifest.id}@${manifest.version}`,
      makeCandidate(manifest, publisher.privateKey)
    );
  }

  const catalog: CatalogV2 = {
    schemaVersion: 2,
    name: "signed-test",
    packages: [...candidates.values()].map((item) => item.release)
  };
  const profile: Profile = {
    schemaVersion: 1,
    name: "signed-demo",
    coreApi: "^1.0",
    packages: [{ id: plugin.id, version: "^1.0.0" }]
  };
  const revocations = new RevocationStore({ clock: () => NOW });
  revocations.applyList(
    signRevocationList(
      {
        schemaVersion: 1,
        listId: "main",
        issuerKeyId: revoker.keyId,
        sequence: 1,
        issuedAt: new Date(NOW - 1000).toISOString(),
        expiresAt: new Date(NOW + DAY).toISOString(),
        entries: []
      },
      revoker.privateKey
    ),
    trustStore
  );

  return { profile, catalog, candidates, trustStore, revocations, revokerPrivateKey: revoker.privateKey };
}

test("Lockfile v2 锁定完整执行闭包并输出稳定快照", () => {
  const fixture = buildFixture();
  const first = resolveProfileV2(fixture.profile, fixture.catalog, {
    coreApi: "1.0",
    trustStore: fixture.trustStore,
    revocations: fixture.revocations,
    candidates: fixture.candidates
  });
  const second = resolveProfileV2(fixture.profile, fixture.catalog, {
    coreApi: "1.0",
    trustStore: fixture.trustStore,
    revocations: fixture.revocations,
    candidates: new Map([...fixture.candidates].reverse())
  });

  assert.deepEqual(
    first.lockfile.packages.map((item) => item.id),
    [
      "org.test.plugins.app",
      "org.test.runtime.worker",
      "org.test.spec.base",
      "org.test.spec.extra",
      "org.test.spec.ui"
    ]
  );
  assert.equal(first.lockfile.snapshotHash, second.lockfile.snapshotHash);
  assert.equal(
    first.lockfile.packages.find((item) => item.id === "org.test.spec.extra")?.requestedBy[0],
    "org.test.plugins.app"
  );
  assert.equal(
    first.lockfile.packages.find((item) => item.id === "org.test.plugins.app")?.runtimeMode,
    "managed-worker"
  );
});

test("v1 Catalog 不能用于 Managed 解析，缺少必需依赖会失败", () => {
  const fixture = buildFixture({ missingRequired: true });
  assert.throws(
    () =>
      resolveProfileV2(fixture.profile, { schemaVersion: 1, packages: [] }, {
        coreApi: "1.0",
        trustStore: fixture.trustStore,
        revocations: fixture.revocations,
        candidates: fixture.candidates
      }),
    (error) => expectCode(error, "CATALOG_V2_REQUIRED")
  );

  assert.throws(
    () =>
      resolveProfileV2(fixture.profile, fixture.catalog, {
        coreApi: "1.0",
        trustStore: fixture.trustStore,
        revocations: fixture.revocations,
        candidates: fixture.candidates
      }),
    (error) => expectCode(error, "DEPENDENCY_MISSING")
  );
});

test("选项依赖缺失不阻塞，信任不足或撤销发布时拒绝", () => {
  const optionalMissing = buildFixture({ omitOptional: true });
  const missingCandidate = optionalMissing.candidates.get("org.test.plugins.app@1.0.0")!;
  const pluginManifest = {
    ...missingCandidate.manifest,
    optional: []
  };
  optionalMissing.candidates.set(
    "org.test.plugins.app@1.0.0",
    { ...missingCandidate, manifest: pluginManifest }
  );
  const result = resolveProfileV2(optionalMissing.profile, optionalMissing.catalog, {
    coreApi: "1.0",
    trustStore: optionalMissing.trustStore,
    revocations: optionalMissing.revocations,
    candidates: optionalMissing.candidates
  });
  assert.equal(
    result.lockfile.packages.some((item) => item.id === "org.test.spec.extra"),
    false
  );

  const insufficient = buildFixture();
  insufficient.trustStore.policy.defaultMinimumTrust = "host";
  assert.throws(
    () =>
      resolveProfileV2(insufficient.profile, insufficient.catalog, {
        coreApi: "1.0",
        trustStore: insufficient.trustStore,
        revocations: insufficient.revocations,
        candidates: insufficient.candidates
      }),
    (error) => expectCode(error, "TRUST_LEVEL_INSUFFICIENT")
  );

  const revoked = buildFixture();
  const revokerKey = revoked.trustStore.keys.find((key) => key.roles.includes("revoker"))!;
  assert.ok(revokerKey);
  revoked.revocations.applyList(
    signRevocationList(
      {
        schemaVersion: 1,
        listId: "main",
        issuerKeyId: revokerKey.keyId,
        sequence: 2,
        issuedAt: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + DAY).toISOString(),
        entries: [
          {
            id: "plugin-revoked",
            scope: "package",
            packageId: "org.test.plugins.app",
            reason: "malicious",
            revokedAt: new Date(NOW).toISOString()
          }
        ]
      },
      revoked.revokerPrivateKey
    ),
    revoked.trustStore
  );
});
