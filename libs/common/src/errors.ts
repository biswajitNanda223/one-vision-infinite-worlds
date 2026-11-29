/** Stable, machine-readable error codes shared by every service. */
export type ErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID"
  | "EXPIRED"
  | "FORBIDDEN"
  | "PAYMENT_FAILED"
  | "UNAVAILABLE";

const HTTP_STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID: 400,
  EXPIRED: 410,
  FORBIDDEN: 403,
  PAYMENT_FAILED: 402,
  UNAVAILABLE: 503,
};

/** Expected, domain-level failure. Anything else is a bug and surfaces as HTTP 500. */
export class AppError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "AppError";
    this.code = code;
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }
}
