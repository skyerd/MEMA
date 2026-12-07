import { sha256Bytes, sha256Json } from "../packages/common/src/digest.js";
import type {
  LockfileV2,
  Manifest,
  PackageRelease,
  TrustStore
} from "../packages/spec/src/types.js";
import { signPackageRelease } from "../packages/security/src/signature.js";
import {
  RevocationStore,
  signRevocationList
} from "../packages/security/src/revocation-store.js";
import type { InstallPackageInput } from "../packages/install/src/installer.js";
import { createTestKeyPair, createTrustStore } from "./security-helpers.js";
import { createZip } from "./zip-helpers.js";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

export interface InstallFixture {
  lockfile: LockfileV2;
  packages: InstallPackageInput[];
  trustStore: TrustStore;
  revocations: RevocationStore;
  publisherKeyPair: ReturnType<typeof createTestKeyPair>;
  revokerKeyPair: ReturnType<typeof createTestKeyPair>;
}

export function makeSpecManifest(
  id: string,
  version = "1.0.0"
): Manifest {
  return {
    schemaVersion: 1,
    id,
    version,
    kind: "spec",
    publisher: "org.test",
    coreApi: "1.0",
    displayName: `${id} ${version}`,
    defines: {
      permissions: [],
      events: [],
      extensionPoints: []
    }
  };
}

export function makeInstallFixture(
  profileName: string,
  packageId: string,
  version = "1.0.0"
): InstallFixture {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  trustStore.keys[0]!.publisherNamespaces = ["org.test"];

  const manifest = makeSpecManifest(packageId, version);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const artifactBytes = createZip([
    { name: "manifest.json", data: manifestBytes },
    { name: "README.txt", data: "install transaction fixture\n" }
  ]);

  const release: PackageRelease = {
    schemaVersion: 1,
    trustDomain: "insertall",
    id: manifest.id,
    version: manifest.version,
    kind: manifest.kind,
    publisher: manifest.publisher,
    artifact: {
      uri: `${packageId}.iapkg`,
      digest: sha256Bytes(artifactBytes),
      sizeBytes: artifactBytes.length
    },
    manifestDigest: sha256Bytes(manifestBytes),
    signatures: []
  };
  release.signatures = [signPackageRelease(release, publisher.privateKey)];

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

  const lockfile: LockfileV2 = {
    lockfileVersion: 2,
    coreApi: "1.0",
    profile: profileName,
    profileDigest: sha256Json({ profileName }),
    packages: [
      {
        id: release.id,
        version: release.version,
        kind: release.kind,
        publisher: release.publisher,
        requestedBy: [`profile:${profileName}`],
        artifact: {
          digest: release.artifact.digest,
          sizeBytes: release.artifact.sizeBytes
        },
        manifestDigest: release.manifestDigest,
        signatures: structuredClone(release.signatures),
        acceptedBy: [{ keyId: publisher.keyId, trustLevel: "publisher" }],
        runtimeMode: "host-in-process"
      }
    ],
    trustPolicyDigest: sha256Json(trustStore.policy),
    revocationSnapshots: [{ listId: "main", sequence: 1 }],
    snapshotAlgorithm: "insertall-jcs-sha256-v1",
    snapshotHash: sha256Json({ profileName })
  };

  return {
    lockfile,
    packages: [{ release, manifest, artifactBytes }],
    trustStore,
    revocations,
    publisherKeyPair: publisher,
    revokerKeyPair: revoker
  };
}
