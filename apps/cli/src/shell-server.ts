import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { CoreError, toCoreError } from "../../../packages/common/src/errors.js";
import { sha256Bytes } from "../../../packages/common/src/digest.js";
import type { PluginKernel } from "../../../packages/core/src/kernel.js";
import type { EventEnvelope } from "../../../packages/core/src/events.js";
import {
  ShellGateway,
  type LocalApiAuthenticatedCaller
} from "../../../packages/api/src/local-api-channels.js";
import type { RepositoryIndex } from "./repository-index.js";
import { SetupService } from "./setup-service.js";
import { PluginLibrary, type PackageFiles } from "./plugin-library.js";

export interface ReferenceShellOptions {
  host?: string;
  port?: number;
  profileName?: string;
  snapshotHash?: string;
  /**
   * demo（默认）保留 M1 直连路径；managed 必须提供受认证 ShellGateway 与 caller，
   * 所有管理/资源/事件调用都经过 Shell 静态白名单。
   */
  mode?: "demo" | "managed";
  /**
   * 已安装模式（`shell --installed <root>`）下没有 SetupService，
   * 但插件管理仍然需要知道插件库在哪。给了这个根，管理页就不依赖"应用已安装"这一前提。
   */
  pluginRoot?: string;
  shellGateway?: ShellGateway;
  shellCaller?: LocalApiAuthenticatedCaller;
  /**
   * 只读能力仓库索引。启动时构建一次，运行期不变；缺少时 /api/repository
   * 返回 available=false，界面显示空状态而不是猜测数据。
   */
  repositoryIndex?: RepositoryIndex;
  /** 安装器服务；仅 demo 模式启用，managed 模式不暴露管理面。 */
  setupService?: SetupService;
  /** 插件库；缺省时按安装根自动创建，managed 模式不暴露。 */
  pluginLibrary?: PluginLibrary;
}

export interface RunningShell {
  url: string;
  close: () => Promise<void>;
}

const PUBLIC_DIR = fileURLToPath(new URL("../../shell/public/", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAX_BODY_BYTES = 1024 * 1024;
/** 插件包是二进制，需要更大的上限；仍显式封顶，避免把本地服务变成无界缓冲区。 */
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const UPLOAD_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_UPLOADS = 8;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".woff2": "font/woff2"
};

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  response.end(payload);
}

async function readBody(
  request: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new CoreError("REQUEST_TOO_LARGE", "Request body exceeds limit", {
        maxBytes
      });
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new CoreError("INVALID_REQUEST_BODY", "Request body must be a JSON object", {
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

async function readJsonRequest(
  request: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES
): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"] ?? "";
  const essence = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (essence !== "application/json") {
    throw new CoreError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }
  return readBody(request, maxBytes);
}

interface UploadEntry {
  name: string;
  data: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把界面上传的文件按内容分类。用户只需要把对方给的几个文件一起选中，
 * 不需要知道哪个是签名、哪个是信任库。
 *
 * 签名文件按 artifact.digest 与包匹配，避免多选时配对错误；
 * 匹配不上就明确报错，绝不"猜一个最像的"。
 */
function assembleUploads(entries: readonly UploadEntry[]): PackageFiles {
  const artifacts: Buffer[] = [];
  const releases: Array<{ bytes: Buffer; digest: unknown }> = [];
  const trustStores: Buffer[] = [];
  const revocations: Buffer[] = [];

  for (const entry of entries) {
    if (typeof entry.name !== "string" || typeof entry.data !== "string") continue;
    const bytes = Buffer.from(entry.data, "base64");
    if (bytes.length === 0) continue;
    if (entry.name.toLowerCase().endsWith(".iapkg")) {
      artifacts.push(bytes);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    if (Array.isArray(parsed.signatures) && isPlainRecord(parsed.artifact)) {
      releases.push({ bytes, digest: parsed.artifact.digest });
      continue;
    }
    if (Array.isArray(parsed.keys) && isPlainRecord(parsed.policy)) {
      trustStores.push(bytes);
      continue;
    }
    if (typeof parsed.listId === "string" && Array.isArray(parsed.entries)) {
      revocations.push(bytes);
    }
  }

  if (artifacts.length === 0) {
    throw new CoreError("MISSING_ARGUMENT", "没有找到插件包（.iapkg）");
  }
  if (artifacts.length > 1) {
    throw new CoreError("TOO_MANY_PACKAGES", "一次只能导入一个插件包，请分开导入");
  }
  const artifactBytes = artifacts[0]!;
  const digest = sha256Bytes(artifactBytes);
  const release = releases.find((item) => item.digest === digest);
  if (!release) {
    // 把"文件名对不上"和"内容被改过"分开报：后者是最需要用户警惕的情况。
    throw new CoreError(
      "PACKAGE_RELEASE_MISMATCH",
      releases.length > 0
        ? "插件包与签名文件不匹配：包内容摘要与签名记录不一致，文件可能被改动过"
        : "没有找到签名文件（.release.json）"
    );
  }
  if (trustStores.length === 0) {
    throw new CoreError(
      "MISSING_ARGUMENT",
      "没有找到信任库（truststore.json）。没有公钥就无法验签，本机不会安装未校验的包。"
    );
  }
  return {
    artifactBytes,
    releaseBytes: release.bytes,
    trustStoreBytes: trustStores[0],
    revocationBytes: revocations
  };
}

function ensureLocalHost(host: string): string {
  const allowed = new Set(["127.0.0.1", "::1", "localhost"]);
  if (!allowed.has(host)) {
    throw new CoreError("UNSAFE_SHELL_HOST", "Reference shell can only bind to loopback", {
      host
    });
  }
  return host;
}

function shellOrigin(host: string, port: number): string {
  const authority = host.includes(":") ? `[${host}]` : host;
  return new URL(`http://${authority}:${port}`).origin;
}

function expectedHostHeader(host: string, port: number): string {
  return new URL(shellOrigin(host, port)).host;
}

function requestUrl(request: IncomingMessage, host: string, port: number): URL {
  const expectedHost = expectedHostHeader(host, port);
  const actualHost = request.headers.host?.toLowerCase();
  if (actualHost !== expectedHost.toLowerCase()) {
    throw new CoreError("SHELL_HOST_INVALID", "Request Host does not match the loopback listener");
  }
  const expectedOrigin = `http://${expectedHost}`;
  let url: URL;
  try {
    url = new URL(request.url ?? "/", expectedOrigin);
  } catch {
    throw new CoreError("SHELL_ORIGIN_INVALID", "Request URL is invalid");
  }
  if (url.origin !== expectedOrigin) {
    throw new CoreError("SHELL_ORIGIN_INVALID", "Absolute request URL must match the listener");
  }
  return url;
}

function assertWriteRequest(
  request: IncomingMessage,
  host: string,
  port: number,
  csrfToken: string
): void {
  const expectedOrigin = `http://${expectedHostHeader(host, port)}`;
  if (request.headers.origin !== expectedOrigin) {
    throw new CoreError("SHELL_ORIGIN_INVALID", "Write requests require the exact shell Origin");
  }
  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin") {
    throw new CoreError("SHELL_FETCH_SITE_INVALID", "Cross-site shell writes are forbidden");
  }
  if (request.headers["x-mema-csrf"] !== csrfToken) {
    throw new CoreError("SHELL_CSRF_INVALID", "Write requests require a valid shell CSRF token");
  }
  const contentType = request.headers["content-type"] ?? "";
  const essence = contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (essence !== "application/json") {
    throw new CoreError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }
}

function staticHeaders(contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  };
}

function contributionValues(
  resolution: ReturnType<PluginKernel["registry"]["resolveExtensionPoint"]>
): Array<Record<string, unknown>> {
  return resolution.contributions.map((item) => ({
    contributionId: item.stableId,
    packageId: item.packageId,
    ...(item.definition.value && typeof item.definition.value === "object"
      ? (item.definition.value as Record<string, unknown>)
      : { value: item.definition.value })
  }));
}

function bootstrap(
  kernel: PluginKernel,
  options: ReferenceShellOptions
): Record<string, unknown> {
  const sidebar = kernel.registry.resolveExtensionPoint("org.insertall.ui.sidebar", 1);
  const feed = kernel.registry.resolveExtensionPoint("org.insertall.ui.feed", 1);
  return {
    product: {
      name: "MEMA",
      edition: "Reference Shell",
      version: "0.1.0",
      coreApi: kernel.coreApi
    },
    profileName: options.profileName ?? "local-profile",
    snapshotHash: options.snapshotHash ?? "",
    packages: kernel.listPackages(),
    capabilities: kernel.listCapabilities(),
    slots: {
      sidebar: contributionValues(sidebar),
      feed: contributionValues(feed)
    }
  };
}

/**
 * 用内核构造受 Shell 静态白名单约束的 Gateway。托管模式不把 Kernel 直接交给路由。
 */
export function createKernelShellGateway(
  kernel: PluginKernel,
  options: ReferenceShellOptions = {}
): ShellGateway {
  return new ShellGateway(
    {
      describe: async () => bootstrap(kernel, options),
      list: async () => ({
        packages: kernel.listPackages(),
        capabilities: kernel.listCapabilities()
      }),
      read: async (params) => {
        const resourceId = params.resourceId;
        const resource = params.resource;
        if (typeof resourceId !== "string" || typeof resource !== "string") {
          throw new CoreError("INVALID_RESOURCE_REQUEST", "Invalid resource request");
        }
        if (!resource.startsWith("capability/")) {
          throw new CoreError("INVALID_RESOURCE_REQUEST", "Invalid resource request");
        }
        const value = await kernel.readResource({
          resourceId,
          resource,
          caller: { kind: "host", id: "host:reference-shell" }
        });
        return { value };
      },
      invoke: async (params) => {
        const toolId = params.toolId;
        if (typeof toolId !== "string") {
          throw new CoreError("INVALID_TOOL_REQUEST", "toolId is required");
        }
        const result = await kernel.invokeTool({
          toolId,
          input: params.input,
          caller: { kind: "host", id: "host:reference-shell" }
        });
        return { result };
      }
    },
    {
      subscribeEvents: (_params, emit) => {
        const subscription = kernel.events.subscribe(["*"], (event: EventEnvelope) => emit(event));
        return { dispose: () => subscription.dispose() };
      }
    }
  );
}

async function serveStatic(response: ServerResponse, pathname: string): Promise<boolean> {
  const requested = pathname === "/" ? "index.html" : pathname.slice(1);
  const safePath = normalize(requested).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) return false;
  try {
    const content = await readFile(filePath);
    const contentType = MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
    response.writeHead(200, {
      ...staticHeaders(contentType),
      "Content-Length": content.length
    });
    response.end(content);
    return true;
  } catch {
    return false;
  }
}

export async function startReferenceShell(
  kernel: PluginKernel,
  options: ReferenceShellOptions = {}
): Promise<RunningShell> {
  const host = ensureLocalHost(options.host ?? "127.0.0.1");
  const port = options.port ?? 4173;
  const managed = (options.mode ?? "demo") === "managed";
  const setup = managed
    ? undefined
    : (options.setupService ?? new SetupService({ sourceRoot: REPO_ROOT }));
  const shellGateway = options.shellGateway;
  const shellCaller = options.shellCaller;
  if (managed && (!shellGateway || !shellCaller)) {
    throw new CoreError(
      "SHELL_GATEWAY_REQUIRED",
      "Managed reference shell requires an authenticated ShellGateway and shell caller"
    );
  }
  if (managed && (options.pluginRoot !== undefined || options.pluginLibrary !== undefined)) {
    throw new CoreError(
      "SHELL_MANAGEMENT_FORBIDDEN",
      "Managed Shell cannot directly mutate a plugin library; use an authenticated Host Admin channel"
    );
  }

  const csrfToken = randomBytes(32).toString("base64url");
  /** 待确认的导入：文件先暂存在内存里，用户点"安装"时再落盘。 */
  const pendingUploads = new Map<string, { files: PackageFiles; expiresAt: number }>();
  let libraryCache: { root: string; library: PluginLibrary } | undefined;

  const explicitPluginRoot = options.pluginRoot;

  const libraryFor = async (): Promise<{ root: string; library: PluginLibrary }> => {
    let root = explicitPluginRoot;
    if (!root) {
      if (!setup) {
        throw new CoreError("LIBRARY_NOT_READY", "当前宿主没有可用的插件库，请用 --installed <root> 启动");
      }
      const current = await setup.describe();
      root = current.state.app?.root;
      if (!root) {
        throw new CoreError("LIBRARY_NOT_READY", "MEMA 尚未安装，请先完成安装再导入插件");
      }
    }
    if (libraryCache?.root !== root) {
      libraryCache = { root, library: new PluginLibrary({ rootDirectory: root, contractsDirectory: REPO_ROOT }) };
    }
    return libraryCache;
  };

  const pruneUploads = (): void => {
    const now = Date.now();
    for (const [token, item] of pendingUploads) {
      if (item.expiresAt <= now) pendingUploads.delete(token);
    }
    while (pendingUploads.size > MAX_PENDING_UPLOADS) {
      const oldest = pendingUploads.keys().next();
      if (oldest.done) break;
      pendingUploads.delete(oldest.value);
    }
  };

  const server = createServer(async (request, response) => {
    try {
      const url = requestUrl(request, host, actualPort);
      const pathname = url.pathname;
      if (request.method === "POST") {
        assertWriteRequest(request, host, actualPort, csrfToken);
      }

      if (pathname === "/favicon.ico") {
        response.writeHead(204, staticHeaders("image/x-icon"));
        response.end();
        return;
      }

      if (pathname === "/api/shell/session" && request.method === "GET") {
        sendJson(response, 200, { csrfToken });
        return;
      }

      if (pathname === "/api/bootstrap" && request.method === "GET") {
        sendJson(
          response,
          200,
          managed
            ? await shellGateway!.dispatch(shellCaller!, "describe", {})
            : bootstrap(kernel, options)
        );
        return;
      }

      if (pathname === "/api/repository" && request.method === "GET") {
        // 只读快照：不触发安装、不读任意路径、不接触权限。托管模式下同样返回
        // 启动期快照，避免把 Shell 通道扩成管理面。
        sendJson(
          response,
          200,
          options.repositoryIndex
            ? { available: true, index: options.repositoryIndex }
            : {
                available: false,
                reason: "未提供仓库索引：本次启动未加载 Catalog 快照"
              }
        );
        return;
      }

      if (pathname === "/api/resource" && request.method === "GET") {
        const resourceId = url.searchParams.get("resourceId");
        const resource = url.searchParams.get("resource");
        if (!resourceId || !resource || !resource.startsWith("capability/")) {
          throw new CoreError("INVALID_RESOURCE_REQUEST", "Invalid resource request");
        }
        const result = managed
          ? await shellGateway!.dispatch(shellCaller!, "read", { resourceId, resource })
          : {
              value: await kernel.readResource({
                resourceId,
                resource,
                caller: { kind: "host", id: "host:reference-shell" }
              })
            };
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/api/tool" && request.method === "POST") {
        const body = await readJsonRequest(request);
        const toolId = body.toolId;
        if (typeof toolId !== "string") {
          throw new CoreError("INVALID_TOOL_REQUEST", "toolId is required");
        }
        const result = managed
          ? await shellGateway!.dispatch(shellCaller!, "invoke", { toolId, input: body.input })
          : {
              result: await kernel.invokeTool({
                toolId,
                input: body.input,
                caller: { kind: "host", id: "host:reference-shell" }
              })
            };
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/api/setup" && request.method === "GET") {
        if (setup) {
          sendJson(response, 200, await setup.describe());
          return;
        }
        if (explicitPluginRoot) {
          // 已安装模式：没有"装应用"这一步，只有插件库。
          // 返回一个最小状态，让管理页能显示根目录并操作插件；
          // `readOnlySetup` 告诉界面隐藏协议与"删除 MEMA"（这两个动作在这里没有意义）。
          sendJson(response, 200, {
            readOnlySetup: true,
            state: { app: { root: explicitPluginRoot }, protocols: [] },
            protocols: []
          });
          return;
        }
      }

      if (setup && pathname === "/api/setup/probe" && request.method === "POST") {
        const body = await readJsonRequest(request);
        const target = body.path;
        if (typeof target !== "string") {
          throw new CoreError("SETUP_PATH_INVALID", "path is required");
        }
        sendJson(response, 200, await setup.probe(target));
        return;
      }

      if (setup && pathname === "/api/setup/install" && request.method === "POST") {
        const body = await readJsonRequest(request);
        const root = body.root;
        if (typeof root !== "string") {
          throw new CoreError("SETUP_PATH_INVALID", "root is required");
        }
        if (body.mode !== "user" && body.mode !== "developer") {
          throw new CoreError("SETUP_MODE_INVALID", "mode must be user or developer");
        }
        const protocols = Array.isArray(body.protocols)
          ? body.protocols.filter((item): item is string => typeof item === "string")
          : [];
        sendJson(response, 200, await setup.install({ root, mode: body.mode, protocols }));
        return;
      }

      if (setup && pathname === "/api/setup/uninstall" && request.method === "POST") {
        const body = await readJsonRequest(request);
        sendJson(response, 200, await setup.uninstallApp({ keepData: body.keepData === true }));
        return;
      }

      if (setup && pathname === "/api/setup/protocols" && request.method === "POST") {
        const body = await readJsonRequest(request);
        const id = body.id;
        if (typeof id !== "string") {
          throw new CoreError("SETUP_PROTOCOL_UNKNOWN", "id is required");
        }
        if (body.action === "add") {
          sendJson(response, 200, await setup.addProtocol(id));
        } else if (body.action === "remove") {
          sendJson(response, 200, await setup.removeProtocol(id));
        } else {
          throw new CoreError("SETUP_ACTION_INVALID", "action must be add or remove");
        }
        return;
      }

      if (pathname === "/api/plugins" && request.method === "GET" && (setup || explicitPluginRoot)) {
        let root = explicitPluginRoot;
        if (!root && setup) root = (await setup.describe()).state.app?.root;
        if (!root) {
          sendJson(response, 200, {
            available: false,
            reason: "尚未安装 MEMA",
            installed: [],
            generationId: null
          });
          return;
        }
        const { library } = await libraryFor();
        sendJson(response, 200, { available: true, ...(await library.state()) });
        return;
      }

      if (pathname === "/api/plugins/prepare" && request.method === "POST") {
        const body = await readJsonRequest(request, MAX_UPLOAD_BYTES);
        const raw = Array.isArray(body.files) ? body.files : [];
        const entries: UploadEntry[] = [];
        for (const item of raw) {
          if (!isPlainRecord(item)) continue;
          if (typeof item.name !== "string" || typeof item.data !== "string") continue;
          entries.push({ name: item.name, data: item.data });
        }
        if (entries.length === 0) {
          throw new CoreError("MISSING_ARGUMENT", "没有收到任何文件");
        }
        const files = assembleUploads(entries);
        const { library } = await libraryFor();
        // 先验签再缓存：验不过的包不占内存，也不会留下可用于后续导入的 token。
        const preview = await library.inspect(files);
        pruneUploads();
        const token = randomUUID();
        pendingUploads.set(token, { files, expiresAt: Date.now() + UPLOAD_TTL_MS });
        sendJson(response, 200, { token, preview });
        return;
      }

      if (pathname === "/api/plugins/import" && request.method === "POST") {
        const body = await readJsonRequest(request);
        const token = body.token;
        if (typeof token !== "string") {
          throw new CoreError("MISSING_ARGUMENT", "token is required");
        }
        const pending = pendingUploads.get(token);
        if (!pending || pending.expiresAt <= Date.now()) {
          pendingUploads.delete(token);
          throw new CoreError("UPLOAD_EXPIRED", "导入会话已过期，请重新选择文件");
        }
        const { library } = await libraryFor();
        const result = await library.import(pending.files);
        pendingUploads.delete(token);
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/api/plugins/remove" && request.method === "POST") {
        const body = await readJsonRequest(request);
        const id = body.id;
        if (typeof id !== "string") {
          throw new CoreError("MISSING_ARGUMENT", "id is required");
        }
        const { library } = await libraryFor();
        sendJson(response, 200, await library.remove(id));
        return;
      }

      if (pathname === "/api/events" && request.method === "GET") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });
        const emit = (event: unknown): void => {
          response.write(`event: plugin-event\n`);
          response.write(`data: ${JSON.stringify(event)}\n\n`);
        };
        const subscription = managed
          ? shellGateway!.subscribe(shellCaller!, { topics: ["*"] }, emit)
          : kernel.events.subscribe(["*"], (event: EventEnvelope) => emit(event));
        const heartbeat = setInterval(() => {
          response.write(`: heartbeat\n\n`);
        }, 20_000);
        request.on("close", () => {
          clearInterval(heartbeat);
          subscription.dispose();
        });
        return;
      }

      if (await serveStatic(response, pathname)) return;
      sendJson(response, 404, new CoreError("NOT_FOUND", "Not found", { pathname }).toDiagnostic());
    } catch (error) {
      const coreError = toCoreError(error);
      const status =
        coreError.code === "PERMISSION_DENIED" ||
        coreError.code === "CALLER_IDENTITY_UNTRUSTED" ||
        coreError.code === "LOCAL_API_METHOD_NOT_ALLOWED" ||
        coreError.code === "SHELL_GATEWAY_REQUIRED" ||
        coreError.code === "SHELL_MANAGEMENT_FORBIDDEN" ||
        coreError.code === "SHELL_HOST_INVALID" ||
        coreError.code === "SHELL_ORIGIN_INVALID" ||
        coreError.code === "SHELL_FETCH_SITE_INVALID" ||
        coreError.code === "SHELL_CSRF_INVALID"
          ? 403
          : coreError.code === "UNSUPPORTED_MEDIA_TYPE"
            ? 415
            : coreError.code.startsWith("INVALID") ||
                coreError.code.startsWith("SETUP_") ||
                coreError.code.startsWith("LIBRARY_") ||
                coreError.code.startsWith("TRUST_") ||
                coreError.code.startsWith("PACKAGE_") ||
                coreError.code.startsWith("SIGNATURE_") ||
                coreError.code.startsWith("REVOCATION_") ||
                coreError.code === "MISSING_ARGUMENT" ||
                coreError.code === "TOO_MANY_PACKAGES" ||
                coreError.code === "UPLOAD_EXPIRED"
              ? 400
              : coreError.code === "NOT_FOUND"
                ? 404
                : 500;
      sendJson(response, status, coreError.toDiagnostic());
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;

  return {
    url: shellOrigin(host, actualPort),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}
