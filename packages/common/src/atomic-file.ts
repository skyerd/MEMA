import { randomUUID } from "node:crypto";
import { open, mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { CoreError } from "./errors.js";

export interface AtomicWriteOptions {
  mode?: number;
}

export async function fsyncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", options.mode ?? 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw new CoreError("ATOMIC_WRITE_FAILED", "Unable to write temporary file", {
      path,
      message: error instanceof Error ? error.message : String(error)
    });
  } finally {
    await handle.close();
  }

  try {
    await rename(temporaryPath, path);
    await fsyncDirectory(directory);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw new CoreError("ATOMIC_RENAME_FAILED", "Unable to atomically replace file", {
      path,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}
