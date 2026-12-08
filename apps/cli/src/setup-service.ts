import { constants } from "node:fs";
import { access, cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, platform as osPlatform } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { CoreError } from "../../../packages/common/src/errors.js";

export type InstallMode = "user" | "developer";

export interface ProtocolDefinition {
  id: string;
  name: string;
  summary: string;
  /** 相对仓库根的真实文件，安装时逐个复制。 */
  docs: string[];
  schemas: string[];
  example?: string;
}

export interface InstalledPlugin {
  id: string;
  version: string;
  path: string;
  declarative: boolean;
}

export interface InstalledProtocol {
  id: string;
  name: string;
  path: string;
  installedAt: string;
}

export interface InstalledApp {
  root: string;
  mode: InstallMode;
  version: string;
  installedAt: string;
}

export interface SetupState {
  version: 1;
  app: InstalledApp | null;
  plugins: InstalledPlugin[];
  protocols: InstalledProtocol[];
}

export interface ProbeResult {
  ok: boolean;
  path: string;
  reason?: string;
}

export interface InstallRequest {
  root: string;
  mode: InstallMode;
  protocols?: string[];
  /** 可选插件 ID 列表；省略时安装全部声明式插件，空数组表示不装插件。 */
  plugins?: string[];
}

export interface InstallOptions {
  /** 可选进度回调，供桌面安装器等宿主展示阶段；不改变落盘顺序与事务语义。 */
  onProgress?: (stage: string) => void;
}

export interface UninstallOptions {
  /** 保留安装根下的 data/，并写入可再次安装的墓碑清单。 */
  keepData?: boolean;
}

export interface SetupServiceOptions {
  homeDir?: string;
  sourceRoot?: string;
  platform?: NodeJS.Platform;
  clock?: () => Date;
}

export const PRODUCT_VERSION = "0.1.0";

/** 可选的协议包，全部指向仓库里真实存在的文件。 */
export const PROTOCOLS: readonly ProtocolDefinition[] = [
  {
    id: "core.manifest",
    name: "插件清单与版本轴",
    summary: "manifest / catalog / lockfile 三份 Schema 与协议说明",
    docs: ["docs/PROTOCOL.md"],
    schemas: [
      "packages/spec/schemas/manifest.schema.json",
      "packages/spec/schemas/catalog.schema.json",
      "packages/spec/schemas/lockfile.schema.json"
    ]
  },
  {
    id: "ui.slots",
    name: "界面插槽",
    summary: "声明式 Slot 渲染约定与参考宿主说明",
    docs: ["docs/REFERENCE_SHELL.md"],
    schemas: ["packages/spec/schemas/profile.schema.json"]
  },
  {
    id: "declarative",
    name: "声明式运行时",
    summary: "无任意代码的执行模型、白名单步骤与预算",
    docs: ["docs/M2D_DECLARATIVE_RUNTIME.md", "docs/GATE_D_EVIDENCE.md"],
    schemas: ["packages/spec/schemas/declarative-plugin.schema.json"],
    example: "examples/plugins/declarative-digest"
  },
  {
    id: "notes",
    name: "笔记与写作",
    summary: "笔记读写能力与示例插件",
    docs: ["docs/M2D_TASKS.md"],
    schemas: ["packages/spec/schemas/manifest.schema.json"],
    example: "examples/plugins/notes"
  },
  {
    id: "events",
    name: "事件与通知",
    summary: "事件订阅、通知写入与示例插件",
    docs: ["docs/SCHEDULER.md"],
    schemas: ["packages/spec/schemas/activation-record.schema.json"],
    example: "examples/plugins/notifier"
  }
];

const SYSTEM_ROOTS = new Set(["/", "/etc", "/usr", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys"]);

const SYSTEM_PREFIXES = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys", "/var"];

const WINDOWS_SYSTEM_PREFIXES = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata"
];

function emptyState(): SetupState {
  return { version: 1, app: null, plugins: [], protocols: [] };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectoryEmpty(path: string): Promise<boolean> {
  const entries = await readdir(path);
  return entries.length === 0;
}

export class SetupService {
  private readonly homeDir: string;
  private readonly sourceRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly clock: () => Date;
  private readonly statePath: string;

  constructor(options: SetupServiceOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.sourceRoot = options.sourceRoot ?? process.cwd();
    this.platform = options.platform ?? osPlatform();
    this.clock = options.clock ?? (() => new Date());
    this.statePath = join(this.homeDir, ".mema", "installations.json");
  }

  /** 默认安装在 D 盘；非 Windows 平台退回到用户目录下的 MEMA。 */
  suggestedRoot(): string {
    return this.platform === "win32" ? "D:\\MEMA" : join(this.homeDir, "MEMA");
  }

  async describe(): Promise<{
    platform: NodeJS.Platform;
    suggestedRoot: string;
    version: string;
    state: SetupState;
    protocols: ProtocolDefinition[];
    availablePlugins: Array<{
      id: string;
      version: string;
      declarative: boolean;
      displayName: string;
      description: string;
    }>;
  }> {
    const state = await this.readState();
    const availablePlugins = await this.scanPlugins();
    return {
      platform: this.platform,
      suggestedRoot: this.suggestedRoot(),
      version: PRODUCT_VERSION,
      state,
      protocols: [...PROTOCOLS],
      availablePlugins: availablePlugins.map((plugin) => ({
        id: plugin.id,
        version: plugin.version,
        declarative: plugin.declarative,
        displayName: plugin.displayName,
        description: plugin.description
      }))
    };
  }

  async probe(input: string): Promise<ProbeResult> {
    let root: string;
    try {
      root = this.normalizeRoot(input);
    } catch (error) {
      return { ok: false, path: input, reason: error instanceof Error ? error.message : "路径不合法" };
    }
    const parent = dirname(root);
    if (!(await exists(parent))) {
      return { ok: false, path: root, reason: "上级目录不存在" };
    }
    try {
      await access(parent, constants.W_OK);
    } catch {
      return { ok: false, path: root, reason: "上级目录不可写" };
    }
    if (await exists(root)) {
      const info = await stat(root);
      if (!info.isDirectory()) {
        return { ok: false, path: root, reason: "目标是一个文件，不是目录" };
      }
      if (!(await isDirectoryEmpty(root)) && !(await exists(join(root, ".mema", "install.json")))) {
        return { ok: false, path: root, reason: "目录非空且不是 MEMA 安装目录" };
      }
    }
    return { ok: true, path: root };
  }

  async install(request: InstallRequest, options: InstallOptions = {}): Promise<SetupState> {
    const progress = (stage: string): void => {
      try {
        options.onProgress?.(stage);
      } catch {
        // 进度回调只用于展示，不能影响安装事务。
      }
    };
    const root = this.normalizeRoot(request.root);
    const mode = request.mode;
    if (mode !== "user" && mode !== "developer") {
      throw new CoreError("SETUP_MODE_INVALID", "Unknown install mode", { mode });
    }
    const probe = await this.probe(root);
    if (!probe.ok) {
      throw new CoreError("SETUP_PATH_REJECTED", probe.reason ?? "Invalid install path", {
        path: root
      });
    }
    progress("校验安装位置");

    const selected = mode === "developer" ? this.selectProtocols(request.protocols ?? []) : [];
    const declarativePlugins = (await this.scanPlugins()).filter((plugin) => plugin.declarative);
    let plugins = declarativePlugins;
    if (request.plugins !== undefined) {
      const requested = new Set(request.plugins);
      const known = new Set(declarativePlugins.map((plugin) => plugin.id));
      const unknown = [...requested].filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new CoreError("SETUP_PLUGIN_UNKNOWN", "Unknown or non-declarative plugin", {
          ids: unknown
        });
      }
      plugins = declarativePlugins.filter((plugin) => requested.has(plugin.id));
    }
    const existed = await exists(root);

    try {
      await mkdir(join(root, ".mema"), { recursive: true });
      await mkdir(join(root, "packages"), { recursive: true });
      await mkdir(join(root, "protocols"), { recursive: true });
      progress("创建工作区");

      for (const plugin of plugins) {
        await cp(plugin.sourcePath, join(root, "packages", plugin.dirName), {
          recursive: true,
          filter: (source) => !source.includes(`${sep}node_modules${sep}`)
        });
      }
      progress("安装声明式插件");

      for (const protocol of selected) {
        await this.copyProtocol(root, protocol);
      }
      progress("复制协议文件");

      const installedAt = this.clock().toISOString();
      const state: SetupState = {
        version: 1,
        app: { root, mode, version: PRODUCT_VERSION, installedAt },
        plugins: plugins.map((plugin) => ({
          id: plugin.id,
          version: plugin.version,
          path: join(root, "packages", plugin.dirName),
          declarative: true
        })),
        protocols: selected.map((protocol) => ({
          id: protocol.id,
          name: protocol.name,
          path: join(root, "protocols", protocol.id),
          installedAt
        }))
      };

      await this.writeWorkspace(root, state);
      await writeFile(join(root, ".mema", "install.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await this.writeState(state);
      progress("写入安装清单");
      return state;
    } catch (error) {
      if (!existed) {
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  async uninstallApp(options: UninstallOptions = {}): Promise<SetupState> {
    const state = await this.readState();
    if (!state.app) return state;
    const root = state.app.root;
    // 只删带 MEMA 安装清单的目录，避免用户改名后误删其他内容。
    if (await exists(join(root, ".mema", "install.json"))) {
      if (options.keepData) {
        // 保留 data/，其余内容删除；写入 app=null 的墓碑清单，让同一路径仍可被 probe 接受。
        for (const entry of await readdir(root)) {
          if (entry === "data") continue;
          await rm(join(root, entry), { recursive: true, force: true });
        }
        await mkdir(join(root, ".mema"), { recursive: true });
        const tombstone = emptyState();
        await writeFile(
          join(root, ".mema", "install.json"),
          `${JSON.stringify(tombstone, null, 2)}\n`,
          "utf8"
        );
      } else {
        await rm(root, { recursive: true, force: true });
      }
    }
    const next = emptyState();
    await this.writeState(next);
    return next;
  }

  async addProtocol(id: string): Promise<SetupState> {
    const state = await this.readState();
    if (!state.app) {
      throw new CoreError("SETUP_NOT_INSTALLED", "MEMA is not installed");
    }
    const protocol = PROTOCOLS.find((item) => item.id === id);
    if (!protocol) {
      throw new CoreError("SETUP_PROTOCOL_UNKNOWN", "Unknown protocol", { id });
    }
    if (state.protocols.some((item) => item.id === id)) {
      return state;
    }
    await this.copyProtocol(state.app.root, protocol);
    const next: SetupState = {
      ...state,
      protocols: [
        ...state.protocols,
        {
          id: protocol.id,
          name: protocol.name,
          path: join(state.app.root, "protocols", protocol.id),
          installedAt: this.clock().toISOString()
        }
      ]
    };
    await this.writeWorkspace(state.app.root, next);
    await writeFile(
      join(state.app.root, ".mema", "install.json"),
      `${JSON.stringify(next, null, 2)}\n`,
      "utf8"
    );
    await this.writeState(next);
    return next;
  }

  async removeProtocol(id: string): Promise<SetupState> {
    const state = await this.readState();
    if (!state.app) return state;
    const target = state.protocols.find((item) => item.id === id);
    if (!target) return state;
    await rm(target.path, { recursive: true, force: true });
    const next: SetupState = {
      ...state,
      protocols: state.protocols.filter((item) => item.id !== id)
    };
    await this.writeWorkspace(state.app.root, next);
    await writeFile(
      join(state.app.root, ".mema", "install.json"),
      `${JSON.stringify(next, null, 2)}\n`,
      "utf8"
    );
    await this.writeState(next);
    return next;
  }

  private selectProtocols(ids: string[]): ProtocolDefinition[] {
    const unique = [...new Set(ids)];
    return unique.map((id) => {
      const protocol = PROTOCOLS.find((item) => item.id === id);
      if (!protocol) {
        throw new CoreError("SETUP_PROTOCOL_UNKNOWN", "Unknown protocol", { id });
      }
      return protocol;
    });
  }

  private normalizeRoot(input: string): string {
    if (typeof input !== "string" || input.trim().length === 0) {
      throw new CoreError("SETUP_PATH_INVALID", "Install path is required");
    }
    const trimmed = input.trim();
    if (trimmed.includes("\0")) {
      throw new CoreError("SETUP_PATH_INVALID", "Install path contains null byte");
    }
    if (!isAbsolute(trimmed)) {
      throw new CoreError("SETUP_PATH_INVALID", "Install path must be absolute");
    }
    const resolved = resolve(trimmed);
    if (resolved === resolve(this.homeDir)) {
      throw new CoreError("SETUP_PATH_REJECTED", "Refusing to install into the home directory");
    }
    const lower = resolved.toLowerCase();
    if (SYSTEM_ROOTS.has(resolved)) {
      throw new CoreError("SETUP_PATH_REJECTED", "Refusing to install into a system directory");
    }
    for (const prefix of SYSTEM_PREFIXES) {
      if (resolved === prefix || resolved.startsWith(`${prefix}${sep}`)) {
        throw new CoreError("SETUP_PATH_REJECTED", "Refusing to install into a system directory");
      }
    }
    for (const prefix of WINDOWS_SYSTEM_PREFIXES) {
      if (lower === prefix || lower.startsWith(`${prefix}\\`)) {
        throw new CoreError("SETUP_PATH_REJECTED", "Refusing to install into a system directory");
      }
    }
    if (resolved.length < 4 && this.platform !== "win32") {
      throw new CoreError("SETUP_PATH_REJECTED", "Install path is too shallow");
    }
    return resolved;
  }

  private async copyProtocol(root: string, protocol: ProtocolDefinition): Promise<void> {
    const target = join(root, "protocols", protocol.id);
    await mkdir(target, { recursive: true });
    const files = [...protocol.docs, ...protocol.schemas];
    for (const relative of files) {
      const source = join(this.sourceRoot, relative);
      if (!(await exists(source))) continue;
      const destination = relative.startsWith("docs/")
        ? join(target, relative)
        : join(target, "schema", relative.split("/").pop() ?? relative);
      await mkdir(dirname(destination), { recursive: true });
      await cp(source, destination);
    }
    if (protocol.example) {
      const exampleSource = join(this.sourceRoot, protocol.example);
      if (await exists(exampleSource)) {
        await cp(exampleSource, join(target, "example"), {
          recursive: true,
          filter: (source) => !source.includes(`${sep}node_modules${sep}`)
        });
      }
    }
  }

  private async writeWorkspace(root: string, state: SetupState): Promise<void> {
    const workspace = {
      product: "MEMA",
      version: state.app?.version ?? PRODUCT_VERSION,
      mode: state.app?.mode ?? "user",
      createdAt: state.app?.installedAt ?? this.clock().toISOString(),
      packages: state.plugins.map((plugin) => ({
        id: plugin.id,
        version: plugin.version,
        path: plugin.path.startsWith(root) ? plugin.path.slice(root.length + 1) : plugin.path,
        declarative: plugin.declarative
      })),
      protocols: state.protocols.map((protocol) => ({ id: protocol.id, name: protocol.name }))
    };
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "workspace.json"), `${JSON.stringify(workspace, null, 2)}\n`, "utf8");
  }

  private async scanPlugins(): Promise<
    Array<{
      id: string;
      version: string;
      declarative: boolean;
      displayName: string;
      description: string;
      dirName: string;
      sourcePath: string;
    }>
  > {
    const directory = join(this.sourceRoot, "examples", "plugins");
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      return [];
    }
    const plugins: Array<{
      id: string;
      version: string;
      declarative: boolean;
      displayName: string;
      description: string;
      dirName: string;
      sourcePath: string;
    }> = [];
    for (const dirName of entries.sort()) {
      const manifestPath = join(directory, dirName, "manifest.json");
      try {
        const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
        if (!isPlainRecord(manifest)) continue;
        const id = typeof manifest.id === "string" ? manifest.id : "";
        const version = typeof manifest.version === "string" ? manifest.version : "0.0.0";
        const displayName =
          typeof manifest.displayName === "string" && manifest.displayName.length > 0
            ? manifest.displayName
            : id;
        const description = typeof manifest.description === "string" ? manifest.description : "";
        const runtime = isPlainRecord(manifest.runtime) ? manifest.runtime : {};
        const runtimeId = typeof runtime.id === "string" ? runtime.id : "";
        if (!id) continue;
        plugins.push({
          id,
          version,
          declarative: runtimeId === "org.insertall.runtime.declarative",
          displayName,
          description,
          dirName,
          sourcePath: join(directory, dirName)
        });
      } catch {
        continue;
      }
    }
    return plugins;
  }

  private async readState(): Promise<SetupState> {
    try {
      const raw = JSON.parse(await readFile(this.statePath, "utf8")) as unknown;
      if (!isPlainRecord(raw) || raw.version !== 1) return emptyState();
      const app = isPlainRecord(raw.app) ? (raw.app as unknown as InstalledApp) : null;
      const plugins = Array.isArray(raw.plugins) ? (raw.plugins as InstalledPlugin[]) : [];
      const protocols = Array.isArray(raw.protocols) ? (raw.protocols as InstalledProtocol[]) : [];
      return { version: 1, app, plugins, protocols };
    } catch {
      return emptyState();
    }
  }

  private async writeState(state: SetupState): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true });
    await writeFile(this.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }
}
