import { CoreError } from "../../common/src/errors.js";
import { digestEquals, sha256Bytes, type Sha256Digest } from "../../common/src/digest.js";
import type { Manifest, PackageRelease, TrustLevel } from "../../spec/src/types.js";
import {
  extractIapkg,
  type ArchiveLimits,
  type VerifiedArchive
} from "./archive-verifier.js";
import type { RevocationStore } from "./revocation-store.js";
import { validatePackageRelease } from "./schemas.js";
import { evaluatePackageTrust, type AcceptedSignature } from "./trust-store.js";

export interface PackageVerificationOptions {
  release: PackageRelease;
  artifactBytes: Buffer;
  trustStore: unknown;
  revocations?: RevocationStore;
  destinationDirectory: string;
  requiredTrust?: TrustLevel;
  archiveLimits?: Partial<ArchiveLimits>;
}

export interface VerifiedPackage {
  manifest: Manifest;
  manifestDigest: Sha256Digest;
  artifactDigest: Sha256Digest;
  trustLevel: TrustLevel;
  acceptedBy: AcceptedSignature[];
  archive: VerifiedArchive;
}

export async function verifyPackageArtifact(
  options: PackageVerificationOptions
): Promise<VerifiedPackage> {
  const release = validatePackageRelease(options.release);
  const artifactDigest = sha256Bytes(options.artifactBytes);
  if (!digestEquals(artifactDigest, release.artifact.digest)) {
    throw new CoreError("PACKAGE_DIGEST_MISMATCH", "Artifact digest does not match release", {
      packageId: release.id,
      expected: release.artifact.digest,
      actual: artifactDigest
    });
  }
  if (options.artifactBytes.length !== release.artifact.sizeBytes) {
    throw new CoreError("PACKAGE_DIGEST_MISMATCH", "Artifact size does not match release", {
      packageId: release.id,
      expected: release.artifact.sizeBytes,
      actual: options.artifactBytes.length
    });
  }

  const archive = await extractIapkg(
    options.artifactBytes,
    options.destinationDirectory,
    options.archiveLimits
  );

  if (
    archive.manifest.id !== release.id ||
    archive.manifest.version !== release.version ||
    archive.manifest.kind !== release.kind ||
    archive.manifest.publisher !== release.publisher
  ) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "Manifest does not match package release", {
      release: {
        id: release.id,
        version: release.version,
        kind: release.kind,
        publisher: release.publisher
      },
      manifest: {
        id: archive.manifest.id,
        version: archive.manifest.version,
        kind: archive.manifest.kind,
        publisher: archive.manifest.publisher
      }
    });
  }
  if (!digestEquals(archive.manifestDigest, release.manifestDigest)) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "Manifest digest does not match release", {
      expected: release.manifestDigest,
      actual: archive.manifestDigest
    });
  }

  const trust = evaluatePackageTrust(release, options.trustStore, options.requiredTrust);
  if (options.revocations) {
    options.revocations.assertReadyForActivation(options.trustStore);
    options.revocations.assertReleaseAllowed(release);
  }

  return {
    manifest: archive.manifest,
    manifestDigest: archive.manifestDigest,
    artifactDigest,
    trustLevel: trust.trustLevel,
    acceptedBy: trust.acceptedBy,
    archive
  };
}
