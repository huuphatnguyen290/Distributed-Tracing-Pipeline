import { beforeEach, describe, expect, it, vi } from 'vitest';
import { counterDelta, stopContainer } from '../../scripts/operations.js';

const run = vi.hoisted(() =>
  vi.fn<(file: string, args: string[]) => Promise<{ stdout: string }>>(),
);
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => undefined, { [Symbol.for('nodejs.util.promisify.custom')]: run }),
}));

describe('recovery experiment', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockImplementation(async (_file, args) => {
      if (args[0] === 'compose') return { stdout: 'worker-id\n' };
      if (args[0] === 'inspect') {
        return { stdout: '{"Name":"unless-stopped","MaximumRetryCount":0}' };
      }
      return { stdout: '' };
    });
  });

  it('restores the selected worker restart policy after an intentional kill', async () => {
    const { restore } = await stopContainer('chaos', 'span-consumer', true);
    expect(run.mock.calls.slice(-2).map(([, args]) => args)).toEqual([
      ['update', '--restart', 'no', 'worker-id'],
      ['kill', 'worker-id'],
    ]);
    await restore();
    expect(run.mock.calls.slice(-2).map(([, args]) => args)).toEqual([
      ['update', '--restart', 'unless-stopped', 'worker-id'],
      ['start', 'worker-id'],
    ]);
  });
});

describe('benchmark counter deltas', () => {
  it('sums an uninterrupted counter interval', () => {
    expect(counterDelta([15, 20, 20, 45])).toBe(30);
  });

  it('withholds deltas across downtime or resets even if the final counter is higher', () => {
    expect(counterDelta([15, null, 45])).toBeNull();
    expect(counterDelta([15, 20, 3, 45])).toBeNull();
  });
});
