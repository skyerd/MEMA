import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";

export interface RuntimeIdentity {
  installationId: string;
  pluginInstanceId: string;
  coreBootId: string;
  workerId: string;
  generation: string;
  sessionId: string;
}

export interface SessionIdentity {
  installationId: string;
  pluginInstanceId: string;
  generation: string;
  workerId: string;
  subjectId: string;
}

export interface IdentityFactoryOptions {
  idFactory?: () => string;
}

export class IdentityFactory {
  private readonly idFactory: () => string;

  constructor(options: IdentityFactoryOptions = {}) {
    this.idFactory = options.idFactory ?? randomUUID;
  }

  newInstallationId(): string {
    return `installation-${this.idFactory()}`;
  }

  newPluginInstanceId(): string {
    return `plugin-instance-${this.idFactory()}`;
  }

  newCoreBootId(): string {
    return `core-boot-${this.idFactory()}`;
  }

  newWorkerId(): string {
    return `worker-${this.idFactory()}`;
  }

  newSessionId(): string {
    return `session-${this.idFactory()}`;
  }

  assertRuntimeIdentity(identity: RuntimeIdentity): void {
    for (const [field, value] of Object.entries(identity)) {
      if (typeof value !== "string" || value.length === 0) {
        throw new CoreError("INVALID_IDENTITY", `Missing runtime identity field: ${field}`, {
          field
        });
      }
    }
  }
}
