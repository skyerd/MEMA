/**
 * 文件名: plugin-selftest.mts
 * 描述: 一条命令验收"插件作者 → 宿主安装"整条链路。
 *       与 tests/plugin-kit.test.ts 同源，但输出面向人而不是断言。
 * 用法: npm run plugin:selftest
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { testPlugin } from "../apps/cli/src/plugin-kit/test.js";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { installPackage } from "../apps/cli/src/plugin-kit/install-package.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";

const directory = await mkdtemp(join(tmpdir(), "mema-selftest-"));
const pluginDir = join(directory, "hello");
const mark = (label: string, detail = ""): void => {
  process.stdout.write(`  ✓ ${label}${detail ? `  ${detail}` : ""}\n`);
};

try {
  console.log("1/6 生成骨架");
  const scaffold = await scaffoldPlugin({
    directory: pluginDir,
    publisher: "org.example",
    displayName: "自测插件"
  });
  mark(scaffold.id);

  console.log("2/6 契约自测");
  const report = await testPlugin({ directory: pluginDir });
  if (!report.ok) {
    console.error(JSON.stringify(report.checks, null, 2));
    throw new Error("契约自测未通过");
  }
  mark(`${report.checks.length} 项检查`, report.planDigest ?? "");

  console.log("3/6 生成身份");
  const identity = await createIdentity({ directory: pluginDir, publisher: "org.example" });
  mark(identity.keyId);

  console.log("4/6 打包与签名");
  const artifactPath = join(directory, "hello-0.1.0.iapkg");
  const packed = await packPlugin({ directory: pluginDir, outPath: artifactPath });
  const signed = await signArtifact({
    artifactPath,
    identityPath: identity.identityPath,
    outPath: join(directory, "hello-0.1.0.release.json")
  });
  mark(`${packed.sizeBytes} 字节`, packed.digest);

  console.log("5/6 安装（验签 → CAS → Generation → 装配）");
  const root = join(directory, "root");
  const installed = await installPackage({
    artifactPath,
    releasePath: signed.releasePath,
    trustStorePath: identity.trustStorePath,
    revocationListPath: identity.revocationPath,
    rootDirectory: root
  });
  if (installed.status !== "active") throw new Error(`安装状态异常: ${installed.status}`);
  mark(installed.generationId, installed.tools.join(", "));

  console.log("6/6 模拟重启并从安装根恢复");
  const host = await loadInstalledKernel(root);
  const output = (await host.kernel.invokeTool({
    toolId: "org.example.plugins.hello.greet",
    input: { name: "世界" },
    caller: { kind: "host", id: "host:selftest" }
  })) as { message: string };
  if (output.message !== "Hello, 世界") throw new Error(`调用结果异常: ${output.message}`);
  mark("调用成功", output.message);

  console.log("\n链路可用：new → test → identity → pack → sign → install → 重启恢复 → 调用。");
} finally {
  await rm(directory, { recursive: true, force: true });
}
