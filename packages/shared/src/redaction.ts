/**
 * Redaction rules shared by the SDK (before export) and the span consumer
 * (before persistence). Keep both sides on the same rules by changing them
 * only here.
 */
export const REDACTED = '[REDACTED]';

/** Attribute keys whose values must never be stored. */
const SENSITIVE_KEY =
  /(authorization|cookie|password|passwd|secret|token|api[-_.]?key|card|cvv|pan\b|ssn)/i;

/** Value patterns scrubbed from any string attribute or error message. */
const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]'],
  [/\btok_[A-Za-z0-9_]+/g, 'tok_[REDACTED]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]'],
  // 13-19 digit runs (card-number shaped), optionally separated by spaces/dashes.
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[NUMBER]'],
];

const MAX_MESSAGE_LENGTH = 300;

export function isSensitiveKey(key: string): boolean {
  return (
    SENSITIVE_KEY.test(key) && !key.endsWith('.count') && !key.startsWith('http.request.body.size')
  );
}

export function scrubString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Make an exception message safe to store: scrubbed and length-bounded. */
export function sanitizeErrorMessage(message: string): string {
  const scrubbed = scrubString(message);
  return scrubbed.length > MAX_MESSAGE_LENGTH
    ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH)}…`
    : scrubbed;
}

type Primitive = string | number | boolean;
type RedactableValue = Primitive | Array<Primitive | null | undefined>;

export function redactAttributeValue<T extends RedactableValue>(key: string, value: T): T | string {
  if (isSensitiveKey(key)) return REDACTED;
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === 'string' ? scrubString(v) : v)) as T;
  }
  return value;
}
