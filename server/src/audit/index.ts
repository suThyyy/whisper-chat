import type { AuditRecord } from '../auth/store.js';

export type { AuditRecord };

const SENSITIVE_KEY_RE = /password|token|secret|private|hash|signature|key/i;

/** Drops any key whose name suggests a secret before writing to AuditEvent.metadata. */
export function sanitizeAuditMetadata(
  metadata: Record<string, string | number | boolean> | null | undefined
): Record<string, string | number | boolean> | null {
  if (!metadata) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (!SENSITIVE_KEY_RE.test(k)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}
