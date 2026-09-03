import { Counter, Histogram } from 'prom-client';
import { metricsRegistry } from '@tracepulse/shared';

const registers = [metricsRegistry];

export const alertMetrics = {
  received: new Counter({
    name: 'alert_service_events_received_total',
    help: 'Alert events read from Kafka by type',
    labelNames: ['type'] as const,
    registers,
  }),
  attempts: new Counter({
    name: 'alert_service_delivery_attempts_total',
    help: 'Delivery attempts by channel and outcome',
    labelNames: ['channel', 'outcome'] as const,
    registers,
  }),
  deliveries: new Counter({
    name: 'alert_service_notifications_total',
    help: 'Notifications by channel and final outcome (delivered, failed, duplicate)',
    labelNames: ['channel', 'outcome'] as const,
    registers,
  }),
  latency: new Histogram({
    name: 'alert_service_delivery_latency_seconds',
    help: 'From the engine transition to destination acceptance',
    labelNames: ['channel'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300],
    registers,
  }),
  invalid: new Counter({
    name: 'alert_service_invalid_messages_total',
    help: 'Messages on the alerts topic that failed validation',
    registers,
  }),
};
