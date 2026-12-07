/**
 * 文件名: archive-verifier.ts
 * 描述: `.iapkg` 归档安全解包与校验；对声明式运行时额外执行无代码、入口一致性检查。
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fromBufferPromise, type Entry, type ZipFile } from "yauzl";
import { parseJsonStrict } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";
import { sha256Bytes, type Sha256Digest } from "../../common/src/digest.js";
import {
  DECLARATIVE_PLUGIN_FILE,
  DECLARATIVE_RUNTIME_ID,
  validateDeclarativePlugin,
  validateManifest
} from "../../spec/src/validate.js";
import type { DeclarativePlugin, Manifest } from "../../spec/src/types.js";

export interface ArchiveLimits {
  maxArchiveBytes: number;
  maxFiles: number;
  maxFileUncompressedBytes: number;
  maxTotalUncompressedBytes: number;
  maxPathLength: number;
  maxDepth: number;
}

export interface VerifiedArchive {
  manifest: Manifest;
  manifestBytes: Buffer;
  manifestDigest: Sha256Digest;
  files: string[];
  totalUncompressedBytes: number;
}

const DEFAULT_LIMITS: ArchiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxFiles: 1024,
  maxFileUncompressedBytes: 16 * 1024 * 1024,
  maxTotalUncompressedBytes: 64 * 1024 * 1024,
  maxPathLength: 1024,
  maxDepth: 32
};

const FORBIDDEN_EXTENSIONS = new Set([
  ".node",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".wasm",
  ".sh",
  ".bash",
  ".cmd",
  ".bat",
  ".ps1",
  ".psm1",
  ".vbs"
]);

/** 声明式归档额外禁止的可执行代码扩展；不依赖内容嗅探。 */
const DECLARATIVE_CODE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts"
]);

const DECLARATIVE_FORBIDDEN_FILENAMES = new Set(["package.json", "binding.gyp"]);

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function archiveError(message: string, details: Record<string, unknown> = {}): CoreError {
  return new CoreError("PACKAGE_ARCHIVE_INVALID", message, details);
}

function unsafePath(path: string, reason: string): CoreError {
  return new CoreError("PACKAGE_PATH_UNSAFE", `Unsafe archive path: ${path}`, {
    path,
    reason
  });
}

export function normalizeArchivePath(path: string, maxDepth: number, maxPathLength: number): string {
  if (
    path.length === 0 ||
    path.length > maxPathLength ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(path)
  ) {
    throw unsafePath(path, "invalid characters or absolute path");
  }
  const trailingSlash = path.endsWith("/");
  const segments = path.split("/");
  if (trailingSlash) segments.pop();
  if (segments.length === 0 || segments.length > maxDepth) {
    throw unsafePath(path, "invalid depth");
  }
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(" ") ||
      segment.endsWith(".") ||
      WINDOWS_RESERVED.test(segment)
    ) {
      throw unsafePath(path, "invalid path segment");
    }
  }
  const normalized = segments.map((segment) => segment.normalize("NFC")).join("/");
  if (normalized.length > maxPathLength) throw unsafePath(path, "path too long");
  return normalized;
}

function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

function fileMode(entry: Entry): number {
  return (entry.externalFileAttributes >>> 16) & 0xffff;
}

function assertEntryType(entry: Entry): "directory" | "file" {
  if (entry.isEncrypted()) {
    throw archiveError("Encrypted archives are not supported", {
      path: entry.fileName
    });
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw archiveError("Unsupported ZIP compression method", {
      path: entry.fileName,
      compressionMethod: entry.compressionMethod
    });
  }
  const mode = fileMode(entry);
  const type = mode & 0o170000;
  if (type === 0o120000) throw unsafePath(entry.fileName, "symbolic link");
  if (type !== 0 && type !== 0o100000 && type !== 0o040000) {
    throw unsafePath(entry.fileName, "non-regular file");
  }
  if (entry.fileName.endsWith("/") || type === 0o040000) return "directory";
  return "file";
}

function looksExecutable(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  const magic = bytes.subarray(0, 4);
  return (
    magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    magic.subarray(0, 2).equals(Buffer.from([0x4d, 0x5a])) ||
    magic.equals(Buffer.from([0xfe, 0xed, 0xfa, 0xce])) ||
    magic.equals(Buffer.from([0xfe, 0xed, 0xfa, 0xcf])) ||
    magic.equals(Buffer.from([0xce, 0xfa, 0xed, 0xfe])) ||
    magic.equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) ||
    magic.equals(Buffer.from([0xca, 0xfe, 0xba, 0xbe]))
  );
}

function assertDeclarativeFileAllowed(path: string): void {
  const lower = path.toLowerCase();
  for (const extension of DECLARATIVE_CODE_EXTENSIONS) {
    if (lower.endsWith(extension)) {
      throw new CoreError(
        "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN",
        "Declarative packages must not contain executable code",
        { path, extension }
      );
    }
  }
  if (DECLARATIVE_FORBIDDEN_FILENAMES.has(basename(lower))) {
    throw new CoreError(
      "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN",
      "Declarative packages must not contain install metadata or scripts",
      { path }
    );
  }
}

function assertFileContentAllowed(path: string, bytes: Buffer, declarative: boolean): void {
  const lower = path.toLowerCase();
  if (declarative) assertDeclarativeFileAllowed(path);
  for (const extension of FORBIDDEN_EXTENSIONS) {
    if (lower.endsWith(extension)) {
      throw new CoreError(
        declarative ? "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" : "PACKAGE_ARCHIVE_INVALID",
        "Executable file type is not allowed",
        { path, extension }
      );
    }
  }
  if (looksExecutable(bytes)) {
    throw new CoreError(
      declarative ? "DECLARATIVE_ARCHIVE_CODE_FORBIDDEN" : "PACKAGE_ARCHIVE_INVALID",
      "Native executable content is not allowed",
      { path }
    );
  }
  if (lower.endsWith("package.json")) {
    let parsed: unknown;
    try {
      parsed = parseJsonStrict(bytes.toString("utf8"));
    } catch {
      throw new CoreError("PACKAGE_ARCHIVE_INVALID", "Invalid nested package.json", { path });
    }
    const scripts =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).scripts
        : undefined;
    if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
      for (const name of ["preinstall", "install", "postinstall", "prepare"]) {
        if (name in scripts) {
          throw new CoreError(
            "PACKAGE_ARCHIVE_INVALID",
            "Package install scripts are not allowed",
            { path, script: name }
          );
        }
      }
    }
  }
}

function nextEntry(zip: ZipFile): Promise<Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      zip.off("entry", onEntry);
      zip.off("end", onEnd);
      zip.off("error", onError);
    };
    const onEntry = (entry: Entry): void => {
      cleanup();
      resolve(entry);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(null);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    zip.once("entry", onEntry);
    zip.once("end", onEnd);
    zip.once("error", onError);
    zip.readEntry();
  });
}

function readEntry(zip: ZipFile, entry: Entry, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(error ?? archiveError("Unable to read ZIP entry", { path: entry.fileName }));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > limit) {
          stream.destroy();
          reject(
            new CoreError("PACKAGE_SIZE_LIMIT_EXCEEDED", "ZIP entry exceeds size limit", {
              path: entry.fileName,
              limit
            })
          );
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

function assertDeclarativeEntryConsistency(manifest: Manifest, plugin: DeclarativePlugin): void {
  const declaredToolIds = new Set((manifest.provides?.tools ?? []).map((tool) => tool.id));
  const pluginToolIds = Object.keys(plugin.tools);
  for (const toolId of declaredToolIds) {
    if (!(toolId in plugin.tools)) {
      throw new CoreError(
        "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH",
        `Manifest tool ${toolId} has no declarative recipe`,
        { packageId: manifest.id, toolId }
      );
    }
  }
  for (const toolId of pluginToolIds) {
    if (!declaredToolIds.has(toolId)) {
      throw new CoreError(
        "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH",
        `Declarative tool ${toolId} is not declared in manifest`,
        { packageId: manifest.id, toolId }
      );
    }
  }
  const declaredResourceIds = new Set(
    (manifest.provides?.resources ?? []).map((resource) => resource.id)
  );
  for (const resourceId of Object.keys(plugin.resources ?? {})) {
    if (!declaredResourceIds.has(resourceId)) {
      throw new CoreError(
        "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH",
        `Declarative resource ${resourceId} is not declared in manifest`,
        { packageId: manifest.id, resourceId }
      );
    }
  }
}

async function assertDeclarativeArchive(
  manifest: Manifest,
  destinationDirectory: string,
  normalizedFiles: ReadonlySet<string>,
  normalizedEntry: string
): Promise<void> {
  if (!normalizedFiles.has(pathKey(normalizedEntry))) {
    throw new CoreError(
      "DECLARATIVE_ARCHIVE_ENTRY_MISSING",
      "Declarative package must contain plugin.json",
      { entry: DECLARATIVE_PLUGIN_FILE }
    );
  }
  const bytes = await readFile(join(destinationDirectory, normalizedEntry));
  let input: unknown;
  try {
    input = parseJsonStrict(bytes.toString("utf8"));
  } catch (error) {
    throw new CoreError(
      "DECLARATIVE_ARCHIVE_ENTRY_INVALID",
      "plugin.json is not valid strict JSON",
      { message: error instanceof Error ? error.message : String(error) }
    );
  }
  const plugin = validateDeclarativePlugin(input, { packageId: manifest.id });
  assertDeclarativeEntryConsistency(manifest, plugin);
}

function assertArchiveEntryBudget(bytes: Buffer, maxFiles: number): void {
  const minimum = Math.max(0, bytes.length - 22 - 65_535);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (offset < 0 || bytes.readUInt32LE(offset) !== 0x06054b50) continue;
    if (offset + 22 + bytes.readUInt16LE(offset + 20) !== bytes.length) continue;
    const entries = bytes.readUInt16LE(offset + 10);
    if (entries === 65_535 || entries > maxFiles) {
      throw new CoreError("PACKAGE_SIZE_LIMIT_EXCEEDED", "Archive entry count exceeds limit", {
        entries: entries === 65_535 ? "zip64" : entries,
        maxFiles
      });
    }
    return;
  }
}

export async function extractIapkg(
  artifactBytes: Buffer,
  destinationDirectory: string,
  overrides: Partial<ArchiveLimits> = {}
): Promise<VerifiedArchive> {
  const limits: ArchiveLimits = { ...DEFAULT_LIMITS, ...overrides };
  if (artifactBytes.length > limits.maxArchiveBytes) {
    throw new CoreError(
      "PACKAGE_SIZE_LIMIT_EXCEEDED",
      "Archive exceeds compressed size limit",
      { sizeBytes: artifactBytes.length, limit: limits.maxArchiveBytes }
    );
  }
  assertArchiveEntryBudget(artifactBytes, limits.maxFiles);
  await mkdir(destinationDirectory, { recursive: true });
  const existing = await readdir(destinationDirectory);
  if (existing.length > 0) {
    throw new CoreError("PACKAGE_STAGING_NOT_EMPTY", "Extraction directory must be empty", {
      destinationDirectory
    });
  }
  const zip = await fromBufferPromise(artifactBytes, {
    lazyEntries: true,
    validateEntrySizes: true,
    decodeStrings: true
  }).catch((error: unknown) => {
    throw archiveError("Unable to open ZIP archive", {
      message: error instanceof Error ? error.message : String(error)
    });
  });
  const files: string[] = [];
  const seen = new Set<string>();
  const normalizedFiles = new Set<string>();
  let manifestBytes: Buffer | undefined;
  let totalUncompressed = 0;
  let fileCount = 0;
  let declarative: boolean | undefined;
  const pendingBeforeManifest: Array<{ path: string; content: Buffer }> = [];
  try {
    while (true) {
      const entry = await nextEntry(zip);
      if (!entry) break;
      const type = assertEntryType(entry);
      fileCount += 1;
      if (fileCount > limits.maxFiles) {
        throw new CoreError("PACKAGE_SIZE_LIMIT_EXCEEDED", "Archive contains too many entries", {
          maxFiles: limits.maxFiles
        });
      }
      if (entry.fileNameRaw.includes(0x5c) || entry.fileNameRaw.includes(0x00)) {
        throw unsafePath(entry.fileName, "backslash or NUL in raw filename");
      }
      const normalizedPath = normalizeArchivePath(
        entry.fileName,
        limits.maxDepth,
        limits.maxPathLength
      );
      const key = pathKey(normalizedPath);
      if (seen.has(key)) throw unsafePath(entry.fileName, "duplicate normalized path");
      seen.add(key);
      if (type === "directory") {
        await mkdir(join(destinationDirectory, normalizedPath), { recursive: true });
        continue;
      }
      if (entry.uncompressedSize > limits.maxFileUncompressedBytes) {
        throw new CoreError("PACKAGE_SIZE_LIMIT_EXCEEDED", "ZIP entry is too large", {
          path: normalizedPath,
          sizeBytes: entry.uncompressedSize,
          limit: limits.maxFileUncompressedBytes
        });
      }
      if (
        totalUncompressed + entry.uncompressedSize >
        limits.maxTotalUncompressedBytes
      ) {
        throw new CoreError(
          "PACKAGE_SIZE_LIMIT_EXCEEDED",
          "Archive exceeds total uncompressed limit",
          { limit: limits.maxTotalUncompressedBytes }
        );
      }
      const content = await readEntry(zip, entry, limits.maxFileUncompressedBytes);
      totalUncompressed += content.length;
      if (totalUncompressed > limits.maxTotalUncompressedBytes) {
        throw new CoreError(
          "PACKAGE_SIZE_LIMIT_EXCEEDED",
          "Archive exceeds total uncompressed limit",
          { limit: limits.maxTotalUncompressedBytes }
        );
      }
      if (normalizedPath === "manifest.json") {
        // 读到 manifest 后即可确定运行时；此前文件内容先缓存，稍后按声明式规则复查。
        try {
          const parsed = parseJsonStrict(content.toString("utf8")) as Record<string, unknown>;
          const runtime = parsed.runtime as Record<string, unknown> | undefined;
          declarative = runtime?.id === DECLARATIVE_RUNTIME_ID;
        } catch {
          declarative = false;
        }
      }
      assertFileContentAllowed(normalizedPath, content, declarative === true);
      if (declarative === undefined) {
        pendingBeforeManifest.push({ path: normalizedPath, content });
      }
      const destination = join(destinationDirectory, normalizedPath);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content, { flag: "wx" });
      files.push(normalizedPath);
      normalizedFiles.add(key);
      if (normalizedPath === "manifest.json") manifestBytes = content;
    }
    if (declarative === true) {
      for (const pending of pendingBeforeManifest) {
        assertDeclarativeFileAllowed(pending.path);
      }
    }
  } catch (error) {
    if (error instanceof CoreError) throw error;
    throw archiveError("Unable to process ZIP archive", {
      message: error instanceof Error ? error.message : String(error)
    });
  } finally {
    zip.close();
  }

  if (!manifestBytes) {
    throw archiveError("Archive root must contain manifest.json");
  }
  let manifestInput: unknown;
  try {
    manifestInput = parseJsonStrict(manifestBytes.toString("utf8"));
  } catch (error) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "manifest.json is not valid strict JSON", {
      message: error instanceof Error ? error.message : String(error)
    });
  }
  const manifest = validateManifest(manifestInput);
  const isDeclarative = manifest.runtime?.id === DECLARATIVE_RUNTIME_ID;
  if (isDeclarative) {
    const entryPath = normalizeArchivePath(
      manifest.entry?.module ?? "",
      limits.maxDepth,
      limits.maxPathLength
    );
    if (entryPath !== DECLARATIVE_PLUGIN_FILE) {
      throw new CoreError(
        "DECLARATIVE_ARCHIVE_ENTRY_MISMATCH",
        `Declarative entry must be ${DECLARATIVE_PLUGIN_FILE}`,
        { entry: manifest.entry?.module }
      );
    }
    await assertDeclarativeArchive(manifest, destinationDirectory, normalizedFiles, entryPath);
  } else if (manifest.entry?.module) {
    const entryPath = normalizeArchivePath(
      manifest.entry.module,
      limits.maxDepth,
      limits.maxPathLength
    );
    if (!normalizedFiles.has(pathKey(entryPath))) {
      throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "Declared entry module is missing", {
        entry: manifest.entry.module
      });
    }
    if (!/\.(?:c|m)?js$/i.test(entryPath)) {
      throw new CoreError("PACKAGE_MANIFEST_MISMATCH", "Managed entry must be JavaScript", {
        entry: manifest.entry.module
      });
    }
  }
  return {
    manifest,
    manifestBytes,
    manifestDigest: sha256Bytes(manifestBytes),
    files: files.sort(),
    totalUncompressedBytes: totalUncompressed
  };
}