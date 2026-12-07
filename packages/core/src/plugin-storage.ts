import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { CoreError } from "../../common/src/errors.js";
import { fsyncDirectory, writeFileAtomic } from "../../common/src/atomic-file.js";

/**
 * 插件私有存储。
 *
 * 只对 `runtime.local`（宿主自带、受信任）插件开放；声明式插件拿不到这个接口，
 * 因此它不进入 `contracts/v1` 的契约面，第三方也无法借此读写宿主文件系统。
 *
 * 隔离规则：
 * - 命名空间按 packageId 切分，插件之间互不可见；
 * - key 只允许 `[a-z0-9._-]`，长度 1–64，杜绝 `../` 之类的路径穿越；
 * - 值按 JSON 落盘，单条上限 1 MiB，防止插件把磁盘写满；
 * - 写入走 `tmp + rename`，进程中途崩溃不会留下半截文件。
 */
export interface PluginStorageUsage {
  bytes: number;
  keyCount: number;
  maxBytes: number;
  maxKeys: number;
}

export interface PluginStorageLimits {
  maxTotalBytes?: number;
  maxKeys?: number;
}

export interface PluginStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  usage?(): Promise<PluginStorageUsage>;
}

export type PluginStorageProvider = (packageId: string) => PluginStorage;

export const MAX_STORAGE_BYTES = 1024 * 1024;
export const DEFAULT_STORAGE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_STORAGE_MAX_KEYS = 1024;

const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function assertStorageKey(key: unknown): string {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw new CoreError("STORAGE_KEY_INVALID", `Invalid storage key: ${String(key)}`, { key });
  }
  return key;
}

function assertValueSize(serialized: string, key: string): string {
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_STORAGE_BYTES) {
    throw new CoreError("STORAGE_VALUE_TOO_LARGE", `Storage value exceeds limit: ${key}`, {
      key,
      bytes,
      maxBytes: MAX_STORAGE_BYTES
    });
  }
  return serialized;
}

function resolveLimits(options: PluginStorageLimits): Required<PluginStorageLimits> {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_STORAGE_MAX_TOTAL_BYTES;
  const maxKeys = options.maxKeys ?? DEFAULT_STORAGE_MAX_KEYS;
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 1) {
    throw new CoreError("STORAGE_LIMIT_INVALID", "maxTotalBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw new CoreError("STORAGE_LIMIT_INVALID", "maxKeys must be a positive safe integer");
  }
  return { maxTotalBytes, maxKeys };
}

function assertQuota(
  key: string,
  current: { bytes: number; keyCount: number },
  previousBytes: number | undefined,
  serialized: string,
  limits: Required<PluginStorageLimits>
): void {
  const newBytes = Buffer.byteLength(serialized, "utf8");
  const projectedBytes = current.bytes - (previousBytes ?? 0) + newBytes;
  const projectedKeys = current.keyCount + (previousBytes === undefined ? 1 : 0);
  const shrinking = previousBytes !== undefined && projectedBytes < current.bytes;
  const bytesExceeded = projectedBytes > limits.maxTotalBytes && !shrinking;
  const keysExceeded =
    projectedKeys > limits.maxKeys && projectedKeys > current.keyCount;
  if (!bytesExceeded && !keysExceeded) return;
  throw new CoreError("STORAGE_QUOTA_EXCEEDED", `Storage quota exceeded: ${key}`, {
    key,
    dimension: bytesExceeded && keysExceeded ? "bytes+keys" : bytesExceeded ? "bytes" : "keys",
    currentBytes: current.bytes,
    currentKeys: current.keyCount,
    previousBytes: previousBytes ?? 0,
    newBytes,
    projectedBytes,
    projectedKeys,
    maxBytes: limits.maxTotalBytes,
    maxKeys: limits.maxKeys
  });
}

/** 进程内存储：没有数据目录时的默认实现，语义与文件实现一致。 */
export class MemoryPluginStorage implements PluginStorage {
  private readonly entries = new Map<string, string>();
  private readonly limits: Required<PluginStorageLimits>;

  constructor(options: PluginStorageLimits = {}) {
    this.limits = resolveLimits(options);
  }

  async get(key: string): Promise<unknown> {
    const serialized = this.entries.get(assertStorageKey(key));
    return serialized === undefined ? undefined : (JSON.parse(serialized) as unknown);
  }

  async set(key: string, value: unknown): Promise<void> {
    const validKey = assertStorageKey(key);
    const serialized = assertValueSize(JSON.stringify(value ?? null), validKey);
    const previous = this.entries.get(validKey);
    assertQuota(
      validKey,
      {
        bytes: [...this.entries.values()].reduce(
          (total, item) => total + Buffer.byteLength(item, "utf8"),
          0
        ),
        keyCount: this.entries.size
      },
      previous === undefined ? undefined : Buffer.byteLength(previous, "utf8"),
      serialized,
      this.limits
    );
    this.entries.set(validKey, serialized);
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(assertStorageKey(key));
  }

  async keys(): Promise<string[]> {
    return [...this.entries.keys()].sort();
  }

  async usage(): Promise<PluginStorageUsage> {
    return {
      bytes: [...this.entries.values()].reduce(
        (total, item) => total + Buffer.byteLength(item, "utf8"),
        0
      ),
      keyCount: this.entries.size,
      maxBytes: this.limits.maxTotalBytes,
      maxKeys: this.limits.maxKeys
    };
  }
}

/**
 * 文件存储：每个插件一个目录，每个 key 一个 `.json`。
 * 目录名用 packageId 本身，因为 packageId 已被 Schema 限制为反向域名，不含路径分隔符。
 */
export class FilePluginStorage implements PluginStorage {
  private readonly limits: Required<PluginStorageLimits>;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(readonly directory: string, options: PluginStorageLimits = {}) {
    this.limits = resolveLimits(options);
  }

  private pathFor(key: string): string {
    return join(this.directory, `${assertStorageKey(key)}.json`);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation, operation);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async assertDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new CoreError("STORAGE_PATH_UNSAFE", "Storage directory must be a real directory");
    }
  }

  private async fileSize(key: string): Promise<{ exists: boolean; bytes: number }> {
    try {
      const info = await lstat(this.pathFor(key));
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new CoreError("STORAGE_PATH_UNSAFE", "Storage value must be a regular file", { key });
      }
      return { exists: true, bytes: info.size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { exists: false, bytes: 0 };
      }
      throw error;
    }
  }

  private async usageInternal(): Promise<{ bytes: number; keyCount: number }> {
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: 0, keyCount: 0 };
      throw error;
    }
    let bytes = 0;
    let keyCount = 0;
    for (const entry of entries) {
      if (!entry.name.endsWith(".json")) continue;
      const key = entry.name.slice(0, -".json".length);
      if (!KEY_PATTERN.test(key)) continue;
      const current = await this.fileSize(key);
      if (!current.exists) continue;
      bytes += current.bytes;
      keyCount += 1;
    }
    return { bytes, keyCount };
  }

  async get(key: string): Promise<unknown> {
    const validKey = assertStorageKey(key);
    let text: string;
    try {
      const handle = await open(
        this.pathFor(validKey),
        constants.O_RDONLY | constants.O_NOFOLLOW
      );
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new CoreError("STORAGE_PATH_UNSAFE", "Storage value must be a regular file", {
            key: validKey
          });
        }
        text = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        throw new CoreError("STORAGE_PATH_UNSAFE", "Storage value cannot be a symbolic link", {
          key: validKey
        });
      }
      throw error;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new CoreError("STORAGE_VALUE_CORRUPT", `Storage value is not valid JSON: ${validKey}`, {
        key: validKey
      });
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    const validKey = assertStorageKey(key);
    const serialized = assertValueSize(JSON.stringify(value ?? null), validKey);
    await this.enqueue(async () => {
      await this.assertDirectory();
      const target = this.pathFor(validKey);
      const [usage, previous] = await Promise.all([
        this.usageInternal(),
        this.fileSize(validKey)
      ]);
      assertQuota(
        validKey,
        usage,
        previous.exists ? previous.bytes : undefined,
        serialized,
        this.limits
      );
      await writeFileAtomic(target, serialized);
    });
  }

  async delete(key: string): Promise<void> {
    const validKey = assertStorageKey(key);
    await this.enqueue(async () => {
      const current = await this.fileSize(validKey);
      if (!current.exists) return;
      await rm(this.pathFor(validKey), { force: false });
      await fsyncDirectory(this.directory);
    });
  }

  async keys(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name.slice(0, -".json".length))
      .filter((key) => KEY_PATTERN.test(key))
      .sort();
  }

  async usage(): Promise<PluginStorageUsage> {
    return this.enqueue(async () => ({
      ...(await this.usageInternal()),
      maxBytes: this.limits.maxTotalBytes,
      maxKeys: this.limits.maxKeys
    }));
  }
}

/** 按插件包名分配存储；同一内核内相同 packageId 复用同一实例。 */
export function createStorageProvider(dataDirectory: string): PluginStorageProvider {
  const perPackage = new Map<string, PluginStorage>();
  return (packageId: string) => {
    const existing = perPackage.get(packageId);
    if (existing) return existing;
    const created = new FilePluginStorage(join(dataDirectory, "plugins", packageId));
    perPackage.set(packageId, created);
    return created;
  };
}
