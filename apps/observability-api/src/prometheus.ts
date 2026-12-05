/**
 * Minimal Prometheus text-format reader for the pipeline's own /metrics
 * endpoints. Only what the API needs: metric name, labels and value.
 */
export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

export function parsePrometheus(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = LINE.exec(line);
    if (!match) continue;
    const labels: Record<string, string> = {};
    for (const l of match[2]?.matchAll(LABEL) ?? []) labels[l[1]!] = l[2]!.replace(/\\(.)/g, '$1');
    const value = Number(match[3]);
    if (!Number.isNaN(value)) samples.push({ name: match[1]!, labels, value });
  }
  return samples;
}

/** Sum every series of a metric, optionally filtered by labels. */
export function sum(
  samples: Sample[],
  name: string,
  where: Record<string, string> = {},
): number | null {
  const matching = samples.filter(
    (s) => s.name === name && Object.entries(where).every(([k, v]) => s.labels[k] === v),
  );
  if (matching.length === 0) return null;
  return matching.reduce((total, s) => total + s.value, 0);
}

export async function scrape(url: string, timeoutMs = 2000): Promise<Sample[]> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return parsePrometheus(await response.text());
}
