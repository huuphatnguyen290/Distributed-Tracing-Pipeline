/**
 * Minimal JSON client for service-to-service calls built on global fetch
 * (undici). Failures are classified so callers can decide what is retryable
 * and which upstream status to return.
 */
export type DownstreamFailureKind = 'timeout' | 'unavailable' | 'http';

export class DownstreamError extends Error {
  constructor(
    readonly service: string,
    readonly kind: DownstreamFailureKind,
    readonly statusCode: number | undefined,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'DownstreamError';
  }

  /** Retrying makes sense for transport failures and 502/503/504, never for 4xx. */
  get retryable(): boolean {
    if (this.kind !== 'http') return true;
    return this.statusCode === 502 || this.statusCode === 503 || this.statusCode === 504;
  }
}

export interface JsonRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  timeoutMs: number;
  headers?: Record<string, string>;
}

export interface JsonResponse<T> {
  statusCode: number;
  body: T;
}

export class ServiceClient {
  constructor(
    readonly service: string,
    private readonly baseUrl: string,
  ) {}

  async request<T>(req: JsonRequest): Promise<JsonResponse<T>> {
    const url = new URL(req.path, this.baseUrl);
    let response: Response;
    try {
      response = await fetch(url, {
        method: req.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...(req.body !== undefined && { 'content-type': 'application/json' }),
          ...req.headers,
        },
        ...(req.body !== undefined && { body: JSON.stringify(req.body) }),
        signal: AbortSignal.timeout(req.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new DownstreamError(
          this.service,
          'timeout',
          undefined,
          `${this.service} timed out after ${req.timeoutMs}ms`,
        );
      }
      throw new DownstreamError(
        this.service,
        'unavailable',
        undefined,
        `${this.service} unreachable: ${describeCause(error)}`,
      );
    }

    let body: unknown;
    try {
      const text = await response.text();
      body = text ? JSON.parse(text) : undefined;
    } catch (error) {
      if ((error as Error).name === 'TimeoutError') {
        throw new DownstreamError(
          this.service,
          'timeout',
          response.status,
          `${this.service} timed out reading response`,
        );
      }
      body = undefined;
    }

    if (response.status >= 400) {
      throw new DownstreamError(
        this.service,
        'http',
        response.status,
        `${this.service} responded ${response.status}`,
        body,
      );
    }
    return { statusCode: response.status, body: body as T };
  }
}

function describeCause(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? (error as Error).message;
}
