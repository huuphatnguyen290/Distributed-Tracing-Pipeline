import { z } from 'zod';

/**
 * Wire format of `observability.alerts` (written by the SLO engine). Parsed
 * defensively: a malformed message is logged and skipped, never retried forever.
 */
export const alertMessageSchema = z.object({
  schema: z.literal('tracepulse.alert.v1'),
  eventId: z.string().min(1).max(300),
  type: z.enum([
    'pending',
    'cleared',
    'firing',
    'reopened',
    'escalated',
    'acknowledged',
    'resolved',
  ]),
  notify: z.boolean(),
  incidentId: z.string().nullable(),
  alertKey: z.string(),
  kind: z.enum(['slo', 'telemetry']),
  sloName: z.string().nullable(),
  service: z.string().nullable(),
  severity: z.string().nullable(),
  status: z.string(),
  conditionSince: z.string().nullable(),
  at: z.string(),
  objective: z.number().nullable(),
  observed: z
    .object({
      windowSeconds: z.number(),
      eligible: z.number(),
      availability: z.number().nullable(),
      errorRate: z.number().nullable(),
      burnRate: z.number().nullable(),
    })
    .nullable(),
  peakBurnRate: z.number().nullable(),
  title: z.string(),
  text: z.string(),
  url: z.string(),
});

export type AlertMessage = z.infer<typeof alertMessageSchema>;
