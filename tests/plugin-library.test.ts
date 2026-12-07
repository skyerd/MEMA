import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { PluginLibrary, type PackageFiles } from "../apps/cli/src/plugin-library.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";
import { expectCode } from "./helpers.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

async function withTemp<T>(callback: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mema-library-test-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface BuiltPlugin {
  id: string;
  toolId: string;
  files: PackageFiles;
  artifactPath: string;
}

/** 走真实的作者流程产出交付物：脚手架 → 身份 → 打包 → 签名。 */
async function buildPlugin(
  directory: string,
  name: string,
  publisher: string
): Promise<BuiltPlugin> {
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
  await signArtifact({
    artifactPath,
    identityPath: identity.identityPath,
    outPath: releasePath
  });
  return {
    id: scaffold.id,
    toolId: `${scaffold.id}.greet`,
    artifactPath,
    files: {
      artifactBytes: await readFile(artifactPath),
      releaseBytes: await readFile(releasePath),
      trustStoreBytes: await readFile(identity.trustStorePath),
      revocationBytes: [await readFile(identity.revocationPath)]
    }
  };
}

async function hashTree(directory: string): Promise<string> {
  const entries: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name)
    )) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const digest = createHash("sha256").update(await readFile(path)).digest("hex");
      entries.push(`${path.slice(directory.length)}:${digest}`);
    }
  };
  await walk(directory);
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

test("两个不同发布者的插件可以共存，删除其中一个不影响另一个", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const library = new PluginLibrary({ rootDirectory: root });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");
    const beta = await buildPlugin(directory, "beta", "org.beta");

    const first = await library.import(alpha.files);
    assert.equal(first.status, "active");
    assert.deepEqual(
      first.installed.map((item) => item.id),
      [alpha.id]
    );

    // 关键回归：第二次导入不能把第一个顶掉。
    const second = await library.import(beta.files);
    assert.deepEqual(
      second.installed.map((item) => item.id),
      [alpha.id, beta.id]
    );

    const host = await loadInstalledKernel(root);
    assert.ok(host.active.includes(alpha.id));
    assert.ok(host.active.includes(beta.id));

    const removed = await library.remove(beta.id);
    assert.deepEqual(
      removed.installed.map((item) => item.id),
      [alpha.id]
    );

    const after = await loadInstalledKernel(root);
    assert.ok(after.active.includes(alpha.id));
    assert.ok(!after.active.includes(beta.id));
    const output = (await after.kernel.invokeTool({
      toolId: alpha.toolId,
      input: { name: "月涵" },
      caller: { kind: "host", id: "host:library-test" }
    })) as { message: string };
    assert.equal(output.message, "Hello, 月涵");
  });
});

test("同一内容重复导入是空操作，不会产生新代", async () => {
  await withTemp(async (directory) => {
    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");

    const first = await library.import(alpha.files);
    const again = await library.import(alpha.files);
    assert.equal(again.generationId, first.generationId);
    assert.equal(again.installed.length, 1);
  });
});

test("包被改动、签名被改动、缺信任库都在落盘前被拒绝", async () => {
  await withTemp(async (directory) => {
    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");
    // 解包暂存目录落在系统临时目录，而 node --test 会并行跑多个测试文件。
    // 直接数 /tmp 下的 mema-library-* 会被别的测试文件干扰，所以把本进程的
    // TMPDIR 指到自己的沙箱里，只观察这次调用产生的目录。
    const sandbox = join(directory, "tmp");
    await mkdir(sandbox, { recursive: true });
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = sandbox;
    const stages = async (): Promise<number> =>
      (await readdir(sandbox)).filter((name) => name.startsWith("mema-library-")).length;
    const stagesBefore = await stages();

    const tampered = Buffer.from(alpha.files.artifactBytes!);
    tampered[tampered.length - 30] = tampered[tampered.length - 30]! ^ 0xff;
    await assert.rejects(
      () => library.inspect({ ...alpha.files, artifactBytes: tampered }),
      (error: unknown) => expectCode(error, "PACKAGE_DIGEST_MISMATCH")
    );

    const release = JSON.parse(alpha.files.releaseBytes!.toString("utf8")) as {
      signatures: Array<{ signature: string }>;
    };
    const original = release.signatures[0]!.signature;
    release.signatures[0]!.signature =
      original.slice(0, -2) + (original.endsWith("AA") ? "BB" : "AA");
    await assert.rejects(
      () =>
        library.inspect({
          ...alpha.files,
          releaseBytes: Buffer.from(JSON.stringify(release))
        }),
      (error: unknown) => expectCode(error, "SIGNATURE_INVALID")
    );

    await assert.rejects(
      () => library.inspect({ artifactBytes: alpha.files.artifactBytes }),
      (error: unknown) => expectCode(error, "MISSING_ARGUMENT")
    );

    // 拒绝之后必须什么都没写：库仍然是空的。
    const state = await library.state();
    assert.equal(state.generationId, null);
    assert.deepEqual(state.installed, []);

    // 预检失败也不能在系统临时目录留下解包残留。
    const stagesAfter = await stages();
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    assert.equal(stagesAfter, stagesBefore, "失败的预检留下了临时解包目录");
  });
});

test("删到零个插件是合法状态，空安装根仍可启动", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const library = new PluginLibrary({ rootDirectory: root });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");
    await library.import(alpha.files);

    const state = await library.remove(alpha.id);
    assert.deepEqual(state.installed, []);
    assert.ok(state.generationId, "空代仍然要有一个 CURRENT，否则下次启动会报未安装");

    // 用户清空插件后仍能用同一个根打开宿主（只剩内置领域包）。
    const host = await loadInstalledKernel(root);
    assert.ok(host.active.includes("org.insertall.plugins.tasks"));

    // 再装回来要能成功：空代不是终点。
    const again = await library.import(alpha.files);
    assert.equal(again.installed.length, 1);
  });
});

test("移除不存在的插件报明确错误", async () => {
  await withTemp(async (directory) => {
    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");
    await library.import(alpha.files);

    await assert.rejects(
      () => library.remove("org.unknown.plugins.ghost"),
      (error: unknown) => expectCode(error, "LIBRARY_PLUGIN_NOT_FOUND")
    );
    const state = await library.state();
    assert.equal(state.installed.length, 1);
  });
});

test("导入插件不修改仓库任何源码文件", async () => {
  await withTemp(async (directory) => {
    const watched = ["packages", "apps", "contracts", "templates"].map((name) =>
      join(REPO_ROOT, name)
    );
    const before = await Promise.all(watched.map((path) => hashTree(path)));

    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");
    await library.import(alpha.files);
    await loadInstalledKernel(join(directory, "root"));

    const after = await Promise.all(watched.map((path) => hashTree(path)));
    assert.deepEqual(after, before, "插件安装改动了仓库源码，说明插件并非通过契约接入");
  });
});

test("导入预检把权限摆到用户面前：去重、排序、保留原因", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "with-perms");
    await scaffoldPlugin({
      directory: pluginDir,
      publisher: "org.example",
      displayName: "带权限的示例"
    });

    // 骨架默认不声明权限；这里显式写三条，其中两条是同一条权限的重复声明。
    const manifestPath = join(pluginDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      permissions: Array<{ action: string; resource: string; reason: string }>;
    };
    manifest.permissions = [
      { action: "tasks.write", resource: "capability/**", reason: "写入任务" },
      { action: "tasks.read", resource: "capability/**", reason: "读取任务" },
      { action: "tasks.read", resource: "capability/**", reason: "第二条说明（不应覆盖第一条）" }
    ];
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const identity = await createIdentity({ directory: pluginDir, publisher: "org.example" });
    const artifactPath = join(directory, "with-perms.iapkg");
    await packPlugin({ directory: pluginDir, outPath: artifactPath });
    const releasePath = join(directory, "with-perms.release.json");
    await signArtifact({
      artifactPath,
      identityPath: identity.identityPath,
      outPath: releasePath
    });

    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    const preflight = await library.inspect({
      artifactBytes: await readFile(artifactPath),
      releaseBytes: await readFile(releasePath),
      trustStoreBytes: await readFile(identity.trustStorePath),
      revocationBytes: [await readFile(identity.revocationPath)]
    });

    // 用户点"安装"前必须能看到这个包能碰什么。
    assert.deepEqual(
      preflight.permissions.map((permission) => permission.action),
      ["tasks.read", "tasks.write"],
      "权限应去重并按 action 排序；重复项不得让列表变长"
    );
    assert.equal(
      preflight.permissions[0]?.reason,
      "读取任务",
      "重复声明的空 reason 不得覆盖已有说明"
    );
    assert.equal(preflight.permissions[1]?.resource, "capability/**");
  });
});

test("未声明权限的包在预检里如实返回空列表，而不是省略字段", async () => {
  await withTemp(async (directory) => {
    const library = new PluginLibrary({ rootDirectory: join(directory, "root") });
    const alpha = await buildPlugin(directory, "alpha", "org.alpha");
    const preflight = await library.inspect(alpha.files);
    assert.deepEqual(preflight.permissions, []);
  });
});
