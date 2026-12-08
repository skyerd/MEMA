import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SetupService } from "../apps/cli/src/setup-service.js";

const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));

async function withService(
  fn: (service: SetupService, home: string) => Promise<void>,
  platform: NodeJS.Platform = "linux"
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "mema-home-"));
  try {
    const service = new SetupService({ homeDir: home, sourceRoot: SOURCE_ROOT, platform });
    await fn(service, home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function withTarget(
  fn: (service: SetupService, home: string, target: string) => Promise<void>,
  platform: NodeJS.Platform = "linux"
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "mema-home-"));
  const sandbox = await mkdtemp(join(tmpdir(), "mema-target-"));
  const target = join(sandbox, "MEMA");
  try {
    const service = new SetupService({ homeDir: home, sourceRoot: SOURCE_ROOT, platform });
    await fn(service, home, target);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(sandbox, { recursive: true, force: true });
  }
}

test("默认安装路径：Windows 落在 D 盘，其他平台落在用户目录", async () => {
  await withService(async (service, home) => {
    assert.equal(service.suggestedRoot(), join(home, "MEMA"));
  });
  await withService(async (service) => {
    assert.equal(service.suggestedRoot(), "D:\\MEMA");
  }, "win32");
});

test("相对路径、系统目录与 home 根都被拒绝", async () => {
  await withTarget(async (service, _home, target) => {
    assert.equal((await service.probe("MEMA")).ok, false);
    assert.equal((await service.probe("/etc/mema")).ok, false);
    assert.equal((await service.probe("/usr/local/mema")).ok, false);

    const homeProbe = await service.probe(process.env.HOME ?? "/");
    assert.equal(homeProbe.ok, false);

    const good = await service.probe(target);
    assert.equal(good.ok, true, good.reason);
  });
});

test("使用者模式只落声明式插件，并写出工作区与安装清单", async () => {
  await withTarget(async (service, _home, target) => {
    const stages: string[] = [];
    const state = await service.install(
      { root: target, mode: "user" },
      { onProgress: (stage) => stages.push(stage) }
    );
    assert.deepEqual(stages, [
      "校验安装位置",
      "创建工作区",
      "安装声明式插件",
      "复制协议文件",
      "写入安装清单"
    ]);
    assert.equal(state.app?.mode, "user");
    assert.equal(state.app?.root, target);
    assert.deepEqual(
      state.plugins.map((plugin) => plugin.id).sort(),
      [
        "org.example.plugins.declarative-brief",
        "org.example.plugins.declarative-digest",
        "org.example.plugins.declarative-report"
      ]
    );
    assert.equal(state.protocols.length, 0);

    const packages = (await readdir(join(target, "packages"))).sort();
    assert.deepEqual(packages, ["declarative-brief", "declarative-digest", "declarative-report"]);

    const manifest = JSON.parse(
      await readFile(join(target, "packages", "declarative-digest", "manifest.json"), "utf8")
    ) as { id: string };
    assert.equal(manifest.id, "org.example.plugins.declarative-digest");

    const workspace = JSON.parse(await readFile(join(target, "workspace.json"), "utf8")) as {
      product: string;
      mode: string;
      packages: Array<{ path: string }>;
    };
    assert.equal(workspace.product, "MEMA");
    assert.equal(workspace.mode, "user");
    assert.ok(workspace.packages.every((item) => item.path.replaceAll("\\", "/").startsWith("packages/")));

    const installFile = JSON.parse(
      await readFile(join(target, ".mema", "install.json"), "utf8")
    ) as { app: { root: string } };
    assert.equal(installFile.app.root, target);

    const second = await service.install(
      { root: target, mode: "user" },
      {
        onProgress: () => {
          throw new Error("progress callback failure");
        }
      }
    );
    assert.equal(second.app?.root, target);

    await mkdir(join(target, "data"), { recursive: true });
    const removed = await service.uninstallApp({ keepData: true });
    assert.equal(removed.app, null);
    assert.equal((await stat(join(target, "data"))).isDirectory(), true);
    assert.equal((await stat(join(target, ".mema", "install.json"))).isFile(), true);
    assert.equal((await service.probe(target)).ok, true);
  });
});

test("开发者模式按选择复制协议文件，未选择的不落盘", async () => {
  await withTarget(async (service, _home, target) => {
    const state = await service.install({
      root: target,
      mode: "developer",
      protocols: ["core.manifest", "declarative"],
      plugins: ["org.example.plugins.declarative-brief"]
    });
    assert.equal(state.protocols.length, 2);
    assert.equal(state.plugins.length, 1);
    assert.equal(state.plugins[0]?.id, "org.example.plugins.declarative-brief");
    assert.deepEqual((await readdir(join(target, "packages"))).sort(), ["declarative-brief"]);
    assert.ok((await stat(join(target, "protocols", "core.manifest", "docs", "PROTOCOL.md"))).isFile());
    assert.ok((await stat(join(target, "protocols", "declarative", "docs", "M2D_DECLARATIVE_RUNTIME.md"))).isFile());
    assert.ok(
      (await stat(join(target, "protocols", "declarative", "example", "plugin.json"))).isFile()
    );

    const directories = await readdir(join(target, "protocols"));
    assert.deepEqual(directories.sort(), ["core.manifest", "declarative"]);
  });
});

test("未知协议被拒绝，且不留半成品目录", async () => {
  await withTarget(async (service, _home, target) => {
    await assert.rejects(
      () => service.install({ root: target, mode: "developer", protocols: ["nope"] }),
      (error: { code?: string }) => error.code === "SETUP_PROTOCOL_UNKNOWN"
    );
    await assert.rejects(
      () => service.install({ root: target, mode: "user", plugins: ["nope"] }),
      (error: { code?: string }) => error.code === "SETUP_PLUGIN_UNKNOWN"
    );
    await assert.rejects(() => stat(target), (error: { code?: string }) => error.code === "ENOENT");
  });
});

test("安装后可以增删协议，并同步更新安装清单", async () => {
  await withTarget(async (service, _home, target) => {
    await service.install({ root: target, mode: "user" });

    const added = await service.addProtocol("events");
    assert.equal(added.protocols.length, 1);
    assert.ok((await stat(join(target, "protocols", "events", "docs", "SCHEDULER.md"))).isFile());

    const again = await service.addProtocol("events");
    assert.equal(again.protocols.length, 1, "重复安装不应产生重复条目");

    const removed = await service.removeProtocol("events");
    assert.equal(removed.protocols.length, 0);
    await assert.rejects(
      () => stat(join(target, "protocols", "events")),
      (error: { code?: string }) => error.code === "ENOENT"
    );

    const installFile = JSON.parse(
      await readFile(join(target, ".mema", "install.json"), "utf8")
    ) as { protocols: unknown[] };
    assert.equal(installFile.protocols.length, 0);
  });
});

test("卸载删除安装目录并清空状态，重复卸载是幂等的", async () => {
  await withTarget(async (service, _home, target) => {
    await service.install({ root: target, mode: "user" });
    const cleared = await service.uninstallApp();
    assert.equal(cleared.app, null);
    assert.equal(cleared.plugins.length, 0);
    await assert.rejects(() => stat(target), (error: { code?: string }) => error.code === "ENOENT");

    const second = await service.uninstallApp();
    assert.equal(second.app, null);
  });
});

test("目录非空且不是 MEMA 安装目录时拒绝写入", async () => {
  await withTarget(async (service, _home, target) => {
    await service.install({ root: target, mode: "user" });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(target, "user-file.txt"), "keep", "utf8");
    await service.uninstallApp();

    const { mkdir } = await import("node:fs/promises");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "user-file.txt"), "keep", "utf8");

    const probe = await service.probe(target);
    assert.equal(probe.ok, false);
    assert.match(probe.reason ?? "", /非空/);
  });
});

test("状态文件在 home 下，切换目标后仍可读取最后一次安装", async () => {
  await withTarget(async (service, home, target) => {
    await service.install({ root: target, mode: "user" });
    const raw = JSON.parse(
      await readFile(join(home, ".mema", "installations.json"), "utf8")
    ) as { app: { root: string } };
    assert.equal(raw.app.root, target);

    const described = await service.describe();
    assert.equal(described.state.app?.root, target);
    assert.ok(described.protocols.length >= 5);
    assert.equal(described.version, "0.1.0");
  });
});
