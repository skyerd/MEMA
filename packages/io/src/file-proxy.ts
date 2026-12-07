import { randomUUID } from "node:crypto";
import {
  constants,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Bytes, sha256Json } from "../../common/src/digest.js";
import { CoreError } from "../../common/src/errors.js";
import { IdempotencyStore } from "./idempotency-store.js";

export interface FileMount {
  mountId: string;
  rootDirectory: string;
  access: "read" | "readwrite";
  maxTotalBytes?: number;
}

export interface FileProxyOptions {
  mounts: FileMount[];
  maxFileBytes?: number;
  idempotencyStore?: IdempotencyStore;
}

export interface FileReadResult {
  dataBase64: string;
  sizeBytes: number;
  etag: string;
  truncated: boolean;
}

export interface FileWriteResult {
  etag: string;
  sizeBytes: number;
}

export interface FileListResult {
  entries: Array<{ path: string; sizeBytes: number; etag: string }>;
  nextCursor?: string;
}

export class FileProxy {
  private readonly mounts = new Map<string, FileMount>();
  private readonly maxFileBytes: number;
  private readonly idempotency: IdempotencyStore;
  private readonly mutationQueues = new Map<string, Promise<void>>();

  constructor(options: FileProxyOptions) {
    this.maxFileBytes = options.maxFileBytes ?? 16 * 1024 * 1024;
    this.idempotency = options.idempotencyStore ?? new IdempotencyStore();
    for (const mount of options.mounts) {
      if (!mount.mountId || this.mounts.has(mount.mountId)) {
        throw new CoreError("INVALID_FILE_MOUNT", `Duplicate or empty mount id: ${mount.mountId}`);
      }
      if (!isAbsolute(mount.rootDirectory)) {
        throw new CoreError("INVALID_FILE_MOUNT", "Mount root must be absolute", {
          mountId: mount.mountId
        });
      }
      this.mounts.set(mount.mountId, { ...mount });
    }
  }

  async read(request: {
    mountId: string;
    path: string;
    offset?: number;
    maxBytes: number;
  }): Promise<FileReadResult> {
    const { mount, absolutePath } = await this.resolveExisting(request.mountId, request.path);
    this.assertReadAccess(mount);
    return this.readAbsolute(absolutePath, request.offset ?? 0, request.maxBytes);
  }

  async write(request: {
    mountId: string;
    path: string;
    dataBase64: string;
    expectedEtag?: string;
    createOnly?: boolean;
    idempotencyKey: string;
  }): Promise<FileWriteResult> {
    const mount = this.requireMount(request.mountId);
    if (mount.access !== "readwrite") {
      throw new CoreError("FILE_ACCESS_DENIED", "Mount is read-only", {
        mountId: mount.mountId
      });
    }
    const data = Buffer.from(request.dataBase64, "base64");
    if (data.length > this.maxFileBytes) {
      throw new CoreError("FILE_QUOTA_EXCEEDED", "File exceeds maximum size", {
        sizeBytes: data.length,
        maxFileBytes: this.maxFileBytes
      });
    }
    const requestDigest = sha256Json({
      mountId: request.mountId,
      path: request.path,
      dataDigest: sha256Bytes(data),
      expectedEtag: request.expectedEtag ?? null,
      createOnly: request.createOnly ?? false
    });

    return this.idempotency.execute(request.idempotencyKey, requestDigest, () =>
      this.serializeMutation(mount.mountId, async () => {
      const absolutePath = await this.resolveForWrite(mount, request.path);
      const current = await this.readIfRegular(absolutePath);
      if (request.createOnly && current) {
        throw new CoreError("FILE_ETAG_MISMATCH", "File already exists", { path: request.path });
      }
      if (request.expectedEtag) {
        if (!current || sha256Bytes(current) !== request.expectedEtag) {
          throw new CoreError("FILE_ETAG_MISMATCH", "File etag does not match", {
            path: request.path
          });
        }
      }
      if (mount.maxTotalBytes !== undefined) {
        const usage = await this.totalUsage(mount.rootDirectory);
        const previous = current?.length ?? 0;
        if (usage - previous + data.length > mount.maxTotalBytes) {
          throw new CoreError("FILE_QUOTA_EXCEEDED", "Mount quota exceeded", {
            mountId: mount.mountId,
            maxTotalBytes: mount.maxTotalBytes
          });
        }
      }

      const temporaryPath = join(dirname(absolutePath), `.insertall-${randomUUID()}.tmp`);
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, absolutePath);
      await this.syncParent(absolutePath);
      return {
        etag: sha256Bytes(data),
        sizeBytes: data.length
      };
      })
    );
  }

  async list(request: {
    mountId: string;
    prefix: string;
    cursor?: string;
    limit: number;
  }): Promise<FileListResult> {
    const mount = this.requireMount(request.mountId);
    this.assertReadAccess(mount);
    const root = await realpath(mount.rootDirectory);
    const prefixPath = request.prefix
      ? await this.resolveDirectoryWithinRoot(root, request.prefix)
      : root;
    const entries: FileListResult["entries"] = [];
    await this.collectFiles(root, prefixPath, entries, 0);
    entries.sort((left, right) => left.path.localeCompare(right.path));
    const start = request.cursor ? Number.parseInt(request.cursor, 10) : 0;
    const limit = Math.max(1, Math.min(request.limit, 1000));
    const page = entries.slice(start, start + limit);
    const next = start + limit < entries.length ? String(start + limit) : undefined;
    return { entries: page, ...(next ? { nextCursor: next } : {}) };
  }

  async delete(request: {
    mountId: string;
    path: string;
    expectedEtag?: string;
    idempotencyKey: string;
  }): Promise<void> {
    const mount = this.requireMount(request.mountId);
    if (mount.access !== "readwrite") {
      throw new CoreError("FILE_ACCESS_DENIED", "Mount is read-only", {
        mountId: mount.mountId
      });
    }
    const requestDigest = sha256Json({
      mountId: request.mountId,
      path: request.path,
      expectedEtag: request.expectedEtag ?? null,
      operation: "delete"
    });
    await this.idempotency.execute(request.idempotencyKey, requestDigest, () =>
      this.serializeMutation(mount.mountId, async () => {
        const { absolutePath } = await this.resolveExisting(request.mountId, request.path);
        const current = await this.readIfRegular(absolutePath);
        if (!current) {
          throw new CoreError("FILE_NOT_FOUND", "File not found", { path: request.path });
        }
        if (request.expectedEtag && sha256Bytes(current) !== request.expectedEtag) {
          throw new CoreError("FILE_ETAG_MISMATCH", "File etag does not match", {
            path: request.path
          });
        }
        await rm(absolutePath);
        return { deleted: true };
      })
    );
  }

  private async serializeMutation<T>(
    mountId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = this.mutationQueues.get(mountId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const barrier = result.then(
      () => undefined,
      () => undefined
    );
    this.mutationQueues.set(mountId, barrier);
    void barrier.then(() => {
      if (this.mutationQueues.get(mountId) === barrier) this.mutationQueues.delete(mountId);
    });
    return result;
  }

  private requireMount(mountId: string): FileMount {
    const mount = this.mounts.get(mountId);
    if (!mount) {
      throw new CoreError("FILE_MOUNT_NOT_FOUND", `Mount not found: ${mountId}`, { mountId });
    }
    return mount;
  }

  private assertReadAccess(mount: FileMount): void {
    if (mount.access !== "read" && mount.access !== "readwrite") {
      throw new CoreError("FILE_ACCESS_DENIED", "Mount is not readable", {
        mountId: mount.mountId
      });
    }
  }

  private validateLogicalPath(path: string): string[] {
    if (
      path.length === 0 ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.includes("\0") ||
      /^[A-Za-z]:/.test(path)
    ) {
      throw new CoreError("FILE_PATH_INVALID", "Invalid logical file path", { path });
    }
    const segments = path.split("/");
    for (const segment of segments) {
      if (!segment || segment === "." || segment === "..") {
        throw new CoreError("FILE_PATH_INVALID", "Invalid logical file path segment", {
          path,
          segment
        });
      }
    }
    return segments;
  }

  private async resolveWithinRoot(rootDirectory: string, logicalPath: string): Promise<string> {
    const segments = this.validateLogicalPath(logicalPath);
    const root = await realpath(rootDirectory);
    let current = root;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]!);
      const entry = await lstat(current).catch(() => undefined);
      if (!entry) {
        if (index === segments.length - 1) return current;
        throw new CoreError("FILE_NOT_FOUND", "Parent directory not found", { path: logicalPath });
      }
      if (entry.isSymbolicLink()) {
        throw new CoreError("FILE_SYMLINK_DENIED", "Symbolic links are not allowed", {
          path: logicalPath
        });
      }
      if (index < segments.length - 1 && !entry.isDirectory()) {
        throw new CoreError("FILE_NOT_DIRECTORY", "Intermediate path is not a directory", {
          path: logicalPath
        });
      }
      if (index === segments.length - 1 && !entry.isFile()) {
        throw new CoreError("FILE_NOT_REGULAR", "Path is not a regular file", {
          path: logicalPath
        });
      }
    }
    return current;
  }

  private async resolveDirectoryWithinRoot(
    rootDirectory: string,
    logicalPath: string
  ): Promise<string> {
    const segments = this.validateLogicalPath(logicalPath);
    const root = await realpath(rootDirectory);
    let current = root;
    for (const segment of segments) {
      current = join(current, segment);
      const entry = await lstat(current).catch(() => undefined);
      if (!entry) {
        throw new CoreError("FILE_NOT_FOUND", "Directory not found", { path: logicalPath });
      }
      if (entry.isSymbolicLink()) {
        throw new CoreError("FILE_SYMLINK_DENIED", "Symbolic links are not allowed", {
          path: logicalPath
        });
      }
      if (!entry.isDirectory()) {
        throw new CoreError("FILE_NOT_DIRECTORY", "Path is not a directory", {
          path: logicalPath
        });
      }
    }
    return current;
  }

  private async resolveExisting(mountId: string, logicalPath: string): Promise<{
    mount: FileMount;
    absolutePath: string;
  }> {
    const mount = this.requireMount(mountId);
    return {
      mount,
      absolutePath: await this.resolveWithinRoot(mount.rootDirectory, logicalPath)
    };
  }

  private async resolveForWrite(mount: FileMount, logicalPath: string): Promise<string> {
    const segments = this.validateLogicalPath(logicalPath);
    const root = await realpath(mount.rootDirectory);
    let current = root;
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      const entry = await lstat(current).catch(() => undefined);
      if (!entry || !entry.isDirectory() || entry.isSymbolicLink()) {
        throw new CoreError("FILE_PATH_INVALID", "Parent directory is invalid", {
          path: logicalPath
        });
      }
    }
    const finalPath = join(current, segments.at(-1)!);
    const finalEntry = await lstat(finalPath).catch(() => undefined);
    if (finalEntry?.isSymbolicLink()) {
      throw new CoreError("FILE_SYMLINK_DENIED", "Symbolic links are not allowed", {
        path: logicalPath
      });
    }
    if (finalEntry && !finalEntry.isFile()) {
      throw new CoreError("FILE_NOT_REGULAR", "Path is not a regular file", { path: logicalPath });
    }
    return finalPath;
  }

  private async readAbsolute(path: string, offset: number, maxBytes: number): Promise<FileReadResult> {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new CoreError("FILE_NOT_REGULAR", "Path is not a regular file");
      }
      if (offset < 0 || !Number.isInteger(offset) || maxBytes < 1) {
        throw new CoreError("FILE_RANGE_INVALID", "Invalid read offset or size");
      }
      const full = await handle.readFile();
      if (full.length > this.maxFileBytes) {
        throw new CoreError("FILE_QUOTA_EXCEEDED", "File exceeds maximum size");
      }
      const start = Math.min(offset, full.length);
      const end = Math.min(full.length, start + maxBytes);
      return {
        dataBase64: full.subarray(start, end).toString("base64"),
        sizeBytes: full.length,
        etag: sha256Bytes(full),
        truncated: end < full.length
      };
    } finally {
      await handle.close();
    }
  }

  private async readIfRegular(path: string): Promise<Buffer | null> {
    try {
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) {
        throw new CoreError("FILE_SYMLINK_DENIED", "Symbolic links are not allowed");
      }
      if (!entry.isFile()) return null;
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile()) return null;
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof CoreError) throw error;
      return null;
    }
  }

  private async totalUsage(rootDirectory: string): Promise<number> {
    let total = 0;
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > 64) throw new CoreError("FILE_QUOTA_EXCEEDED", "Directory depth exceeds limit");
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(path, depth + 1);
        } else if (entry.isFile()) {
          total += (await stat(path)).size;
        }
      }
    };
    await walk(rootDirectory, 0);
    return total;
  }

  private async collectFiles(
    root: string,
    current: string,
    entries: FileListResult["entries"],
    depth: number
  ): Promise<void> {
    if (depth > 64) throw new CoreError("FILE_QUOTA_EXCEEDED", "Directory depth exceeds limit");
    const directoryEntries = await readdir(current, { withFileTypes: true });
    for (const entry of directoryEntries) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new CoreError("FILE_SYMLINK_DENIED", "Symbolic links are not allowed", {
          path: relative(root, fullPath)
        });
      }
      if (entry.isDirectory()) {
        await this.collectFiles(root, fullPath, entries, depth + 1);
      } else if (entry.isFile()) {
        const bytes = await this.readAbsolute(fullPath, 0, this.maxFileBytes);
        entries.push({
          path: relative(root, fullPath).split(sep).join("/"),
          sizeBytes: bytes.sizeBytes,
          etag: bytes.etag
        });
      }
    }
  }

  private async syncParent(path: string): Promise<void> {
    // Windows 不支持目录 fsync；文件句柄已 fsync，跳过目录同步。
    if (process.platform === "win32") return;
    const handle = await open(dirname(path), "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
