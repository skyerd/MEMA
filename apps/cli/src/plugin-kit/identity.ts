/**
 * 文件名: identity.ts
 * 描述: 生成插件作者身份：Ed25519 发布密钥、撤销密钥、TrustStore 与空撤销列表。
 *       私钥只写本地 .mema/identity.json（0600），不进入归档、不上传。
 */

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";
import { join, resolve } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";
import {
  deriveKeyId,
  encodePublicKey
} from "../../../../packages/security/src/signature.js";
import { signRevocationList } from "../../../../packages/security/src/revocation-store.js";
import type { TrustStore } from "../../../../packages/spec/src/types.js";

const DAY = 24 * 60 * 60 * 1000;

export interface Identity {
  schemaVersion: 1;
  publisher: string;
  createdAt: string;
  publisherKey: { keyId: string; privateKeyPem: string; publicKeyBase64Url: string };
  revokerKey: { keyId: string; privateKeyPem: string; publicKeyBase64Url: string };
}

export interface IdentityResult {
  readonly identityPath: string;
  readonly trustStorePath: string;
  readonly revocationPath: string;
  readonly keyId: string;
}

function keyPair(): {
  keyId: string;
  privateKeyPem: string;
  publicKeyBase64Url: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    keyId: deriveKeyId(publicKey),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyBase64Url: encodePublicKey(publicKey)
  };
}

export async function loadIdentity(path: string): Promise<Identity> {
  const text = await readFile(resolve(path), "utf8").catch(() => undefined);
  if (!text) {
    throw new CoreError("IDENTITY_MISSING", `Identity not found: ${path}`, { path });
  }
  const identity = JSON.parse(text) as Identity;
  if (!identity.publisherKey?.privateKeyPem) {
    throw new CoreError("IDENTITY_INVALID", "Identity is missing publisher private key", { path });
  }
  return identity;
}

export async function createIdentity(options: {
  directory: string;
  publisher: string;
  force?: boolean;
}): Promise<IdentityResult> {
  const directory = resolve(options.directory);
  const memaDirectory = join(directory, ".mema");
  const identityPath = join(memaDirectory, "identity.json");

  if (!options.force) {
    const existing = await readFile(identityPath, "utf8").catch(() => undefined);
    if (existing) {
      throw new CoreError(
        "IDENTITY_EXISTS",
        `Identity already exists at ${identityPath}; pass --force to replace`,
        { path: identityPath }
      );
    }
  }

  const publisherKey = keyPair();
  const revokerKey = keyPair();
  const now = new Date();
  const identity: Identity = {
    schemaVersion: 1,
    publisher: options.publisher,
    createdAt: now.toISOString(),
    publisherKey,
    revokerKey
  };

  const trustStore: TrustStore = {
    schemaVersion: 1,
    keys: [
      {
        keyId: publisherKey.keyId,
        algorithm: "ed25519",
        publicKey: publisherKey.publicKeyBase64Url,
        roles: ["publisher"],
        enabled: true,
        publisherNamespaces: [options.publisher]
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
          maxAgeMs: DAY,
          offlineLeaseMs: DAY
        }
      ]
    }
  };

  const revocation = signRevocationList(
    {
      schemaVersion: 1,
      listId: "main",
      issuerKeyId: revokerKey.keyId,
      sequence: 1,
      issuedAt: new Date(now.getTime() - 1000).toISOString(),
      expiresAt: new Date(now.getTime() + 30 * DAY).toISOString(),
      entries: []
    },
    revokerKey.privateKeyPem
  );

  await mkdir(memaDirectory, { recursive: true });
  await writeFile(identityPath, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  await chmod(identityPath, 0o600);
  const trustStorePath = join(memaDirectory, "truststore.json");
  const revocationPath = join(memaDirectory, "revocations.json");
  await writeFile(trustStorePath, `${JSON.stringify(trustStore, null, 2)}\n`, "utf8");
  await writeFile(revocationPath, `${JSON.stringify(revocation, null, 2)}\n`, "utf8");

  return { identityPath, trustStorePath, revocationPath, keyId: publisherKey.keyId };
}
