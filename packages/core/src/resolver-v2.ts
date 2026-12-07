import { sha256Json } from "../../common/src/digest.js";
import { CoreError } from "../../common/src/errors.js";
import {
  apiVersionSatisfies,
  maxSatisfying,
  satisfies,
  sortVersionsDescending
} from "../../common/src/semver.js";
import type {
  CatalogV2,
  LockfileV2,
  LockedPackageV2,
  Manifest,
  PackageRelease,
  Profile,
  RuntimeMode,
  TrustStore
} from "../../spec/src/types.js";
import { runtimeModeForManifest, validateProfile } from "../../spec/src/validate.js";
import type { RevocationStore } from "../../security/src/revocation-store.js";
import {
  validateCatalogV2,
  validateLockfileV2
} from "../../security/src/schemas.js";
import {
  evaluatePackageTrust,
  validateTrustStore
} from "../../security/src/trust-store.js";

export interface VerifiedReleaseCandidate {
  release: PackageRelease;
  manifest: Manifest;
  manifestDigest: string;
}

export interface ResolveProfileV2Options {
  coreApi: string;
  trustStore: TrustStore;
  revocations: RevocationStore;
  candidates: ReadonlyMap<string, VerifiedReleaseCandidate>;
}

export interface ResolveProfileV2Result {
  lockfile: LockfileV2;
  manifests: Map<string, Manifest>;
  releases: Map<string, PackageRelease>;
}

interface Requirement {
  range: string;
  requestedBy: string;
  optional: boolean;
}

function candidateKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function runtimeModeFor(manifest: Manifest): RuntimeMode {
  // 通道判定只有一份实现，避免解析器与安装器对同一个包给出不同结论。
  return runtimeModeForManifest(manifest);
}

function validateCandidate(
  key: string,
  candidate: VerifiedReleaseCandidate
): void {
  const { release, manifest, manifestDigest } = candidate;
  const expectedKey = candidateKey(release.id, release.version);
  if (key !== expectedKey) {
    throw new CoreError("CANDIDATE_KEY_MISMATCH", "Candidate key does not match release", {
      key,
      expectedKey
    });
  }
  if (
    manifest.id !== release.id ||
    manifest.version !== release.version ||
    manifest.kind !== release.kind ||
    manifest.publisher !== release.publisher
  ) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "Candidate manifest does not match release", {
      release: {
        id: release.id,
        version: release.version,
        kind: release.kind,
        publisher: release.publisher
      },
      manifest: {
        id: manifest.id,
        version: manifest.version,
        kind: manifest.kind,
        publisher: manifest.publisher
      }
    });
  }
  if (manifestDigest !== release.manifestDigest) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "Candidate manifest digest mismatch", {
      packageId: release.id,
      version: release.version
    });
  }
}

export function resolveProfileV2(
  profileInput: unknown,
  catalogInput: unknown,
  options: ResolveProfileV2Options
): ResolveProfileV2Result {
  const profile = validateProfile(profileInput, { coreApi: options.coreApi });
  const catalog = validateCatalogV2(catalogInput);
  const trustStore = validateTrustStore(options.trustStore);
  options.revocations.assertReadyForActivation(trustStore);

  const candidatesById = new Map<string, VerifiedReleaseCandidate[]>();
  for (const [key, candidate] of options.candidates) {
    validateCandidate(key, candidate);
    if (!catalog.packages.some((release) => release.id === candidate.release.id && release.version === candidate.release.version)) {
      throw new CoreError("CANDIDATE_NOT_IN_CATALOG", "Candidate is not present in catalog", {
        packageId: candidate.release.id,
        version: candidate.release.version
      });
    }
    const list = candidatesById.get(candidate.release.id) ?? [];
    list.push(candidate);
    candidatesById.set(candidate.release.id, list);
  }
  for (const list of candidatesById.values()) {
    list.sort((left, right) =>
      sortVersionsDescending([
        left.release.version,
        right.release.version
      ])[0] === left.release.version
        ? -1
        : 1
    );
  }

  const requirements = new Map<string, Requirement[]>();
  const addRequirement = (id: string, requirement: Requirement): void => {
    const list = requirements.get(id) ?? [];
    list.push(requirement);
    requirements.set(id, list);
  };

  for (const selection of profile.packages) {
    addRequirement(selection.id, {
      range: selection.version,
      requestedBy: `profile:${profile.name}`,
      optional: false
    });
  }

  const selected = new Map<string, VerifiedReleaseCandidate>();
  const pending = [...new Set(profile.packages.map((item) => item.id))];

  while (pending.length > 0) {
    const id = pending.shift();
    if (!id) break;
    const available = candidatesById.get(id) ?? [];
    if (available.length === 0) {
      throw new CoreError("DEPENDENCY_MISSING", `Package is not available: ${id}`, {
        packageId: id,
        requestedBy: (requirements.get(id) ?? []).map((item) => item.requestedBy)
      });
    }

    const idRequirements = requirements.get(id) ?? [];
    const ranges = idRequirements.map((item) => item.range).join(" ");
    const version = maxSatisfying(
      sortVersionsDescending(available.map((item) => item.release.version)),
      ranges
    );
    if (!version) {
      throw new CoreError("VERSION_CONFLICT", `No version of ${id} satisfies requirements`, {
        packageId: id,
        requirements: idRequirements,
        available: available.map((item) => item.release.version)
      });
    }

    const existing = selected.get(id);
    if (existing && existing.release.version !== version) {
      throw new CoreError("VERSION_CONFLICT", `Conflicting selected versions for ${id}`, {
        packageId: id,
        selected: existing.release.version,
        required: version,
        requirements: idRequirements
      });
    }
    if (existing) continue;

    const candidate = available.find((item) => item.release.version === version);
    if (!candidate) {
      throw new CoreError("VERSION_CONFLICT", `Unable to select ${id}@${version}`);
    }
    selected.set(id, candidate);

    for (const dependency of candidate.manifest.requires ?? []) {
      addRequirement(dependency.id, {
        range: dependency.version,
        requestedBy: candidate.release.id,
        optional: false
      });
      pending.push(dependency.id);
    }

    for (const dependency of candidate.manifest.optional ?? []) {
      const optionalCandidates = candidatesById.get(dependency.id) ?? [];
      const availableOptional = optionalCandidates.some((item) =>
        satisfies(item.release.version, dependency.version)
      );
      if (!availableOptional) continue;
      addRequirement(dependency.id, {
        range: dependency.version,
        requestedBy: candidate.release.id,
        optional: true
      });
      pending.push(dependency.id);
    }
  }

  for (const item of selected.values()) {
    const requirementsForPackage = requirements.get(item.release.id) ?? [];
    for (const requirement of requirementsForPackage) {
      if (!satisfies(item.release.version, requirement.range)) {
        throw new CoreError(
          "VERSION_CONFLICT",
          `Selected ${item.release.id}@${item.release.version} does not satisfy ${requirement.range}`,
          {
            packageId: item.release.id,
            version: item.release.version,
            requirement
          }
        );
      }
    }
  }

  const packages: LockedPackageV2[] = [];
  const manifests = new Map<string, Manifest>();
  const releases = new Map<string, PackageRelease>();

  for (const candidate of [...selected.values()].sort((left, right) =>
    left.release.id.localeCompare(right.release.id)
  )) {
    if (!apiVersionSatisfies(options.coreApi, candidate.manifest.coreApi)) {
      throw new CoreError(
        "CORE_API_INCOMPATIBLE",
        `Package ${candidate.release.id} requires coreApi ${candidate.manifest.coreApi}`,
        {
          packageId: candidate.release.id,
          required: candidate.manifest.coreApi,
          host: options.coreApi
        }
      );
    }
    const trust = evaluatePackageTrust(candidate.release, trustStore);
    options.revocations.assertReleaseAllowed(candidate.release);
    const requestedBy = [
      ...new Set(
        (requirements.get(candidate.release.id) ?? []).map((item) => item.requestedBy)
      )
    ].sort();

    packages.push({
      id: candidate.release.id,
      version: candidate.release.version,
      kind: candidate.release.kind,
      publisher: candidate.release.publisher,
      requestedBy,
      artifact: {
        digest: candidate.release.artifact.digest,
        sizeBytes: candidate.release.artifact.sizeBytes
      },
      manifestDigest: candidate.release.manifestDigest,
      signatures: structuredClone(candidate.release.signatures),
      acceptedBy: trust.acceptedBy,
      runtimeMode: runtimeModeFor(candidate.manifest)
    });
    manifests.set(candidate.release.id, candidate.manifest);
    releases.set(candidate.release.id, candidate.release);
  }

  const profileDigest = sha256Json(profile);
  const trustPolicyDigest = sha256Json(trustStore.policy);
  const snapshotInput = {
    lockfileVersion: 2,
    coreApi: options.coreApi,
    profileDigest,
    packages: packages.map((item) => ({
      id: item.id,
      version: item.version,
      kind: item.kind,
      artifactDigest: item.artifact.digest,
      manifestDigest: item.manifestDigest,
      runtimeMode: item.runtimeMode
    }))
  };
  const snapshotHash = sha256Json(snapshotInput);

  const lockfile: LockfileV2 = {
    lockfileVersion: 2,
    coreApi: options.coreApi,
    profile: profile.name,
    profileDigest,
    packages,
    trustPolicyDigest,
    revocationSnapshots: options.revocations
      .getSnapshot()
      .map((item) => ({
        listId: item.listId,
        issuerKeyId: item.issuerKeyId,
        sequence: item.sequence
      })),
    snapshotAlgorithm: "insertall-jcs-sha256-v1",
    snapshotHash
  };
  validateLockfileV2(lockfile);

  return { lockfile, manifests, releases };
}

export function validateSignedCatalog(input: unknown): CatalogV2 {
  return validateCatalogV2(input);
}
