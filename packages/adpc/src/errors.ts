export const EXIT_CODES = {
  SUCCESS: 0,
  GENERAL: 1,
  USAGE: 2,
  UNSUPPORTED: 3,
  AUTH: 4,
  PREFLIGHT: 5,
  INTEGRITY: 6,
  LIFECYCLE: 7,
  EVIDENCE: 8,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export class AdpcError extends Error {
  readonly code: ExitCode;
  readonly reason: string;

  constructor(code: ExitCode, reason: string, message: string) {
    super(message);
    this.name = 'AdpcError';
    this.code = code;
    this.reason = reason;
  }
}

export function isContractedExitCode(value: number): value is ExitCode {
  return Object.values(EXIT_CODES).includes(value as ExitCode);
}
