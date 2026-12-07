/**
 * 文件名: test.ts
 * 描述: 契约一致性自测。不启动宿主、不写磁盘，只做静态判定：
 *       Schema → 声明一致性 → 依赖可用性 → 受限表达式编译。
 *       第三方在交付前跑这一条，就能避免八成的安装失败。
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";
import {
  validateDeclarativePlugin,
  validateManifest
} from "../../../../packages/spec/src/validate.js";
import {
  compileDeclarativePlugin,
  type CapabilityCatalog,
  type CapabilityCatalogEvent,
  type CapabilityCatalogResource,
  type CapabilityCatalogTool
} from "../../../../packages/declarative/src/index.js";
import type { Manifest } from "../../../../packages/spec/src/types.js";

const DECLARATIVE_RUNTIME_ID = "org.insertall.runtime.declarative";

/**
 * 把错误定位拼到诊断后面。
 *
 * Schema 错误统一报成 "<Kind> does not match its schema"，光看这句话作者不知道是哪个字段；
 * `details.path`（业务校验）与 `details.errors[0].path`（Ajv）里其实有精确位置。
 * 这里只做展示层拼接，不改变错误对象本身。
 */
function errorLocation(error: CoreError): string {
  const details = error.details;
  const direct = details["path"];
  if (typeof direct === "string" && direct.length > 0 && direct !== "#") {
    return ` (at ${direct})`;
  }
  const errors = details["errors"];
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0] as { path?: unknown; message?: unknown } | undefined;
    if (first && typeof first.path === "string") {
      const suffix = typeof first.message === "string" ? `: ${first.message}` : "";
      return ` (at ${first.path}${suffix})`;
    }
  }
  return "";
}

interface HostCatalog {
  coreApi: string;
  packages: Array<{ id: string; version: string; kind: string; stability?: string }>;
  tools: CapabilityCatalogTool[];
  resources: CapabilityCatalogResource[];
  events: CapabilityCatalogEvent[];
}

export interface TestCheck {
  readonly name: string;
  readonly status: "ok" | "warn" | "fail";
  readonly detail: string;
}

export interface TestReport {
  readonly ok: boolean;
  readonly checks: readonly TestCheck[];
  readonly permissions: readonly string[];
  readonly dependencies: readonly string[];
  readonly planDigest?: string;
}

/** 依次尝试：显式参数 → 环境变量 → 仓库内契约目录。 */
export function findContractsDirectory(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.MEMA_CONTRACTS,
    join(dirname(dirname(dirname(dirname(import.meta.dirname)))), "contracts", "v1")
  ].filter((item): item is string => Boolean(item));
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "host-catalog.json"))) return resolve(candidate);
  }
  throw new CoreError(
    "CONTRACTS_MISSING",
    "Cannot locate contracts/v1; pass --contracts <dir> or set MEMA_CONTRACTS",
    { tried: candidates }
  );
}

export async function loadHostCatalog(contractsDirectory: string): Promise<HostCatalog> {
  return JSON.parse(
    await readFile(join(contractsDirectory, "host-catalog.json"), "utf8")
  ) as HostCatalog;
}

function catalogFrom(host: HostCatalog): CapabilityCatalog {
  const tools = new Map(host.tools.map((item) => [item.id, item]));
  const resources = new Map(host.resources.map((item) => [item.id, item]));
  const events = new Map(host.events.map((item) => [item.id, item]));
  return {
    getTool: (id) => tools.get(id),
    getResource: (id) => resources.get(id),
    getEvent: (id) => events.get(id)
  };
}

export async function testPlugin(options: {
  directory: string;
  contractsDirectory?: string;
}): Promise<TestReport> {
  const root = resolve(options.directory);
  const contracts = findContractsDirectory(options.contractsDirectory);
  const host = await loadHostCatalog(contracts);
  const checks: TestCheck[] = [];

  const manifestPath = join(root, "manifest.json");
  const manifestText = await readFile(manifestPath, "utf8").catch(() => undefined);
  if (!manifestText) {
    throw new CoreError("MISSING_ARGUMENT", `manifest.json not found in ${root}`, { root });
  }

  let manifest: Manifest;
  try {
    manifest = validateManifest(JSON.parse(manifestText) as unknown);
  } catch (error) {
    return {
      ok: false,
      checks: [
        {
          name: "manifest",
          status: "fail",
          detail: error instanceof CoreError ? JSON.stringify(error.details) : String(error)
        }
      ],
      permissions: [],
      dependencies: []
    };
  }
  checks.push({ name: "manifest", status: "ok", detail: `${manifest.id}@${manifest.version}` });

  if (manifest.coreApi !== host.coreApi) {
    checks.push({
      name: "coreApi",
      status: "fail",
      detail: `manifest coreApi=${manifest.coreApi}, host=${host.coreApi}`
    });
  } else {
    checks.push({ name: "coreApi", status: "ok", detail: manifest.coreApi });
  }

  if (manifest.runtime?.id !== DECLARATIVE_RUNTIME_ID) {
    checks.push({
      name: "runtime",
      status: "fail",
      detail: `runtime must be ${DECLARATIVE_RUNTIME_ID}, got ${manifest.runtime?.id ?? "none"}`
    });
  } else {
    checks.push({ name: "runtime", status: "ok", detail: "declarative" });
  }

  const dependencies = (manifest.requires ?? []).map((item) => `${item.id}@${item.version}`);
  const known = new Set(host.packages.map((item) => item.id));
  const missing = (manifest.requires ?? []).filter((item) => !known.has(item.id));
  checks.push({
    name: "dependencies",
    status: missing.length === 0 ? "ok" : "fail",
    detail:
      missing.length === 0
        ? `${dependencies.length} 项均可由宿主提供`
        : `宿主不提供: ${missing.map((item) => item.id).join(", ")}`
  });

  const exampleDeps = (manifest.requires ?? []).filter((item) => {
    const entry = host.packages.find((pkg) => pkg.id === item.id);
    return entry?.stability === "example";
  });
  if (exampleDeps.length > 0) {
    checks.push({
      name: "stability",
      status: "warn",
      detail: `依赖示例级包（不承诺跨版本稳定）: ${exampleDeps.map((item) => item.id).join(", ")}`
    });
  }

  const pluginText = await readFile(join(root, "plugin.json"), "utf8").catch(() => undefined);
  if (!pluginText) {
    return {
      ok: false,
      checks: [
        ...checks,
        { name: "entry", status: "fail", detail: "声明式包缺少 plugin.json" }
      ],
      permissions: [],
      dependencies
    };
  }

  const plugin = validateDeclarativePlugin(JSON.parse(pluginText) as unknown);
  checks.push({ name: "declarative-entry", status: "ok", detail: "plugin.json 合法" });

  const declaredTools = new Set((manifest.provides?.tools ?? []).map((item) => item.id));
  const implementedTools = new Set(Object.keys(plugin.tools));
  const toolMismatch = [
    ...[...declaredTools].filter((id) => !implementedTools.has(id)),
    ...[...implementedTools].filter((id) => !declaredTools.has(id))
  ];
  checks.push({
    name: "tools",
    status: toolMismatch.length === 0 ? "ok" : "fail",
    detail:
      toolMismatch.length === 0
        ? `${declaredTools.size} 个 Tool 声明与实现一致`
        : `不一致: ${toolMismatch.join(", ")}`
  });

  const declaredResources = new Set((manifest.provides?.resources ?? []).map((item) => item.id));
  const implementedResources = new Set(Object.keys(plugin.resources ?? {}));
  const resourceMismatch = [
    ...[...declaredResources].filter((id) => !implementedResources.has(id)),
    ...[...implementedResources].filter((id) => !declaredResources.has(id))
  ];
  checks.push({
    name: "resources",
    status: resourceMismatch.length === 0 ? "ok" : "fail",
    detail:
      resourceMismatch.length === 0
        ? `${declaredResources.size} 个 Resource 声明与实现一致`
        : `不一致: ${resourceMismatch.join(", ")}`
  });

  const permissions = (manifest.permissions ?? []).map((item) => item.action);
  const knownPermissions = new Set(
    (JSON.parse(
      await readFile(join(contracts, "capabilities.json"), "utf8")
    ) as { permissions: Array<{ action: string }> }).permissions.map((item) => item.action)
  );
  const unknownPermissions = permissions.filter((action) => !knownPermissions.has(action));
  checks.push({
    name: "permissions",
    status: unknownPermissions.length === 0 ? "ok" : "fail",
    detail:
      unknownPermissions.length === 0
        ? permissions.join(", ") || "无"
        : `契约外权限: ${unknownPermissions.join(", ")}`
  });

  let planDigest: string | undefined;
  try {
    const plan = compileDeclarativePlugin(plugin, {
      manifest,
      catalog: catalogFrom(host)
    });
    planDigest = plan.planDigest;
    checks.push({ name: "compile", status: "ok", detail: plan.planDigest });
  } catch (error) {
    checks.push({
      name: "compile",
      status: "fail",
      detail:
        error instanceof CoreError
          ? `${error.code}: ${error.message}${errorLocation(error)}`
          : String(error)
    });
  }

  return {
    ok: checks.every((check) => check.status !== "fail"),
    checks,
    permissions,
    dependencies,
    planDigest
  };
}
