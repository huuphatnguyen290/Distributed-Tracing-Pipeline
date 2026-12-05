import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

/**
 * Routes are declared once with Zod schemas. The same schemas validate every
 * request and generate the OpenAPI document, so the docs cannot drift from
 * what the server actually accepts.
 */
export interface RouteSpec<Q extends z.ZodType, P extends z.ZodType, B extends z.ZodType> {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  summary: string;
  tag: string;
  query?: Q;
  params?: P;
  body?: B;
  /** `admin` routes need DEMO_CONTROLS_ENABLED and, when set, the API token. */
  access?: 'read' | 'admin';
  handler: (input: {
    query: z.infer<Q>;
    params: z.infer<P>;
    body: z.infer<B>;
    request: FastifyRequest;
    reply: FastifyReply;
  }) => Promise<unknown>;
}

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

interface DocumentedRoute {
  method: string;
  url: string;
  summary: string;
  tag: string;
  query?: z.ZodType;
  params?: z.ZodType;
  body?: z.ZodType;
  access: 'read' | 'admin';
}

export interface ApiAccess {
  apiToken?: string;
  demoControlsEnabled: boolean;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const provided = Buffer.from(header?.replace(/^Bearer\s+/i, '') ?? '');
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export class RouteRegistry {
  private readonly routes: DocumentedRoute[] = [];

  constructor(
    private readonly app: FastifyInstance,
    private readonly access: ApiAccess,
  ) {}

  add<
    Q extends z.ZodType = z.ZodObject,
    P extends z.ZodType = z.ZodObject,
    B extends z.ZodType = z.ZodUnknown,
  >(spec: RouteSpec<Q, P, B>): void {
    const access = spec.access ?? 'read';
    this.routes.push({ ...spec, access });
    this.app.route({
      method: spec.method,
      url: spec.url,
      handler: async (request, reply) => {
        if (
          this.access.apiToken &&
          !tokenMatches(request.headers.authorization, this.access.apiToken)
        ) {
          throw new HttpError(401, 'missing or invalid API token');
        }
        if (access === 'admin' && !this.access.demoControlsEnabled) {
          throw new HttpError(403, 'demo controls are disabled (set DEMO_CONTROLS_ENABLED=true)');
        }
        const parse = <T extends z.ZodType>(
          schema: T | undefined,
          value: unknown,
          where: string,
        ) => {
          if (!schema) return value as z.infer<T>;
          const result = schema.safeParse(value ?? {});
          if (!result.success) {
            throw new HttpError(
              400,
              `invalid ${where}`,
              result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
            );
          }
          return result.data;
        };
        const result = await spec.handler({
          query: parse(spec.query, request.query, 'query'),
          params: parse(spec.params, request.params, 'path parameters'),
          body: parse(spec.body, request.body, 'body'),
          request,
          reply,
        });
        return result;
      },
    });
  }

  /** OpenAPI 3.1 document generated from the registered routes. */
  document(info: { title: string; version: string; description: string }) {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const route of this.routes) {
      const path = route.url.replace(/:([A-Za-z]+)/g, '{$1}');
      const parameters: unknown[] = [];
      for (const [location, schema] of [
        ['query', route.query],
        ['path', route.params],
      ] as const) {
        if (!schema) continue;
        const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
          properties?: Record<string, unknown>;
          required?: string[];
        };
        for (const [name, property] of Object.entries(json.properties ?? {})) {
          parameters.push({
            name,
            in: location,
            required: location === 'path' || (json.required ?? []).includes(name),
            schema: property,
          });
        }
      }
      paths[path] ??= {};
      paths[path][route.method.toLowerCase()] = {
        summary: route.summary,
        tags: [route.tag],
        parameters,
        ...(route.body && {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: z.toJSONSchema(route.body, { io: 'input', unrepresentable: 'any' }),
              },
            },
          },
        }),
        ...(route.access === 'admin' && { description: 'Requires DEMO_CONTROLS_ENABLED=true.' }),
        responses: {
          '200': { description: 'Success' },
          '400': { description: 'Invalid request' },
          ...(route.access === 'admin' && { '403': { description: 'Demo controls disabled' } }),
          '504': { description: 'Query exceeded its time limit' },
        },
      };
    }
    return {
      openapi: '3.1.0',
      info,
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer', description: 'API_TOKEN, when configured' },
        },
      },
      security: this.access.apiToken ? [{ bearer: [] }] : [],
      paths,
    };
  }
}

/** Time range parameters shared by analytical endpoints. Defaults to the last 15 minutes. */
export const rangeQuery = z.object({
  from: z.iso
    .datetime({ offset: true })
    .optional()
    .describe('Start (ISO 8601); defaults to `to - range`'),
  to: z.iso.datetime({ offset: true }).optional().describe('End (ISO 8601); defaults to now'),
  range: z
    .string()
    .regex(/^\d+(s|m|h|d)$/)
    .default('15m')
    .describe('Relative range used when `from` is omitted, e.g. 5m, 1h, 7d'),
});

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function resolveRange(
  q: z.infer<typeof rangeQuery>,
  now = Date.now(),
): { from: Date; to: Date } {
  const to = q.to ? new Date(q.to) : new Date(now);
  if (q.from) return { from: new Date(q.from), to };
  const unit = q.range.slice(-1) as keyof typeof UNIT_MS;
  return { from: new Date(to.getTime() - Number(q.range.slice(0, -1)) * UNIT_MS[unit]), to };
}
