/**
 * 文件名: workspace-layout.ts
 * 描述: 安装根目录的"人可见布局"。
 *
 * 安装器内部只认内容寻址（`packages/sha256/<hex>/contents`）与代际快照，
 * 这对人完全不可读：用户看不到插件叫什么，也没有固定位置放下载下来的包。
 * 这里补两层**纯派生**目录：
 *
 *   <root>/inbox/            投放口。用户把 .iapkg + .release.json 放进来，一条命令批量安装。
 *   <root>/plugins/<插件ID>/  已装插件的可读视图（manifest 副本 + INFO.txt）。
 *   <root>/README.txt        这个目录的说明书，首次创建后不覆盖。
 *
 * 核心约束：`plugins/` 是视图，不是真相。
 * - 真相只有 CURRENT generation + CAS + `.mema/trust`。
 * - 整个 `plugins/` 删掉不影响运行，下次安装或启动会重建。
 * - 所以"删掉 plugins/<id>"**不等于卸载**。这一点必须写在 INFO.txt 里，
 *   否则用户以为删干净了、插件还在跑——那比"没有这个目录"更糟。
 */

import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PermissionRequest } from "../../../packages/spec/src/types.js";

/** 目录名集中在这里，避免调用方各自拼字符串后拼错。 */
export const LAYOUT = {
  inbox: "inbox",
  plugins: "plugins",
  data: "data",
  readme: "README.txt",
  infoFile: "INFO.txt",
  manifestFile: "manifest.json"
} as const;

/** 生成 `plugins/<id>/INFO.txt` 所需的最小信息集。 */
export interface PluginViewInput {
  readonly id: string;
  readonly version: string;
  readonly publisher: string;
  readonly digest: string;
  readonly displayName: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly permissions: readonly PermissionRequest[];
  /** 真实清单原文。有就原样落盘，没有才退化成摘要桩。 */
  readonly manifestSource?: unknown;
}

export interface LayoutSyncResult {
  readonly written: string[];
  readonly failed: Array<{ id: string; message: string }>;
}

const ROOT_README = `MEMA 工作目录
================================================================

这个文件夹保存 MEMA 的全部本机数据。带 [勿改] 的目录由程序维护，
手动修改会导致校验失败或插件无法加载。

inbox/
    投放口。把插件包（.iapkg 与配套的 .release.json）放进这里，
    再运行 \`mema plugin add\`，会安装这里的所有包。

plugins/<插件ID>/
    已装插件的可读视图：清单副本与说明文字。
    这是"给人看的"，删掉不会卸载插件，下次启动会自动重建。
    卸载请用 \`mema plugin remove <插件ID>\`。

data/plugins/<插件ID>/
    插件自己的数据（笔记、任务等）。
    卸载插件时默认保留；加 --purge 才会一起删除。

packages/      [勿改]  按内容摘要存放插件包，安装器维护。
generations/   [勿改]  每次安装/卸载产出一个代际快照，用于回滚。
transactions/  [勿改]  安装事务日志，崩溃后恢复用。
locks/         [勿改]  安装锁，防止两个进程同时改。
.mema/         [勿改]  信任库、发布者公钥、撤销列表、导入记录。
CURRENT        [勿改]  指向当前生效的代际。
`;

const INBOX_README = `插件投放目录
================================================================

把插件包放在这一层，然后运行：

    mema plugin add

会安装本目录里所有 .iapkg。

需要放什么
----------
每个插件至少两个文件，文件名前缀必须一致：

    <名字>.iapkg            插件包本体
    <名字>.release.json     发布者的签名文件

如果发布者另外给了信任库，一起放进来（只需一次，装过之后本机就会记住）：

    <名字>.truststore.json   这个包对应的发布者公钥
    <名字>.revocations.json  这个包对应的撤销列表
    truststore.json          所有包共用的公钥（只在只有一个发布者时够用）
    revocations.json         所有包共用的撤销列表

发布者的信任库策略通常要求撤销列表；缺了会以 REVOCATION_LIST_MISSING 拒绝安装，
这属于"包不完整"，不是本机的问题。

不同发布者要装多个包时，用 "<名字>.truststore.json" 逐个配对，
不要指望一个 truststore.json 能验所有发布者的签名。

装完之后，这个目录里的包可以留着也可以删掉：
插件内容已经复制到 packages/，删掉不影响运行。
`;

function describePermission(permission: PermissionRequest): string {
  const reason = permission.reason?.trim();
  const scope = permission.resource ? `  [${permission.resource}]` : "";
  return `  - ${permission.action}${scope}${reason ? ` — ${reason}` : ""}`;
}

function infoText(plugin: PluginViewInput): string {
  const lines: string[] = [];
  lines.push(`插件：${plugin.displayName || plugin.id}`);
  lines.push(`ID：${plugin.id}`);
  lines.push(`版本：${plugin.version}`);
  lines.push(`发布者：${plugin.publisher}`);
  lines.push(`内容摘要：${plugin.digest}`);
  if (plugin.description.trim()) {
    lines.push("");
    lines.push(plugin.description.trim());
  }

  lines.push("");
  if (plugin.tools.length === 0) {
    lines.push("工具：无");
  } else {
    lines.push(`工具（${plugin.tools.length}）`);
    for (const tool of plugin.tools) lines.push(`  - ${tool}`);
  }

  lines.push("");
  if (plugin.permissions.length === 0) {
    lines.push("权限：无。该插件不访问任何数据面。");
  } else {
    lines.push(`权限（${plugin.permissions.length}）`);
    for (const permission of plugin.permissions) lines.push(describePermission(permission));
  }

  lines.push("");
  lines.push(`数据目录：data/${LAYOUT.plugins}/${plugin.id}/`);
  lines.push("");
  lines.push("----------------------------------------------------------------");
  lines.push("这个文件夹是自动生成的视图，删除它不会卸载插件，下次启动会重建。");
  lines.push(`卸载请运行：mema plugin remove ${plugin.id}`);
  return `${lines.join("\n")}\n`;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 建好用户该看到的目录，并写一份说明书。
 *
 * 幂等：README 只在缺失时写入，用户改过或被覆盖过都不动它。
 * 只建目录，不碰 packages/generations 等内部结构（那些由安装器按需创建）。
 */
export async function ensureWorkspaceLayout(rootDirectory: string): Promise<void> {
  await mkdir(join(rootDirectory, LAYOUT.inbox), { recursive: true });
  await mkdir(join(rootDirectory, LAYOUT.plugins), { recursive: true });
  await mkdir(join(rootDirectory, LAYOUT.data, LAYOUT.plugins), { recursive: true });

  const inboxPath = join(rootDirectory, LAYOUT.inbox, LAYOUT.readme);
  try {
    await readFile(inboxPath, "utf8");
  } catch {
    await writeFile(inboxPath, INBOX_README, "utf8");
  }

  const readmePath = join(rootDirectory, LAYOUT.readme);
  try {
    await readFile(readmePath, "utf8");
    return;
  } catch {
    // 不存在才写；已存在说明用户读过或改过，不覆盖。
  }
  await writeFile(readmePath, ROOT_README, "utf8");
}

/**
 * 按当前已装集合重建 `plugins/` 视图。
 *
 * 只删除"带 INFO.txt 的目录"——那是本函数自己写的；
 * 用户在 `plugins/` 里放的其他东西一律不动。
 * 单个插件视图写失败不影响其他插件，也不影响安装结果（视图是派生的）。
 */
export async function syncPluginViews(
  rootDirectory: string,
  installed: readonly PluginViewInput[]
): Promise<LayoutSyncResult> {
  const pluginsRoot = join(rootDirectory, LAYOUT.plugins);
  await mkdir(pluginsRoot, { recursive: true });

  const written: string[] = [];
  const failed: Array<{ id: string; message: string }> = [];

  for (const plugin of installed) {
    const directory = join(pluginsRoot, plugin.id);
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, LAYOUT.manifestFile),
        `${JSON.stringify(plugin.manifestSource ?? buildManifestStub(plugin), null, 2)}\n`,
        "utf8"
      );
      await writeFile(join(directory, LAYOUT.infoFile), infoText(plugin), "utf8");
      written.push(plugin.id);
    } catch (error) {
      failed.push({
        id: plugin.id,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const keep = new Set(installed.map((plugin) => plugin.id));
  let entries: string[] = [];
  try {
    entries = await readdir(pluginsRoot);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (keep.has(entry)) continue;
    const directory = join(pluginsRoot, entry);
    if (!(await isDirectory(directory))) continue;
    // 只清理自己写过的视图目录，用户手动放的东西留着。
    try {
      await readFile(join(directory, LAYOUT.infoFile), "utf8");
    } catch {
      continue;
    }
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }

  return { written, failed };
}

function buildManifestStub(plugin: PluginViewInput): Record<string, unknown> {
  return {
    id: plugin.id,
    version: plugin.version,
    publisher: plugin.publisher,
    displayName: plugin.displayName,
    description: plugin.description,
    artifactDigest: plugin.digest,
    tools: plugin.tools,
    permissions: plugin.permissions
  };
}
