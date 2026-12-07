import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { testPlugin } from "../apps/cli/src/plugin-kit/test.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { installPackage } from "../apps/cli/src/plugin-kit/install-package.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";
import { expectCode } from "./helpers.js";

async function withTemp<T>(callback: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mema-plugin-test-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function expectFailure(
  action: () => Promise<unknown>,
  code: string
): Promise<void> {
  await assert.rejects(action, (error: unknown) => expectCode(error, code));
}

test("plugin new 生成的骨架能直接通过契约自测", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "hello");
    const scaffold = await scaffoldPlugin({
      directory: pluginDir,
      publisher: "org.example",
      displayName: "Hello 示例"
    });
    assert.equal(scaffold.id, "org.example.plugins.hello");

    const report = await testPlugin({ directory: pluginDir });
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.ok(report.planDigest?.startsWith("sha256:"));
    assert.deepEqual(report.permissions, []);
  });
});

test("plugin test 能指出声明与实现不一致", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "broken");
    await scaffoldPlugin({ directory: pluginDir, publisher: "org.example" });
    const manifestPath = join(pluginDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      provides: { tools: Array<Record<string, unknown>> };
    };
    const first = manifest.provides.tools[0]!;
    manifest.provides.tools.push({ ...first, id: "org.example.plugins.broken.ghost" });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = await testPlugin({ directory: pluginDir });
    assert.equal(report.ok, false);
    const tools = report.checks.find((check) => check.name === "tools");
    assert.equal(tools?.status, "fail");
  });
});

test("plugin pack 同输入同摘要，且拒绝代码文件", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "hello");
    await scaffoldPlugin({ directory: pluginDir, publisher: "org.example" });

    const first = await packPlugin({
      directory: pluginDir,
      outPath: join(directory, "a.iapkg")
    });
    const second = await packPlugin({
      directory: pluginDir,
      outPath: join(directory, "b.iapkg")
    });
    assert.equal(first.digest, second.digest);
    assert.deepEqual(
      await readFile(join(directory, "a.iapkg")),
      await readFile(join(directory, "b.iapkg"))
    );

    await writeFile(join(pluginDir, "evil.js"), "console.log('no')\n");
    await expectFailure(
      () => packPlugin({ directory: pluginDir, outPath: join(directory, "c.iapkg") }),
      "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN"
    );
  });
});

test("plugin sign 产出的 release 能被安装链验证；篡改包必须失败", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "hello");
    await scaffoldPlugin({ directory: pluginDir, publisher: "org.example" });
    const identity = await createIdentity({ directory: pluginDir, publisher: "org.example" });

    const artifactPath = join(directory, "hello-0.1.0.iapkg");
    const packed = await packPlugin({ directory: pluginDir, outPath: artifactPath });
    const signed = await signArtifact({
      artifactPath,
      identityPath: identity.identityPath,
      outPath: join(directory, "hello.release.json")
    });
    assert.equal(signed.artifactDigest, packed.digest);
    assert.equal(signed.keyId, identity.keyId);

    const result = await installPackage({
      artifactPath,
      releasePath: join(directory, "hello.release.json"),
      trustStorePath: identity.trustStorePath,
      revocationListPath: identity.revocationPath,
      rootDirectory: join(directory, "root")
    });
    assert.equal(result.status, "active");
    assert.equal(result.activated, true);

    const tampered = Buffer.from(await readFile(artifactPath));
    tampered[tampered.length - 30] = tampered[tampered.length - 30]! ^ 0xff;
    await writeFile(join(directory, "tampered.iapkg"), tampered);
    await expectFailure(
      () =>
        installPackage({
          artifactPath: join(directory, "tampered.iapkg"),
          releasePath: join(directory, "hello.release.json"),
          trustStorePath: identity.trustStorePath,
          revocationListPath: identity.revocationPath,
          rootDirectory: join(directory, "root2")
        }),
      "PACKAGE_DIGEST_MISMATCH"
    );
  });
});

test("安装后新进程可从 CURRENT 恢复插件并真实调用工具", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "hello");
    await scaffoldPlugin({ directory: pluginDir, publisher: "org.example" });
    const identity = await createIdentity({ directory: pluginDir, publisher: "org.example" });
    const artifactPath = join(directory, "hello-0.1.0.iapkg");
    await packPlugin({ directory: pluginDir, outPath: artifactPath });
    await signArtifact({
      artifactPath,
      identityPath: identity.identityPath,
      outPath: join(directory, "hello.release.json")
    });
    const root = join(directory, "root");
    await installPackage({
      artifactPath,
      releasePath: join(directory, "hello.release.json"),
      trustStorePath: identity.trustStorePath,
      revocationListPath: identity.revocationPath,
      rootDirectory: root
    });

    // 模拟"关掉再打开"：全新的 Kernel，只从安装根恢复
    const host = await loadInstalledKernel(root);
    assert.ok(host.active.includes("org.example.plugins.hello"));

    const output = (await host.kernel.invokeTool({
      toolId: "org.example.plugins.hello.greet",
      input: { name: "肖月涵" },
      caller: { kind: "host", id: "host:plugin-kit-test" }
    })) as { message: string };
    assert.equal(output.message, "Hello, 肖月涵");
  });
});

test("签名身份与 manifest publisher 不一致时拒绝签名", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "hello");
    await scaffoldPlugin({ directory: pluginDir, publisher: "org.example" });
    const identity = await createIdentity({ directory: pluginDir, publisher: "org.other" });
    const artifactPath = join(directory, "hello.iapkg");
    await packPlugin({ directory: pluginDir, outPath: artifactPath });
    await expectFailure(
      () =>
        signArtifact({
          artifactPath,
          identityPath: identity.identityPath,
          outPath: join(directory, "hello.release.json")
        }),
      "PUBLISHER_MISMATCH"
    );
  });
});

test("目录缺少 manifest.json 时 pack 明确失败", async () => {
  await withTemp(async (directory) => {
    const empty = join(directory, "empty");
    await mkdir(empty, { recursive: true });
    await writeFile(join(empty, "readme.txt"), "hi\n");
    await expectFailure(
      () => packPlugin({ directory: empty, outPath: join(directory, "x.iapkg") }),
      "PACKAGE_ARCHIVE_INVALID"
    );
  });
});

test("契约自测把编译错误定位拼进诊断，作者能直接找到字段", async () => {
  await withTemp(async (directory) => {
    const pluginDir = join(directory, "bad-resource");
    // 显式给 name，保证 id 与下面构造的资源标识一致（不依赖目录名推断）
    await scaffoldPlugin({ directory: pluginDir, publisher: "org.example", name: "hello" });

    // 给骨架加一个静态资源，值写成模板占位：编译期必须报错，且报错里能定位到具体字段
    const resourceId = "org.example.plugins.hello.items";
    const pluginPath = join(pluginDir, "plugin.json");
    const plugin = JSON.parse(await readFile(pluginPath, "utf8")) as {
      resources: Record<string, { value?: unknown }>;
    };
    plugin.resources[resourceId] = { value: { note: "{{ steps.x }}" } };
    await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, "utf8");

    const manifestPath = join(pluginDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      provides: { resources: unknown[] };
    };
    manifest.provides.resources.push({
      id: resourceId,
      capabilityApi: "1.0",
      permission: "notes.read",
      description: "测试用静态资源"
    });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const result = await testPlugin({ directory: pluginDir });
    const compile = result.checks.find((check) => check.name === "compile");
    assert.equal(compile?.status, "fail");
    // 资源 ID 与字段路径都要出现，否则多资源时作者无从下手
    assert.match(String(compile?.detail), /DECLARATIVE_RESOURCE_NOT_STATIC/);
    assert.match(String(compile?.detail), new RegExp(resourceId.replace(/\./g, "\\.")));
    assert.match(String(compile?.detail), /\(at #\/resources\/.+?\/value\/note\)/);
  });
});
