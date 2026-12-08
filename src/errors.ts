export class SpotError extends Error {
  readonly code: string;
  readonly detail: Record<string, unknown> | undefined;
  constructor(code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "SpotError";
    this.code = code;
    this.detail = detail;
  }
}
