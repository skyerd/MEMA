import { CoreError } from "../../common/src/errors.js";

export type IsolationMode = "development-process" | "hardened-os";

export interface WorkerSpawnPolicy {
  mode: IsolationMode;
  processArgs: string[];
  environment: Record<string, string>;
  workingDirectory: string;
}

export interface OsIsolationAdapter {
  readonly mode: IsolationMode;
  assertAvailable(): Promise<void>;
  prepareEnvironment(base: {
    scratchDirectory: string;
    maxHeapMb: number;
  }): Record<string, string>;
}

export class DevelopmentProcessIsolation implements OsIsolationAdapter {
  readonly mode = "development-process" as const;

  async assertAvailable(): Promise<void> {
    return;
  }

  prepareEnvironment(base: { scratchDirectory: string; maxHeapMb: number }): Record<string, string> {
    return {
      PATH: "/usr/bin:/bin",
      HOME: base.scratchDirectory,
      TMPDIR: base.scratchDirectory,
      LANG: "C.UTF-8",
      NODE_ENV: "production"
    };
  }
}

export class HardenedOsIsolation implements OsIsolationAdapter {
  readonly mode = "hardened-os" as const;

  async assertAvailable(): Promise<void> {
    throw new CoreError(
      "SANDBOX_PROFILE_UNAVAILABLE",
      "Hardened OS isolation is not available in this build",
      {
        platform: process.platform,
        required: "hardened-os"
      }
    );
  }

  prepareEnvironment(): Record<string, string> {
    throw new CoreError(
      "SANDBOX_PROFILE_UNAVAILABLE",
      "Hardened OS isolation is not available in this build"
    );
  }
}

export function isolationAdapterFor(mode: IsolationMode): OsIsolationAdapter {
  return mode === "hardened-os"
    ? new HardenedOsIsolation()
    : new DevelopmentProcessIsolation();
}
