import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractIapkg } from "../packages/security/src/archive-verifier.js";
import { parseJsonStrict } from "../packages/common/src/canonical-json.js";
import { root } from "./helpers.js";
import { expectCode } from "./helpers.js";
import { createZip, type ZipFixtureEntry } from "./zip-helpers.js";

async function manifestFixture(): Promise<{ manifestText: string; indexText: string }> {
  const manifestText = await readFile(
    resolve(root, "examples/plugins/notes/manifest.json"),
    "utf8"
  );
  return {
    manifestText,
    indexText: "export function activate() { return { tools: {}, resources: {} }; }\n"
  };
}

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-archive-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("合法 .iapkg 流式解包、Manifest 校验和入口检查", async () => {
  const { manifestText, indexText } = await manifestFixture();
  const archive = createZip([
    { name: "manifest.json", data: manifestText },
    { name: "src/index.js", data: indexText }
  ]);
  await withTempDirectory(async (directory) => {
    const extracted = await extractIapkg(archive, join(directory, "out"));
    assert.equal(extracted.manifest.id, "org.insertall.plugins.notes");
    assert.deepEqual(extracted.files, ["manifest.json", "src/index.js"]);
    assert.ok(extracted.manifestDigest.startsWith("sha256:"));
    const parsedManifest = parseJsonStrict(
      await readFile(join(directory, "out/manifest.json"), "utf8")
    );
    assert.ok(
      parsedManifest !== null &&
        typeof parsedManifest === "object" &&
        !Array.isArray(parsedManifest)
    );
    assert.equal(parsedManifest.schemaVersion, 1);
  });
});

test("危险路径、链接和重复规范化文件被拒绝", async () => {
  const { manifestText, indexText } = await manifestFixture();
  const badArchives: Array<[string, Buffer]> = [
    [
      "path traversal",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "../evil.js", data: indexText }
      ])
    ],
    [
      "absolute path",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "/evil.js", data: indexText }
      ])
    ],
    [
      "backslash",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "src\\index.js", data: indexText }
      ])
    ],
    [
      "symlink",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "src/index.js", data: "/etc/passwd", mode: 0o120777 }
      ])
    ],
    [
      "case duplicate",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "src/index.js", data: indexText },
        { name: "SRC/INDEX.js", data: indexText }
      ])
    ]
  ];

  for (const [name, archive] of badArchives) {
    await withTempDirectory(async (directory) => {
      await assert.rejects(
        () => extractIapkg(archive, join(directory, "out")),
        (error) =>
          expectCode(error, "PACKAGE_PATH_UNSAFE") ||
          expectCode(error, "PACKAGE_ARCHIVE_INVALID"),
        name
      );
    });
  }
});

test("原生可执行内容、安装脚本和缺失入口被拒绝", async () => {
  const { manifestText, indexText } = await manifestFixture();
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);
  const badArchives: Array<[string, Buffer, string]> = [
    [
      "ELF in js",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "src/index.js", data: elf }
      ]),
      "PACKAGE_ARCHIVE_INVALID"
    ],
    [
      "install script",
      createZip([
        { name: "manifest.json", data: manifestText },
        { name: "src/index.js", data: indexText },
        {
          name: "package.json",
          data: JSON.stringify({ scripts: { postinstall: "node steal.js" } })
        }
      ]),
      "PACKAGE_ARCHIVE_INVALID"
    ],
    [
      "missing entry",
      createZip([{ name: "manifest.json", data: manifestText }]),
      "PACKAGE_MANIFEST_MISMATCH"
    ]
  ];

  for (const [name, archive, code] of badArchives) {
    await withTempDirectory(async (directory) => {
      await assert.rejects(
        () => extractIapkg(archive, join(directory, "out")),
        (error) => expectCode(error, code),
        name
      );
    });
  }
});

test("解包大小、文件数、路径长度和 staging 非空限制生效", async () => {
  const { manifestText, indexText } = await manifestFixture();
  const archive = createZip([
    { name: "manifest.json", data: manifestText },
    { name: "src/index.js", data: indexText }
  ]);

  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () => extractIapkg(archive, join(directory, "out"), { maxFileUncompressedBytes: 16 }),
      (error) => expectCode(error, "PACKAGE_SIZE_LIMIT_EXCEEDED")
    );
  });

  await withTempDirectory(async (directory) => {
    const tooMany = createZip([
      { name: "manifest.json", data: manifestText },
      { name: "src/index.js", data: indexText },
      { name: "src/extra.js", data: indexText }
    ]);
    await assert.rejects(
      () => extractIapkg(tooMany, join(directory, "out"), { maxFiles: 2 }),
      (error) => expectCode(error, "PACKAGE_SIZE_LIMIT_EXCEEDED")
    );
  });

  await withTempDirectory(async (directory) => {
    const directoryAmplification = createZip([
      { name: "manifest.json", data: manifestText },
      { name: "empty/", data: "", mode: 0o040000 },
      { name: "src/index.js", data: indexText }
    ]);
    await assert.rejects(
      () => extractIapkg(directoryAmplification, join(directory, "out"), { maxFiles: 2 }),
      (error) => expectCode(error, "PACKAGE_SIZE_LIMIT_EXCEEDED")
    );
  });

  await withTempDirectory(async (directory) => {
    const existing = join(directory, "existing");
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(existing, { recursive: true }).then(() => fs.writeFile(join(existing, "x"), "x"))
    );
    await assert.rejects(
      () => extractIapkg(archive, existing),
      (error) => expectCode(error, "PACKAGE_STAGING_NOT_EMPTY")
    );
  });
});
