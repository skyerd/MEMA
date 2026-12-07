/**
 * 文件名: pack.ts
 * 描述: 把插件目录打成规范 .iapkg。打包前执行与安装期相同的安全校验，
 *       让错误在作者机器上就暴露，而不是等宿主安装时才发现。
 */

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";
import { sha256Bytes } from "../../../../packages/common/src/digest.js";
import { normalizeArchivePath } from "../../../../packages/security/src/archive-verifier.js";
import { createZip, type ZipEntryInput } from "../../../../packages/build/src/zip-writer.js";

const MAX_FILES = 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_PATH_LENGTH = 1024;
const MAX_DEPTH = 32;

const SKIP_DIRECTORIES = new Set(["node_modules", ".git", ".mema", ".mema-cache", "dist", "coverage"]);
const SKIP_FILES = new Set([".DS_Store", "Thumbs.db", ".gitignore", ".memaignore"]);

const FORBIDDEN_EXTENSIONS = [
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".wasm",
  ".node",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".sh",
  ".bash",
  ".cmd",
  ".bat",
  ".ps1",
  ".vbs"
];
const FORBIDDEN_FILENAMES = new Set(["package.json", "binding.gyp"]);

export interface PackResult {
  readonly path: string;
  readonly id: string;
  readonly version: string;
  readonly digest: string;
  readonly sizeBytes: number;
  readonly manifestDigest: string;
  readonly files: readonly string[];
}

async function collect(directory: string, base: string, out: string[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      await collect(full, base, out);
      continue;
    }
    if (!entry.isFile()) {
      throw new CoreError("PACKAGE_ARCHIVE_INVALID", `Symbolic links are not allowed: ${full}`, {
        path: full
      });
    }
    if (SKIP_FILES.has(entry.name)) continue;
    const relativePath = relative(base, full).split(sep).join("/");
    out.push(relativePath);
  }
}

function assertAllowed(name: string): void {
  const lower = name.toLowerCase();
  for (const extension of FORBIDDEN_EXTENSIONS) {
    if (lower.endsWith(extension)) {
      throw new CoreError(
        "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN",
        `Declarative packages cannot contain ${extension} files: ${name}`,
        { path: name, extension }
      );
    }
  }
  const base = lower.split("/").pop() ?? lower;
  if (FORBIDDEN_FILENAMES.has(base)) {
    throw new CoreError(
      "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN",
      `Declarative packages cannot contain ${base}`,
      { path: name }
    );
  }
}

export async function packPlugin(options: {
  directory: string;
  outPath: string;
}): Promise<PackResult> {
  const root = resolve(options.directory);
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new CoreError("MISSING_ARGUMENT", `Not a directory: ${options.directory}`, {
      directory: options.directory
    });
  }

  const names: string[] = [];
  await collect(root, root, names);
  if (names.length === 0) {
    throw new CoreError("PACKAGE_ARCHIVE_INVALID", "Directory is empty", { directory: root });
  }
  if (names.length > MAX_FILES) {
    throw new CoreError("PACKAGE_ARCHIVE_INVALID", `Too many files: ${names.length}`, {
      limit: MAX_FILES
    });
  }
  if (!names.includes("manifest.json")) {
    throw new CoreError("PACKAGE_ARCHIVE_INVALID", "Archive root must contain manifest.json", {
      files: names
    });
  }

  const entries: ZipEntryInput[] = [];
  let total = 0;
  for (const name of names) {
    const normalized = normalizeArchivePath(name, MAX_DEPTH, MAX_PATH_LENGTH);
    assertAllowed(normalized);
    const data = await readFile(join(root, name));
    if (data.byteLength > MAX_FILE_BYTES) {
      throw new CoreError("PACKAGE_ARCHIVE_INVALID", `File is too large: ${name}`, {
        path: name,
        sizeBytes: data.byteLength,
        limit: MAX_FILE_BYTES
      });
    }
    total += data.byteLength;
    entries.push({ name: normalized, data });
  }
  if (total > MAX_TOTAL_BYTES) {
    throw new CoreError("PACKAGE_ARCHIVE_INVALID", "Archive is too large", {
      sizeBytes: total,
      limit: MAX_TOTAL_BYTES
    });
  }

  const manifestBytes = await readFile(join(root, "manifest.json"));
  let manifest: { id?: string; version?: string; runtime?: { id?: string } };
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8")) as typeof manifest;
  } catch (error) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "manifest.json is not valid JSON", {
      message: error instanceof Error ? error.message : String(error)
    });
  }
  if (manifest.runtime?.id === "org.insertall.runtime.declarative" && !names.includes("plugin.json")) {
    throw new CoreError(
      "DECLARATIVE_ARCHIVE_ENTRY_MISSING",
      "Declarative package must contain plugin.json",
      { files: names }
    );
  }

  const archive = createZip(entries);
  await writeFile(resolve(options.outPath), archive);
  return {
    path: resolve(options.outPath),
    id: manifest.id ?? "unknown",
    version: manifest.version ?? "0.0.0",
    digest: sha256Bytes(archive),
    sizeBytes: archive.byteLength,
    manifestDigest: sha256Bytes(manifestBytes),
    files: entries.map((entry) => entry.name)
  };
}
