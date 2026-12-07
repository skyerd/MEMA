import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIdentity, loadIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { PluginLibrary, type PackageFiles } from "../apps/cli/src/plugin-library.js";
import { parseRevocationList, signRevocationList } from "../packages/security/src/revocation-store.js";
import type { PackageRelease } from "../packages/spec/src/types.js";
import { expectCode } from "./helpers.js";

async function build(directory: string, name: string, publisher: string) {
  const pluginDirectory = join(directory, name);
  const scaffold = await scaffoldPlugin({ directory: pluginDirectory, publisher });
  const identity = await createIdentity({ directory: pluginDirectory, publisher });
  const artifactPath = join(directory, `${name}.iapkg`);
  await packPlugin({ directory: pluginDirectory, outPath: artifactPath });
  const releasePath = join(directory, `${name}.release.json`);
  await signArtifact({ artifactPath, identityPath: identity.identityPath, outPath: releasePath });
  const files: PackageFiles = {
    artifactBytes: await readFile(artifactPath),
    releaseBytes: await readFile(releasePath),
    trustStoreBytes: await readFile(identity.trustStorePath),
    revocationBytes: [await readFile(identity.revocationPath)]
  };
  return { id: scaffold.id, identity, files };
}

test("多发布者同名 main 撤销列表独立持久化，自撤销包不能绕过", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-revocation-publishers-"));
  try {
    const alpha = await build(directory, "alpha", "org.alpha");
    const beta = await build(directory, "beta", "org.beta");
    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    await library.import(alpha.files);
    await library.import(beta.files);
    const stored = await library.readStoredTrust();
    assert.equal(stored?.revocationBytes.length, 2);
    const issuers = stored?.revocationBytes.map(
      (bytes) => parseRevocationList(bytes.toString("utf8")).issuerKeyId
    );
    assert.equal(new Set(issuers).size, 2);

    const gamma = await build(directory, "gamma", "org.gamma");
    const releaseBytes = gamma.files.releaseBytes;
    const originalRevocationBytes = gamma.files.revocationBytes?.[0];
    assert.ok(releaseBytes);
    assert.ok(originalRevocationBytes);
    const release = JSON.parse(releaseBytes.toString("utf8")) as PackageRelease;
    const original = parseRevocationList(originalRevocationBytes.toString("utf8"));
    const identity = await loadIdentity(gamma.identity.identityPath);
    const now = new Date();
    const revoked = signRevocationList(
      {
        schemaVersion: 1,
        listId: original.listId,
        issuerKeyId: original.issuerKeyId,
        sequence: original.sequence + 1,
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
        entries: [
          {
            id: `artifact-${release.artifact.digest}`,
            scope: "artifact",
            digest: release.artifact.digest,
            reason: "vulnerable",
            revokedAt: now.toISOString()
          }
        ]
      },
      identity.revokerKey.privateKeyPem
    );
    gamma.files.revocationBytes = [Buffer.from(JSON.stringify(revoked))];
    const before = await library.state();
    await assert.rejects(
      () => library.import(gamma.files),
      (error) => expectCode(error, "PACKAGE_REVOKED")
    );
    const after = await library.state();
    assert.equal(after.generationId, before.generationId);
    assert.deepEqual(after.installed.map((item) => item.id), before.installed.map((item) => item.id));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
