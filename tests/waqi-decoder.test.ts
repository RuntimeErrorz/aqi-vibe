import { describe, it, expect } from 'vitest';
import { decodeWaqiObsSeries, build24HourPointsFromWaqiObs } from '@/lib/services/waqi-decoder';

describe('WAQI Delta Observation Decoder', () => {
  it('decodes prefix-sum delta series in chronological order', () => {
    const series = decodeWaqiObsSeries({
      s: '2026-10-07 15:00:00',
      d: 3600,
      m: 1,
      v: [50, -10, 5], // t=15:00 -> 50, t=14:00 -> 40, t=13:00 -> 45
    });

    expect(series).toHaveLength(3);
    expect(series.map((p) => p.value)).toEqual([45, 40, 50]);
    expect(series[0].timestamp).toBeLessThan(series[1].timestamp);
    expect(series[1].timestamp).toBeLessThan(series[2].timestamp);
  });

  it('builds consistent US and CN hourly points without double-converting IAQI', () => {
    const obs = {
      pm25: {
        s: '2026-10-07 15:00:00',
        d: 3600,
        m: 1,
        v: [50, 0, 50], // 15:00 -> 50, 14:00 -> 50, 13:00 -> 100
      },
      o3: {
        s: '2026-10-07 15:00:00',
        d: 3600,
        m: 1,
        v: [30, 0, 0],
      },
    };

    const usPoints = build24HourPointsFromWaqiObs(obs, 'US');
    const cnPoints = build24HourPointsFromWaqiObs(obs, 'CN');

    expect(usPoints).toHaveLength(3);
    // Latest point (15:00): WAQI PM2.5 IAQI 50 decodes via EPA 2012 -> 12.0 ug/m3,
    // then re-evaluates under platform EPA 2024 -> 56 (aligning server decoder with client TrendChart)
    expect(usPoints[2].pm25).toBe(12.0);
    expect(usPoints[2].aqi).toBe(56);
    // Same physical mass concentration (12.0 ug/m3) under CN HJ 633-2012 §4.1 -> PM2.5 IAQI ceil(17.14) = 18, O3 IAQI 20
    expect(cnPoints[2].pm25).toBe(12.0);
    expect(cnPoints[2].iaqi?.pm25).toBe(18);
    expect(cnPoints[2].aqi).toBe(20);
  });
});
