/**
 * Nanosecond timestamp helpers. OTLP timestamps are uint64 nanoseconds since
 * the epoch, which exceed Number.MAX_SAFE_INTEGER (2^53), so they are carried
 * as bigint and only ever converted to strings - never to number.
 */
const NANOS_PER_MILLI = 1_000_000n;
const NANOS_PER_SECOND = 1_000_000_000n;

/** Format as ClickHouse DateTime64(9) text: `YYYY-MM-DD hh:mm:ss.nnnnnnnnn` (UTC). */
export function nanosToDateTime64(nanos: bigint): string {
  if (nanos < 0n) throw new RangeError('timestamp before epoch');
  const seconds = nanos / NANOS_PER_SECOND;
  const fraction = nanos % NANOS_PER_SECOND;
  // Seconds since epoch fit comfortably in a double (until year 285 million).
  const iso = new Date(Number(seconds) * 1000).toISOString(); // 2026-12-04T18:30:00.000Z
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}.${fraction.toString().padStart(9, '0')}`;
}

/** Millisecond-precision DateTime64(3) text for ingestion timestamps. */
export function millisToDateTime64(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

/** Parse ClickHouse DateTime64(9) text (UTC) back to nanoseconds. */
export function dateTime64ToNanos(value: string): bigint {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z?$/.exec(value);
  if (!match) throw new RangeError(`not a DateTime64 value: ${value}`);
  const seconds = BigInt(Date.parse(`${match[1]}T${match[2]}Z`) / 1000);
  const fraction = BigInt((match[3] ?? '').padEnd(9, '0'));
  return seconds * NANOS_PER_SECOND + fraction;
}

export function nanosToMillis(nanos: bigint): number {
  return Number(nanos / NANOS_PER_MILLI) + Number(nanos % NANOS_PER_MILLI) / 1e6;
}
