import { join } from 'node:path';
import LongImpl from 'long';
import protobuf from 'protobufjs';

// protobufjs discovers `long` lazily and falls back to plain numbers when the
// lookup fails, which silently truncates uint64 nanosecond timestamps. Register
// it explicitly so decoding is exact in every runtime (including test runners).
protobuf.util.Long = LongImpl as unknown as typeof protobuf.util.Long;
protobuf.configure();

/**
 * OTLP Protobuf codec for `opentelemetry.proto.trace.v1.TracesData`, the
 * payload the collector's Kafka exporter writes with `encoding: otlp_proto`.
 * Definitions are vendored from opentelemetry-proto v1.12.0 (see proto/LICENSE).
 */
const PROTO_DIR = join(__dirname, '..', 'proto');

let tracesDataType: protobuf.Type | undefined;

function tracesData(): protobuf.Type {
  if (tracesDataType) return tracesDataType;
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => join(PROTO_DIR, target);
  root.loadSync('opentelemetry/proto/trace/v1/trace.proto');
  tracesDataType = root.lookupType('opentelemetry.proto.trace.v1.TracesData');
  return tracesDataType;
}

/** uint64/int64 fields decode to Long; we only ever read them via toString(). */
export interface LongLike {
  toString(): string;
}

export interface OtlpAnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: LongLike | number;
  doubleValue?: number;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
  bytesValue?: Uint8Array;
}

export interface OtlpKeyValue {
  key: string;
  value?: OtlpAnyValue;
}

export interface OtlpSpan {
  traceId: Uint8Array;
  spanId: Uint8Array;
  traceState?: string;
  parentSpanId?: Uint8Array;
  flags?: number;
  name: string;
  kind: number;
  startTimeUnixNano: LongLike | number;
  endTimeUnixNano: LongLike | number;
  attributes?: OtlpKeyValue[];
  events?: Array<{ timeUnixNano: LongLike | number; name: string; attributes?: OtlpKeyValue[] }>;
  links?: Array<{ traceId: Uint8Array; spanId: Uint8Array; attributes?: OtlpKeyValue[] }>;
  status?: { message?: string; code?: number };
}

export interface OtlpTracesData {
  resourceSpans?: Array<{
    resource?: { attributes?: OtlpKeyValue[] };
    scopeSpans?: Array<{
      scope?: { name?: string; version?: string };
      spans?: OtlpSpan[];
    }>;
  }>;
}

export class OtlpDecodeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OtlpDecodeError';
  }
}

/** Decode one Kafka record value. Throws OtlpDecodeError on malformed input. */
export function decodeTracesData(payload: Uint8Array): OtlpTracesData {
  try {
    return tracesData().decode(payload) as unknown as OtlpTracesData;
  } catch (error) {
    throw new OtlpDecodeError(`malformed OTLP payload: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/**
 * Encode TracesData (used by tests and the synthetic telemetry generator).
 * 64-bit fields must be given as Long (see `nanos()`): decimal strings are
 * converted through a double by protobufjs and silently lose precision.
 */
export function encodeTracesData(data: unknown): Uint8Array {
  const type = tracesData();
  return type.encode(type.fromObject(data as Record<string, unknown>)).finish();
}

export const Long = LongImpl;

/** Build an unsigned 64-bit protobuf value from nanoseconds without precision loss. */
export function nanos(value: bigint | string): LongLike {
  return Long.fromString(value.toString(), true);
}
