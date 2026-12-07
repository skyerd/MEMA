/**
 * 文件名: plugin-add.ts
 * 描述: `mema plugin add` —— 从目录或 inbox 批量安装插件包。
 *
 * 用户拿到的插件通常是"一个 .iapkg + 一个 .release.json"，可能还带 truststore。
 * 让人手工拼四个命令行参数，等于把安装器的内部结构暴露给用户；这里做三件事：
 *
 * 1. 定位置：`inbox/` 是固定投放口，不放参数就装这里的所有包。
 * 2. 配对：`x.iapkg` 找 `x.release.json`，找不到就退化成"目录里唯一的 release"。
 * 3. 找信任面：包目录自带 truststore 就用它，否则复用本机已信任的发布者。
 *
 * 失败不阻断其他包：批量安装时一个包过期（被撤销、签名不符）不该让用户逐个重试。
 * 但失败必须逐条报出来，且最终 exit code 非 0——"装了一半"是最难察觉的状态。
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";
import { PluginLibrary, type PackageFiles } from "../plugin-library.js";
import { ensureWorkspaceLayout, LAYOUT } from "../workspace-layout.js";

export interface AddOptions {
  /** 省略则扫描 `<root>/inbox`。可以是目录，也可以是单个 .iapkg 文件。 */
  path?: string;
  rootDirectory: string;
  contractsDirectory?: string;
}

export interface AddOutcome {
  id: string;
  version: string;
  status: string;
  replacedVersion: string | null;
}

export interface AddResult {
  rootDirectory: string;
  scannedDirectory: string;
  added: AddOutcome[];
  failed: Array<{ artifact: string; message: string }>;
  skipped: Array<{ artifact: string; reason: string }>;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 给一个 .iapkg 找它对应的签名文件。
 *
 * 顺序：同名 + ".release.json" → 目录里唯一的 .release.json。
 * 都不成立就不猜——装错签名的包会以 PACKAGE_DIGEST_MISMATCH 失败，
 * 那个错误对用户毫无指导意义。
 */
async function matchRelease(artifactPath: string, siblings: readonly string[]): Promise<string | null> {
  const direct = `${artifactPath.slice(0, -".iapkg".length)}.release.json`;
  if (await isFile(direct)) return direct;

  const releases = siblings.filter((name) => name.endsWith(".release.json"));
  if (releases.length === 1) return join(dirname(artifactPath), releases[0]!);
  return null;
}

/** 收集包目录里的撤销列表：单文件 `revocations.json` 或 `revocations/*.json`。 */
async function collectRevocations(directory: string): Promise<Buffer[]> {
  const single = join(directory, "revocations.json");
  if (await isFile(single)) return [await readFile(single)];

  const nested = join(directory, "revocations");
  if (!(await isDirectory(nested))) return [];
  const names = (await readdir(nested).catch(() => [] as string[])).filter((name) =>
    name.endsWith(".json")
  );
  const buffers: Buffer[] = [];
  for (const name of names.sort()) {
    buffers.push(await readFile(join(nested, name)));
  }
  return buffers;
}

export async function addPlugins(options: AddOptions): Promise<AddResult> {
  const rootDirectory = resolve(options.rootDirectory);
  await ensureWorkspaceLayout(rootDirectory);

  const defaultInbox = join(rootDirectory, LAYOUT.inbox);
  let scannedDirectory = options.path ? resolve(options.path) : defaultInbox;
  let onlyArtifact: string | null = null;

  if (options.path) {
    if (await isDirectory(scannedDirectory)) {
      // 目录：扫描全部。
    } else if (await isFile(scannedDirectory)) {
      onlyArtifact = scannedDirectory;
      scannedDirectory = dirname(scannedDirectory);
    } else {
      throw new CoreError("MISSING_ARGUMENT", `没有这个路径：${options.path}`, {
        path: options.path
      });
    }
  } else if (!(await isDirectory(defaultInbox))) {
    await ensureWorkspaceLayout(rootDirectory);
  }

  const names = await readdir(scannedDirectory).catch(() => [] as string[]);
  const artifacts = onlyArtifact
    ? [onlyArtifact]
    : names
        .filter((name) => name.endsWith(".iapkg"))
        .sort()
        .map((name) => join(scannedDirectory, name));

  const result: AddResult = {
    rootDirectory,
    scannedDirectory,
    added: [],
    failed: [],
    skipped: []
  };

  if (artifacts.length === 0) return result;

  const library = new PluginLibrary({
    rootDirectory,
    contractsDirectory: options.contractsDirectory
  });

  // 目录级信任文件优先；没有就复用本机信任面。
  const directoryTrust = join(scannedDirectory, "truststore.json");
  const directoryTrustBytes = (await isFile(directoryTrust))
    ? await readFile(directoryTrust)
    : undefined;
  const directoryRevocations = await collectRevocations(scannedDirectory);
  const storedTrust = directoryTrustBytes ? null : await library.readStoredTrust();

  for (const artifactPath of artifacts) {
    const artifactName = basename(artifactPath);
    const releasePath = await matchRelease(artifactPath, names);
    if (!releasePath) {
      result.skipped.push({
        artifact: artifactName,
        reason: "找不到配套的 .release.json（同名签名文件，或目录里唯一的签名文件）"
      });
      continue;
    }

    // 每个包可以带自己的信任库（`<同名>.truststore.json`）。
    // 不同发布者的公钥互不包含，只有一个目录级 truststore 时装第二个发布者会失败。
    const pairedTrust = `${artifactPath.slice(0, -".iapkg".length)}.truststore.json`;
    const trustStoreBytes = (await isFile(pairedTrust))
      ? await readFile(pairedTrust)
      : (directoryTrustBytes ?? storedTrust?.trustStoreBytes);
    if (!trustStoreBytes) {
      result.skipped.push({
        artifact: artifactName,
        reason:
          "缺少信任库：包旁边没有同名 truststore，目录里也没有 truststore.json，" +
          "本机还没有信任过任何发布者。请把发布者给的 truststore 放成 " +
          `${artifactName.slice(0, -".iapkg".length)}.truststore.json。`
      });
      continue;
    }

    // 撤销列表同样按包配对，再退化到目录级/本机。
    const pairedRevocations = `${artifactPath.slice(0, -".iapkg".length)}.revocations.json`;
    const revocationBytes = (await isFile(pairedRevocations))
      ? [await readFile(pairedRevocations)]
      : directoryRevocations.length > 0
        ? directoryRevocations
        : (storedTrust?.revocationBytes ?? []);

    const files: PackageFiles = {
      artifactBytes: await readFile(artifactPath),
      releaseBytes: await readFile(releasePath),
      trustStoreBytes,
      revocationBytes
    };

    try {
      const imported = await library.import(files);
      result.added.push({
        id: imported.id,
        version: imported.version,
        status: imported.status,
        replacedVersion: imported.replacedVersion
      });
    } catch (error) {
      result.failed.push({
        artifact: artifactName,
        message: error instanceof CoreError ? `${error.code}: ${error.message}` : String(error)
      });
    }
  }

  return result;
}
