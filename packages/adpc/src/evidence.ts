import { AdpcError, EXIT_CODES } from './errors.js';

export interface EvidenceRecord {
  files: string[];
  reason: string;
  command: string;
  exitCode: number;
  proof: string;
  risk: string;
  cleanup: string;
  next: string;
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AdpcError(EXIT_CODES.EVIDENCE, 'MISSING_EVIDENCE_FIELD', `evidence.${field} must be a non-empty string`);
  }
  return value.trim();
}

export function validateEvidenceRecord(input: unknown): EvidenceRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AdpcError(EXIT_CODES.EVIDENCE, 'INVALID_EVIDENCE', 'evidence record must be an object');
  }
  const raw = input as Record<string, unknown>;
  let files: string[];
  if (Array.isArray(raw.files)) {
    files = raw.files.map((item) => requireText(item, 'files[]'));
  } else if (typeof raw.files === 'string') {
    files = raw.files.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    throw new AdpcError(EXIT_CODES.EVIDENCE, 'MISSING_EVIDENCE_FIELD', 'evidence.files must be a non-empty array or comma-separated string');
  }
  if (files.length === 0) {
    throw new AdpcError(EXIT_CODES.EVIDENCE, 'MISSING_EVIDENCE_FIELD', 'evidence.files must not be empty');
  }
  const reason = requireText(raw.reason, 'reason');
  const command = requireText(raw.command, 'command');
  if (typeof raw.exitCode !== 'number' || !Number.isInteger(raw.exitCode) || raw.exitCode < 0) {
    throw new AdpcError(EXIT_CODES.EVIDENCE, 'MISSING_EVIDENCE_FIELD', 'evidence.exitCode must be a non-negative integer');
  }
  const proof = requireText(raw.proof, 'proof');
  const risk = requireText(raw.risk, 'risk');
  const cleanup = requireText(raw.cleanup, 'cleanup');
  const next = requireText(raw.next, 'next');
  return { files, reason, command, exitCode: raw.exitCode, proof, risk, cleanup, next };
}

export function formatEvidenceBlock(input: EvidenceRecord): string {
  const record = validateEvidenceRecord(input);
  return [
    `- Changed: ${record.files.join(', ')}`,
    `- Goal/acceptance: ${record.reason}`,
    `- Command: \`${record.command}\``,
    `- Exit: ${record.exitCode}`,
    `- Proof: ${record.proof}`,
    `- Risk: ${record.risk}`,
    `- Cleanup: ${record.cleanup}`,
    `- Next: ${record.next}`,
  ].join('\n');
}
