import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Json } from "../../common/src/digest.js";
import { CoreError } from "../../common/src/errors.js";
import type {
  ActivationRecord,
  LockfileV2
} from "../../spec/src/types.js";
import { validateLockfileV2 } from "../../security/src/schemas.js";
import { fsyncDirectory, writeJsonAtomic } from "./atomic-file.js";
import { validateActivationRecord } from "./validation.js";

export interface GenerationPackageRef {
  id: string;
  version: string;
  artifactDigest: string;
}

export interface GenerationRecord {
  schemaVersion: 1;
  generationId: string;
  createdAt: string;
  lockfileDigest: string;
  snapshotHash: string;
  packages: GenerationPackageRef[];
}

export interface CurrentPointer {
  schemaVersion: 1;
  generationId: string;
  snapshotHash: string;
  lockfileDigest: string;
  committedAt: string;
}

const GENERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class GenerationStore {
  readonly rootDirectory: string;

  constructor(rootDirectory: string) {
    this.rootDirectory = rootDirectory;
  }

  private generationsDirectory(): string {
    return join(this.rootDirectory, "generations");
  }

  private generationDirectory(generationId: string): string {
    if (!GENERATION_ID_PATTERN.test(generationId)) {
      throw new CoreError("INVALID_GENERATION_ID", `Invalid generation id: ${generationId}`, {
        generationId
      });
    }
    return join(this.generationsDirectory(), generationId);
  }

  async writeGeneration(input: {
    generationId: string;
    lockfile: LockfileV2;
    packages: GenerationPackageRef[];
  }): Promise<GenerationRecord> {
    const lockfile = validateLockfileV2(input.lockfile);
    const generationDirectory = this.generationDirectory(input.generationId);
    const lockfileDigest = sha256Json(lockfile);
    const record: GenerationRecord = {
      schemaVersion: 1,
      generationId: input.generationId,
      createdAt: new Date().toISOString(),
      lockfileDigest,
      snapshotHash: lockfile.snapshotHash,
      packages: input.packages.map((item) => ({ ...item })).sort((left, right) =>
        left.id.localeCompare(right.id)
      )
    };

    try {
      const existing = await this.readGeneration(input.generationId);
      if (existing.lockfileDigest === lockfileDigest) return existing;
      throw new CoreError(
        "GENERATION_CONFLICT",
        `Generation ${input.generationId} already exists with different content`
      );
    } catch (error) {
      if (error instanceof CoreError && error.code !== "GENERATION_NOT_FOUND") throw error;
    }

    const temporaryDirectory = join(this.generationsDirectory(), `.tmp-${randomUUID()}`);
    await mkdir(temporaryDirectory, { recursive: true });
    try {
      await writeJsonAtomic(join(temporaryDirectory, "generation.json"), record);
      await writeJsonAtomic(join(temporaryDirectory, "profile.lock.json"), lockfile);
      await rename(temporaryDirectory, generationDirectory);
      await fsyncDirectory(this.generationsDirectory());
    } catch (error) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      if (error instanceof CoreError) throw error;
      throw new CoreError("GENERATION_WRITE_FAILED", "Unable to write generation", {
        generationId: input.generationId,
        message: error instanceof Error ? error.message : String(error)
      });
    }
    return record;
  }

  async readGeneration(generationId: string): Promise<GenerationRecord> {
    try {
      const content = await readFile(
        join(this.generationDirectory(generationId), "generation.json"),
        "utf8"
      );
      return JSON.parse(content) as GenerationRecord;
    } catch {
      throw new CoreError("GENERATION_NOT_FOUND", `Generation not found: ${generationId}`, {
        generationId
      });
    }
  }

  async readLockfile(generationId: string): Promise<LockfileV2> {
    try {
      const content = await readFile(
        join(this.generationDirectory(generationId), "profile.lock.json"),
        "utf8"
      );
      return validateLockfileV2(JSON.parse(content) as unknown);
    } catch {
      throw new CoreError("GENERATION_CORRUPT", `Generation lockfile missing: ${generationId}`, {
        generationId
      });
    }
  }

  async getCurrent(): Promise<CurrentPointer | null> {
    try {
      const content = await readFile(join(this.rootDirectory, "CURRENT"), "utf8");
      const pointer = JSON.parse(content) as CurrentPointer;
      if (pointer.schemaVersion !== 1 || !pointer.generationId) {
        throw new Error("invalid CURRENT");
      }
      return pointer;
    } catch (error) {
      if (error instanceof CoreError) throw error;
      return null;
    }
  }

  async setCurrent(generationId: string): Promise<CurrentPointer> {
    const generation = await this.readGeneration(generationId);
    const pointer: CurrentPointer = {
      schemaVersion: 1,
      generationId,
      snapshotHash: generation.snapshotHash,
      lockfileDigest: generation.lockfileDigest,
      committedAt: new Date().toISOString()
    };
    await writeJsonAtomic(join(this.rootDirectory, "CURRENT"), pointer);
    return pointer;
  }

  async writeActivation(record: ActivationRecord): Promise<void> {
    const validated = validateActivationRecord(record);
    await writeJsonAtomic(
      join(this.rootDirectory, "activation", `${validated.generationId}.json`),
      validated
    );
  }

  async readActivation(generationId: string): Promise<ActivationRecord> {
    try {
      const content = await readFile(
        join(this.rootDirectory, "activation", `${generationId}.json`),
        "utf8"
      );
      return validateActivationRecord(JSON.parse(content) as unknown);
    } catch {
      throw new CoreError(
        "ACTIVATION_RECORD_MISSING",
        `Activation record missing for ${generationId}`,
        { generationId }
      );
    }
  }

  async listGenerations(): Promise<string[]> {
    const entries = await readdir(this.generationsDirectory(), { withFileTypes: true }).catch(
      () => []
    );
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".tmp-"))
      .map((entry) => entry.name)
      .sort();
  }
}
