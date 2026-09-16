import { encodeTracesData, nanos } from '@tracepulse/span-schema';

export function syntheticTrace(
  id: string,
  count: number,
  start = BigInt(Date.now() - 25) * 1_000_000n,
) {
  const ids = Array.from({ length: count }, (_, index) =>
    (index + 1).toString(16).padStart(16, '0'),
  );
  const spans = ids.map((spanId, index) => ({
    traceId: Buffer.from(id, 'hex'),
    spanId: Buffer.from(spanId, 'hex'),
    ...(index > 0 && { parentSpanId: Buffer.from(ids[0]!, 'hex') }),
    name: index === 0 ? 'synthetic.request' : 'synthetic.work',
    kind: index === 0 ? 2 : 1,
    startTimeUnixNano: nanos(start + BigInt(index) * 1000n),
    endTimeUnixNano: nanos(
      start + (index === 0 ? 25_000_000n : 1_000_000n + BigInt(index) * 1000n),
    ),
  }));
  const payload = encodeTracesData({
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'synthetic-benchmark' } },
            { key: 'deployment.environment.name', value: { stringValue: 'benchmark' } },
          ],
        },
        scopeSpans: [{ scope: { name: 'tracepulse.synthetic' }, spans }],
      },
    ],
  });
  return { payload, ids };
}

export function syntheticSender(baseUrl: string, count: number) {
  return async (id: string) => {
    const { payload } = syntheticTrace(id, count);
    // ExportTraceServiceRequest and TracesData both encode resource_spans as field 1.
    const response = await fetch(new URL('/v1/traces', baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-protobuf' },
      body: Buffer.from(payload),
      signal: AbortSignal.timeout(10_000),
    });
    const body = Buffer.from(await response.arrayBuffer());
    // A populated protobuf response can carry a partial rejection or warning.
    return {
      status: response.status,
      rejectedSpans: response.ok ? readRejectedSpans(body) : count,
    };
  };
}

function readRejectedSpans(body: Buffer): number {
  if (body.length === 0) return 0;
  const read = (offset: number) => {
    let value = 0;
    for (let index = 0; index < 8 && offset + index < body.length; index++) {
      const byte = body[offset + index]!;
      value += (byte & 127) * 128 ** index;
      if (byte < 128) return { value, next: offset + index + 1 };
    }
    throw new Error('invalid OTLP response varint');
  };
  if (body[0] !== 10) throw new Error('unexpected OTLP response');
  const message = read(1);
  if (message.next + message.value > body.length) throw new Error('truncated OTLP response');
  return message.value > 0 && body[message.next] === 8 ? read(message.next + 1).value : 0;
}
