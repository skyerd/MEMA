import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { CoreError, type CoreDiagnostic } from "../../common/src/errors.js";
import type { InstallState, TransactionJournal } from "../../spec/src/types.js";
import { writeJsonAtomic } from "./atomic-file.js";
import { validateTransactionJournal } from "./validation.js";

const ALLOWED_TRANSITIONS: Record<InstallState, InstallState[]> = {
  resolved: ["staged", "aborted", "failed"],
  staged: ["verified", "aborted", "failed"],
  verified: ["committed", "aborted", "failed", "rolling-back"],
  committed: ["activation-authorized", "rolling-back", "quarantined", "failed"],
  "activation-authorized": ["activating", "rolling-back", "quarantined", "failed"],
  activating: ["active", "rolling-back", "quarantined", "failed"],
  active: [],
  "rolling-back": ["rolled-back", "quarantined", "failed"],
  "rolled-back": [],
  quarantined: [],
  aborted: [],
  failed: []
};

const TERMINAL_STATES = new Set<InstallState>([
  "active",
  "rolled-back",
  "quarantined",
  "aborted",
  "failed"
]);

export interface CreateJournalInput {
  txId: string;
  idempotencyKey: string;
  requestDigest: string;
  operation: TransactionJournal["operation"];
  baseGeneration: string | null;
  targetGeneration: string;
  expectedBaseSnapshotHash: string | null;
  lockfileDigest: string;
  artifactDigests: string[];
  revocationEpoch: number;
  now?: Date;
}

export interface JournalPatch {
  activationAttemptId?: string;
  error?: CoreDiagnostic;
  artifactDigests?: string[];
  revocationEpoch?: number;
}

export function isTerminalState(state: InstallState): boolean {
  return TERMINAL_STATES.has(state);
}

export class TransactionJournalStore {
  readonly rootDirectory: string;

  constructor(rootDirectory: string) {
    this.rootDirectory = rootDirectory;
  }

  private transactionDirectory(txId: string): string {
    return join(this.rootDirectory, "transactions", txId);
  }

  private journalPath(txId: string): string {
    return join(this.transactionDirectory(txId), "journal.json");
  }

  async create(input: CreateJournalInput): Promise<TransactionJournal> {
    const transactionsDirectory = join(this.rootDirectory, "transactions");
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(transactionsDirectory, { recursive: true })
    );

    const existing = await this.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (existing.requestDigest !== input.requestDigest) {
        throw new CoreError(
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key was used for a different request",
          { idempotencyKey: input.idempotencyKey, txId: existing.txId }
        );
      }
      return existing;
    }

    const now = (input.now ?? new Date()).toISOString();
    const journal: TransactionJournal = {
      schemaVersion: 1,
      txId: input.txId,
      idempotencyKey: input.idempotencyKey,
      requestDigest: input.requestDigest,
      operation: input.operation,
      baseGeneration: input.baseGeneration,
      targetGeneration: input.targetGeneration,
      expectedBaseSnapshotHash: input.expectedBaseSnapshotHash,
      state: "resolved",
      lockfileDigest: input.lockfileDigest,
      artifactDigests: [...input.artifactDigests],
      revocationEpoch: input.revocationEpoch,
      createdAt: now,
      updatedAt: now
    };
    validateTransactionJournal(journal);
    await writeJsonAtomic(this.journalPath(journal.txId), journal);
    return journal;
  }

  async read(txId: string): Promise<TransactionJournal> {
    const fs = await import("node:fs/promises");
    try {
      const content = await fs.readFile(this.journalPath(txId), "utf8");
      return validateTransactionJournal(JSON.parse(content) as unknown);
    } catch (error) {
      if (error instanceof CoreError) throw error;
      throw new CoreError("INSTALL_TXN_NOT_FOUND", `Transaction not found: ${txId}`, {
        txId
      });
    }
  }

  async write(
    txId: string,
    state: InstallState,
    patch: JournalPatch = {}
  ): Promise<TransactionJournal> {
    const current = await this.read(txId);
    if (!ALLOWED_TRANSITIONS[current.state].includes(state)) {
      throw new CoreError(
        "INSTALL_TXN_STATE_INVALID",
        `Invalid install transition: ${current.state} -> ${state}`,
        { txId, from: current.state, to: state }
      );
    }
    const updated: TransactionJournal = {
      ...current,
      state,
      updatedAt: new Date().toISOString(),
      ...(patch.activationAttemptId ? { activationAttemptId: patch.activationAttemptId } : {}),
      ...(patch.error ? { error: patch.error as unknown as Record<string, unknown> } : {}),
      ...(patch.artifactDigests ? { artifactDigests: [...patch.artifactDigests] } : {}),
      ...(patch.revocationEpoch !== undefined
        ? { revocationEpoch: patch.revocationEpoch }
        : {})
    };
    validateTransactionJournal(updated);
    await writeJsonAtomic(this.journalPath(txId), updated);
    return updated;
  }

  async list(): Promise<TransactionJournal[]> {
    const fs = await import("node:fs/promises");
    const transactionsDirectory = join(this.rootDirectory, "transactions");
    let entries;
    try {
      entries = await fs.readdir(transactionsDirectory, { withFileTypes: true });
    } catch {
      return [];
    }
    const journals: TransactionJournal[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        journals.push(await this.read(entry.name));
      } catch {
        continue;
      }
    }
    return journals.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async latestNonTerminal(): Promise<TransactionJournal | null> {
    const active = (await this.list()).filter((journal) => !isTerminalState(journal.state));
    if (active.length <= 1) return active[0] ?? null;
    throw new CoreError(
      "MULTIPLE_ACTIVE_TRANSACTIONS",
      "Multiple non-terminal installation transactions exist",
      { txIds: active.map((journal) => journal.txId) }
    );
  }

  async findByIdempotencyKey(key: string): Promise<TransactionJournal | null> {
    const matches = (await this.list()).filter(
      (journal) => journal.idempotencyKey === key
    );
    return matches.at(-1) ?? null;
  }

  async listTransactionFiles(): Promise<string[]> {
    const fs = await import("node:fs/promises");
    try {
      return await fs.readdir(join(this.rootDirectory, "transactions"));
    } catch {
      return [];
    }
  }

  async remove(txId: string): Promise<void> {
    const fs = await import("node:fs/promises");
    await fs.rm(this.transactionDirectory(txId), { recursive: true, force: true });
  }

  async readAllJournalFiles(): Promise<string[]> {
    return readdir(join(this.rootDirectory, "transactions")).catch(() => []);
  }
}
