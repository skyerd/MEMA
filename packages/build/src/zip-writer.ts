/**
 * 文件名: zip-writer.ts
 * 描述: 最小确定性 ZIP 写入器（store 模式，无压缩）。仅用于生成 .iapkg。
 *
 * 设计约束：
 * - 条目顺序、时间戳固定，相同输入必得相同字节（摘要可复现）；
 * - 仅支持普通文件，不支持目录条目、符号链接、加密；
 * - 文件名必须是 ASCII 可见字符或 UTF-8，禁止绝对路径与 `..`。
 */

import { CoreError } from "../../common/src/errors.js";

export interface ZipEntryInput {
  /** 归档内路径，使用 `/` 分隔，例如 `manifest.json`。 */
  readonly name: string;
  readonly data: Buffer;
}

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
/** 通用标志位 11：文件名按 UTF-8 编码。 */
const FLAG_UTF8 = 0x0800;
/** 固定为 1980-01-01 00:00:00，保证打包结果可复现。 */
const FIXED_TIME = 0x0000;
const FIXED_DATE = 0x0021;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function assertEntryName(name: string): void {
  if (
    name.length === 0 ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new CoreError("ZIP_ENTRY_INVALID", `Invalid archive entry name: ${name}`, { name });
  }
  for (const segment of name.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new CoreError("ZIP_ENTRY_INVALID", `Unsafe archive entry name: ${name}`, { name });
    }
  }
}

/**
 * 生成 ZIP 字节。`entries` 会被按名称排序，重复名称直接拒绝。
 */
export function createZip(entries: readonly ZipEntryInput[]): Buffer {
  const seen = new Set<string>();
  const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name));
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    assertEntryName(entry.name);
    if (seen.has(entry.name)) {
      throw new CoreError("ZIP_ENTRY_DUPLICATE", `Duplicate archive entry: ${entry.name}`, {
        name: entry.name
      });
    }
    seen.add(entry.name);

    const nameBytes = Buffer.from(entry.name, "utf8");
    const size = entry.data.length;
    if (size > 0xffffffff) {
      throw new CoreError("ZIP_ENTRY_TOO_LARGE", "Entry exceeds 4 GiB", { name: entry.name });
    }
    const checksum = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(FIXED_TIME, 10);
    local.writeUInt16LE(FIXED_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);

    parts.push(local, nameBytes, entry.data);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(CENTRAL_HEADER, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(FLAG_UTF8, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(FIXED_TIME, 12);
    header.writeUInt16LE(FIXED_DATE, 14);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(size, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBytes);

    offset += local.length + nameBytes.length + entry.data.length;
  }

  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_CENTRAL, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...parts, centralBytes, end]);
}
