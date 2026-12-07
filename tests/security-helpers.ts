import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { sha256Bytes } from "../packages/common/src/digest.js";
import type {
  PackageRelease,
  TrustStore
} from "../packages/spec/src/types.js";
import {
  encodePublicKey,
  deriveKeyId
} from "../packages/security/src/signature.js";

export interface TestKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyId: string;
  publicKeyBase64Url: string;
}

export function createTestKeyPair(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicKey,
    keyId: deriveKeyId(publicKey),
    publicKeyBase64Url: encodePublicKey(publicKey)
  };
}

export function createRelease(overrides: Partial<PackageRelease> = {}): PackageRelease {
  const artifactBytes = Buffer.from("insertall-test-artifact", "utf8");
  return {
    schemaVersion: 1,
    trustDomain: "insertall",
    id: "org.test.plugins.sample",
    version: "1.0.0",
    kind: "plugin",
    publisher: "org.test",
    artifact: {
      uri: "sample.iapkg",
      digest: sha256Bytes(artifactBytes),
      sizeBytes: artifactBytes.length
    },
    manifestDigest: sha256Bytes(Buffer.from("manifest-bytes", "utf8")),
    signatures: [],
    ...overrides
  };
}

export function corruptBase64Url(value: string): string {
  return `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`;
}

export function createTrustStore(
  publisherKey: TestKeyPair,
  revokerKey: TestKeyPair,
  overrides: Partial<TrustStore["policy"]> = {}
): TrustStore {
  return {
    schemaVersion: 1,
    keys: [
      {
        keyId: publisherKey.keyId,
        algorithm: "ed25519",
        publicKey: publisherKey.publicKeyBase64Url,
        roles: ["publisher"],
        enabled: true,
        publisherNamespaces: ["org.test"]
      },
      {
        keyId: revokerKey.keyId,
        algorithm: "ed25519",
        publicKey: revokerKey.publicKeyBase64Url,
        roles: ["revoker"],
        enabled: true
      }
    ],
    policy: {
      defaultMinimumTrust: "publisher",
      hostPackages: [],
      nativePackages: [],
      minimumVersions: {},
      requireHardenedOsForThirdParty: true,
      allowLegacyLocal: false,
      revocationLists: [
        {
          listId: "main",
          issuerKeyId: revokerKey.keyId,
          maxAgeMs: 24 * 60 * 60 * 1000,
          offlineLeaseMs: 24 * 60 * 60 * 1000
        }
      ],
      ...overrides
    }
  };
}
