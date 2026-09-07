import { z } from 'zod';
import { HttpError } from '../openapi.js';
import type { RouteRegistry } from '../openapi.js';
import { TRAFFIC_LIMITS } from '../traffic.js';
import type { ApiDeps } from './deps.js';

/**
 * Demo controls: inject faults into the sample services and generate traffic.
 * Registered as `admin` routes, so they answer 403 unless
 * DEMO_CONTROLS_ENABLED=true. The services validate faults themselves; this
 * schema only adds a default expiry so a forgotten fault cannot linger.
 */
const faultBody = z.object({
  service: z.string().min(1).max(100),
  kind: z.enum(['latency', 'error', 'timeout', 'unavailable']),
  probability: z.number().min(0).max(1).default(1),
  latencyMs: z.number().int().min(0).max(120_000).optional(),
  jitterMs: z.number().int().min(0).max(10_000).optional(),
  statusCode: z.number().int().min(500).max(599).optional(),
  routePrefix: z.string().startsWith('/').max(200).optional(),
  durationSeconds: z.number().int().min(1).max(3600).default(300),
  label: z.string().max(120).optional(),
});

/** Fault IDs are scoped by service so one ID addresses one fault anywhere. */
const faultId = z.object({
  faultId: z.string().regex(/^[a-z0-9-]+:[A-Za-z0-9-]+$/, 'expected <service>:<id>'),
});

interface ServiceFault {
  id: string;
  [key: string]: unknown;
}

export function registerDemoRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  const { upstream, traffic } = deps;

  routes.add({
    method: 'GET',
    url: '/api/demo/faults',
    tag: 'demo',
    access: 'admin',
    summary: 'Active faults on every sample service',
    handler: async () => {
      const results = await Promise.all(
        upstream.services().map(async (service) => {
          try {
            const { faults } = (await upstream.listFaults(service)) as { faults: ServiceFault[] };
            return {
              service,
              faults: faults.map((f) => ({ ...f, id: `${service}:${f.id}`, service })),
            };
          } catch (error) {
            return { service, faults: [], error: (error as Error).message };
          }
        }),
      );
      return {
        faults: results.flatMap((r) => r.faults),
        unreachable: results
          .filter((r) => 'error' in r)
          .map((r) => ({ service: r.service, error: r.error })),
      };
    },
  });

  routes.add({
    method: 'POST',
    url: '/api/demo/faults',
    tag: 'demo',
    access: 'admin',
    summary: 'Inject a fault (latency, error, timeout, unavailable) into a sample service',
    body: faultBody,
    handler: async ({ body, reply }) => {
      const { service, ...fault } = body;
      const created = (await upstream.addFault(service, fault)) as ServiceFault;
      deps.logger.info({ service, fault: created }, 'fault injected through the API');
      reply.code(201);
      return { ...created, id: `${service}:${created.id}`, service };
    },
  });

  routes.add({
    method: 'DELETE',
    url: '/api/demo/faults/:faultId',
    tag: 'demo',
    access: 'admin',
    summary: 'Remove one fault',
    params: faultId,
    handler: async ({ params, reply }) => {
      const [service, id] = params.faultId.split(':') as [string, string];
      await upstream.removeFault(service, id);
      reply.code(204);
      return null;
    },
  });

  routes.add({
    method: 'DELETE',
    url: '/api/demo/faults',
    tag: 'demo',
    access: 'admin',
    summary: 'Remove every fault from every sample service',
    handler: async () => {
      const failed: string[] = [];
      await Promise.all(
        upstream
          .services()
          .map((service) => upstream.clearFaults(service).catch(() => failed.push(service))),
      );
      if (failed.length > 0)
        throw new HttpError(502, `could not clear faults on ${failed.join(', ')}`);
      return { status: 'cleared' };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/demo/traffic',
    tag: 'demo',
    access: 'admin',
    summary: 'The current (or last) traffic run',
    handler: async () => ({
      running: traffic.running(),
      run: traffic.status(),
      limits: TRAFFIC_LIMITS,
    }),
  });

  routes.add({
    method: 'POST',
    url: '/api/demo/traffic',
    tag: 'demo',
    access: 'admin',
    summary: 'Start a bounded checkout traffic run against the gateway',
    body: z.object({
      rps: z.number().min(0.5).max(TRAFFIC_LIMITS.maxRps).default(10),
      durationSeconds: z.number().int().min(1).max(TRAFFIC_LIMITS.maxDurationSeconds).default(60),
      seed: z
        .number()
        .int()
        .min(1)
        .max(2 ** 31 - 1)
        .optional(),
    }),
    handler: async ({ body, reply }) => {
      const run = traffic.start({
        rps: body.rps,
        durationSeconds: body.durationSeconds,
        ...(body.seed !== undefined && { seed: body.seed }),
      });
      deps.logger.info({ run }, 'traffic run started through the API');
      reply.code(202);
      return run;
    },
  });

  routes.add({
    method: 'DELETE',
    url: '/api/demo/traffic',
    tag: 'demo',
    access: 'admin',
    summary: 'Stop the active traffic run',
    handler: async () => ({ run: traffic.stop() }),
  });
}
