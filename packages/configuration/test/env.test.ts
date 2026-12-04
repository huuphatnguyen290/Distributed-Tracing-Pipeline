import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigurationError, booleanFlag, csvList, loadEnv } from '../src/env.js';
import { kafkaEnvSchema, telemetryEnvSchema } from '../src/schemas.js';
import { parseDuration } from '../src/yaml.js';

describe('loadEnv', () => {
  it('applies defaults and treats empty strings as unset', () => {
    const env = loadEnv(kafkaEnvSchema, { KAFKA_BROKERS: '', KAFKA_CLIENT_ID: 'x' });
    expect(env.KAFKA_BROKERS).toEqual(['localhost:9094']);
    expect(env.KAFKA_CLIENT_ID).toBe('x');
  });

  it('coerces numbers and booleans', () => {
    const env = loadEnv(telemetryEnvSchema, {
      OTEL_ENABLED: 'false',
      OTEL_TRACES_SAMPLER_ARG: '0.25',
    });
    expect(env.OTEL_ENABLED).toBe(false);
    expect(env.OTEL_TRACES_SAMPLER_ARG).toBe(0.25);
  });

  it('reports every invalid variable', () => {
    const schema = z.object({ A: z.coerce.number(), B: booleanFlag(false) });
    try {
      loadEnv(schema, { A: 'nope', B: 'maybe' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).issues.map((i) => i.path)).toEqual(['A', 'B']);
    }
  });

  it('splits comma separated lists', () => {
    const env = loadEnv(z.object({ L: csvList('') }), { L: 'a:1, b:2 ,,c:3' });
    expect(env.L).toEqual(['a:1', 'b:2', 'c:3']);
  });
});

describe('parseDuration', () => {
  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['5m', 300_000],
    ['6h', 21_600_000],
    ['30d', 2_592_000_000],
  ])('%s -> %d ms', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it('rejects malformed values', () => {
    expect(() => parseDuration('5 minutes')).toThrow(/Invalid duration/);
  });
});
