import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { join } from "node:path";
import { CoreError } from "../../common/src/errors.js";
import { digestEquals, isDigest, sha256Bytes, sha256Json } from "../../common/src/digest.js";

async function directorySnapshot(root: string): Promise<string> {
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new CoreError("CONTENT_STORE_UNSAFE", "Content root must be a real directory");
  }
  const entries: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const children = await readdir(directory, { withFileTypes: true });
    for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, child.name);
      const name = `${prefix}${child.name}`;
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        throw new CoreError("CONTENT_STORE_UNSAFE", "Content store links are forbidden");
      }
      if (info.isDirectory()) {
        entries.push(`D:${name}/`);
        await walk(path, `${name}/`);
      } else if (info.isFile()) {
        entries.push(`F:${name}:${sha256Bytes(await readFile(path))}`);
      } else {
        throw new CoreError("CONTENT_STORE_UNSAFE", "Content store entries must be regular files");
      }
    }
  };
  await walk(root, "");
  return sha256Json(entries);
}

export interface ContentStoreOptions {
  rootDirectory: string;
}

export interface StoredPackage {
  digest: string;
  packagePath: string;
  contentsPath: string;
  created: boolean;
}

function digestHex(digest: string): string {
  if (!isDigest(digest)) {
    throw new CoreError("INVALID_DIGEST", `Invalid content digest: ${digest}`);
  }
  return digest.slice("sha256:".length);
}

export class ContentStore {
  readonly rootDirectory: string;

  constructor(options: ContentStoreOptions) {
    this.rootDirectory = options.rootDirectory;
  }

  private packageDirectory(digest: string): string {
    return join(this.rootDirectory, "sha256", digestHex(digest));
  }

  async putPackage(
    artifactBytes: Buffer,
    sourceContentsDirectory: string
  ): Promise<StoredPackage> {
    const digest = sha256Bytes(artifactBytes);
    const finalDirectory = this.packageDirectory(digest);
    const packagePath = join(finalDirectory, "package.iapkg");
    const contentsPath = join(finalDirectory, "contents");

    await mkdir(join(this.rootDirectory, "sha256"), { recursive: true });
    if (await this.exists(finalDirectory)) {
      return this.verifyExistingEntry(finalDirectory, digest, sourceContentsDirectory);
    }

    const tempDirectory = join(this.rootDirectory, ".tmp", randomUUID());
    await mkdir(tempDirectory, { recursive: true });
    try {
      await writeFile(join(tempDirectory, "package.iapkg"), artifactBytes, { flag: "wx" });
      await cp(sourceContentsDirectory, join(tempDirectory, "contents"), {
        recursive: true,
        errorOnExist: true,
        force: false
      });
      try {
        await rename(tempDirectory, finalDirectory);
      } catch (error) {
        if (await this.exists(finalDirectory)) {
          await this.verifyExistingEntry(finalDirectory, digest, sourceContentsDirectory);
          await rm(tempDirectory, { recursive: true, force: true });
          return { digest, packagePath, contentsPath, created: false };
        }
        throw error;
      }
      return { digest, packagePath, contentsPath, created: true };
    } catch (error) {
      await rm(tempDirectory, { recursive: true, force: true });
      if (error instanceof CoreError) throw error;
      throw new CoreError("CONTENT_STORE_WRITE_FAILED", "Unable to write content store", {
        digest,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  async verify(digest: string): Promise<void> {
    const directory = this.packageDirectory(digest);
    const packagePath = join(directory, "package.iapkg");
    let bytes: Buffer;
    try {
      const directoryInfo = await lstat(directory);
      const packageInfo = await lstat(packagePath);
      if (
        !directoryInfo.isDirectory() ||
        directoryInfo.isSymbolicLink() ||
        !packageInfo.isFile() ||
        packageInfo.isSymbolicLink()
      ) {
        throw new CoreError("CONTENT_STORE_UNSAFE", "Content store entry has an unsafe layout", {
          digest
        });
      }
      bytes = await readFile(packagePath);
    } catch (error) {
      if (error instanceof CoreError) throw error;
      throw new CoreError("CONTENT_NOT_FOUND", `Content not found: ${digest}`, { digest });
    }
    if (!digestEquals(sha256Bytes(bytes), digest)) {
      throw new CoreError("PACKAGE_DIGEST_MISMATCH", "Content store entry failed verification", {
        digest
      });
    }
  }

  async getPackagePath(digest: string): Promise<string> {
    await this.verify(digest);
    return join(this.packageDirectory(digest), "package.iapkg");
  }

  async getContentsPath(digest: string): Promise<string> {
    await this.verify(digest);
    return join(this.packageDirectory(digest), "contents");
  }

  private async verifyExistingEntry(
    finalDirectory: string,
    digest: string,
    sourceContentsDirectory: string
  ): Promise<StoredPackage> {
    const packagePath = join(finalDirectory, "package.iapkg");
    const contentsPath = join(finalDirectory, "contents");
    const directoryInfo = await lstat(finalDirectory);
    const packageInfo = await lstat(packagePath);
    if (
      !directoryInfo.isDirectory() ||
      directoryInfo.isSymbolicLink() ||
      !packageInfo.isFile() ||
      packageInfo.isSymbolicLink()
    ) {
      throw new CoreError("CONTENT_STORE_UNSAFE", "Content store entry has an unsafe layout", {
        digest
      });
    }
    const current = await readFile(packagePath);
    if (!digestEquals(sha256Bytes(current), digest)) {
      throw new CoreError("PACKAGE_DIGEST_MISMATCH", "Existing content store entry is corrupted", {
        digest
      });
    }
    let expected: string;
    let actual: string;
    try {
      [expected, actual] = await Promise.all([
        directorySnapshot(sourceContentsDirectory),
        directorySnapshot(contentsPath)
      ]);
    } catch (error) {
      if (error instanceof CoreError) throw error;
      throw new CoreError("PACKAGE_CONTENT_MISMATCH", "Stored package contents are incomplete", {
        digest
      });
    }
    if (expected !== actual) {
      throw new CoreError("PACKAGE_CONTENT_MISMATCH", "Stored package contents differ from the verified archive", {
        digest
      });
    }
    return { digest, packagePath, contentsPath, created: false };
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  }
}
