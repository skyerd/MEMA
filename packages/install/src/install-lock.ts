import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { CoreError } from "../../common/src/errors.js";

export async function withInstallLock<T>(
  rootDirectory: string,
  action: () => Promise<T>
): Promise<T> {
  const lockDirectory = join(rootDirectory, "locks");
  await mkdir(lockDirectory, { recursive: true });
  const lockPath = join(lockDirectory, "install.lock");
  const handle = await open(lockPath, "a");
  await handle.close();

  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(lockPath, {
      realpath: false,
      retries: 0,
      stale: 30_000,
      update: 10_000
    });
  } catch (error) {
    throw new CoreError("INSTALL_LOCK_BUSY", "Another installation holds the lock", {
      rootDirectory,
      message: error instanceof Error ? error.message : String(error)
    });
  }

  try {
    return await action();
  } finally {
    await release();
  }
}
