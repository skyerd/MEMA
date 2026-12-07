import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parseJsonStrict } from "../../../packages/common/src/canonical-json.js";
import { CoreError } from "../../../packages/common/src/errors.js";
import { verifyPackageArtifact } from "../../../packages/security/src/package-verifier.js";
import {
  RevocationStore,
  parseRevocationList
} from "../../../packages/security/src/revocation-store.js";
import { validatePackageRelease } from "../../../packages/security/src/schemas.js";
import { parseTrustStore } from "../../../packages/security/src/trust-store.js";

async function readText(path: string): Promise<string> {
  return readFile(resolve(path), "utf8");
}

export async function verifyPackageCommand(options: {
  releasePath: string;
  artifactPath: string;
  trustStorePath: string;
  revocationListPath?: string;
  stagePath?: string;
}): Promise<Record<string, unknown>> {
  const release = validatePackageRelease(parseJsonStrict(await readText(options.releasePath)));
  const trustStore = parseTrustStore(await readText(options.trustStorePath));
  const revocations = new RevocationStore();
  if (options.revocationListPath) {
    revocations.applyList(
      parseRevocationList(await readText(options.revocationListPath)),
      trustStore
    );
  }
  const artifactBytes = await readFile(resolve(options.artifactPath));
  const stage = options.stagePath
    ? resolve(options.stagePath)
    : await mkdtemp(`${tmpdir()}/insertall-verify-`);
  try {
    const result = await verifyPackageArtifact({
      release,
      artifactBytes,
      trustStore,
      revocations,
      destinationDirectory: stage
    });
    return {
      valid: true,
      id: result.manifest.id,
      version: result.manifest.version,
      kind: result.manifest.kind,
      publisher: result.manifest.publisher,
      artifactDigest: result.artifactDigest,
      manifestDigest: result.manifestDigest,
      trustLevel: result.trustLevel,
      acceptedBy: result.acceptedBy,
      files: result.archive.files
    };
  } finally {
    if (!options.stagePath) await rm(stage, { recursive: true, force: true });
  }
}

export async function inspectReleaseCommand(path: string): Promise<Record<string, unknown>> {
  const release = validatePackageRelease(parseJsonStrict(await readText(path)));
  return {
    id: release.id,
    version: release.version,
    kind: release.kind,
    publisher: release.publisher,
    artifact: release.artifact,
    manifestDigest: release.manifestDigest,
    signatures: release.signatures.map((signature) => ({
      algorithm: signature.algorithm,
      keyId: signature.keyId,
      signedAt: signature.signedAt ?? null
    }))
  };
}

export async function inspectRevocationCommand(options: {
  revocationListPath: string;
  trustStorePath: string;
}): Promise<Record<string, unknown>> {
  const trustStore = parseTrustStore(await readText(options.trustStorePath));
  const list = parseRevocationList(await readText(options.revocationListPath));
  const store = new RevocationStore();
  store.applyList(list, trustStore);
  const snapshot = store.getSnapshot();
  return {
    lists: snapshot.map((item) => ({
      listId: item.listId,
      sequence: item.sequence,
      entries: item.entries.length,
      expiresAt: item.expiresAt
    })),
    revocationEpoch: store.getRevocationEpoch()
  };
}

export function requireOption(value: string | undefined, name: string): string {
  if (!value) throw new CoreError("MISSING_ARGUMENT", `Missing --${name}`);
  return value;
}
