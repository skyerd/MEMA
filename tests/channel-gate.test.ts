/**
 * 运行时通道门验收。
 *
 * 当前构建只开放 `host-in-process`（宿主内置 local + 声明式解释执行）。
 * `managed-worker` / `native-full-trust` 需要 OS 级隔离（cgroup v2 / namespace /
 * seccomp），环境不具备，因此保持关闭。
 *
 * 关闭由三层共同保证，顺序是：
 * 1. `plugin pack` 无条件拒绝 `.js`（工具链只产声明式包）；
 * 2. 归档校验要求 managed runtime 的 entry 必须是 JavaScript —— 与第 1 层互为死锁，
 *    Worker 包因此没有可行的打包路径；
 * 3. 安装入口的 `assertRuntimeChannelOpen`，防止有人绕过 CLI 直接调安装/装配接口。
 *
 * 前两层能端到端跑；第三层在正常路径上不可达，由单元测试直接覆盖。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { installPackage } from "../apps/cli/src/plugin-kit/install-package.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import {
  assertRuntimeChannelOpen,
  isRuntimeChannelOpen,
  OPEN_RUNTIME_CHANNELS,
  runtimeModeForManifest,
  validateManifest
} from "../packages/spec/src/validate.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

function workerManifest(): Manifest {
  return validateManifest(
    createPluginManifest({
      id: "org.test.plugins.worker",
      runtime: { id: "org.insertall.runtime.worker", version: "^1.0.0" },
      entry: { module: "src/index.js" },
      provides: {
        tools: [
          {
            id: "org.test.plugins.worker.run",
            capabilityApi: "1.0",
            permission: "notes.read",
            interaction: "interactive",
            sideEffect: "read",
            idempotent: true
          }
        ],
        resources: [],
        events: []
      }
    })
  );
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mema-channel-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("通道判定只有一份实现：local / declarative 走进程内，worker 走托管", () => {
  assert.equal(runtimeModeForManifest(createPluginManifest()), "host-in-process");
  assert.equal(
    runtimeModeForManifest(
      createPluginManifest({
        runtime: { id: "org.insertall.runtime.declarative", version: "^1.0.0" },
        entry: { module: "plugin.json", format: "insertall-declarative-v1" }
      })
    ),
    "host-in-process"
  );
  assert.equal(runtimeModeForManifest(workerManifest()), "managed-worker");

  // 认不出来的 runtime 不猜，直接拒绝
  assert.throws(
    () =>
      runtimeModeForManifest(
        createPluginManifest({ runtime: { id: "org.test.runtime.exotic", version: "^1.0.0" } })
      ),
    (error: unknown) => expectCode(error, "RUNTIME_UNSUPPORTED")
  );
});

test("开放集合只有进程内通道，关闭通道给出可操作拒绝", () => {
  assert.deepEqual([...OPEN_RUNTIME_CHANNELS], ["host-in-process"]);
  assert.equal(isRuntimeChannelOpen("host-in-process"), true);
  assert.equal(isRuntimeChannelOpen("managed-worker"), false);

  assert.throws(
    () => assertRuntimeChannelOpen("managed-worker", "org.test.plugins.worker"),
    (error: unknown) => {
      assert.ok(expectCode(error, "RUNTIME_CHANNEL_CLOSED"));
      const details = (error as { details: Record<string, unknown> }).details;
      assert.equal(details.packageId, "org.test.plugins.worker");
      assert.equal(details.mode, "managed-worker");
      assert.deepEqual(details.openChannels, ["host-in-process"]);
      return true;
    }
  );

  // 开放通道不抛
  assertRuntimeChannelOpen("host-in-process", "org.test.plugins.local");
});

test("含代码的 Worker 包在打包阶段就被拒（工具链只产声明式包）", async () => {
  await withDirectory(async (directory) => {
    const source = join(directory, "worker-with-code");
    await mkdir(join(source, "src"), { recursive: true });
    await writeFile(
      join(source, "manifest.json"),
      `${JSON.stringify(workerManifest(), null, 2)}\n`,
      "utf8"
    );
    await writeFile(join(source, "src/index.js"), "export function activate() {}\n", "utf8");

    await assert.rejects(
      () => packPlugin({ directory: source, outPath: join(directory, "worker.iapkg") }),
      (error: unknown) => expectCode(error, "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN")
    );
  });
});

test("不含代码的 Worker 包过不了归档校验：managed entry 必须是 JavaScript", async () => {
  await withDirectory(async (directory) => {
    const source = join(directory, "worker-declared");
    await mkdir(source, { recursive: true });
    // entry 指向包内真实存在的文件，避免"文件缺失"抢先于"通道关闭"报错。
    await writeFile(
      join(source, "manifest.json"),
      `${JSON.stringify(
        validateManifest(
          createPluginManifest({
            id: "org.test.plugins.worker",
            runtime: { id: "org.insertall.runtime.worker", version: "^1.0.0" },
            entry: { module: "plugin.json" },
            provides: {
              tools: [
                {
                  id: "org.test.plugins.worker.run",
                  capabilityApi: "1.0",
                  permission: "notes.read",
                  interaction: "interactive",
                  sideEffect: "read",
                  idempotent: true
                }
              ],
              resources: [],
              events: []
            }
          })
        ),
        null,
        2
      )}\n`,
      "utf8"
    );
    await writeFile(join(source, "plugin.json"), '{"schemaVersion":1,"tools":{}}\n', "utf8");

    const identity = await createIdentity({ directory: source, publisher: "org.test" });
    const artifactPath = join(directory, "worker.iapkg");
    const releasePath = join(directory, "worker.release.json");
    await packPlugin({ directory: source, outPath: artifactPath });
    await signArtifact({ artifactPath, identityPath: identity.identityPath, outPath: releasePath });

    await assert.rejects(
      () =>
        installPackage({
          artifactPath,
          releasePath,
          trustStorePath: identity.trustStorePath,
          revocationListPath: identity.revocationPath,
          rootDirectory: join(directory, "root")
        }),
      (error: unknown) => {
        // 走到这里说明上一条"pack 禁 .js"没生效的假设成立：
        // 而没有 .js 又过不了 managed entry 校验，两条路互为死锁。
        assert.ok(error instanceof Error);
        assert.match(error.message, /Managed entry must be JavaScript/);
        return true;
      }
    );
  });
});
