import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import type { Manifest } from "../packages/spec/src/types.js";

export const root = resolve(import.meta.dirname, "..");

export async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(root, path), "utf8")) as T;
}

export function exampleManifest(path: string): Promise<Manifest> {
  return readJsonFile<Manifest>(path);
}

export function expectCode(error: unknown, code: string): boolean {
  return error instanceof CoreError && error.code === code;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function createSpecManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    schemaVersion: 1,
    id: "org.test.spec.base",
    version: "1.0.0",
    kind: "spec",
    publisher: "org.test",
    coreApi: "1.0",
    defines: {
      permissions: [],
      events: [],
      extensionPoints: []
    },
    ...overrides
  };
}

export function createPluginManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    schemaVersion: 1,
    id: "org.test.plugins.sample",
    version: "0.1.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: {
      id: "org.insertall.runtime.local",
      version: "^1.0.0"
    },
    entry: {
      module: "src/index.js"
    },
    permissions: [],
    provides: {
      tools: [],
      resources: [],
      events: []
    },
    ...overrides
  };
}
