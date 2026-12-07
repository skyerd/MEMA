import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { PluginLibrary, type PackageFiles } from "../apps/cli/src/plugin-library.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";
import { expectCode } from "./helpers.js";

async function build(
  directory: string,
  name: string,
  missingDependency: boolean
): Promise<{ id: string; files: PackageFiles }> {
  const pluginDirectory = join(directory, name);
  const scaffold = await scaffoldPlugin({ directory: pluginDirectory, publisher: "org.example" });
  const manifestPath = join(pluginDirectory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    requires: Array<{ id: string; version: string }>;
  };
  if (missingDependency) {
    manifest.requires.push({ id: "org.missing.plugins.absent", version: "1.0.0" });
    await writeFile(manifestPath, JSON.stringify(manifest));
  }
  const identity = await createIdentity({ directory: pluginDirectory, publisher: "org.example" });
  const artifactPath = join(directory, `${name}.iapkg`);
  await packPlugin({ directory: pluginDirectory, outPath: artifactPath });
  const releasePath = join(directory, `${name}.release.json`);
  await signArtifact({ artifactPath, identityPath: identity.identityPath, outPath: releasePath });
  return {
    id: scaffold.id,
    files: {
      artifactBytes: await readFile(artifactPath),
      releaseBytes: await readFile(releasePath),
      trustStoreBytes: await readFile(identity.trustStorePath),
      revocationBytes: [await readFile(identity.revocationPath)]
    }
  };
}

test("候选代激活失败时导入明确失败，不持久化信任也不伪报成功", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-activation-failure-"));
  try {
    const broken = await build(directory, "broken", true);
    const root = join(directory, "root");
    const library = new PluginLibrary({ rootDirectory: root });
    await assert.rejects(
      () => library.import(broken.files),
      (error) => expectCode(error, "PLUGIN_ACTIVATION_FAILED")
    );
    assert.equal(await library.readStoredTrust(), null);
    await assert.rejects(
      () => loadInstalledKernel(root),
      (error) => expectCode(error, "GENERATION_NOT_ACTIVE")
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("已有可用插件时候选激活失败回滚到 base，原插件仍可重启使用", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mema-activation-rollback-"));
  try {
    const alpha = await build(directory, "alpha", false);
    const broken = await build(directory, "broken", true);
    const root = join(directory, "root");
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(alpha.files);
    const baseGeneration = (await library.state()).generationId;
    await assert.rejects(
      () => library.import(broken.files),
      (error) => expectCode(error, "PLUGIN_ACTIVATION_FAILED")
    );
    assert.equal((await library.state()).generationId, baseGeneration);
    const host = await loadInstalledKernel(root);
    assert.ok(host.active.includes(alpha.id));
    assert.ok(!host.active.includes(broken.id));
    const output = (await host.kernel.invokeTool({
      toolId: `${alpha.id}.greet`,
      input: { name: "回滚" },
      caller: { kind: "host", id: "host:rollback-test" }
    })) as { message: string };
    assert.equal(output.message, "Hello, 回滚");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
