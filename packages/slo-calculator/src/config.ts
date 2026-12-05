import { z } from 'zod';
import { loadYamlFile, parseConfig, parseDuration } from '@tracepulse/configuration';

const duration = z
  .string()
  .refine((v) => {
    try {
      return parseDuration(v) > 0;
    } catch {
      return false;
    }
  }, 'expected a duration such as 30s, 5m, 1h or 30d')
  .transform((v) => parseDuration(v));

const identifier = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase letters, digits and dashes');

export const sloSchema = z
  .object({
    name: identifier,
    description: z.string().max(200).optional(),
    service: z.string().min(1).max(64),
    /** Restrict to one endpoint; omit for every request the service handles. */
    route: z.string().min(1).max(200).optional(),
    /** Count only requests entering the system (the external boundary). */
    rootOnly: z.boolean().default(false),
    type: z.enum(['availability', 'latency']),
    /** Target fraction of good requests, e.g. 0.999. */
    objective: z.number().gt(0.5).lt(1),
    period: duration.default(30 * 86_400_000),
    thresholdMs: z.number().int().positive().max(60_000).optional(),
  })
  .refine((s) => s.type !== 'latency' || s.thresholdMs !== undefined, {
    message: 'latency SLOs need thresholdMs',
    path: ['thresholdMs'],
  })
  .refine((s) => s.period <= 90 * 86_400_000, {
    message: 'period is limited to 90d',
    path: ['period'],
  });

export const fastAlertSchema = z.object({
  enabled: z.boolean().default(true),
  evaluationIntervalSeconds: z.number().int().min(1).max(300).default(5),
  shortWindowSeconds: z.number().int().min(10).max(3600).default(30),
  burnRateThreshold: z.number().positive().max(10_000).default(20),
  minimumRequests: z.number().int().min(1).default(50),
  requiredConsecutiveEvaluations: z.number().int().min(1).max(100).default(2),
});

export const multiWindowRuleSchema = z
  .object({
    severity: z.enum(['critical', 'high', 'warning']),
    longWindow: duration,
    shortWindow: duration,
    burnRateThreshold: z.number().positive().max(10_000),
    minimumRequests: z.number().int().min(1).default(20),
    requiredConsecutiveEvaluations: z.number().int().min(1).max(100).default(1),
  })
  .refine((r) => r.shortWindow < r.longWindow, {
    message: 'shortWindow must be shorter than longWindow',
    path: ['shortWindow'],
  });

export const alertingSchema = z.object({
  fastAlert: fastAlertSchema.default(fastAlertSchema.parse({})),
  alerts: z.array(multiWindowRuleSchema).max(10).default([]),
  /** Evaluations in a row without any firing condition before an incident resolves. */
  resolveAfterEvaluations: z.number().int().min(1).max(1000).default(6),
  /** A condition that returns within this period reopens the resolved incident instead of paging again. */
  cooldownSeconds: z.number().int().min(0).max(86_400).default(300),
  /** Telemetry older than this is treated as missing, never as healthy. */
  maxTelemetryStalenessSeconds: z.number().int().min(5).max(3600).default(60),
});

export const sloFileSchema = z
  .object({
    slos: z.array(sloSchema).min(1).max(100),
    alerting: alertingSchema.default(alertingSchema.parse({})),
  })
  .refine((f) => new Set(f.slos.map((s) => s.name)).size === f.slos.length, {
    message: 'SLO names must be unique',
    path: ['slos'],
  });

export type SloDefinition = z.infer<typeof sloSchema>;
export type FastAlertConfig = z.infer<typeof fastAlertSchema>;
export type MultiWindowRule = z.infer<typeof multiWindowRuleSchema>;
export type AlertingConfig = z.infer<typeof alertingSchema>;
export type SloFile = z.infer<typeof sloFileSchema>;

export function loadSloFile(path: string): SloFile {
  return loadYamlFile(path, sloFileSchema);
}

export function parseSloFile(raw: unknown): SloFile {
  return parseConfig(raw, sloFileSchema, 'SLO configuration');
}
