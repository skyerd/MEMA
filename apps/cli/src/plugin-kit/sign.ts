/**
 * 文件名: sign.ts
 * 描述: 对已打包的 .iapkg 生成 release.json 并签名。
 *       包内 manifest 必须与身份 publisher 一致，摘要直接取包内真实字节。
 */

import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";
import { sha256Bytes } from "../../../../packages/common/src/digest.js";
import { signPackageRelease } from "../../../../packages/security/src/signature.js";
import { validateManifest } from "../../../../packages/spec/src/validate.js";
import type { Manifest, PackageRelease } from "../../../../packages/spec/src/types.js";
import { loadIdentity } from "./identity.js";
import { readZipEntry } from "./zip-read.js";

export interface SignResult {
  readonly releasePath: string;
  readonly id: string;
  readonly version: string;
  readonly keyId: string;
  readonly artifactDigest: string;
}

export async function signArtifact(options: {
  artifactPath: string;
  identityPath: string;
  outPath?: string;
  signedAt?: string;
}): Promise<SignResult> {
  const artifactPath = resolve(options.artifactPath);
  const artifactBytes = await readFile(artifactPath).catch(() => undefined);
  if (!artifactBytes) {
    throw new CoreError("MISSING_ARGUMENT", `Artifact not found: ${options.artifactPath}`, {
      artifactPath
    });
  }

  const identity = await loadIdentity(options.identityPath);
  const manifestBytes = await readZipEntry(artifactBytes, "manifest.json");
  if (!manifestBytes) {
    throw new CoreError("PACKAGE_ARCHIVE_INVALID", "Archive is missing manifest.json");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(manifestBytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "manifest.json is not valid JSON", {
      message: error instanceof Error ? error.message : String(error)
    });
  }
  const manifest: Manifest = validateManifest(raw);

  if (manifest.publisher !== identity.publisher) {
    throw new CoreError(
      "PUBLISHER_MISMATCH",
      `Manifest publisher "${manifest.publisher}" does not match identity "${identity.publisher}"`,
      { manifestPublisher: manifest.publisher, identityPublisher: identity.publisher }
    );
  }
  if (!manifest.id.startsWith(`${manifest.publisher}.`)) {
    throw new CoreError("MANIFEST_NAMESPACE_MISMATCH", "Package id must start with publisher", {
      id: manifest.id,
      publisher: manifest.publisher
    });
  }

  const release: PackageRelease = {
    schemaVersion: 1,
    trustDomain: "insertall",
    id: manifest.id,
    version: manifest.version,
    kind: manifest.kind,
    publisher: manifest.publisher,
    artifact: {
      uri: basename(artifactPath),
      digest: sha256Bytes(artifactBytes),
      sizeBytes: artifactBytes.byteLength
    },
    manifestDigest: sha256Bytes(manifestBytes),
    signatures: []
  };

  release.signatures = [
    signPackageRelease(
      release,
      identity.publisherKey.privateKeyPem,
      identity.publisherKey.keyId,
      options.signedAt
    )
  ];

  const shortName = manifest.id.split(".").pop() ?? "package";
  const releasePath = resolve(
    options.outPath ?? join(dirname(artifactPath), `${shortName}-${manifest.version}.release.json`)
  );
  await writeFile(releasePath, `${JSON.stringify(release, null, 2)}\n`, "utf8");

  return {
    releasePath,
    id: manifest.id,
    version: manifest.version,
    keyId: identity.publisherKey.keyId,
    artifactDigest: release.artifact.digest
  };
}
