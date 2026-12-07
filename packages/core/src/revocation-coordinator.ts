import { existsSync, readFileSync } from "node:fs";
import { CoreError } from "../../common/src/errors.js";
import { writeFileAtomic } from "../../common/src/atomic-file.js";

export type RevocationScope =
  | "installation"
  | "plugin-instance"
  | "generation"
  | "session"
  | "package"
  | "key";

export interface RevocationRequest {
  scope: RevocationScope;
  id: string;
  reason: string;
}

export interface RevocationTarget {
  matches(request: RevocationRequest): boolean;
  stopNewWork(epoch: number): Promise<void> | void;
  drain(): Promise<void> | void;
  terminate(): Promise<void> | void;
}

export interface RevocationReport {
  request: RevocationRequest;
  epoch: number;
  matchedTargets: number;
  status: "revoked" | "not-found";
  completedAt: string;
}

interface PersistedState {
  schemaVersion: 1;
  epoch: number;
  pending: RevocationRequest[];
  completed: Array<{
    request: RevocationRequest;
    epoch: number;
    completedAt: string;
  }>;
}

export interface RevocationCoordinatorOptions {
  stateFile?: string;
  clock?: () => number;
}

export class RevocationCoordinator {
  private readonly stateFile?: string;
  private readonly clock: () => number;
  private readonly targets = new Set<RevocationTarget>();
  private state: PersistedState;
  private running = false;

  constructor(options: RevocationCoordinatorOptions = {}) {
    this.stateFile = options.stateFile;
    this.clock = options.clock ?? (() => Date.now());
    this.state = this.loadState();
  }

  registerTarget(target: RevocationTarget): () => void {
    this.targets.add(target);
    return () => this.targets.delete(target);
  }

  getEpoch(): number {
    return this.state.epoch;
  }

  getPendingRequests(): RevocationRequest[] {
    return structuredClone(this.state.pending);
  }

  assertEpoch(epoch: number): void {
    if (epoch !== this.state.epoch) {
      throw new CoreError("REVOCATION_EPOCH_STALE", "Revocation epoch has changed", {
        expected: this.state.epoch,
        actual: epoch
      });
    }
  }

  async revoke(request: RevocationRequest): Promise<RevocationReport> {
    if (this.running) {
      throw new CoreError("REVOCATION_IN_PROGRESS", "Another revocation is in progress");
    }
    if (!request.id || !request.reason) {
      throw new CoreError("INVALID_REVOCATION", "Revocation id and reason are required");
    }
    this.running = true;
    this.state.epoch += 1;
    const epoch = this.state.epoch;
    this.state.pending.push(structuredClone(request));
    await this.persist();

    const matching = [...this.targets].filter((target) => target.matches(request));
    try {
      for (const target of matching) {
        await target.stopNewWork(epoch);
      }
      await Promise.all(matching.map((target) => target.drain()));
      await Promise.all(matching.map((target) => target.terminate()));
    } catch (error) {
      await this.persist();
      this.running = false;
      throw new CoreError(
        "REVOCATION_INCOMPLETE",
        "Revocation was persisted but target termination did not complete",
        {
          epoch,
          request,
          message: error instanceof Error ? error.message : String(error)
        }
      );
    }

    const completedAt = new Date(this.clock()).toISOString();
    this.state.pending = this.state.pending.filter(
      (item) => !(item.scope === request.scope && item.id === request.id)
    );
    this.state.completed.push({
      request: structuredClone(request),
      epoch,
      completedAt
    });
    await this.persist();
    this.running = false;

    return {
      request: structuredClone(request),
      epoch,
      matchedTargets: matching.length,
      status: matching.length === 0 ? "not-found" : "revoked",
      completedAt
    };
  }

  private loadState(): PersistedState {
    if (!this.stateFile || !existsSync(this.stateFile)) {
      return { schemaVersion: 1, epoch: 0, pending: [], completed: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as PersistedState;
      if (parsed.schemaVersion !== 1 || !Number.isSafeInteger(parsed.epoch) || parsed.epoch < 0) {
        throw new Error("invalid state");
      }
      return parsed;
    } catch {
      throw new CoreError(
        "REVOCATION_STATE_CORRUPT",
        "Persisted revocation state is corrupt",
        { stateFile: this.stateFile }
      );
    }
  }

  private async persist(): Promise<void> {
    if (!this.stateFile) return;
    await writeFileAtomic(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`);
  }
}
