import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256Bytes } from "../packages/common/src/digest.js";
import type { PackageRelease, RevocationList } from "../packages/spec/src/types.js";
import { extractIapkg } from "../packages/security/src/archive-verifier.js";
import { verifyPackageArtifact } from "../packages/security/src/package-verifier.js";
import {
  RevocationStore,
  signRevocationList
} from "../packages/security/src/revocation-store.js";
import { signPackageRelease } from "../packages/security/src/signature.js";
import { createRelease, createTestKeyPair, createTrustStore } from "./security-helpers.js";
import { expectCode, root } from "./helpers.js";
import { createZip } from "./zip-helpers.js";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

async function buildArtifact(): Promise<{
  bytes: Buffer;
  manifestBytes: Buffer;
  manifest: Awaited<ReturnType<typeof extractIapkg>>["manifest"];
}> {
  const manifestBytes = await readFile(
    resolve(root, "examples/plugins/notes/manifest.json")
  );
  const bytes = createZip([
    { name: "manifest.json", data: manifestBytes },
    {
      name: "src/index.js",
      data: "export function activate() { return { tools: {}, resources: {} }; }\n"
    }
  ]);
  const directory = await mkdtemp(join(tmpdir(), "insertall-manifest-"));
  try {
    const archive = await extractIapkg(bytes, directory);
    return { bytes, manifestBytes, manifest: archive.manifest };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function buildRelease(
  artifact: Awaited<ReturnType<typeof buildArtifact>>,
  publisherPrivate: ReturnType<typeof createTestKeyPair>["privateKey"]
): PackageRelease {
  const release = createRelease({
    id: artifact.manifest.id,
    version: artifact.manifest.version,
    kind: artifact.manifest.kind,
    publisher: artifact.manifest.publisher,
    artifact: {
      uri: "notes.iapkg",
      digest: sha256Bytes(artifact.bytes),
      sizeBytes: artifact.bytes.length
    },
    manifestDigest: sha256Bytes(artifact.manifestBytes),
    signatures: []
  });
  release.signatures = [signPackageRelease(release, publisherPrivate)];
  return release;
}

function revocationList(revoker: ReturnType<typeof createTestKeyPair>, entries: RevocationList["entries"]): RevocationList {
  return signRevocationList(
    {
      schemaVersion: 1,
      listId: "main",
      issuerKeyId: revoker.keyId,
      sequence: 1,
      issuedAt: new Date(NOW - 1000).toISOString(),
      expiresAt: new Date(NOW + DAY).toISOString(),
      entries
    },
    revoker.privateKey
  );
}

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-verify-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("完整签名、信任、撤销检查后接受包", async () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.insertall"];
  const revocationStore = new RevocationStore({ clock: () => NOW });
  revocationStore.applyList(revocationList(revoker, []), trustStore);
  const artifact = await buildArtifact();
  const release = buildRelease(artifact, publisher.privateKey);

  await withTempDirectory(async (directory) => {
    const result = await verifyPackageArtifact({
      release,
      artifactBytes: artifact.bytes,
      trustStore,
      revocations: revocationStore,
      destinationDirectory: join(directory, "extract"),
      requiredTrust: "publisher"
    });
    assert.equal(result.manifest.id, artifact.manifest.id);
    assert.equal(result.trustLevel, "publisher");
    assert.equal(result.artifactDigest, release.artifact.digest);
  });
});

test("制品摘要、Manifest 身份和签名篡改全部关闭", async () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.insertall"];
  const revocationStore = new RevocationStore({ clock: () => NOW });
  revocationStore.applyList(revocationList(revoker, []), trustStore);
  const artifact = await buildArtifact();
  const release = buildRelease(artifact, publisher.privateKey);

  const tamperedArtifact = Buffer.from(artifact.bytes);
  tamperedArtifact[0] = (tamperedArtifact[0] ?? 0) ^ 0xff;
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        verifyPackageArtifact({
          release,
          artifactBytes: tamperedArtifact,
          trustStore,
          destinationDirectory: join(directory, "a")
        }),
      (error) => expectCode(error, "PACKAGE_DIGEST_MISMATCH")
    );
  });

  const wrongIdentity = structuredClone(release);
  wrongIdentity.id = "org.insertall.plugins.notifier";
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        verifyPackageArtifact({
          release: wrongIdentity,
          artifactBytes: artifact.bytes,
          trustStore,
          destinationDirectory: join(directory, "b")
        }),
      (error) => expectCode(error, "PACKAGE_MANIFEST_MISMATCH")
    );
  });

  const badSignature = structuredClone(release);
  badSignature.signatures[0]!.signature = `${badSignature.signatures[0]!.signature[0] === "A" ? "B" : "A"}${badSignature.signatures[0]!.signature.slice(1)}`;
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        verifyPackageArtifact({
          release: badSignature,
          artifactBytes: artifact.bytes,
          trustStore,
          destinationDirectory: join(directory, "c")
        }),
      (error) => expectCode(error, "SIGNATURE_INVALID")
    );
  });
});

test("未知签名者与撤销制品不能通过验证", async () => {
  const publisher = createTestKeyPair();
  const attacker = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.insertall"];
  const artifact = await buildArtifact();
  const release = buildRelease(artifact, publisher.privateKey);

  const untrustedRelease = structuredClone(release);
  untrustedRelease.signatures = [
    signPackageRelease(
      { ...release, signatures: [] },
      attacker.privateKey
    )
  ];
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        verifyPackageArtifact({
          release: untrustedRelease,
          artifactBytes: artifact.bytes,
          trustStore,
          destinationDirectory: join(directory, "a")
        }),
      (error) => expectCode(error, "SIGNER_NOT_TRUSTED")
    );
  });

  const revocationStore = new RevocationStore({ clock: () => NOW });
  revocationStore.applyList(
    revocationList(revoker, [
      {
        id: "artifact-revoked",
        scope: "artifact",
        digest: release.artifact.digest,
        reason: "malicious",
        revokedAt: new Date(NOW).toISOString()
      }
    ]),
    trustStore
  );
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        verifyPackageArtifact({
          release,
          artifactBytes: artifact.bytes,
          trustStore,
          revocations: revocationStore,
          destinationDirectory: join(directory, "b")
        }),
      (error) => expectCode(error, "PACKAGE_REVOKED")
    );
  });
});
