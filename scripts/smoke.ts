import { apiUrl, gatewayUrl, http, waitFor } from './operations.js';
import { businessSender, runPrefix, traceId } from './workload.js';

const checkoutServices = ['api-gateway', 'order-service', 'inventory-service', 'payment-service'];

async function checkoutSmoke() {
  const id = traceId(runPrefix(), 1);
  const ready = await waitFor(async () => {
    try {
      return await http(gatewayUrl(), '/ready');
    } catch {
      return undefined;
    }
  }, 60);
  if (!ready) throw new Error('gateway did not become ready');
  const response = await businessSender(gatewayUrl(), 42, 1)(id, 1);
  if (response.status !== 201)
    throw new Error(`expected checkout 201, received ${response.status}`);
  const trace = await waitFor(async () => {
    try {
      const result = await http<{
        traceId: string;
        services: string[];
        spans: Array<{
          service: string;
          kind: string;
          spanId: string;
          parentSpanId: string | null;
        }>;
      }>(apiUrl(), `/api/traces/${id}`);
      if (!checkoutServices.every((service) => result.services.includes(service))) return;
      return result;
    } catch {
      return;
    }
  }, 90);
  if (!trace || trace.traceId !== id)
    throw new Error(`trace ${id} did not reach all four services`);
  const ids = new Map(trace.spans.map((span) => [span.spanId, span]));
  for (const service of checkoutServices.slice(1)) {
    if (
      !trace.spans.some(
        (span) =>
          span.service === service &&
          span.kind === 'SERVER' &&
          span.parentSpanId &&
          ids.get(span.parentSpanId)?.kind === 'CLIENT',
      )
    )
      throw new Error(`trace ${id} lacks a propagated CLIENT → SERVER pair for ${service}`);
  }
  const dashboard = process.env.DASHBOARD_URL || 'http://localhost:8080';
  const page = await fetch(new URL(`/traces/${id}`, dashboard), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!page.ok || !(await page.text()).includes('id="root"'))
    throw new Error('the dashboard trace route failed to serve its app shell');
  console.log(id);
}

void checkoutSmoke().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
