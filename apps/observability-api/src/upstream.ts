import { HttpError } from './openapi.js';

/** JSON calls to internal services, with a timeout and upstream errors mapped to 502/504. */
export async function fetchJson<T>(
  url: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined && { 'content-type': 'application/json' }),
        ...init.headers,
      },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(init.timeoutMs ?? 3000),
    });
  } catch (error) {
    const timedOut = (error as Error).name === 'TimeoutError';
    throw new HttpError(
      timedOut ? 504 : 502,
      `${new URL(url).host} is ${timedOut ? 'not responding' : 'unreachable'}`,
    );
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    body = { error: text.slice(0, 200) };
  }
  if (!response.ok) {
    const message =
      (body as { error?: string } | null)?.error ?? `upstream returned ${response.status}`;
    // Pass through client errors (404, 409); anything else is the upstream's fault.
    throw new HttpError(response.status < 500 ? response.status : 502, message);
  }
  return body as T;
}

export interface Upstream {
  engineStatus(): Promise<EngineStatus>;
  acknowledge(incidentId: string, by: string): Promise<unknown>;
  consumerStatus(): Promise<Array<{ url: string; status: unknown }>>;
  listFaults(service: string): Promise<unknown>;
  addFault(service: string, fault: unknown): Promise<{ id: string }>;
  removeFault(service: string, faultId: string): Promise<void>;
  clearFaults(service: string): Promise<void>;
  services(): string[];
}

/** Subset of the SLO engine's /status document the API relies on. */
export interface EngineStatus {
  evaluatedAt: string | null;
  freshness: {
    newestIngestedAt: string | null;
    stalenessSeconds: number | null;
    recentSpans: number;
  } | null;
  slos: Array<{
    slo: {
      name: string;
      service: string;
      route?: string;
      type: string;
      objective: number;
      period: number;
      thresholdMs?: number;
      description?: string;
    };
    evaluatedAt: string;
    windows: Array<{
      label: string;
      windowMs: number;
      source: string;
      sli: Record<string, unknown> & {
        state: string;
        burnRate: number | null;
        availability: number | null;
      };
    }>;
    budget: Record<string, unknown>;
    rules: Array<Record<string, unknown>>;
    alert: {
      status: string;
      severity: string | null;
      incidentId: string | null;
      conditionSince: number | null;
      peakBurnRate: number | null;
    };
  }>;
  telemetryAlert: { status: string; incidentId: string | null };
  outbox: number;
  lastError: string | null;
}

export function createUpstream(options: {
  engineUrl: string;
  consumerUrls: string[] | (() => Promise<string[]>);
  serviceAdminUrls: Record<string, string>;
  adminToken?: string;
}): Upstream {
  const admin = options.adminToken ? { 'x-admin-token': options.adminToken } : undefined;
  const serviceUrl = (service: string) => {
    const url = options.serviceAdminUrls[service];
    if (!url) throw new HttpError(404, `unknown service ${service}`);
    if (!admin) throw new HttpError(503, 'ADMIN_TOKEN is not configured');
    return url;
  };
  return {
    engineStatus: () => fetchJson<EngineStatus>(`${options.engineUrl}/status`),
    acknowledge: (incidentId, by) => {
      if (!admin) throw new HttpError(503, 'ADMIN_TOKEN is not configured');
      return fetchJson(
        `${options.engineUrl}/incidents/${encodeURIComponent(incidentId)}/acknowledge`,
        {
          method: 'POST',
          body: { by },
          headers: admin,
        },
      );
    },
    consumerStatus: async () =>
      Promise.all(
        (typeof options.consumerUrls === 'function'
          ? await options.consumerUrls()
          : options.consumerUrls
        ).map(async (url) => ({
          url,
          status: await fetchJson(`${url}/status`).catch((error: unknown) => ({
            error: (error as Error).message,
          })),
        })),
      ),
    listFaults: (service) => fetchJson(`${serviceUrl(service)}/admin/faults`, { headers: admin! }),
    addFault: (service, fault) =>
      fetchJson<{ id: string }>(`${serviceUrl(service)}/admin/faults`, {
        method: 'POST',
        body: fault,
        headers: admin!,
      }),
    removeFault: async (service, faultId) => {
      await fetchJson(`${serviceUrl(service)}/admin/faults/${encodeURIComponent(faultId)}`, {
        method: 'DELETE',
        headers: admin!,
      });
    },
    clearFaults: async (service) => {
      await fetchJson(`${serviceUrl(service)}/admin/faults`, { method: 'DELETE', headers: admin! });
    },
    services: () => Object.keys(options.serviceAdminUrls),
  };
}
