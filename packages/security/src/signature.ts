import {
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject
} from "node:crypto";
import { domainSeparatedBytes } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";
import { sha256Bytes, type Sha256Digest } from "../../common/src/digest.js";
import type { PackageRelease, PackageSignature } from "../../spec/src/types.js";

const PACKAGE_SIGNATURE_DOMAIN = "insertall/package-release/v1";

export interface PackageSigningDescriptor {
  schemaVersion: 1;
  trustDomain: "insertall";
  id: string;
  version: string;
  kind: PackageRelease["kind"];
  publisher: string;
  artifact: PackageRelease["artifact"];
  manifestDigest: string;
}

function publicKeyDer(publicKey: KeyObject | Uint8Array): Buffer {
  if (publicKey instanceof Uint8Array) return Buffer.from(publicKey);
  const exported = publicKey.export({ format: "der", type: "spki" });
  return Buffer.isBuffer(exported) ? exported : Buffer.from(exported);
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new CoreError("SIGNATURE_INVALID", "Signature is not valid base64url");
  }
  return Buffer.from(value, "base64url");
}

export function deriveKeyId(publicKey: KeyObject | Uint8Array): Sha256Digest {
  return sha256Bytes(publicKeyDer(publicKey));
}

export function decodePublicKey(publicKeyBase64Url: string): KeyObject {
  try {
    return createPublicKey({
      key: decodeBase64Url(publicKeyBase64Url),
      format: "der",
      type: "spki"
    });
  } catch {
    throw new CoreError("INVALID_PUBLIC_KEY", "Public key is not valid Ed25519 SPKI DER");
  }
}

export function encodePublicKey(publicKey: KeyObject): string {
  return encodeBase64Url(publicKeyDer(publicKey));
}

export function packageSigningPayload(
  release: PackageRelease | PackageSigningDescriptor,
  keyId: string
): Buffer {
  return domainSeparatedBytes(PACKAGE_SIGNATURE_DOMAIN, {
    schemaVersion: release.schemaVersion,
    trustDomain: release.trustDomain,
    id: release.id,
    version: release.version,
    kind: release.kind,
    publisher: release.publisher,
    publisherKeyId: keyId,
    artifact: {
      digest: release.artifact.digest,
      sizeBytes: release.artifact.sizeBytes
    },
    manifestDigest: release.manifestDigest
  });
}

export function signPackageRelease(
  release: PackageRelease,
  privateKey: KeyObject | string,
  keyId?: string,
  signedAt?: string
): PackageSignature {
  if ((release.signatures?.length ?? 0) > 0) {
    throw new CoreError(
      "SIGNATURE_ALREADY_PRESENT",
      "Sign a release descriptor before attaching signatures"
    );
  }
  const keyObject = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const resolvedKeyId = keyId ?? deriveKeyId(createPublicKey(keyObject));
  const signatureBytes = sign(null, packageSigningPayload(release, resolvedKeyId), keyObject);
  return {
    algorithm: "ed25519",
    keyId: resolvedKeyId,
    signature: encodeBase64Url(signatureBytes),
    ...(signedAt ? { signedAt } : {})
  };
}

export function verifyPackageSignature(
  release: PackageRelease,
  signature: PackageSignature,
  publicKey: KeyObject | Uint8Array
): boolean {
  if (signature.algorithm !== "ed25519") {
    throw new CoreError("SIGNATURE_ALGORITHM_UNSUPPORTED", "Unsupported signature algorithm", {
      algorithm: signature.algorithm
    });
  }
  const keyObject = publicKey instanceof Uint8Array ? createPublicKeyFromDer(publicKey) : publicKey;
  const actualKeyId = deriveKeyId(keyObject);
  if (actualKeyId !== signature.keyId) {
    throw new CoreError("SIGNATURE_KEY_MISMATCH", "Signature keyId does not match public key", {
      expected: signature.keyId,
      actual: actualKeyId
    });
  }
  try {
    return verify(
      null,
      packageSigningPayload(release, signature.keyId),
      keyObject,
      decodeBase64Url(signature.signature)
    );
  } catch {
    return false;
  }
}

function createPublicKeyFromDer(bytes: Uint8Array): KeyObject {
  return createPublicKey({
    key: Buffer.from(bytes),
    format: "der",
    type: "spki"
  });
}
