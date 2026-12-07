/**
 * 文件名: errors.ts
 * 描述: 结构化 CoreError 与诊断动作。
 */

export interface SuggestedAction {
  action: string;
  [key: string]: unknown;
}

export interface CoreDiagnostic {
  code: string;
  message: string;
  severity: "error";
  details: Record<string, unknown>;
  actions: SuggestedAction[];
}

export class CoreError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly actions: SuggestedAction[];

  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    actions: SuggestedAction[] = []
  ) {
    super(message);
    this.name = "CoreError";
    this.code = code;
    this.details = details;
    this.actions = actions;
  }

  toDiagnostic(): CoreDiagnostic {
    return {
      code: this.code,
      message: this.message,
      severity: "error",
      details: this.details,
      actions: this.actions
    };
  }
}

export function toCoreError(error: unknown, fallbackCode = "INTERNAL_ERROR"): CoreError {
  if (error instanceof CoreError) {
    return error;
  }
  if (error instanceof Error) {
    return new CoreError(fallbackCode, error.message, {
      cause: error.name
    });
  }
  return new CoreError(fallbackCode, "Unknown error", {
    cause: String(error)
  });
}