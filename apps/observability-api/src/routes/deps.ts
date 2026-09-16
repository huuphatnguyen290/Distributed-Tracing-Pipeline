import type { Logger } from '@tracepulse/shared';
import type { Analytics } from '../analytics.js';
import type { PipelineSampler } from '../pipeline-sampler.js';
import type { TrafficGenerator } from '../traffic.js';
import type { Upstream } from '../upstream.js';

/** Everything route handlers use; built once in main.ts, faked in tests. */
export interface ApiDeps {
  analytics: Analytics;
  upstream: Upstream;
  sampler: PipelineSampler;
  traffic: TrafficGenerator;
  benchmarksDir: string;
  logger: Logger;
}
