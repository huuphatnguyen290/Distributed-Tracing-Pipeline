import { randomUUID } from 'node:crypto';
import FastifyOtelInstrumentation from '@fastify/otel';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { loadEnv, telemetryEnvSchema } from '@tracepulse/configuration';
import type { TelemetryEnv } from '@tracepulse/configuration';
import { SpanAuditProcessor } from './audit.js';
import {
  CountingSpanExporter,
  CountingSpanProcessor,
  installDiagLogger,
  sdkMetrics,
} from './export-metrics.js';
import { BaggageAttributesProcessor } from './baggage.js';
import { RedactionSpanProcessor } from './redaction.js';
import { buildSampler } from './sampler.js';

/** Routes that would only add noise (and recursion for /metrics scrapes). */
const IGNORED_PATHS = ['/health', '/ready', '/metrics'];

export interface TelemetryOptions {
  serviceName: string;
  serviceVersion?: string;
  environment?: string;
  env?: TelemetryEnv;
}

export interface TelemetryHandle {
  enabled: boolean;
  shutdown(): Promise<void>;
}

/**
 * Start the OpenTelemetry SDK. Must run before Fastify, http or undici are
 * required so their instrumentation patches apply; each service imports its
 * `instrumentation.ts` as the very first statement of `main.ts`.
 */
export function startTelemetry(options: TelemetryOptions): TelemetryHandle {
  const env = options.env ?? loadEnv(telemetryEnvSchema);
  if (!env.OTEL_ENABLED) return { enabled: false, shutdown: async () => {} };

  installDiagLogger(options.serviceName);

  const exporter = new CountingSpanExporter(
    new OTLPTraceExporter({
      url: `${env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, '')}/v1/traces`,
      timeoutMillis: env.OTEL_BSP_EXPORT_TIMEOUT,
    }),
  );

  // Order matters: redaction mutates the span while it is still writable,
  // the audit processor records the span before it is queued for export.
  const spanProcessors: SpanProcessor[] = [
    new BaggageAttributesProcessor(),
    new RedactionSpanProcessor(),
    new CountingSpanProcessor(),
  ];
  if (env.SPAN_AUDIT_FILE) {
    spanProcessors.push(new SpanAuditProcessor(env.SPAN_AUDIT_FILE, options.serviceName));
  }
  spanProcessors.push(
    new BatchSpanProcessor({
      exporter,
      maxQueueSize: env.OTEL_BSP_MAX_QUEUE_SIZE,
      maxExportBatchSize: env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE,
      scheduledDelayMillis: env.OTEL_BSP_SCHEDULE_DELAY,
      exportTimeoutMillis: env.OTEL_BSP_EXPORT_TIMEOUT,
    }),
  );
  sdkMetrics.queueCapacity.set(env.OTEL_BSP_MAX_QUEUE_SIZE);

  const sdk = new NodeSDK({
    resource: defaultResource().merge(
      resourceFromAttributes({
        [ATTR_SERVICE_NAME]: options.serviceName,
        [ATTR_SERVICE_VERSION]: options.serviceVersion ?? '0.1.0',
        'deployment.environment.name': options.environment ?? 'local',
        'service.instance.id': randomUUID(),
      }),
    ),
    autoDetectResources: false,
    sampler: buildSampler(env.OTEL_TRACES_SAMPLER, env.OTEL_TRACES_SAMPLER_ARG),
    spanProcessors,
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) =>
          IGNORED_PATHS.some((p) => request.url?.startsWith(p)),
        // Outgoing calls go through fetch/undici; plain http clients are only
        // used by exporters, which must never trace themselves.
        ignoreOutgoingRequestHook: () => true,
      }),
      new UndiciInstrumentation({
        ignoreRequestHook: (request) => IGNORED_PATHS.some((p) => request.path.startsWith(p)),
      }),
      new FastifyOtelInstrumentation({
        registerOnInitialization: true,
        instrumentHooks: false,
        ignorePaths: (opts: { url: string }) => IGNORED_PATHS.some((p) => opts.url.startsWith(p)),
      }),
      new PinoInstrumentation(),
    ],
  });
  sdk.start();

  let stopped = false;
  return {
    enabled: true,
    async shutdown() {
      if (stopped) return;
      stopped = true;
      // Flushes the batch processor so in-flight spans are exported on SIGTERM.
      await sdk.shutdown();
    },
  };
}
