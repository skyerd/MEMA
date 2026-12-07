import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Bytes } from "../packages/common/src/digest.js";
import { ContentStore } from "../packages/install/src/content-store.js";
import { expectCode } from "./helpers.js";

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-content-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("内容寻址存储按摘要写入并支持幂等读取", async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, "source");
    await import("node:fs/promises").then(async (fs) => {
      await fs.mkdir(join(source, "src"), { recursive: true });
      await fs.writeFile(join(source, "manifest.json"), "{}");
      await fs.writeFile(join(source, "src/index.js"), "export const x = 1;\n");
    });
    const bytes = Buffer.from("package-bytes");
    const store = new ContentStore({ rootDirectory: join(directory, "store") });
    const first = await store.putPackage(bytes, source);
    assert.equal(first.digest, sha256Bytes(bytes));
    assert.equal(first.created, true);
    assert.equal(await readFile(first.packagePath, "utf8"), "package-bytes");
    assert.equal(await readFile(join(first.contentsPath, "manifest.json"), "utf8"), "{}");

    const second = await store.putPackage(bytes, source);
    assert.equal(second.created, false);
    await store.verify(first.digest);

    await writeFile(join(first.contentsPath, "manifest.json"), "tampered");
    await assert.rejects(
      () => store.putPackage(bytes, source),
      (error) => expectCode(error, "PACKAGE_CONTENT_MISMATCH")
    );
  });
});

test("内容存储检测被篡改和非法摘要", async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, "source");
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(source, { recursive: true }).then(() => fs.writeFile(join(source, "a"), "a"))
    );
    const store = new ContentStore({ rootDirectory: join(directory, "store") });
    const stored = await store.putPackage(Buffer.from("untampered"), source);
    await writeFile(stored.packagePath, "tampered");

    await assert.rejects(
      () => store.verify(stored.digest),
      (error) => expectCode(error, "PACKAGE_DIGEST_MISMATCH")
    );
    await assert.rejects(
      () => store.getPackagePath("not-a-digest"),
      (error) => expectCode(error, "INVALID_DIGEST")
    );
  });
});
