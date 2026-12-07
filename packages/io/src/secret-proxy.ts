import { createHmac } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";

export interface SecretRecord {
  secretRef: string;
  value: string;
  allowedOrigins: string[];
}

export interface SecretMetadata {
  exists: boolean;
  allowedOrigins?: string[];
}

export class SecretProxy {
  private readonly secrets = new Map<string, SecretRecord>();

  addSecret(record: SecretRecord): void {
    if (!record.secretRef || !record.value) {
      throw new CoreError("SECRET_NOT_FOUND", "Secret ref and value are required");
    }
    this.secrets.set(record.secretRef, {
      secretRef: record.secretRef,
      value: record.value,
      allowedOrigins: [...record.allowedOrigins]
    });
  }

  metadata(secretRef: string): SecretMetadata {
    const record = this.secrets.get(secretRef);
    return record
      ? { exists: true, allowedOrigins: [...record.allowedOrigins] }
      : { exists: false };
  }

  hmacSha256(request: { secretRef: string; dataBase64: string }): { signatureBase64Url: string } {
    const record = this.requireSecret(request.secretRef);
    const data = Buffer.from(request.dataBase64, "base64");
    return {
      signatureBase64Url: createHmac("sha256", record.value).update(data).digest("base64url")
    };
  }

  resolveForOrigin(secretRef: string, origin: string): string {
    const record = this.requireSecret(secretRef);
    if (!record.allowedOrigins.includes(origin)) {
      throw new CoreError("SECRET_USE_DENIED", "Secret is not allowed for this origin", {
        secretRef,
        origin
      });
    }
    return record.value;
  }

  private requireSecret(secretRef: string): SecretRecord {
    const record = this.secrets.get(secretRef);
    if (!record) {
      throw new CoreError("SECRET_NOT_FOUND", `Secret not found: ${secretRef}`, { secretRef });
    }
    return record;
  }
}
