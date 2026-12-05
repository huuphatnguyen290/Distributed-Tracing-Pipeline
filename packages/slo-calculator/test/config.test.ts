import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '@tracepulse/configuration';
import { parseSloFile } from '../src/config.js';

const valid = {
  slos: [
    {
      name: 'checkout-availability',
      service: 'api-gateway',
      route: '/api/checkout',
      objective: 0.999,
      period: '30d',
      type: 'availability',
    },
    {
      name: 'checkout-latency',
      service: 'api-gateway',
      objective: 0.99,
      thresholdMs: 300,
      type: 'latency',
    },
  ],
  alerting: {
    alerts: [
      { severity: 'critical', longWindow: '1h', shortWindow: '5m', burnRateThreshold: 14.4 },
    ],
  },
};

describe('SLO configuration', () => {
  it('parses durations and applies defaults', () => {
    const file = parseSloFile(valid);
    expect(file.slos[0]!.period).toBe(30 * 86_400_000);
    expect(file.slos[1]!.period).toBe(30 * 86_400_000);
    expect(file.alerting.fastAlert).toMatchObject({
      shortWindowSeconds: 30,
      burnRateThreshold: 20,
      minimumRequests: 50,
    });
    expect(file.alerting.alerts[0]).toMatchObject({
      longWindow: 3_600_000,
      shortWindow: 300_000,
      minimumRequests: 20,
    });
  });

  it('rejects invalid definitions with their path', () => {
    const bad = {
      slos: [
        { name: 'Bad Name', service: 'x', objective: 1.5, type: 'availability' },
        { name: 'lat', service: 'x', objective: 0.99, type: 'latency' },
      ],
      alerting: {
        alerts: [
          { severity: 'critical', longWindow: '5m', shortWindow: '1h', burnRateThreshold: 2 },
        ],
      },
    };
    try {
      parseSloFile(bad);
      expect.fail('expected a configuration error');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const paths = (error as ConfigurationError).issues.map((i) => i.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          'slos.0.name',
          'slos.0.objective',
          'slos.1.thresholdMs',
          'alerting.alerts.0.shortWindow',
        ]),
      );
    }
  });

  it('requires unique SLO names', () => {
    expect(() => parseSloFile({ slos: [valid.slos[0], valid.slos[0]] })).toThrow(/unique/);
  });
});

describe('repository SLO configuration', () => {
  it('configs/slo-rules.yaml is valid', async () => {
    const { loadSloFile } = await import('../src/config.js');
    const file = loadSloFile(`${__dirname}/../../../configs/slo-rules.yaml`);
    expect(file.slos.map((s) => s.name)).toContain('checkout-availability');
    expect(file.alerting.alerts.map((a) => a.severity)).toEqual(['critical', 'high', 'warning']);
  });
});
