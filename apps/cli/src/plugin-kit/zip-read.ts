/**
 * 文件名: zip-read.ts
 * 描述: 从 ZIP 字节中读取单个条目，用于签名前读取包内 manifest.json。
 */

import { fromBuffer } from "yauzl";
import { CoreError } from "../../../../packages/common/src/errors.js";

export function readZipEntry(bytes: Buffer, name: string): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true }, (openError, zip) => {
      if (openError || !zip) {
        reject(new CoreError("PACKAGE_ARCHIVE_INVALID", "Cannot open archive", {
          message: openError?.message ?? "unknown"
        }));
        return;
      }
      let settled = false;
      const finish = (value: Buffer | undefined): void => {
        if (settled) return;
        settled = true;
        zip.close();
        resolve(value);
      };
      zip.on("entry", (entry) => {
        if (entry.fileName !== name) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            reject(streamError ?? new Error("missing stream"));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => finish(Buffer.concat(chunks)));
          stream.on("error", reject);
        });
      });
      zip.on("end", () => finish(undefined));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}

export async function readZipJson<T>(bytes: Buffer, name: string): Promise<T> {
  const content = await readZipEntry(bytes, name);
  if (!content) {
    throw new CoreError("PACKAGE_ARCHIVE_INVALID", `Archive is missing ${name}`, { name });
  }
  try {
    return JSON.parse(content.toString("utf8")) as T;
  } catch (error) {
    throw new CoreError("PACKAGE_MANIFEST_MISMATCH", `${name} is not valid JSON`, {
      name,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}
