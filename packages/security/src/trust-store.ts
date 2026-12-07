import { CoreError } from "../../common/src/errors.js";
import { parseVersion, compareVersions } from "../../common/src/semver.js";
import {
  parseJsonStrict
} from "../../common/src/canonical-json.js";
import type {
  PackageRelease,
  TrustLevel,
  TrustStore,
  TrustedKey
} from "../../spec/src/types.js";
import {
  decodePublicKey,
  deriveKeyId,
  verifyPackageSignature
} from "./signature.js";
import {
  validatePackageRelease,
  validateTrustStore as validateTrustStoreSchema
} from "./schemas.js";

export interface AcceptedSignature {
  keyId: string;
  trustLevel: TrustLevel;
}

export interface PackageTrustEvaluation {
  trustLevel: TrustLevel;
  acceptedBy: AcceptedSignature[];
}

const TRUST_RANK: Record<TrustLevel, number> = {
  publisher: 1,
  curated: 2,
  host: 3
};

export function trustLevelRank(level: TrustLevel): number {
  return TRUST_RANK[level];
}

export function assertTrustLevel(actual: TrustLevel, required: TrustLevel): void {
  if (TRUST_RANK[actual] < TRUST_RANK[required]) {
    throw new CoreError(
      "TRUST_LEVEL_INSUFFICIENT",
      `Trust level ${actual} is below required ${required}`,
      { actual, required }
    );
  }
}

export function publisherNamespaceAllowed(
  namespaces: string[],
  publisher: string
): boolean {
  return namespaces.some(
    (namespace) => publisher === namespace || publisher.startsWith(`${namespace}.`)
  );
}

function keyTrustLevel(key: TrustedKey): TrustLevel | null {
  if (key.roles.includes("host")) return "host";
  if (key.roles.includes("curator")) return "curated";
  if (key.roles.includes("publisher")) return "publisher";
  return null;
}

export function validateTrustStore(input: unknown): TrustStore {
  const trustStore = validateTrustStoreSchema(input);
  const keyIds = new Set<string>();
  const listIds = new Set<string>();

  for (const key of trustStore.keys) {
    if (keyIds.has(key.keyId)) {
      throw new CoreError("INVALID_TRUST_STORE", `Duplicate trust key: ${key.keyId}`, {
        keyId: key.keyId
      });
    }
    keyIds.add(key.keyId);

    const decoded = decodePublicKey(key.publicKey);
    const actualKeyId = deriveKeyId(decoded);
    if (actualKeyId !== key.keyId) {
      throw new CoreError("TRUST_KEY_ID_MISMATCH", "Trusted keyId does not match public key", {
        expected: key.keyId,
        actual: actualKeyId
      });
    }

    if (key.roles.includes("publisher")) {
      if (!key.publisherNamespaces || key.publisherNamespaces.length === 0) {
        throw new CoreError(
          "INVALID_TRUST_STORE",
          "Publisher key requires publisherNamespaces",
          { keyId: key.keyId }
        );
      }
    }
  }

  for (const [packageId, version] of Object.entries(trustStore.policy.minimumVersions)) {
    try {
      parseVersion(version);
    } catch {
      throw new CoreError(
        "INVALID_TRUST_STORE",
        `Invalid minimum version for ${packageId}`,
        { packageId, version }
      );
    }
  }

  for (const list of trustStore.policy.revocationLists) {
    const identity = `${JSON.stringify(list.listId)}:${JSON.stringify(list.issuerKeyId)}`;
    if (listIds.has(identity)) {
      throw new CoreError("INVALID_TRUST_STORE", `Duplicate revocation list: ${list.listId}`, {
        listId: list.listId,
        issuerKeyId: list.issuerKeyId
      });
    }
    listIds.add(identity);
    const issuer = trustStore.keys.find((key) => key.keyId === list.issuerKeyId);
    if (!issuer || !issuer.roles.includes("revoker")) {
      throw new CoreError(
        "INVALID_TRUST_STORE",
        "Revocation list issuer must be a trusted revoker",
        { listId: list.listId, issuerKeyId: list.issuerKeyId }
      );
    }
  }

  return trustStore;
}

export function parseTrustStore(text: string): TrustStore {
  return validateTrustStore(parseJsonStrict(text));
}

export function evaluatePackageTrust(
  releaseInput: unknown,
  trustStoreInput: unknown,
  requiredLevel?: TrustLevel
): PackageTrustEvaluation {
  const release = validatePackageRelease(releaseInput);
  const trustStore = validateTrustStore(trustStoreInput);

  const minimumVersion = trustStore.policy.minimumVersions[release.id];
  if (minimumVersion && compareVersions(release.version, minimumVersion) < 0) {
    throw new CoreError(
      "PACKAGE_DOWNGRADE_BLOCKED",
      `Package ${release.id}@${release.version} is below minimum ${minimumVersion}`,
      { packageId: release.id, version: release.version, minimumVersion }
    );
  }

  if (release.signatures.length === 0) {
    throw new CoreError("SIGNATURE_MISSING", `Package ${release.id} has no signatures`, {
      packageId: release.id
    });
  }

  const acceptedBy: AcceptedSignature[] = [];
  for (const signature of release.signatures) {
    const key = trustStore.keys.find((candidate) => candidate.keyId === signature.keyId);
    if (!key || !key.enabled) {
      throw new CoreError("SIGNER_NOT_TRUSTED", `Signer ${signature.keyId} is not trusted`, {
        packageId: release.id,
        keyId: signature.keyId
      });
    }

    const level = keyTrustLevel(key);
    if (!level) {
      throw new CoreError("SIGNER_NOT_TRUSTED", `Signer ${signature.keyId} has no trust role`, {
        packageId: release.id,
        keyId: signature.keyId
      });
    }

    if (level === "publisher") {
      if (
        !key.publisherNamespaces ||
        !publisherNamespaceAllowed(key.publisherNamespaces, release.publisher)
      ) {
        throw new CoreError(
          "PUBLISHER_NAMESPACE_NOT_TRUSTED",
          `Signer is not trusted for publisher ${release.publisher}`,
          { packageId: release.id, publisher: release.publisher, keyId: key.keyId }
        );
      }
    }

    const publicKey = decodePublicKey(key.publicKey);
    if (!verifyPackageSignature(release, signature, publicKey)) {
      throw new CoreError("SIGNATURE_INVALID", `Invalid signature for ${release.id}`, {
        packageId: release.id,
        keyId: key.keyId
      });
    }
    acceptedBy.push({ keyId: key.keyId, trustLevel: level });
  }

  const highest = acceptedBy.reduce<TrustLevel>(
    (current, item) =>
      TRUST_RANK[item.trustLevel] > TRUST_RANK[current] ? item.trustLevel : current,
    "publisher"
  );
  assertTrustLevel(highest, requiredLevel ?? trustStore.policy.defaultMinimumTrust);

  return {
    trustLevel: highest,
    acceptedBy: acceptedBy.sort((left, right) => left.keyId.localeCompare(right.keyId))
  };
}

export function findTrustedKey(
  trustStore: TrustStore,
  keyId: string,
  role: "host" | "curator" | "publisher" | "revoker"
): TrustedKey | undefined {
  return trustStore.keys.find(
    (key) => key.keyId === keyId && key.enabled && key.roles.includes(role)
  );
}

export function assertPublisherNamespace(
  trustStore: TrustStore,
  keyId: string,
  publisher: string
): void {
  const key = trustStore.keys.find((candidate) => candidate.keyId === keyId);
  if (!key || !key.enabled) {
    throw new CoreError("SIGNER_NOT_TRUSTED", `Signer ${keyId} is not trusted`, { keyId });
  }
  if (
    key.roles.includes("publisher") &&
    !key.roles.includes("host") &&
    !key.roles.includes("curator") &&
    (!key.publisherNamespaces ||
      !publisherNamespaceAllowed(key.publisherNamespaces, publisher))
  ) {
    throw new CoreError(
      "PUBLISHER_NAMESPACE_NOT_TRUSTED",
      `Signer ${keyId} is not trusted for publisher ${publisher}`,
      { keyId, publisher }
    );
  }
}
