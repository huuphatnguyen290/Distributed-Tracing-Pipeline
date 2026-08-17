import { describe, expect, it, vi } from 'vitest';
import { backoffDelay, retryWithBackoff, RetryExhaustedError } from '../src/retry.js';

describe('backoffDelay', () => {
  it('doubles per attempt and caps at the maximum', () => {
    expect(backoffDelay(1, 100, 1000)).toBe(100);
    expect(backoffDelay(2, 100, 1000)).toBe(200);
    expect(backoffDelay(4, 100, 1000)).toBe(800);
    expect(backoffDelay(5, 100, 1000)).toBe(1000);
  });

  it('keeps jittered delays inside the expected range', () => {
    expect(backoffDelay(3, 100, 1000, 0.5, () => 0)).toBe(200);
    expect(backoffDelay(3, 100, 1000, 0.5, () => 1)).toBe(400);
  });
});

describe('retryWithBackoff', () => {
  it('returns the first successful result', async () => {
    const op = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('ok');
    await expect(
      retryWithBackoff(op, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1 }),
    ).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('stops immediately on non-retryable errors', async () => {
    const op = vi.fn().mockRejectedValue(new Error('fatal'));
    await expect(
      retryWithBackoff(op, {
        attempts: 5,
        baseDelayMs: 1,
        maxDelayMs: 1,
        isRetryable: () => false,
      }),
    ).rejects.toBeInstanceOf(RetryExhaustedError);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('reports each retry', async () => {
    const onRetry = vi.fn();
    const op = vi.fn().mockRejectedValue(new Error('down'));
    await expect(
      retryWithBackoff(op, { attempts: 3, baseDelayMs: 1, maxDelayMs: 2, onRetry }),
    ).rejects.toThrow('gave up after 3 attempts: down');
    expect(onRetry).toHaveBeenCalledTimes(2);
  });
});
