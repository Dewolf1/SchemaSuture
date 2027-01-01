export class SchemaSutureError extends Error {
  public readonly exitCode = 2;
  public readonly code: string;
  public readonly hint?: string | undefined;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "SchemaSutureError";
    this.code = code;
    this.hint = hint;
  }
}

export function isSchemaSutureError(error: unknown): error is SchemaSutureError {
  return error instanceof SchemaSutureError;
}

export function formatError(error: unknown): string {
  if (isSchemaSutureError(error)) {
    const base = `[${error.code}] ${error.message}`;
    return error.hint ? `${base}\nHint: ${error.hint}` : base;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
