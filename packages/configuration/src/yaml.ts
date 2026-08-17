import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { z } from 'zod';
import { ConfigurationError } from './env.js';

/** Read a YAML file and validate it, reporting every schema issue with its path. */
export function loadYamlFile<S extends z.ZodType>(path: string, schema: S): z.infer<S> {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ConfigurationError(`Could not read ${path}: ${(error as Error).message}`, []);
  }
  return parseConfig(raw, schema, path);
}

export function parseConfig<S extends z.ZodType>(
  raw: unknown,
  schema: S,
  source = 'config',
): z.infer<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    const summary = issues.map((i) => `  ${i.path || '<root>'}: ${i.message}`).join('\n');
    throw new ConfigurationError(`Invalid ${source}:\n${summary}`, issues);
  }
  return result.data;
}

/** Parse durations like `30s`, `5m`, `6h`, `30d` into milliseconds. */
export function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value.trim());
  if (!match) throw new Error(`Invalid duration "${value}" (expected e.g. 30s, 5m, 1h, 30d)`);
  const amount = Number(match[1]);
  const unit = match[2] as 'ms' | 's' | 'm' | 'h' | 'd';
  const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return amount * factor;
}
