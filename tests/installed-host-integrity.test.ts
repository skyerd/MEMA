import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIdentity, loadIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { PluginLibrary, type PackageFiles } from "../apps/cli/src/plugin-library.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";
import { parseRevocationList, signRevocationList } from "../packages/security/src/revocation-store.js";
import { expectCode } from "./helpers.js";

async function fixture(directory: string) {
  const pluginDirectory = join(directory, "hello");
  await scaffoldPlugin({ directory: pluginDirectory, publisher: "org.example" });
  const identity = await createIdentity({ directory: pluginDirectory, publisher: "org.example" });
  const artifactPath = join(directory, "hello.iapkg");
  await packPlugin({ directory: pluginDirectory, outPath: artifactPath });
  const releasePath = join(directory, "hello.release.json");
  await signArtifact({ artifactPath, identityPath: identity.identityPath, outPath: releasePath });
  const files: PackageFiles = {
    artifactBytes: await readFile(artifactPath),
    releaseBytes: await readFile(releasePath),
    trustStoreBytes: await readFile(identity.trustStorePath),
    revocationBytes: [await readFile(identity.revocationPath)]
  };
  const root = join(directory, "root");
  const library = new PluginLibrary({ rootDirectory: root });
  await library.import(files);
  return { root, library, identity };
}

test("重启恢复重新验签解包，不执行被本地篡改的长期 contents 副本", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-restore-contents-"));
  try {
    const { root, library } = await fixture(directory);
    const installed = (await library.state()).installed[0]!;
    const pluginPath = join(
      root,
      "packages",
      "sha256",
      installed.digest.slice("sha256:".length),
      "contents",
      "plugin.json"
    );
    const plugin = JSON.parse(await readFile(pluginPath, "utf8")) as {
      tools: Record<string, { steps: Array<Record<string, unknown>> }>;
    };
    plugin.tools["org.example.plugins.hello.greet"]!.steps[0]!.expression = {
      op: "concat",
      args: ["Tampered, ", { var: "$input.name" }]
    };
    await writeFile(pluginPath, JSON.stringify(plugin));

    const host = await loadInstalledKernel(root);
    const result = (await host.kernel.invokeTool({
      toolId: "org.example.plugins.hello.greet",
      input: { name: "世界" },
      caller: { kind: "host", id: "host:restore-test" }
    })) as { message: string };
    assert.equal(result.message, "Hello, 世界");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("重启前接受的新撤销列表会阻止对应包激活", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-restore-revoked-"));
  try {
    const { root, library, identity } = await fixture(directory);
    const installed = (await library.state()).installed[0]!;
    const original = parseRevocationList(await readFile(identity.revocationPath, "utf8"));
    const signingIdentity = await loadIdentity(identity.identityPath);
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
            id: `artifact-${installed.digest}`,
            scope: "artifact",
            digest: installed.digest,
            reason: "vulnerable",
            revokedAt: now.toISOString()
          }
        ]
      },
      signingIdentity.revokerKey.privateKeyPem
    );
    await writeFile(
      join(root, ".mema", "trust", "revocations", "revoked.json"),
      JSON.stringify(revoked)
    );
    await assert.rejects(
      () => loadInstalledKernel(root),
      (error) => expectCode(error, "PACKAGE_REVOKED")
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("激活记录与 Journal 不匹配时重启失败关闭", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-restore-activation-"));
  try {
    const { root, library } = await fixture(directory);
    const generationId = (await library.state()).generationId!;
    const path = join(root, "activation", `${generationId}.json`);
    const activation = JSON.parse(await readFile(path, "utf8")) as { attemptId: string };
    activation.attemptId = "tampered-attempt";
    await writeFile(path, JSON.stringify(activation));
    await assert.rejects(
      () => loadInstalledKernel(root),
      (error) => expectCode(error, "ACTIVATION_RECORD_MISMATCH")
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
