import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../openapi.js';
import type { RouteRegistry } from '../openapi.js';
import type { ApiDeps } from './deps.js';

/**
 * Benchmark results are the JSON files the benchmark scripts write. The API
 * only reads them back: nothing here runs a benchmark or invents a number.
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;

async function readResult(dir: string, file: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(join(dir, file), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function registerBenchmarkRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  routes.add({
    method: 'GET',
    url: '/api/benchmarks',
    tag: 'benchmarks',
    summary: 'Recorded benchmark runs (newest first), with the headline of each',
    handler: async () => {
      let files: string[];
      try {
        files = (await readdir(deps.benchmarksDir)).filter(
          (f) => f.endsWith('.json') && NAME.test(f),
        );
      } catch {
        return { results: [] };
      }
      const results = await Promise.all(
        files.map(async (file) => {
          const [content, info] = await Promise.all([
            readResult(deps.benchmarksDir, file),
            stat(join(deps.benchmarksDir, file)),
          ]);
          return {
            name: file.replace(/\.json$/, ''),
            benchmark: content?.benchmark ?? null,
            title: content?.title ?? null,
            startedAt: content?.startedAt ?? null,
            summary: content?.summary ?? null,
            modifiedAt: info.mtime.toISOString(),
            valid: content !== null,
          };
        }),
      );
      return {
        results: results.sort((a, b) =>
          String(b.startedAt ?? b.modifiedAt).localeCompare(String(a.startedAt ?? a.modifiedAt)),
        ),
      };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/benchmarks/:name',
    tag: 'benchmarks',
    summary: 'One benchmark result file',
    params: z.object({ name: z.string().regex(NAME) }),
    handler: async ({ params }) => {
      const content = await readResult(deps.benchmarksDir, `${params.name}.json`);
      if (!content) throw new HttpError(404, `no benchmark result named ${params.name}`);
      return content;
    },
  });
}
