#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CoreError, toCoreError } from "../../../packages/common/src/errors.js";
import {
  validateManifest,
  validateProfile
} from "../../../packages/spec/src/validate.js";
import {
  activateApplication,
  installProfile,
  loadCatalogBundle,
  loadRepositorySnapshot,
  prepareApplication,
  readJson,
  requireCatalog,
  requireProfile,
  runDemo
} from "./application.js";

const HELP = `MEMA v0.1

用法：
  insertall validate <manifest...>
  insertall resolve --catalog <catalog.json> --profile <profile.json>
  insertall install --catalog <catalog.json> --profile <profile.json> [--root <dir>]
  insertall capabilities --catalog <catalog.json> --profile <profile.json>
  insertall demo --catalog <catalog.json> --profile <profile.json> [--json]
  insertall shell --catalog <catalog.json> --profile <profile.json> [--port 4173] [--repository-dir <dir>]
  insertall verify-package --release <release.json> --artifact <package.iapkg> --trust-store <trust.json> [--revocation-list <revocations.json>]
  insertall inspect-release --release <release.json>
  insertall revocation-inspect --revocation-list <revocations.json> --trust-store <trust.json>
  insertall plugin new <dir> --publisher <namespace> [--name <slug>] [--display-name <text>]
  insertall plugin test <dir> [--contracts <dir>]
  insertall plugin identity <dir> [--force]
  insertall plugin pack <dir> -o <file.iapkg>
  insertall plugin sign <file.iapkg> --key <identity.json> [--out <release.json>]
  insertall plugin list [--root <dir>]
  insertall plugin add [<dir|file.iapkg>] [--root <dir>]
  insertall plugin remove <pluginId> [--purge] [--root <dir>]
  insertall install-package <file.iapkg> --release <release.json> --trust-store <trust.json> --revocation-list <revocations.json> [--root <dir>]

命令：
  validate             校验一个或多个包 Manifest
  resolve              解析 Profile 并输出 Lockfile
  install              将 Profile 解析结果写入安装目录
  capabilities         加载 Profile 并列出可用能力
  demo                 运行笔记 + 通知的端到端示例
  shell                启动仅监听本机的参考宿主界面
  verify-package       验证签名制品、安全归档和撤销状态
  inspect-release      只读查看发布签名信息
  revocation-inspect   验证并查看撤销列表
  plugin               插件工具链：new / test / identity / pack / sign，以及本机管理 list / add / remove
  install-package      安装单个已签名插件包（等价于 plugin add <file.iapkg>）
`;

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      catalog: { type: "string" },
      profile: { type: "string" },
      root: { type: "string", default: ".insertall" },
      port: { type: "string", default: "4173" },
      data: { type: "string" },
      "repository-dir": { type: "string" },
      release: { type: "string" },
      artifact: { type: "string" },
      "trust-store": { type: "string" },
      "revocation-list": { type: "string" },
      stage: { type: "string" },
      publisher: { type: "string" },
      name: { type: "string" },
      "display-name": { type: "string" },
      out: { type: "string", short: "o" },
      key: { type: "string" },
      contracts: { type: "string" },
      installed: { type: "string" },
      force: { type: "boolean", default: false },
      purge: { type: "boolean", default: false },
      "idempotency-key": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false }
    }
  });

  const [command, ...positionals] = parsed.positionals;
  if (parsed.values.help || !command) {
    process.stdout.write(HELP);
    return;
  }

  switch (command) {
    case "validate": {
      if (positionals.length === 0) {
        throw new CoreError("MISSING_ARGUMENT", "validate requires at least one manifest path");
      }
      const results = [];
      for (const input of positionals) {
        const manifest = validateManifest(await readJson(resolve(input)));
        results.push({ path: resolve(input), id: manifest.id, version: manifest.version, valid: true });
      }
      print(results);
      return;
    }

    case "resolve": {
      const catalogPath = requireCatalog(parsed.values.catalog);
      const profilePath = requireProfile(parsed.values.profile);
      const loaded = await loadCatalogBundle(catalogPath);
      const profileInput = await readJson(profilePath);
      const profile = validateProfile(profileInput);
      const { resolveProfile } = await import("../../../packages/core/src/resolver.js");
      const result = resolveProfile(profile, loaded.catalog, {
        coreApi: "1.0",
        manifests: loaded.manifests
      });
      print(result.lockfile);
      return;
    }

    case "install": {
      const result = await installProfile({
        catalogPath: requireCatalog(parsed.values.catalog),
        profilePath: requireProfile(parsed.values.profile),
        rootDir: parsed.values.root
      });
      print({
        status: "installed",
        packages: result.lockfile.packages.length,
        snapshotHash: result.lockfile.snapshotHash,
        lockPath: result.lockPath,
        statePath: result.statePath
      });
      return;
    }

    case "capabilities": {
      const application = await prepareApplication({
        catalogPath: requireCatalog(parsed.values.catalog),
        profilePath: requireProfile(parsed.values.profile),
        autoGrant: true
      });
      await activateApplication(application);
      print({
        capabilities: application.kernel.listCapabilities(),
        packages: application.kernel.listPackages()
      });
      return;
    }

    case "demo": {
      const result = await runDemo({
        catalogPath: requireCatalog(parsed.values.catalog),
        profilePath: requireProfile(parsed.values.profile)
      });
      if (parsed.values.json) {
        print(result);
        return;
      }
      process.stdout.write("MEMA 最小运行闭环\n\n");
      process.stdout.write(`Profile: ${result.lockfile.profile}\n`);
      process.stdout.write(`Snapshot: ${result.lockfile.snapshotHash}\n`);
      process.stdout.write(`Packages: ${result.packages.length}\n`);
      process.stdout.write(`Capabilities: ${result.capabilities.length}\n\n`);
      process.stdout.write(`创建笔记: ${JSON.stringify(result.note)}\n`);
      process.stdout.write(`通知记录: ${JSON.stringify(result.notifications)}\n`);
      process.stdout.write(`侧边栏贡献: ${JSON.stringify(result.sidebar)}\n`);
      process.stdout.write(`权限审计条目: ${result.audit.length}\n`);
      return;
    }

    case "plugin": {
      const { requireOption } = await import("./security-commands.js");
      const [action, ...rest] = positionals;
      // `--root` 的默认值是相对路径 `.insertall`，不能直接拿来当安装根；
      // 与 install-package 保持一致：没显式传就是用户主目录下的 MEMA。
      const rootOption = async (): Promise<string> => {
        const { homedir } = await import("node:os");
        const { join } = await import("node:path");
        const explicit = process.argv.includes("--root");
        return resolve(explicit ? parsed.values.root : join(homedir(), "MEMA"));
      };
      const requireTarget = (label: string): string => {
        const target = rest[0];
        if (!target) {
          throw new CoreError("MISSING_ARGUMENT", `plugin ${label} requires a directory or file`);
        }
        return target;
      };
      const target = rest[0];
      switch (action) {
        case "list": {
          const { PluginLibrary } = await import("./plugin-library.js");
          const library = new PluginLibrary({ rootDirectory: await rootOption() });
          print(await library.state());
          return;
        }
        case "add": {
          const { addPlugins } = await import("./plugin-kit/plugin-add.js");
          const result = await addPlugins({
            ...(target ? { path: target } : {}),
            rootDirectory: await rootOption(),
            ...(parsed.values.contracts ? { contractsDirectory: parsed.values.contracts } : {})
          });
          print(result);
          if (result.failed.length > 0) process.exitCode = 1;
          return;
        }
        case "remove": {
          const { PluginLibrary } = await import("./plugin-library.js");
          const id = rest[0];
          if (!id) {
            throw new CoreError("MISSING_ARGUMENT", "plugin remove requires a plugin id");
          }
          const root = await rootOption();
          const library = new PluginLibrary({ rootDirectory: root });
          const state = await library.remove(id);
          if (parsed.values.purge) {
            const { rm } = await import("node:fs/promises");
            const { join } = await import("node:path");
            await rm(join(root, "data", "plugins", id), { recursive: true, force: true });
          }
          print(state);
          return;
        }
        case "new": {
          const { scaffoldPlugin } = await import("./plugin-kit/scaffold.js");
          print(
            await scaffoldPlugin({
              directory: requireTarget("new"),
              publisher: requireOption(parsed.values.publisher, "publisher"),
              name: parsed.values.name,
              displayName: parsed.values["display-name"],
              force: parsed.values.force
            })
          );
          return;
        }
        case "test": {
          const { testPlugin } = await import("./plugin-kit/test.js");
          const report = await testPlugin({
            directory: requireTarget("test"),
            contractsDirectory: parsed.values.contracts
          });
          print(report);
          if (!report.ok) process.exitCode = 1;
          return;
        }
        case "identity": {
          const { createIdentity } = await import("./plugin-kit/identity.js");
          const { readFile } = await import("node:fs/promises");
          const manifest = JSON.parse(
            await readFile(resolve(requireTarget("identity"), "manifest.json"), "utf8")
          ) as { publisher?: string };
          const publisher = parsed.values.publisher ?? manifest.publisher;
          if (!publisher) {
            throw new CoreError("MISSING_ARGUMENT", "Cannot infer publisher from manifest.json");
          }
          print(
            await createIdentity({
              directory: requireTarget("identity"),
              publisher,
              force: parsed.values.force
            })
          );
          return;
        }
        case "pack": {
          const { packPlugin } = await import("./plugin-kit/pack.js");
          const out = parsed.values.out;
          if (!out) {
            throw new CoreError("MISSING_ARGUMENT", "plugin pack requires --out <file.iapkg>");
          }
          print(await packPlugin({ directory: requireTarget("pack"), outPath: out }));
          return;
        }
        case "sign": {
          const { signArtifact } = await import("./plugin-kit/sign.js");
          print(
            await signArtifact({
              artifactPath: requireTarget("sign"),
              identityPath: requireOption(parsed.values.key, "key"),
              outPath: parsed.values.out
            })
          );
          return;
        }
        default:
          throw new CoreError("UNKNOWN_COMMAND", `Unknown plugin action: ${action ?? ""}`, {
            action
          });
      }
    }

    case "install-package": {
      const { installPackage } = await import("./plugin-kit/install-package.js");
      const { requireOption } = await import("./security-commands.js");
      const { homedir } = await import("node:os");
      const { join } = await import("node:path");
      const artifactPath = positionals[0];
      if (!artifactPath) {
        throw new CoreError("MISSING_ARGUMENT", "install-package requires an .iapkg path");
      }
      const explicitRoot = process.argv.includes("--root");
      print(
        await installPackage({
          artifactPath,
          releasePath: requireOption(parsed.values.release, "release"),
          trustStorePath: requireOption(parsed.values["trust-store"], "trust-store"),
          revocationListPath: requireOption(parsed.values["revocation-list"], "revocation-list"),
          rootDirectory: explicitRoot ? parsed.values.root : join(homedir(), "MEMA"),
          contractsDirectory: parsed.values.contracts,
          idempotencyKey: parsed.values["idempotency-key"]
        })
      );
      return;
    }

    case "verify-package": {
      const { requireOption, verifyPackageCommand } = await import("./security-commands.js");
      print(
        await verifyPackageCommand({
          releasePath: requireOption(parsed.values.release, "release"),
          artifactPath: requireOption(parsed.values.artifact, "artifact"),
          trustStorePath: requireOption(parsed.values["trust-store"], "trust-store"),
          revocationListPath: parsed.values["revocation-list"],
          stagePath: parsed.values.stage
        })
      );
      return;
    }

    case "inspect-release": {
      const { inspectReleaseCommand, requireOption } = await import("./security-commands.js");
      print(await inspectReleaseCommand(requireOption(parsed.values.release, "release")));
      return;
    }

    case "revocation-inspect": {
      const { inspectRevocationCommand, requireOption } = await import("./security-commands.js");
      print(
        await inspectRevocationCommand({
          revocationListPath: requireOption(
            parsed.values["revocation-list"],
            "revocation-list"
          ),
          trustStorePath: requireOption(parsed.values["trust-store"], "trust-store")
        })
      );
      return;
    }

    case "shell": {
      const port = Number.parseInt(parsed.values.port, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new CoreError("INVALID_PORT", `Invalid port: ${parsed.values.port}`);
      }

      // 已安装模式：从安装根的 CURRENT generation 恢复插件，不读 Catalog/Profile
      if (parsed.values.installed) {
        const { loadInstalledKernel } = await import("./installed-host.js");
        const { ensureWorkspaceLayout } = await import("./workspace-layout.js");
        const installedRoot = resolve(parsed.values.installed);
        // 打开宿主就把 inbox / plugins / 说明建好：用户第一次进来要能看见"包放哪"。
        await ensureWorkspaceLayout(installedRoot);
        const host = await loadInstalledKernel(installedRoot);
        const { startReferenceShell } = await import("./shell-server.js");
        const shell = await startReferenceShell(host.kernel, {
          mode: "demo",
          port,
          profileName: "installed",
          snapshotHash: host.snapshotHash,
          pluginRoot: installedRoot
        });
        process.stdout.write(`MEMA 已安装模式：${shell.url}\n`);
        process.stdout.write(`插件：${host.packages.join(", ") || "无"}\n`);
        process.stdout.write(`已激活：${host.active.join(", ") || "无"}\n`);
        process.stdout.write("仅监听本机回环地址，按 Ctrl+C 停止。\n");
        return;
      }

      const catalogPath = requireCatalog(parsed.values.catalog);
      // 领域插件的数据目录：默认落在当前工作目录的 .mema-data，可用 --data 覆盖。
      const dataDirectory = resolve(parsed.values.data ?? ".mema-data");
      const application = await prepareApplication({
        catalogPath,
        profilePath: requireProfile(parsed.values.profile),
        autoGrant: true,
        dataDirectory
      });
      await activateApplication(application);
      const activeIds = application.kernel
        .listPackages()
        .filter((item) => item.state === "active")
        .map((item) => item.id);
      const repositoryIndex = await loadRepositorySnapshot({
        catalogPath,
        repositoryDir: parsed.values["repository-dir"],
        activeIds
      });
      const { startReferenceShell } = await import("./shell-server.js");
      const shell = await startReferenceShell(application.kernel, {
        mode: "demo",
        port,
        profileName: application.lockfile.profile,
        snapshotHash: application.lockfile.snapshotHash,
        repositoryIndex
      });
      process.stdout.write(`MEMA 参考宿主已启动：${shell.url}\n`);
      process.stdout.write(`安装：${shell.url}/setup.html\n`);
      process.stdout.write(`能力仓库：${shell.url}/repository.html\n`);
      process.stdout.write("仅监听本机回环地址，按 Ctrl+C 停止。\n");
      return;
    }

    default:
      throw new CoreError("UNKNOWN_COMMAND", `Unknown command: ${command}`, { command });
  }
}

const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entryUrl) {
  main().catch((error: unknown) => {
    const coreError = toCoreError(error);
    process.stderr.write(`${JSON.stringify(coreError.toDiagnostic(), null, 2)}\n`);
    process.exitCode = 1;
  });
}

export { main };
