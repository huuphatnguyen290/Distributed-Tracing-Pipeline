import { parseArgs } from 'node:util';
import { chaosRun } from './chaos.js';
import type { Scenario } from './chaos.js';
import { Artifacts } from './operations.js';
import { runPrefix } from './workload.js';

async function main() {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string' },
      rate: { type: 'string' },
      'peak-rate': { type: 'string' },
      'duration-seconds': { type: 'string' },
      'warmup-seconds': { type: 'string' },
      'recovery-seconds': { type: 'string' },
      'latency-ms': { type: 'string' },
      'error-rate': { type: 'string' },
      seed: { type: 'string' },
    },
  });
  const scenarios: Scenario[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const scenario = scenarios.find((subject) => subject === values.scenario?.toUpperCase());
  if (!scenario) throw new Error('Choose --scenario A through H.');
  const number = (
    key: keyof typeof values,
    fallback: number,
    min: number,
    max: number,
    integer = true,
  ) => {
    const value = values[key] === undefined ? fallback : Number(values[key]);
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integer && !Number.isInteger(value))
    )
      throw new Error(
        `--${key} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`,
      );
    return value;
  };
  const rate = number('rate', 25, 0.1, 1000, false);
  const options = {
    seconds: number('duration-seconds', 60, 1, 3585),
    rate,
    peakRate: number('peak-rate', Math.max(100, rate), rate, 1000, false),
    seed: number('seed', 42, 0, 2 ** 32 - 1),
    warmup: number('warmup-seconds', 15, 0, 3600),
    recovery: number('recovery-seconds', 30, 0, 3600),
    errorRate: number('error-rate', 0.1, 0, 1, false),
    latency: number('latency-ms', 500, 0, 60_000),
  };
  const artifacts = await Artifacts.create('chaos', runPrefix());
  await chaosRun(artifacts, scenario, options);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
