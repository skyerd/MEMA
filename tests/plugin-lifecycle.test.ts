/**
 * 插件生命周期验收。
 *
 * 这一组测的不是"某个函数返回值"，而是用户视角的三件事：
 * 1. 装第二个插件，第一个还在（此前 CLI 会把前一个顶掉）。
 * 2. 每个已装插件在 `plugins/<id>/` 有一个能看懂自己是什么的文件夹。
 * 3. 卸载之后，视图和原始发布文件一起消失，不留空壳。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { PluginLibrary, type PackageFiles } from "../apps/cli/src/plugin-library.js";
import { addPlugins } from "../apps/cli/src/plugin-kit/plugin-add.js";
import { expectCode } from "./helpers.js";

async function withTemp<T>(callback: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mema-lifecycle-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface Built {
  id: string;
  artifactPath: string;
  releasePath: string;
  identity: { trustStorePath: string; revocationPath: string };
  files: PackageFiles;
}

async function build(directory: string, name: string, publisher = "org.example"): Promise<Built> {
  const pluginDir = join(directory, name);
  const scaffold = await scaffoldPlugin({
    directory: pluginDir,
    publisher,
    displayName: `${name} 示例`
  });
  const identity = await createIdentity({ directory: pluginDir, publisher });
  const artifactPath = join(directory, `${name}.iapkg`);
  await packPlugin({ directory: pluginDir, outPath: artifactPath });
  const releasePath = join(directory, `${name}.release.json`);
  await signArtifact({ artifactPath, identityPath: identity.identityPath, outPath: releasePath });
  return {
    id: scaffold.id,
    artifactPath,
    releasePath,
    identity,
    files: {
      artifactBytes: await readFile(artifactPath),
      releaseBytes: await readFile(releasePath),
      trustStoreBytes: await readFile(identity.trustStorePath),
      revocationBytes: [await readFile(identity.revocationPath)]
    }
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test("连续装两个插件，两个都在：后装的不得顶掉先装的", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const beta = await build(directory, "beta", "org.other");
    const library = new PluginLibrary({ rootDirectory: root });

    await library.import(alpha.files);
    const afterSecond = await library.import(beta.files);

    assert.deepEqual(
      afterSecond.installed.map((item) => item.id).sort(),
      [alpha.id, beta.id].sort(),
      "第二次安装后当前代必须同时包含两个插件"
    );
    // 这是本轮修复的核心：Lockfile 不能只装新包。
    const state = await library.state();
    assert.equal(state.installed.length, 2);
    assert.ok(state.installed.every((item) => item.intact));
  });
});

test("每个已装插件有可读视图，写清身份、权限与卸载方式", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(alpha.files);

    const view = join(root, "plugins", alpha.id);
    const info = await readFile(join(view, "INFO.txt"), "utf8");
    assert.match(info, new RegExp(`ID：${alpha.id.replace(/\./g, "\\.")}`));
    assert.match(info, /版本：0\.1\.0/);
    assert.match(info, /发布者：org\.example/);
    // 必须说清"删这个文件夹不等于卸载"，否则用户会以为删干净了。
    assert.match(info, new RegExp(`mema plugin remove ${alpha.id.replace(/\./g, "\\.")}`));
    assert.match(info, /不会卸载/);

    // 清单是真实副本，不是摘要桩：作者写的字段要能对上。
    const manifest = JSON.parse(await readFile(join(view, "manifest.json"), "utf8")) as {
      id: string;
      provides: { tools: Array<{ id: string }> };
    };
    assert.equal(manifest.id, alpha.id);
    assert.ok(manifest.provides.tools.length > 0);

    // 根目录说明书与投放口说明也要在。
    assert.match(await readFile(join(root, "README.txt"), "utf8"), /inbox\//);
    assert.match(await readFile(join(root, "inbox", "README.txt"), "utf8"), /mema plugin add/);
  });
});

test("整个 plugins/ 被删掉后，下一次安装会重建全部视图", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const beta = await build(directory, "beta", "org.other");
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(alpha.files);
    await library.import(beta.files);

    await rm(join(root, "plugins"), { recursive: true, force: true });
    await library.import(beta.files); // 幂等：内容相同，不新建代

    assert.equal(await exists(join(root, "plugins", alpha.id, "INFO.txt")), true);
    assert.equal(await exists(join(root, "plugins", beta.id, "INFO.txt")), true);
  });
});

test("从 inbox 批量安装：同名 .iapkg 与 .release.json 自动配对", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const beta = await build(directory, "beta", "org.other");

    const inbox = join(root, "inbox");
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, "alpha.iapkg"), await readFile(alpha.artifactPath));
    await writeFile(join(inbox, "alpha.release.json"), await readFile(alpha.releasePath));
    await writeFile(join(inbox, "beta.iapkg"), await readFile(beta.artifactPath));
    await writeFile(join(inbox, "beta.release.json"), await readFile(beta.releasePath));
    // 两个发布者各自的信任库，按包名配对：一个目录级 truststore 装不下两把不同的公钥。
    await writeFile(
      join(inbox, "alpha.truststore.json"),
      await readFile(alpha.identity.trustStorePath)
    );
    await writeFile(
      join(inbox, "beta.truststore.json"),
      await readFile(beta.identity.trustStorePath)
    );
    // 发布者的信任库策略通常要求撤销列表，缺了会以 REVOCATION_LIST_MISSING 拒绝。
    await writeFile(
      join(inbox, "alpha.revocations.json"),
      await readFile(alpha.identity.revocationPath)
    );
    await writeFile(
      join(inbox, "beta.revocations.json"),
      await readFile(beta.identity.revocationPath)
    );

    const result = await addPlugins({ rootDirectory: root });
    assert.deepEqual(result.added.map((item) => item.id).sort(), [alpha.id, beta.id].sort());
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped, []);

    const list = await new PluginLibrary({ rootDirectory: root }).state();
    assert.equal(list.installed.length, 2);
  });
});

test("inbox 里没有配套签名文件时跳过并说明原因，不猜测、不硬装", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const inbox = join(root, "inbox");
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, "lonely.iapkg"), await readFile(alpha.artifactPath));

    const result = await addPlugins({ rootDirectory: root });
    assert.equal(result.added.length, 0);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0]!.reason, /\.release\.json/);
  });
});

test("卸载后视图与原始发布文件一起清掉，不留空壳", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const beta = await build(directory, "beta", "org.other");
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(alpha.files);
    await library.import(beta.files);

    const releases = join(root, ".mema", "trust", "releases");
    assert.ok((await readdir(releases)).some((name) => name.startsWith(alpha.id)));

    const state = await library.remove(alpha.id);

    assert.deepEqual(state.installed.map((item) => item.id), [beta.id]);
    assert.equal(await exists(join(root, "plugins", alpha.id)), false, "视图目录必须消失");
    assert.equal(await exists(join(root, "plugins", beta.id)), true, "其他插件不受影响");
    assert.equal(
      (await readdir(releases)).some((name) => name.startsWith(alpha.id)),
      false,
      "原始发布文件必须清掉，否则下次移除会读到过期条目"
    );
  });
});

test("卸载不存在的插件给出明确错误，不动现有安装", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(alpha.files);

    await assert.rejects(
      () => library.remove("org.example.plugins.nope"),
      (error: unknown) => expectCode(error, "LIBRARY_PLUGIN_NOT_FOUND")
    );
    const state = await library.state();
    assert.equal(state.installed.length, 1);
  });
});

test("视图目录里的用户自建文件不被清理", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const alpha = await build(directory, "alpha");
    const beta = await build(directory, "beta", "org.other");
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(alpha.files);
    await library.import(beta.files);

    // 用户在 plugins/ 下放自己的东西，同步时不能顺手删掉。
    const mine = join(root, "plugins", "我的笔记");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "note.txt"), "别删我", "utf8");

    await library.remove(alpha.id);
    assert.equal(await exists(join(mine, "note.txt")), true);
  });
});
