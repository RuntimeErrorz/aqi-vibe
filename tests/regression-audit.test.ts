import { describe, it, expect, vi } from 'vitest';
import worker from '../worker';
import { evaluateAQI, calculatePM25AQI } from '@/lib/aqi-calculator';
import { aggregateCompositeRecord } from '@/lib/services/composite-aggregator';
import {
  buildRankingSnapshotFromDraft,
  extractBestWaqiStationIdxFromDraft,
  extractStationsFromRankingDraft,
  RANKING_DRAFT_KEY,
  runRankingCronBatch,
  KVNamespaceLike,
} from '@/lib/services/cf-ranking-engine';
import { getHotPackKey, readHotCityFromKV, runHotCitiesCronPack } from '@/lib/services/cf-hot-cities';
import { fetchEdgeCityRealtimePayload } from '@/lib/services/cf-city-realtime';
import {
  buildHourlyRingPointFromStations,
  composeHourlyTrendWithRing,
  upsertHourlyRingPoints,
} from '@/lib/services/hourly-ring';
import { getRealtimeChainForCountry, DataSourceOrchestrator, filterAndRankStationsForCity } from '@/lib/datasources/orchestrator';
import { filterStationsForCity } from '@/lib/services/geo-filter';
import { ProviderRegistry } from '@/lib/datasources/registry';
import { fetch24HourHourlyTrend } from '@/lib/services/realtime-trend';
import {
  clearQWeatherTagTracker,
  clearQWeatherWeatherCooldown,
  isQWeatherWeatherCoolingDown,
  qweatherProvider,
  seedQWeatherContentTag,
  trackQWeatherContentTag,
} from '@/lib/datasources/providers/qweather.provider';
import { computeFreshness, formatDelayBadge } from '@/lib/datasources/freshness';
import { normalizePollutantUnit } from '@/lib/datasources/units';
import { openaqProvider } from '@/lib/datasources/providers/openaq.provider';
import { openMeteoProvider } from '@/lib/datasources/providers/openmeteo.provider';
import { waqiProvider } from '@/lib/datasources/providers/waqi.provider';
import { getAllAvailableHistoryYears } from '@/lib/services/history-data';
import { build24HourPointsFromWaqiObs, extractWaqiObsFromJson } from '@/lib/services/waqi-decoder';
import { CITIES_REGISTRY, findCity, searchCities } from '@/lib/constants/cities';
import { encodeWaqiTarget, escapeHtml, mergeWeatherInfo, parseWaqiTokens } from '@/lib/utils/common';
import {
  resolveInitialActiveCityId,
  DEFAULT_FAVORITE_CITY_ID,
  reorderWatchlistIds,
} from '@/components/StandardContext';
import {
  computeDisplacedSlotIndex,
  resolveTargetSlotIndex,
  SlotRect,
} from '@/components/WatchlistSortableGrid';
import {
  enhanceEChartTooltipOption,
  shouldDismissOnTouchClick,
} from '@/components/ResponsiveEChart';
import type { AirQualityRecord } from '@/lib/types';
import type { ProviderRuntimeContext } from '@/lib/datasources/types';

const dummyAssets = { fetch: async () => new Response('Not Found', { status: 404 }) };

describe('Codebase Audit Regression Guards', () => {
  it('preserves Open-Meteo weather values when primary record carries undefined weather keys', () => {
    const merged = mergeWeatherInfo(
      { temp: 18.5, humidity: 64, windSpeed: 2.3, pressure: 1013.2 },
      { temp: undefined, humidity: undefined, windSpeed: undefined, pressure: undefined }
    );
    expect(merged).toEqual({ temp: 18.5, humidity: 64, windSpeed: 2.3, pressure: 1013.2 });

    const partial = mergeWeatherInfo(
      { temp: 18.5, humidity: 64, windSpeed: 2.3, pressure: 1013.2 },
      { temp: 20.1, humidity: undefined }
    );
    expect(partial).toEqual({ temp: 20.1, humidity: 64, windSpeed: 2.3, pressure: 1013.2 });
  });

  it('validates Worker /api/waqi-hourly idx, /api/forecast coords, and CORS OPTIONS preflight', async () => {
    // Reject path traversal / non-numeric idx
    const badIdx = await worker.fetch(
      new Request('https://aqi.example.com/api/waqi-hourly?idx=../../etc/passwd'),
      { ASSETS: dummyAssets }
    );
    expect(badIdx.status).toBe(400);

    // Reject empty lat/lon instead of coercing "" to (0, 0) Null Island
    const emptyCoords = await worker.fetch(
      new Request('https://aqi.example.com/api/forecast?lat=&lon='),
      { ASSETS: dummyAssets }
    );
    expect(emptyCoords.status).toBe(400);

    // Reject out-of-range coordinates
    const oobCoords = await worker.fetch(
      new Request('https://aqi.example.com/api/forecast?lat=999&lon=200'),
      { ASSETS: dummyAssets }
    );
    expect(oobCoords.status).toBe(400);

    // Uniform OPTIONS preflight across /api/*
    const preflight = await worker.fetch(
      new Request('https://aqi.example.com/api/waqi/bounds', { method: 'OPTIONS' }),
      { ASSETS: dummyAssets }
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('short-circuits runRankingCronBatch with 0 subrequests when WAQI_TOKENS is empty', async () => {
    let fetchCalls = 0;
    const kv: KVNamespaceLike = {
      get: async () => null,
      put: async () => {},
    };
    const summary = await runRankingCronBatch(
      kv,
      [],
      0,
      Date.now(),
      (async () => {
        fetchCalls++;
        return new Response('{}', { status: 200 });
      }) as typeof fetch
    );
    expect(fetchCalls).toBe(0);
    expect(summary.subrequestsUsed).toBe(0);
    expect(summary.slicesRequested).toBe(0);
  });

  it('preserves offline badge semantics in aggregateCompositeRecord when no live stations exist', () => {
    const chengdu = findCity('cn-chengdu')!;
    const offlineBase: AirQualityRecord = {
      id: chengdu.id,
      name: chengdu.nameZh,
      nameEn: chengdu.nameEn,
      country: chengdu.country,
      isDomestic: true,
      isOffline: true,
      latitude: chengdu.latitude,
      longitude: chengdu.longitude,
      updateTime: '2026-11-26 12:00:00',
      pollutants: { pm25: 35 },
      iaqi: { pm25: 100 },
      evaluationCN: {
        aqi: 50,
        level: '优',
        levelEn: 'Excellent',
        color: '#64748b',
        textColor: '#ffffff',
        primaryPollutant: 'pm25',
        primaryPollutantName: 'PM2.5 (细颗粒物)',
        healthAdvice: '',
        standard: 'CN',
        isOffline: true,
      },
      evaluationUS: {
        aqi: 99,
        level: '良',
        levelEn: 'Moderate',
        color: '#64748b',
        textColor: '#ffffff',
        primaryPollutant: 'pm25',
        primaryPollutantName: 'PM2.5 (细颗粒物)',
        healthAdvice: '',
        standard: 'US',
        isOffline: true,
      },
    };

    const comp = aggregateCompositeRecord(offlineBase, [], chengdu, 'CN', false);
    expect(comp.isOffline).toBe(true);
    expect(comp.evaluationCN.isOffline).toBe(true);
    expect(comp.evaluationCN.color).toBe('#64748b');
    expect(comp.evaluationUS.isOffline).toBe(true);
    expect(comp.evaluationUS.color).toBe('#64748b');
    expect(comp.compositeStationCount).toBe(0);
  });

  it('handles missing PM2.5 in onlyPm25 mode and ultra-clean positive concentrations accurately', () => {
    const noDataPm25 = evaluateAQI({}, 'CN', true);
    expect(noDataPm25.aqi).toBe(0);
    expect(noDataPm25.level).toBe('暂无数据');
    expect(noDataPm25.primaryPollutantName).toBe('暂无');

    // Ultra-clean positive measurement should be >= 1 ("优"), never misclassified as 0 ("暂无数据")
    expect(calculatePM25AQI(0.1, 'CN')).toBe(1);
    const ultraClean = evaluateAQI({ pm25: 0.1 }, 'CN', true);
    expect(ultraClean.aqi).toBe(1);
    expect(ultraClean.level).toBe('优');
  });

  it('allows QWeather dynamic JWT without optional developerId and does not fabricate forecast spread', async () => {
    const ctx: ProviderRuntimeContext = {
      env: {
        qweatherHost: 'https://test.qweatherapi.com',
        qweatherProjectId: 'PROJ1',
        qweatherCredentialId: 'CRED1',
        qweatherPrivateKey: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            days: [
              {
                forecastStartTime: '2026-11-28T00:00Z',
                pollutants: [{ code: 'pm2p5', concentration: { value: 25, unit: 'μg/m³' } }],
              },
            ],
          }),
          { status: 200 }
        )) as typeof fetch,
      nowMs: Date.parse('2026-11-27T08:00:00Z'),
      isServer: true,
    };

    expect(qweatherProvider.isAvailable(ctx)).toBe(true);

    const apiKeyCtx: ProviderRuntimeContext = {
      ...ctx,
      env: { qweatherHost: 'https://test.qweatherapi.com', qweatherApiKey: 'key' },
    };
    const forecast = await qweatherProvider.forecast!.fetch5DayForecast(30.65, 104.06, apiKeyCtx);
    expect(forecast?.list[0]).toEqual({ day: '2026-11-28', avg: 25, min: 25, max: 25 });
  });

  it('keeps newest OpenAQ sensor measurement per parameter and omits unmeasured o3 in hourly trends', async () => {
    const nyc = findCity('gl-newyork')!;
    const nowMs = Date.parse('2026-11-27T10:00:00Z');
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/locations?')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 88,
                name: 'NY Multi-Sensor',
                isMonitor: true,
                coordinates: { latitude: 40.71, longitude: -74.0 },
                datetimeLast: { utc: '2026-11-27T09:00:00Z' },
                sensors: [
                  { id: 1, parameter: { name: 'pm25', units: 'µg/m³' } },
                  { id: 2, parameter: { name: 'pm25', units: 'µg/m³' } },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/locations/88/latest')) {
        return new Response(
          JSON.stringify({
            results: [
              // Newer reading comes FIRST, older reading comes SECOND -> newer (12.0) must win!
              { sensorsId: 1, value: 12.0, datetime: { utc: '2026-11-27T09:00:00Z' } },
              { sensorsId: 2, value: 99.0, datetime: { utc: '2026-11-27T05:00:00Z' } },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            { value: 10, parameter: { units: 'µg/m³' }, period: { datetimeTo: { utc: '2026-11-27T07:00:00Z' } } },
            { value: 11, parameter: { units: 'µg/m³' }, period: { datetimeTo: { utc: '2026-11-27T08:00:00Z' } } },
            { value: 12, parameter: { units: 'µg/m³' }, period: { datetimeTo: { utc: '2026-11-27T09:00:00Z' } } },
          ],
        }),
        { status: 200 }
      );
    };

    const ctx: ProviderRuntimeContext = {
      env: { openaqApiKey: 'test' },
      fetchImpl: mockFetch,
      nowMs,
      isServer: true,
    };

    const snap = await openaqProvider.realtime!.fetchCitySnapshot(nyc, ctx);
    expect(snap?.stations[0].pollutants.pm25).toBe(12.0);

    const trend = await openaqProvider.hourlyTrend!.fetchHourlyTrend({ city: nyc, standard: 'US' }, ctx);
    expect(trend?.points[0].o3).toBeUndefined();
  });

  it('keeps Taiwan cities uniformly isDomestic=true and boosts valid US major cities on country search', () => {
    const twCities = CITIES_REGISTRY.filter((c) => c.country === 'TW');
    expect(twCities.length).toBeGreaterThan(0);
    expect(twCities.every((c) => c.isDomestic === true)).toBe(true);

    const usResults = searchCities('美国', 5);
    expect(usResults[0].id).toBe('gl-newyork');
    expect(usResults.slice(0, 3).map((c) => c.id)).toEqual([
      'gl-newyork',
      'gl-losangeles',
      'gl-chicago',
    ]);
  });

  it('encodes WAQI targets preserving leading @ and escapes HTML safely', () => {
    expect(encodeWaqiTarget('@1451')).toBe('@1451');
    expect(encodeWaqiTarget('@-99')).toBe('@-99');
    expect(encodeWaqiTarget('beijing')).toBe('beijing');
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  });

  it('refuses to cache WAQI HTTP 200 business error payloads and snaps bounds outward', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/feed/')) {
        return new Response(JSON.stringify({ status: 'error', data: 'Over quota' }), { status: 200 });
      }
      if (url.includes('/v2/map/bounds')) {
        expect(url).toContain('latlng=30.10,103.95,31.25,105.15');
        return new Response(JSON.stringify({ status: 'ok', data: [] }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    try {
      const errFeed = await worker.fetch(
        new Request('https://aqi.example.com/api/waqi/feed?target=@1451'),
        { ASSETS: dummyAssets, WAQI_TOKENS: 'tok1' }
      );
      expect(errFeed.status).toBe(200);
      expect(errFeed.headers.get('Cache-Control')).toBe('no-store');

      const okBounds = await worker.fetch(
        new Request('https://aqi.example.com/api/waqi/bounds?latlng=30.123456,103.987654,31.234567,105.123456'),
        { ASSETS: dummyAssets, WAQI_TOKENS: 'tok1' }
      );
      expect(okBounds.status).toBe(200);
      expect(okBounds.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=60');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns Cache-Control: no-store when /api/forecast yields an empty list', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({}), { status: 500 });
    });
    try {
      const res = await worker.fetch(
        new Request('https://aqi.example.com/api/forecast?lat=39.9&lon=116.4'),
        { ASSETS: dummyAssets }
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { list: unknown[] };
      expect(body.list).toEqual([]);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects stale reused hot cities in readHotCityFromKV even when pack updatedAtMs is fresh', async () => {
    const nowMs = Date.parse('2026-11-27T12:00:00Z');
    const packKey = getHotPackKey(8); // Pack 8 contains cn-beijing
    const kv: KVNamespaceLike = {
      async get(key) {
        if (key !== packKey) return null;
        return JSON.stringify({
          packIndex: 8,
          updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
          updatedAtMs: nowMs - 5 * 60_000, // Pack looks fresh (5 min ago)
          cities: {
            'cn-beijing': {
              success: true,
              cityId: 'cn-beijing',
              updatedAt: new Date(nowMs - 110 * 60_000).toISOString(), // Individual city is 110 min old (> 90 min limit)
            },
          },
        });
      },
      async put() {},
    };

    const result = await readHotCityFromKV(kv, 'cn-beijing', nowMs);
    expect(result).toBeNull();
  });

  it('recomputes live delay dynamically in formatDelayBadge and preserves newer QWeather tag on seed', () => {
    const obsMs = Date.parse('2026-11-27T08:00:00Z');
    const nowMs = Date.parse('2026-11-27T10:30:00Z'); // 150 min elapsed
    const badge = formatDelayBadge(
      {
        observedAtMs: obsMs,
        observedAtIso: new Date(obsMs).toISOString(),
        delayMinutes: 15, // Frozen at cache creation time
        isStale: false,
        fetchedAtMs: obsMs + 15 * 60_000,
      },
      nowMs
    );
    expect(badge).not.toBeNull();
    expect(badge!.severity).toBe('severe');

    clearQWeatherTagTracker();
    trackQWeatherContentTag('cn-beijing', 'tag-new', nowMs);
    // Old KV seed must NOT overwrite the newer tag already observed in this isolate
    seedQWeatherContentTag('cn-beijing', 'tag-old', obsMs);
    const next = trackQWeatherContentTag('cn-beijing', 'tag-new', nowMs + 60_000);
    expect(next.contentTag).toBe('tag-new');
    expect(next.unchangedMinutes).toBe(1);
    clearQWeatherTagTracker();
  });

  it('drops stations in buildRankingSnapshotFromDraft whose observed time ot exceeds 6 hours', () => {
    const nowMs = Date.parse('2026-11-27T12:00:00Z');
    const snapshot = buildRankingSnapshotFromDraft(
      {
        updatedAt: nowMs,
        lastBatch: 7,
        cities: {
          'cn-beijing': {
            '1451': {
              a: 50,
              p: 12,
              d: 2.1,
              n: '北京旧站',
              t: nowMs - 30 * 60_000, // Scraped 30m ago (< 2h TTL)
              ot: nowMs - 7 * 60 * 60_000, // Observed 7h ago (> 6h zombie threshold)
            },
          },
        },
      },
      nowMs
    );
    expect(snapshot.totalCities).toBe(0);
  });

  it('throws typed HTTP 429 on WAQI HTTP 200 Over quota and OpenAQ latest 429 so circuit breakers trip', async () => {
    const beijing = findCity('cn-beijing')!;
    const waqiCtx: ProviderRuntimeContext = {
      env: { waqiTokens: ['tok1'] },
      fetchImpl: async () => new Response(JSON.stringify({ status: 'error', data: 'Over quota' }), { status: 200 }),
      nowMs: Date.parse('2026-11-27T12:00:00Z'),
      isServer: true,
    };
    await expect(waqiProvider.realtime!.fetchCitySnapshot(beijing, waqiCtx)).rejects.toMatchObject({
      status: 429,
    });

    const nyc = findCity('gl-newyork')!;
    const openaqCtx: ProviderRuntimeContext = {
      env: { openaqApiKey: 'key1' },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/locations?')) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 99,
                  name: 'NYC Station',
                  isMonitor: true,
                  coordinates: { latitude: 40.71, longitude: -74.0 },
                  datetimeLast: { utc: '2026-11-27T11:30:00Z' },
                  sensors: [{ id: 1, parameter: { name: 'pm25', units: 'µg/m³' } }],
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response('Too Many Requests', { status: 429 });
      },
      nowMs: Date.parse('2026-11-27T12:00:00Z'),
      isServer: true,
    };
    await expect(openaqProvider.realtime!.fetchCitySnapshot(nyc, openaqCtx)).rejects.toMatchObject({
      status: 429,
    });
  });

  it('decodes non-PM2.5 WAQI hourly series (PM10/O3-only stations) without dropping the chart', () => {
    const pts = build24HourPointsFromWaqiObs(
      {
        o3: {
          s: '2026-11-27 12:00:00',
          d: 3600,
          m: 1,
          v: [45, -5, -10],
        },
      },
      'US',
      480
    );
    expect(pts.length).toBe(3);
    expect(pts[0].aqi).toBeGreaterThan(0);
    expect(pts[0].o3).toBeGreaterThan(0);
    expect(pts[0].pm25).toBe(0);
  });

  it('sets Cache-Control: no-store on all Worker 4xx/5xx error responses', async () => {
    const missingCity = await worker.fetch(
      new Request('https://aqi.example.com/api/city-realtime'),
      { ASSETS: dummyAssets }
    );
    expect(missingCity.status).toBe(400);
    expect(missingCity.headers.get('Cache-Control')).toBe('no-store');

    const badBounds = await worker.fetch(
      new Request('https://aqi.example.com/api/waqi/bounds?latlng=invalid'),
      { ASSETS: dummyAssets }
    );
    expect(badBounds.status).toBe(400);
    expect(badBounds.headers.get('Cache-Control')).toBe('no-store');

    const noTokenTile = await worker.fetch(
      new Request('https://aqi.example.com/api/waqi/tile/5/10/10.png'),
      { ASSETS: dummyAssets }
    );
    expect(noTokenTile.status).toBe(503);
    expect(noTokenTile.headers.get('Cache-Control')).toBe('no-store');
  });

  it('propagates 429/401 breaker errors from forecast providers instead of swallowing them', async () => {
    const beijing = findCity('cn-beijing')!;
    const nowMs = Date.parse('2026-11-27T12:00:00Z');

    await expect(
      waqiProvider.forecast!.fetch5DayForecast(
        beijing.latitude,
        beijing.longitude,
        {
          env: { waqiTokens: ['tok1'] },
          fetchImpl: async () => new Response(JSON.stringify({ status: 'error', data: 'Over quota' }), { status: 200 }),
          nowMs,
          isServer: true,
        },
        beijing
      )
    ).rejects.toMatchObject({ status: 429 });

    await expect(
      qweatherProvider.forecast!.fetch5DayForecast(beijing.latitude, beijing.longitude, {
        env: { qweatherHost: 'https://test.qweatherapi.com', qweatherApiKey: 'bad' },
        fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
        nowMs,
        isServer: true,
      })
    ).rejects.toMatchObject({ status: 401 });

    await expect(
      openMeteoProvider.forecast!.fetch5DayForecast(beijing.latitude, beijing.longitude, {
        env: {},
        fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
        nowMs,
        isServer: true,
      })
    ).rejects.toMatchObject({ status: 429 });
  });

  it('exposes full 2014+ historical archive years dynamically in getAllAvailableHistoryYears', () => {
    const years = getAllAvailableHistoryYears();
    expect(years).toContain(2014);
    expect(years).toContain(2025);
    expect(years[0]).toBeGreaterThanOrEqual(2025);
  });

  it('keeps full 6-pollutant evaluationCN/US uncontaminated in aggregateCompositeRecord when onlyPm25=false', () => {
    const chengdu = findCity('cn-chengdu')!;
    const base: AirQualityRecord = {
      id: chengdu.id,
      name: chengdu.nameZh,
      nameEn: chengdu.nameEn,
      country: chengdu.country,
      isDomestic: true,
      latitude: chengdu.latitude,
      longitude: chengdu.longitude,
      updateTime: '2026-11-27 12:00:00',
      pollutants: { pm25: 9.0, o3: 240 },
      iaqi: { pm25: 50, o3: 220 },
      evaluationCN: evaluateAQI({ pm25: 9.0, o3: 240 }, 'CN', false),
      evaluationUS: evaluateAQI({ pm25: 9.0, o3: 240 }, 'US', false),
    };
    const comp = aggregateCompositeRecord(base, [], chengdu, 'US', false);
    expect(comp.evaluationUS.primaryPollutant).toBe('o3');
    expect(comp.evaluationUS.aqi).toBeGreaterThan(200);
    // Downstream UI in onlyPm25 mode computes PM2.5-only dynamically without mutating stored evaluationUS
    expect(evaluateAQI({ pm25: comp.pollutants.pm25 }, 'US', true).aqi).toBe(50);
  });

  it('routes Taiwan realtime to WAQI-first and keeps hourlyTrend WAQI-first for city views while honoring explicit OpenAQ station drilldown', async () => {
    expect(getRealtimeChainForCountry('TW')).toEqual(['waqi', 'qweather', 'openaq']);

    const calls: string[] = [];
    const registry = new ProviderRegistry();
    const mkTrend = (id: 'waqi' | 'openaq') => ({
      id,
      name: id,
      shortName: id,
      tier: 'ground-official' as const,
      supportedCountries: '*' as const,
      supportsBrowserDirect: true,
      isAvailable: () => true,
      hourlyTrend: {
        async fetchHourlyTrend() {
          calls.push(id);
          return {
            points: [
              { hour: '01:00', aqi: 30, pm25: 10 },
              { hour: '02:00', aqi: 32, pm25: 11 },
              { hour: '03:00', aqi: 35, pm25: 12 },
            ],
            isReal: true,
            providerId: id,
            providerName: id,
            source: id,
          };
        },
      },
    });
    registry.register(mkTrend('waqi'));
    registry.register(mkTrend('openaq'));
    const orch = new DataSourceOrchestrator(registry);
    const ctx: ProviderRuntimeContext = {
      env: {},
      fetchImpl: fetch,
      nowMs: Date.parse('2026-11-27T08:00:00Z'),
      isServer: true,
    };

    const taipei = findCity('gl-taipei')!;
    const cityRes = await orch.fetchHourlyTrend(
      { city: taipei, preferredProviderId: 'openaq', standard: 'US' },
      ctx
    );
    expect(cityRes.providerId).toBe('waqi');
    expect(calls).toEqual(['waqi']);

    // Explicit single OpenAQ station drilldown still routes directly to OpenAQ first
    calls.length = 0;
    const stationRes = await orch.fetchHourlyTrend(
      { city: taipei, preferredProviderId: 'openaq', stationRawId: '12345', standard: 'US' },
      ctx
    );
    expect(stationRes.providerId).toBe('openaq');
    expect(calls).toEqual(['openaq']);
  });

  it('uses 0-hop waqiStationIdxHint in waqiProvider.hourlyTrend and extracts freshest official idx from ranking:draft', async () => {
    const nowMs = Date.parse('2026-11-27T08:00:00Z');
    const draftCities = {
      'cn-beijing': {
        '-99999': { a: 50, p: 12, d: 0.5, n: 'Community', t: nowMs - 60_000, ot: nowMs - 60_000 },
        '1451': { a: 60, p: 16, d: 3.2, n: 'Official Near', t: nowMs - 60_000, ot: nowMs - 60_000 },
        '1452': { a: 62, p: 17, d: 8.5, n: 'Official Far', t: nowMs - 60_000, ot: nowMs - 60_000 },
      },
    };
    expect(extractBestWaqiStationIdxFromDraft(draftCities, 'cn-beijing', nowMs)).toBe(1451);

    const beijing = findCity('cn-beijing')!;
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('api2.waqi.info/api/token/1451')) {
        return new Response(JSON.stringify({ rxs: { obs: [{ msg: { token: 't1' } }] } }), { status: 200 });
      }
      if (url.includes('api2.waqi.info/api/feed/@1451/aqi.json')) {
        return new Response(
          JSON.stringify({
            rxs: { obs: [{ msg: { obs: { pm25: { s: '2026-11-27 15:00:00', d: 3600, m: 1, v: [50, -5, 4, 2] } } } }] },
          }),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const res = await waqiProvider.hourlyTrend!.fetchHourlyTrend(
      { city: beijing, waqiStationIdxHint: 1451, standard: 'US' },
      { env: { waqiTokens: ['tok'] }, fetchImpl: mockFetch, nowMs, isServer: true }
    );
    expect(res?.isReal).toBe(true);
    expect(res?.points.length).toBe(4);
    // Zero api.waqi.info slug/bounds lookup calls were needed!
    expect(requestedUrls.some((u) => u.includes('api.waqi.info'))).toBe(false);
  });

  it('strips stale prewarmed hourlyTrend (>90m) in readHotCityFromKV while keeping fresh city snapshot', async () => {
    const nowMs = Date.parse('2026-11-27T10:00:00Z');
    const beijing = findCity('cn-beijing')!;
    const kvStore = new Map<string, string>();
    const kv: KVNamespaceLike = {
      get: async (k) => kvStore.get(k) ?? null,
      put: async (k, v) => {
        kvStore.set(k, v);
      },
    };
    const packKey = getHotPackKey(8); // cn-beijing is in Pack 8
    await kv.put(
      packKey,
      JSON.stringify({
        packIndex: 8,
        updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
        updatedAtMs: nowMs - 10 * 60_000,
        cities: {
          'cn-beijing': {
            success: true,
            cityId: 'cn-beijing',
            baseRecord: { id: 'cn-beijing', name: beijing.nameZh },
            stations: [],
            compositeRecord: { id: 'cn-beijing-composite', name: beijing.nameZh },
            totalOfficialStations: 1,
            sampledStations: 1,
            updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
            waqiStationIdx: 1451,
            hourlyTrend: {
              points: [
                { hour: '01:00', aqi: 30, pm25: 10 },
                { hour: '02:00', aqi: 31, pm25: 11 },
                { hour: '03:00', aqi: 32, pm25: 12 },
              ],
              isReal: true,
              source: 'WAQI',
            },
            hourlyTrendUpdatedAtMs: nowMs - 7 * 60 * 60_000, // 7h old > 6h HOURLY_CACHE_MAX_AGE_MS cap!
          },
        },
      })
    );

    const res = await readHotCityFromKV(kv, 'cn-beijing', nowMs);
    expect(res?.success).toBe(true);
    expect(res?.waqiStationIdx).toBe(1451);
    expect(res?.hourlyTrend).toBeUndefined();
  });

  it('rescues failed /api/hourly-trend via immediate hedged browser-direct fallback when waqiStationIdx is provided', async () => {
    const origWindow = (globalThis as any).window;
    const origFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    try {
      (globalThis as any).window = { location: { origin: 'https://aqi.example.com' } };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes('/api/hourly-trend')) {
          return new Response('Gateway Timeout', { status: 502 });
        }
        if (url.includes('api2.waqi.info/api/token/1451')) {
          return new Response(JSON.stringify({ rxs: { obs: [{ msg: { token: 'direct-tok' } }] } }), {
            status: 200,
          });
        }
        if (url.includes('api2.waqi.info/api/feed/@1451/aqi.json')) {
          return new Response(
            JSON.stringify({
              rxs: { obs: [{ msg: { obs: { pm25: { s: '2026-11-27 15:00:00', d: 3600, m: 1, v: [40, 2, -1, 3] } } } }] },
            }),
            { status: 200 }
          );
        }
        return new Response('Not Found', { status: 404 });
      }) as typeof fetch;

      const res = await fetch24HourHourlyTrend(39.9, 116.4, 'CN', undefined, {
        cityId: 'cn-beijing',
        waqiStationIdx: 1451,
      });
      expect(res.isReal).toBe(true);
      expect(res.points.length).toBe(4);
      // Query string must be standard-agnostic (no &standard= splitting Edge Cache)
      expect(fetchedUrls[0]).toContain('/api/hourly-trend?city=cn-beijing&waqiIdx=1451');
      expect(fetchedUrls[0]).not.toContain('standard=');
      expect(fetchedUrls.some((u) => u.includes('api2.waqi.info/api/feed/@1451'))).toBe(true);
    } finally {
      (globalThis as any).window = origWindow;
      globalThis.fetch = origFetch;
    }
  });

  it('strips expired (>6h) or past-day forecast5Day in readHotCityFromKV while serving valid future forecasts', async () => {
    const nowMs = Date.parse('2026-11-27T10:00:00Z');
    const beijing = findCity('cn-beijing')!;
    const kvStore = new Map<string, string>();
    const kv: KVNamespaceLike = {
      get: async (k) => kvStore.get(k) ?? null,
      put: async (k, v) => {
        kvStore.set(k, v);
      },
    };
    const packKey = getHotPackKey(8);
    const putPack = async (forecastUpdatedAtMs: number, days: string[]) => {
      await kv.put(
        packKey,
        JSON.stringify({
          packIndex: 8,
          updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
          updatedAtMs: nowMs - 5 * 60_000,
          cities: {
            'cn-beijing': {
              success: true,
              cityId: 'cn-beijing',
              baseRecord: { id: 'cn-beijing', name: beijing.nameZh },
              stations: [],
              compositeRecord: { id: 'cn-beijing-composite', name: beijing.nameZh },
              totalOfficialStations: 1,
              sampledStations: 1,
              updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
              forecast5Day: {
                list: days.map((day) => ({ day, min: 15, max: 35, avg: 24 })),
                source: 'WAQI 官方站点扩散模型',
              },
              forecast5DayUpdatedAtMs: forecastUpdatedAtMs,
            },
          },
        })
      );
    };

    // Valid future forecast within 6h -> preserved (with past day trimmed out)
    await putPack(nowMs - 2 * 60 * 60_000, ['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']);
    const fresh = await readHotCityFromKV(kv, 'cn-beijing', nowMs);
    expect(fresh?.forecast5Day?.list.map((d) => d.day)).toEqual([
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
    ]);

    // Expired >6h -> stripped
    await putPack(nowMs - 7 * 60 * 60_000, ['2026-11-27', '2026-11-28', '2026-11-29']);
    const stale = await readHotCityFromKV(kv, 'cn-beijing', nowMs);
    expect(stale?.forecast5Day).toBeUndefined();
  });

  it('backfills empty station dropdown list for QWeather cities (e.g. Shanghai) from KV ranking:draft with 0 external calls and isolates QWeather Hero average', async () => {
    const nowMs = Date.now();
    const shanghai = findCity('cn-shanghai')!;
    const kvStore = new Map<string, string>();
    const kv: KVNamespaceLike = {
      get: async (k) => kvStore.get(k) ?? null,
      put: async (k, v) => {
        kvStore.set(k, v);
      },
    };

    // Pack 6 holds cn-shanghai; simulate QWeather snapshot where auxiliary WAQI bounds timed out (stations: [])
    const qweatherBase: AirQualityRecord = {
      id: shanghai.id,
      name: shanghai.nameZh,
      nameEn: shanghai.nameEn,
      country: 'CN',
      isDomestic: true,
      latitude: shanghai.latitude,
      longitude: shanghai.longitude,
      updateTime: new Date(nowMs - 10 * 60_000).toISOString(),
      pollutants: { pm25: 28, pm10: 44, o3: 72 },
      iaqi: { pm25: 40 },
      evaluationCN: evaluateAQI({ pm25: 28, pm10: 44, o3: 72 }, 'CN'),
      evaluationUS: evaluateAQI({ pm25: 28, pm10: 44, o3: 72 }, 'US'),
      provenance: {
        providerId: 'qweather',
        providerName: '和风天气',
        tier: 'station-grid-fusion',
      },
    };
    await kv.put(
      getHotPackKey(6),
      JSON.stringify({
        packIndex: 6,
        updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
        updatedAtMs: nowMs - 5 * 60_000,
        cities: {
          'cn-shanghai': {
            success: true,
            cityId: 'cn-shanghai',
            baseRecord: qweatherBase,
            stations: [],
            compositeRecord: qweatherBase,
            totalOfficialStations: 0,
            sampledStations: 1,
            updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
            provenance: qweatherBase.provenance,
          },
        },
      })
    );
    await kv.put(
      RANKING_DRAFT_KEY,
      JSON.stringify({
        updatedAt: nowMs - 60_000,
        lastBatch: 3,
        cities: {
          'cn-shanghai': {
            '-8888': { a: 99, p: 35, d: 0.5, n: 'Community Sensor', t: nowMs - 60_000, la: 31.23, lo: 121.47 },
            '1437': { a: 55, p: 14, d: 1.8, n: '静安监测站', t: nowMs - 60_000, la: 31.228, lo: 121.448 },
            '1438': { a: 62, p: 17, d: 4.5, n: '徐汇上师大', t: nowMs - 60_000, la: 31.165, lo: 121.412 },
          },
        },
      })
    );

    const res = await worker.fetch(
      new Request('https://aqi.example.com/api/city-realtime?city=cn-shanghai'),
      { ASSETS: dummyAssets, RANKING_KV: kv }
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.stations.length).toBe(2); // Negative community sensor excluded; official stations ordered by distance
    expect(json.stations.map((s: any) => s.uid)).toEqual([1437, 1438]);
    expect(json.stations[0].providerId).toBe('waqi');
    expect(json.stations[0].pm25).toBeUndefined(); // Never fake measured pm25 from draft AQI
    expect(json.waqiStationIdx).toBe(1437);

    // Ensure QWeather Hero average is strictly isolated from auxiliary WAQI dropdown stations
    const comp = aggregateCompositeRecord(qweatherBase, json.stations, shanghai, 'CN', false);
    expect(comp.pollutants.pm25).toBe(28);
    expect(extractStationsFromRankingDraft(undefined, shanghai, nowMs)).toEqual([]);
  });

  it('rejects api2.waqi.info 20s empty shell / nug responses in extractWaqiObsFromJson and Worker /api/waqi-hourly (zero cache poisoning)', async () => {
    // 20s rate-limit empty shell -> must return null
    expect(
      extractWaqiObsFromJson({
        dt: '20.000908s',
        rxs: { obs: [{ status: 'ok', uid: 'f123' }], status: 'ok', ver: '1' },
      })
    ).toBeNull();

    // Multi-item obs array where index 0 is {"status":"nug"} and index 1 holds real obs -> must extract index 1
    const extracted = extractWaqiObsFromJson({
      rxs: {
        obs: [
          { status: 'nug' },
          { msg: { obs: { pm25: { s: '2026-12-01 12:00:00', d: 3600, m: 1, v: [40, 2, -1] } } } },
        ],
      },
    });
    expect(extracted?.pm25?.v).toEqual([40, 2, -1]);

    // Worker /api/waqi-hourly must return 502 + no-store when upstream returns 20s empty shell
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/token/')) {
          return new Response(JSON.stringify({ rxs: { obs: [{ msg: { token: 't1' } }] } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ dt: '20.000s', rxs: { obs: [{ status: 'ok', uid: 'f1' }], status: 'ok' } }),
          { status: 200 }
        );
      }) as typeof fetch;

      const res = await worker.fetch(
        new Request('https://aqi.example.com/api/waqi-hourly?idx=1437'),
        { ASSETS: dummyAssets }
      );
      expect(res.status).toBe(502);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('computes outlier-filtered multi-station hourly ring averages, upserts up to 72h, and blends early backfill without overwriting ring hours', () => {
    const shanghai = findCity('cn-shanghai')!;
    const nowMs = Date.parse('2026-12-02T08:15:00Z');
    const hourMs = 3_600_000;
    const curBucket = Math.floor(nowMs / hourMs) * hourMs;

    const sample = buildHourlyRingPointFromStations(
      [
        {
          uid: 1437,
          providerId: 'waqi',
          lat: 31.23,
          lon: 121.45,
          aqi: '80',
          station: { name: '静安', time: '2026-12-02T08:00:00Z' },
          pollutants: { pm25: 20, pm10: 40, o3: 60 },
        },
        {
          uid: 1438,
          providerId: 'waqi',
          lat: 31.17,
          lon: 121.41,
          aqi: '85',
          station: { name: '徐汇', time: '2026-12-02T08:00:00Z' },
          pollutants: { pm25: 30, pm10: 50, o3: 80 },
        },
        // Community negative uid should be ignored when official stations exist
        {
          uid: -999,
          providerId: 'waqi',
          lat: 31.2,
          lon: 121.4,
          aqi: '300',
          station: { name: 'Community', time: '2026-12-02T08:00:00Z' },
          pollutants: { pm25: 250 },
        },
      ],
      shanghai,
      nowMs
    );
    expect(sample).not.toBeNull();
    expect(sample!.sampledStations).toBe(2);
    expect(sample!.point.pm25).toBe(25);
    expect(sample!.point.pm10).toBe(45);
    expect(sample!.point.o3).toBe(70);
    expect(sample!.point.timestampMs).toBe(curBucket);

    // Upsert deduplicates same hour bucket and trims >72h old points
    const oldPt = { ...sample!.point, timestampMs: curBucket - 80 * hourMs, pm25: 99 };
    const prevHourPt = { ...sample!.point, timestampMs: curBucket - hourMs, pm25: 22 };
    const ring = upsertHourlyRingPoints([oldPt, prevHourPt], sample!.point, nowMs);
    expect(ring.map((p) => p.pm25)).toEqual([22, 25]);

    // Compose with earlier backfill: ring points strictly override overlapping hour buckets!
    const backfill = {
      points: [
        { hour: '13:00', fullTime: '12-02 13:00', timestampMs: curBucket - 3 * hourMs, aqi: 50, pm25: 15, isReal: true },
        { hour: '14:00', fullTime: '12-02 14:00', timestampMs: curBucket - 2 * hourMs, aqi: 55, pm25: 18, isReal: true },
        // Overlapping curBucket in backfill has pm25=99 -> must be overridden by ring multi-station average (25)!
        { hour: '16:00', fullTime: '12-02 16:00', timestampMs: curBucket, aqi: 180, pm25: 99, isReal: true },
      ],
      isReal: true,
      providerId: 'waqi' as const,
      providerName: 'WAQI',
      source: 'WAQI 官方测站 72h 逐小时实测',
    };
    const composed = composeHourlyTrendWithRing({
      ringPoints: ring,
      backfillTrend: backfill,
      city: shanghai,
      nowMs,
      sampledStations: 2,
      ringProviderId: 'waqi',
    });
    expect(composed?.isReal).toBe(true);
    expect(composed?.points.map((p) => p.pm25)).toEqual([15, 18, 22, 25]);
    expect(composed?.source).toContain('2站均值');
  });

  it('enriches domestic QWeather hot-city WAQI dropdown stations with real 6-pollutant values and accumulates multi-station ring points without polluting QWeather Hero', async () => {
    const nowMs = Date.parse('2026-12-02T08:15:00Z');
    const shanghai = findCity('cn-shanghai')!;
    const kvStore = new Map<string, string>();
    const kv: KVNamespaceLike = {
      get: async (k) => kvStore.get(k) ?? null,
      put: async (k, v) => {
        kvStore.set(k, v);
      },
    };
    const fmtDay = (offsetDays: number) =>
      new Date(nowMs + offsetDays * 86_400_000).toISOString().slice(0, 10);

    // Pre-seed Pack 6 with a fresh (<50m) QWeather snapshot for Shanghai (0 QWeather fetches needed)
    const qweatherBase: AirQualityRecord = {
      id: shanghai.id,
      name: shanghai.nameZh,
      nameEn: shanghai.nameEn,
      country: 'CN',
      isDomestic: true,
      latitude: shanghai.latitude,
      longitude: shanghai.longitude,
      updateTime: new Date(nowMs - 10 * 60_000).toISOString(),
      pollutants: { pm25: 19, pm10: 32, o3: 65 },
      iaqi: { pm25: 27 },
      evaluationCN: evaluateAQI({ pm25: 19, pm10: 32, o3: 65 }, 'CN'),
      evaluationUS: evaluateAQI({ pm25: 19, pm10: 32, o3: 65 }, 'US'),
      provenance: { providerId: 'qweather', providerName: '和风天气', tier: 'station-grid-fusion' },
    };
    await kv.put(
      getHotPackKey(6),
      JSON.stringify({
        packIndex: 6,
        updatedAt: new Date(nowMs - 30 * 60_000).toISOString(),
        updatedAtMs: nowMs - 30 * 60_000,
        cities: {
          'cn-shanghai': {
            success: true,
            cityId: 'cn-shanghai',
            baseRecord: qweatherBase,
            stations: [],
            compositeRecord: qweatherBase,
            totalOfficialStations: 0,
            sampledStations: 1,
            updatedAt: new Date(nowMs - 30 * 60_000).toISOString(),
            provenance: qweatherBase.provenance,
          },
        },
      })
    );
    await kv.put(
      RANKING_DRAFT_KEY,
      JSON.stringify({
        updatedAt: nowMs - 60_000,
        lastBatch: 3,
        cities: {
          'cn-shanghai': {
            '1437': { a: 68, p: 20, d: 1.5, n: '静安监测站', t: nowMs - 60_000, la: 31.23, lo: 121.45 },
            '1438': { a: 74, p: 23, d: 4.1, n: '徐汇上师大', t: nowMs - 60_000, la: 31.17, lo: 121.41 },
          },
        },
      })
    );

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.waqi.info/feed/@1437/')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: {
              idx: 1437,
              aqi: 68,
              time: { iso: '2026-12-02T16:00:00+08:00' },
              city: { geo: [31.23, 121.45], name: '静安监测站' },
              iaqi: { pm25: { v: 68 }, pm10: { v: 35 }, o3: { v: 40 }, no2: { v: 18 } },
              forecast: {
                daily: {
                  pm25: [0, 1, 2, 3].map((d) => ({ day: fmtDay(d), min: 30, avg: 50, max: 70 })),
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('api.waqi.info/feed/@1438/')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: {
              idx: 1438,
              aqi: 74,
              time: { iso: '2026-12-02T16:00:00+08:00' },
              city: { geo: [31.17, 121.41], name: '徐汇上师大' },
              iaqi: { pm25: { v: 74 }, pm10: { v: 41 }, o3: { v: 44 }, no2: { v: 22 } },
            },
          }),
          { status: 200 }
        );
      }
      // Simulate api2.waqi.info completely rate-limited (20s empty shell)
      if (url.includes('api2.waqi.info')) {
        return new Response(JSON.stringify({ dt: '20.000s', rxs: { obs: [{ status: 'ok' }] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'error', data: 'not mocked' }), { status: 404 });
    };

    await runHotCitiesCronPack(kv, ['tok-1'], 6, nowMs, mockFetch);

    // 1. Raw KV holds internal hourlyRingPoints (even though api2 was 100% rate-limited!)
    const rawPack = JSON.parse(kvStore.get(getHotPackKey(6))!);
    const rawSh = rawPack.cities['cn-shanghai'];
    expect(rawSh.hourlyRingPoints.length).toBe(1);
    expect(rawSh.stations.length).toBe(2);
    expect(rawSh.stations[0].pm25).toBeGreaterThan(0);
    expect(rawSh.stations[0].pollutants.pm10).toBeGreaterThan(0);
    expect(rawSh.stations[1].pm25).toBeGreaterThan(0);
    expect(rawSh.forecast5Day?.list.length).toBeGreaterThanOrEqual(3);
    // QWeather Hero record remains 100% isolated (pm25 === 19, never overwritten by WAQI stations)
    expect(rawSh.compositeRecord.pollutants.pm25).toBe(19);

    // 2. readHotCityFromKV strips internal hourlyRingPoints to keep HTTP payload lean
    const publicSh = await readHotCityFromKV(kv, 'cn-shanghai', nowMs + 60_000);
    expect(publicSh?.hourlyRingPoints).toBeUndefined();
    expect(publicSh?.stations[0].pm25).toBeGreaterThan(0);
  });

  it('prioritizes URL ?city= over saved favorite and default on initial mount', () => {
    // Deep link with ?city=cn-shanghai wins regardless of favorite city
    expect(resolveInitialActiveCityId('?city=cn-shanghai', null)).toBe('cn-shanghai');
    expect(resolveInitialActiveCityId('?city=cn-shanghai', 'cn-chengdu')).toBe('cn-shanghai');
    expect(resolveInitialActiveCityId('?city=cn-shanghai&station=1234', 'cn-beijing')).toBe('cn-shanghai');

    // No ?city= falls back to saved favorite, then DEFAULT_FAVORITE_CITY_ID
    expect(resolveInitialActiveCityId('', 'cn-shanghai')).toBe('cn-shanghai');
    expect(resolveInitialActiveCityId('?foo=bar', 'gl-tokyo')).toBe('gl-tokyo');
    expect(resolveInitialActiveCityId('', null)).toBe(DEFAULT_FAVORITE_CITY_ID);

    // Invalid ?city= falls back cleanly to saved favorite or default
    expect(resolveInitialActiveCityId('?city=nonexistent-xyz-999', 'cn-beijing')).toBe('cn-beijing');
    expect(resolveInitialActiveCityId('?city=nonexistent-xyz-999', null)).toBe(DEFAULT_FAVORITE_CITY_ID);
  });

  it('reorders watchlist IDs and computes matching displaced slot indices with gap hysteresis', () => {
    const ids = ['cn-chengdu', 'cn-beijing', 'cn-shanghai', 'gl-tokyo', 'gl-london'];

    // Forward drag: 0 -> 3
    expect(reorderWatchlistIds(ids, 0, 3)).toEqual([
      'cn-beijing',
      'cn-shanghai',
      'gl-tokyo',
      'cn-chengdu',
      'gl-london',
    ]);
    // Backward drag: 3 -> 1
    expect(reorderWatchlistIds(ids, 3, 1)).toEqual([
      'cn-chengdu',
      'gl-tokyo',
      'cn-beijing',
      'cn-shanghai',
      'gl-london',
    ]);
    // No-op & out-of-bounds return original reference unchanged
    expect(reorderWatchlistIds(ids, 2, 2)).toBe(ids);
    expect(reorderWatchlistIds(ids, -1, 2)).toBe(ids);
    expect(reorderWatchlistIds(ids, 0, 99)).toBe(ids);

    // Every displaced visual slot must match the exact post-commit array index for every (origin, target) pair
    for (let origin = 0; origin < ids.length; origin++) {
      for (let target = 0; target < ids.length; target++) {
        const reordered = reorderWatchlistIds(ids, origin, target);
        ids.forEach((id, itemIdx) => {
          const visualSlot = computeDisplacedSlotIndex(itemIdx, origin, target);
          expect(reordered[visualSlot]).toBe(id);
        });
      }
    }

    // 2-column grid with 5 items (gap = 6px, width = 200px, height = 36px)
    const slots: SlotRect[] = [
      { left: 0, top: 0, width: 200, height: 36, relLeft: 0, relTop: 0 },
      { left: 206, top: 0, width: 200, height: 36, relLeft: 206, relTop: 0 },
      { left: 0, top: 42, width: 200, height: 36, relLeft: 0, relTop: 42 },
      { left: 206, top: 42, width: 200, height: 36, relLeft: 206, relTop: 42 },
      { left: 0, top: 84, width: 200, height: 36, relLeft: 0, relTop: 84 },
    ];

    // Direct slot hit
    expect(resolveTargetSlotIndex(250, 18, slots, 0)).toBe(1);
    expect(resolveTargetSlotIndex(250, 60, slots, 0)).toBe(3);

    // Center inside the 6px gap preserves currentTargetIndex (anti-jitter hysteresis)
    expect(resolveTargetSlotIndex(203, 18, slots, 0)).toBe(0);
    expect(resolveTargetSlotIndex(203, 18, slots, 1)).toBe(1);

    // Odd-count trailing empty cell (row 2 col 1) resolves to last slot (index 4)
    expect(resolveTargetSlotIndex(300, 100, slots, 0)).toBe(4);

    // Dragging above top-left snaps to slot 0; below bottom-right snaps to slot 4/3
    expect(resolveTargetSlotIndex(-40, -30, slots, 3)).toBe(0);
    expect(resolveTargetSlotIndex(80, 200, slots, 0)).toBe(4);
  });

  it('caps ECharts tooltip z-index below sticky navbar and handles mobile touch dismiss rules', () => {
    // 1. Default charts get confine: true and z-index: 30 (replacing ECharts default 9999999)
    const enhanced = enhanceEChartTooltipOption({
      tooltip: { trigger: 'axis', backgroundColor: '#ffffff' },
      series: [],
    });
    expect(enhanced.tooltip.confine).toBe(true);
    expect(enhanced.tooltip.extraCssText).toContain('z-index: 30');

    // 2. Preserves explicit confine: false and custom z-index (e.g., desktop CalendarHeatmap)
    const calendarOpt = enhanceEChartTooltipOption(
      {
        tooltip: {
          trigger: 'item',
          confine: false,
          extraCssText: 'pointer-events: none; z-index: 30; border-radius: 8px;',
        },
      },
      true
    );
    expect(calendarOpt.tooltip.confine).toBe(false);
    expect(calendarOpt.tooltip.extraCssText).toBe(
      'pointer-events: none; z-index: 30; border-radius: 8px;'
    );

    // 3. Appends z-index: 30 when extraCssText exists without z-index
    const customStyleOpt = enhanceEChartTooltipOption({
      tooltip: { trigger: 'axis', extraCssText: 'border-radius: 10px' },
    });
    expect(customStyleOpt.tooltip.extraCssText).toBe('border-radius: 10px; z-index: 30;');

    // 4. Mobile touch dismiss rules
    // First tap when closed -> do not dismiss
    expect(
      shouldDismissOnTouchClick({
        wasOpen: false,
        moved: false,
        isLegendTap: false,
        didShowDuringTap: true,
        prevActiveKey: null,
        nextActiveKey: 'axis:12',
      })
    ).toBe(false);

    // Tapping a different point -> switch to new point, do not dismiss
    expect(
      shouldDismissOnTouchClick({
        wasOpen: true,
        moved: false,
        isLegendTap: false,
        didShowDuringTap: true,
        prevActiveKey: 'axis:12',
        nextActiveKey: 'axis:18',
      })
    ).toBe(false);

    // Tapping the same point again -> dismiss
    expect(
      shouldDismissOnTouchClick({
        wasOpen: true,
        moved: false,
        isLegendTap: false,
        didShowDuringTap: true,
        prevActiveKey: 'axis:12',
        nextActiveKey: 'axis:12',
      })
    ).toBe(true);

    // Tapping blank space inside chart -> dismiss
    expect(
      shouldDismissOnTouchClick({
        wasOpen: true,
        moved: false,
        isLegendTap: false,
        didShowDuringTap: false,
        prevActiveKey: 'item:0:1',
        nextActiveKey: 'item:0:1',
      })
    ).toBe(true);

    // Dragging or tapping legend -> do not dismiss
    expect(
      shouldDismissOnTouchClick({
        wasOpen: true,
        moved: true,
        isLegendTap: false,
        didShowDuringTap: false,
        prevActiveKey: 'axis:12',
        nextActiveKey: 'axis:12',
      })
    ).toBe(false);
    expect(
      shouldDismissOnTouchClick({
        wasOpen: true,
        moved: false,
        isLegendTap: true,
        didShowDuringTap: false,
        prevActiveKey: 'axis:12',
        nextActiveKey: 'axis:12',
      })
    ).toBe(false);
  });

  it('prevents HEAD /data/history/* from poisoning GET Edge Cache with empty body', async () => {
    const cacheStore = new Map<string, Response>();
    const fakeCache = {
      match: async (req: Request) => {
        const hit = cacheStore.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      put: async (req: Request, res: Response) => {
        cacheStore.set(req.url, res.clone());
      },
    };
    const origCaches = (globalThis as any).caches;
    (globalThis as any).caches = { default: fakeCache };

    try {
      const env: any = {
        ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
        HISTORY_R2: {
          get: async () => ({ body: JSON.stringify({ id: 'cn-beijing', daily: {} }), httpEtag: '"etag-1"' }),
          head: async () => ({ httpEtag: '"etag-1"' }),
        },
      };
      const waitUntilPromises: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p) };

      // 1. HEAD on cold cache must return 200 with empty body and must NOT poison GET cache
      const headRes = await worker.fetch(
        new Request('https://aqi.example.com/data/history/cn-beijing.json', { method: 'HEAD' }),
        env,
        ctx
      );
      await Promise.all(waitUntilPromises);
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe('');
      expect(cacheStore.size).toBe(0);

      // 2. Subsequent GET must receive full JSON body and populate cache
      const getRes = await worker.fetch(
        new Request('https://aqi.example.com/data/history/cn-beijing.json', { method: 'GET' }),
        env,
        ctx
      );
      await Promise.all(waitUntilPromises);
      expect(getRes.status).toBe(200);
      const parsed = await getRes.json();
      expect(parsed.id).toBe('cn-beijing');
    } finally {
      (globalThis as any).caches = origCaches;
    }
  });

  it('validates Worker API methods, tile bounds, hourly-trend params, and same-origin .html fallback', async () => {
    const seenAssetUrls: string[] = [];
    const env: any = {
      ASSETS: {
        fetch: async (req: Request) => {
          seenAssetUrls.push(req.url);
          return new Response('Not Found', { status: 404 });
        },
      },
      WAQI_TOKENS: 'tok-test',
    };

    // 1. Non-GET/HEAD method on /api/* -> 405
    const postRes = await worker.fetch(
      new Request('https://aqi.example.com/api/city-realtime?city=cn-beijing', { method: 'POST' }),
      env
    );
    expect(postRes.status).toBe(405);

    // 2. Invalid tile coordinates (z > 20 or x >= 2^z) -> 400
    const badZoom = await worker.fetch(
      new Request('https://aqi.example.com/api/waqi/tile/99/1/1.png'),
      env
    );
    expect(badZoom.status).toBe(400);
    const badCarto = await worker.fetch(
      new Request('https://aqi.example.com/api/carto/voyager/2/999/1.png'),
      env
    );
    expect(badCarto.status).toBe(400);

    // 3. Invalid station or provider on /api/hourly-trend -> 400
    const badStation = await worker.fetch(
      new Request('https://aqi.example.com/api/hourly-trend?city=cn-beijing&station=rand_bust'),
      env
    );
    expect(badStation.status).toBe(400);
    const badProvider = await worker.fetch(
      new Request('https://aqi.example.com/api/hourly-trend?city=cn-beijing&provider=evil'),
      env
    );
    expect(badProvider.status).toBe(400);

    // 4. Protocol-relative path //evil.com must stay on same origin during .html fallback
    await worker.fetch(new Request('https://aqi.example.com//evil.com'), env);
    expect(seenAssetUrls.every((u) => u.startsWith('https://aqi.example.com/'))).toBe(true);
  });

  it('preserves sovereign cross-border stations in Voronoi filtering (e.g., Singapore vs Johor Bahru)', () => {
    const singapore = findCity('gl-singapore')!;
    expect(singapore).toBeTruthy();

    // Northern Singapore station (Woodlands, 1.443, 103.786): inside SG, closer to Johor Bahru (1.492, 103.741) than SG center (1.352, 103.820)
    const sgNorthStation = {
      uid: 77701,
      lat: 1.443,
      lon: 103.786,
      aqi: '45',
      station: { name: 'Singapore North (Woodlands)', time: '2026-06-01T08:00:00+08:00' },
    };

    const geoFiltered = filterStationsForCity([sgNorthStation], singapore);
    expect(geoFiltered.map((s) => s.uid)).toEqual([77701]);

    const ranked = filterAndRankStationsForCity(
      [
        {
          stationId: 'waqi:77701',
          providerId: 'waqi',
          rawId: '77701',
          numericUid: 77701,
          name: 'Singapore North',
          latitude: 1.443,
          longitude: 103.786,
          isOfficial: true,
          pollutants: { pm25: 12 },
          rawUsAqi: 56,
        },
      ],
      singapore,
      Date.parse('2026-06-01T08:30:00+08:00')
    );
    expect(ranked.map((s) => s.numericUid)).toEqual([77701]);
  });

  it('enforces 35km WAQI slug distance guard, prevents Wave 1 synthetic PM2.5 contamination, and trips breaker on Wave 2 429', async () => {
    const nowMs = Date.parse('2026-06-01T08:30:00Z');
    const losAngelesChile = findCity('gl-los-angeles')!;
    expect(losAngelesChile.country).toBe('CL');
    expect(losAngelesChile.waqiSlug).toBeUndefined();

    // 1. Slug response pointing to California (9,200km away) must be rejected
    const slugRejectFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/map/bounds')) {
        return new Response(JSON.stringify({ status: 'ok', data: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          status: 'ok',
          data: {
            idx: 1451,
            aqi: 55,
            city: { name: 'Los Angeles, CA', geo: [34.0522, -118.2437] },
            time: { iso: '2026-06-01T08:00:00Z' },
            iaqi: { pm25: { v: 55 } },
          },
        }),
        { status: 200 }
      );
    };
    const rejected = await waqiProvider.realtime!.fetchCitySnapshot(losAngelesChile, {
      env: { waqiTokens: ['tok-1'] },
      fetchImpl: slugRejectFetch,
      nowMs,
      isServer: true,
    });
    expect(rejected).toBeNull();

    // 2. Unenriched Wave 1 bounds stations must NOT fabricate synthetic pm25
    const beijing = findCity('cn-beijing')!;
    const partialWave2Fetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/map/bounds')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: [
              { uid: 1001, lat: 39.904, lon: 116.407, aqi: '160', station: { name: 'Station A', time: '2026-06-01T08:00:00Z' } },
              { uid: 1002, lat: 39.914, lon: 116.417, aqi: '180', station: { name: 'Station B', time: '2026-06-01T08:00:00Z' } },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes('/feed/@1001/')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: {
              idx: 1001,
              aqi: 160,
              city: { name: 'Station A', geo: [39.904, 116.407] },
              time: { iso: '2026-06-01T08:00:00Z' },
              iaqi: { pm25: { v: 40 }, o3: { v: 160 } },
            },
          }),
          { status: 200 }
        );
      }
      // Station B detail fails (500) -> remains unenriched
      return new Response('err', { status: 500 });
    };
    const partialSnap = await waqiProvider.realtime!.fetchCitySnapshot(beijing, {
      env: { waqiTokens: ['tok-1'] },
      fetchImpl: partialWave2Fetch,
      nowMs,
      isServer: true,
      maxStations: 2,
    });
    expect(partialSnap).not.toBeNull();
    const stB = partialSnap!.stations.find((s) => s.numericUid === 1002);
    expect(stB?.pollutants.pm25).toBeUndefined();

    // 3. Wave 2 HTTP 429 across all sampled stations must throw HTTP error to trip circuit breaker
    const wave2RateLimitFetch: typeof fetch = async (input) => {
      if (String(input).includes('/map/bounds')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: [
              { uid: 1001, lat: 39.904, lon: 116.407, aqi: '80', station: { name: 'Station A', time: '2026-06-01T08:00:00Z' } },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('Too Many Requests', { status: 429 });
    };
    await expect(
      waqiProvider.realtime!.fetchCitySnapshot(beijing, {
        env: { waqiTokens: ['tok-1'] },
        fetchImpl: wave2RateLimitFetch,
        nowMs,
        isServer: true,
        maxStations: 1,
      })
    ).rejects.toMatchObject({ status: 429 });
  });

  it('settles fetch24HourHourlyTrend immediately when aborted before hedge timer fires', async () => {
    const origWindow = (globalThis as any).window;
    const origFetch = globalThis.fetch;
    (globalThis as any).window = { location: { origin: 'https://aqi.example.com' } };
    globalThis.fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
        })
    ) as unknown as typeof fetch;

    try {
      const ctrl = new AbortController();
      const promise = fetch24HourHourlyTrend(39.9042, 116.4074, 'US', 1451, {
        cityId: 'cn-beijing',
        signal: ctrl.signal,
      });
      ctrl.abort();
      const result = await Promise.race([
        promise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
      ]);
      expect(result).not.toBeNull();
      expect(result?.isReal).toBe(false);
    } finally {
      (globalThis as any).window = origWindow;
      globalThis.fetch = origFetch;
    }
  });

  it('rejects >4h frozen stations in hourly ring, rejects future timestamps, normalizes ASCII micro units, and sanitizes tokens/city lookups', () => {
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const beijing = findCity('cn-beijing')!;

    // Frozen station (>6h old) must NOT fabricate a current-hour ring point
    const frozenRing = buildHourlyRingPointFromStations(
      [
        {
          uid: 1001,
          lat: 39.904,
          lon: 116.407,
          aqi: '55',
          station: { name: 'Frozen Station', time: '2026-06-01T05:00:00Z' },
          pollutants: { pm25: 15 },
        },
      ],
      beijing,
      nowMs
    );
    expect(frozenRing).toBeNull();

    // Wildly future observation (>15 min ahead) returns undefined instead of delayMinutes=0
    expect(computeFreshness(nowMs + 60 * 60_000, nowMs)).toBeUndefined();
    expect(computeFreshness(nowMs + 5 * 60_000, nowMs)?.delayMinutes).toBe(0);

    // Unicode micro + ASCII '3' collapses cleanly and non-positive values return undefined
    expect(normalizePollutantUnit('co', 450, 'µg/m3')).toBe(0.45);
    expect(normalizePollutantUnit('co', 450, 'μg/m3')).toBe(0.45);
    expect(normalizePollutantUnit('pm25', 0, 'ug/m3')).toBeUndefined();

    // Whitespace-only query must NOT match cn-beijing
    expect(findCity('   ')).toBeUndefined();

    // Placeholder WAQI tokens must be filtered out
    expect(parseWaqiTokens('your_waqi_token_here, CHANGE_ME, real-tok-123')).toEqual(['real-tok-123']);
  });

  it('aborts KV overwrite in runRankingCronBatch when KV draft read throws an error', async () => {
    let putCalls = 0;
    const flakyKv: KVNamespaceLike = {
      get: async () => {
        throw new Error('KV transient read failure');
      },
      put: async () => {
        putCalls++;
      },
    };
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ status: 'ok', data: [] }), { status: 200 });

    const summary = await runRankingCronBatch(flakyKv, ['tok-1'], 0, Date.now(), mockFetch);
    expect(putCalls).toBe(0);
    expect(summary.published).toBe(false);
  });

  it('uses QWeather /v7/weather/now as SOTA Tier-1 weather for CN cities (lon,lat + km/h->m/s), cools down cleanly on 402 to Open-Meteo, and backfills from official aux stations without mixing pollutants', async () => {
    clearQWeatherWeatherCooldown();
    const chengdu = findCity('cn-chengdu')!;
    let openMeteoCalls = 0;
    let qweatherNowUrl = '';

    const mockFetchPrimary: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/airquality/v1/current/')) {
        return new Response(
          JSON.stringify({
            updateTime: new Date().toISOString(),
            indexes: [{ code: 'us-epa', aqi: 120 }],
            pollutants: [
              { code: 'pm2p5', concentration: { value: 44, unit: 'μg/m³' } },
              { code: 'pm10', concentration: { value: 68, unit: 'μg/m³' } },
            ],
            stations: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/v7/weather/now')) {
        qweatherNowUrl = url;
        return new Response(
          JSON.stringify({
            code: '200',
            now: {
              temp: '12',
              humidity: '68',
              windSpeed: '10.8', // km/h -> 3.0 m/s
              pressure: '1016',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('api.open-meteo.com/v1/forecast')) {
        openMeteoCalls++;
        return new Response(JSON.stringify({ current: { temperature_2m: 99 } }), { status: 200 });
      }
      if (url.includes('api.waqi.info/v2/map/bounds')) {
        return new Response(JSON.stringify({ status: 'ok', data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'error' }), { status: 404 });
    };

    // 1. Primary path: QWeather /v7/weather/now succeeds -> exact lon,lat order, km/h->m/s, 0 Open-Meteo calls!
    const edgeRes = await fetchEdgeCityRealtimePayload('cn-chengdu', ['tok-1'], mockFetchPrimary, {
      QWEATHER_API_HOST: 'https://test.qweatherapi.com',
      QWEATHER_API_KEY: 'test-key',
    });
    expect(edgeRes?.provenance?.providerId).toBe('qweather');
    expect(qweatherNowUrl).toContain(
      `location=${encodeURIComponent(`${chengdu.longitude.toFixed(2)},${chengdu.latitude.toFixed(2)}`)}`
    );
    expect(edgeRes?.compositeRecord.weather).toEqual({
      temp: 12,
      humidity: 68,
      windSpeed: 3,
      pressure: 1016,
    });
    expect(openMeteoCalls).toBe(0);

    // 2. Quota/402 failover path: /v7/weather/now hits 402 -> engages 30m weather cooldown without breaking AQ, falls back to Open-Meteo
    const mockFetchQuota402: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/airquality/v1/current/')) {
        return new Response(
          JSON.stringify({
            updateTime: new Date().toISOString(),
            indexes: [{ code: 'us-epa', aqi: 120 }],
            pollutants: [{ code: 'pm2p5', concentration: { value: 44, unit: 'μg/m³' } }],
            stations: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/v7/weather/now')) {
        return new Response(JSON.stringify({ code: '402' }), { status: 200 });
      }
      if (url.includes('api.open-meteo.com/v1/forecast')) {
        openMeteoCalls++;
        return new Response(
          JSON.stringify({
            current: {
              temperature_2m: 14.6,
              relative_humidity_2m: 72,
              wind_speed_10m: 2.3,
              surface_pressure: 1015.4,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('api.waqi.info/v2/map/bounds')) {
        return new Response(JSON.stringify({ status: 'ok', data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'error' }), { status: 404 });
    };

    const fallbackRes = await fetchEdgeCityRealtimePayload('cn-chengdu', ['tok-1'], mockFetchQuota402, {
      QWEATHER_API_HOST: 'https://test.qweatherapi.com',
      QWEATHER_API_KEY: 'test-key',
    });
    expect(fallbackRes?.provenance?.providerId).toBe('qweather');
    expect(isQWeatherWeatherCoolingDown(Date.now())).toBe(true);
    expect(openMeteoCalls).toBe(1);
    expect(fallbackRes?.compositeRecord.weather).toEqual({
      temp: 14.6,
      humidity: 72,
      windSpeed: 2.3,
      pressure: 1015.4,
    });
    clearQWeatherWeatherCooldown();

    // 3. When baseRecord lacks weather (e.g. reused KV snapshot), official WAQI aux stations backfill weather while keeping pollutants strictly isolated
    const qweatherWithoutWeather: AirQualityRecord = {
      ...edgeRes!.baseRecord,
      weather: undefined,
    };
    const comp = aggregateCompositeRecord(
      qweatherWithoutWeather,
      [
        {
          uid: 1451,
          providerId: 'waqi',
          lat: chengdu.latitude,
          lon: chengdu.longitude,
          aqi: '198',
          station: { name: '金泉两河', time: new Date().toISOString() },
          pollutants: { pm25: 150 },
          weather: { temp: 13.0, humidity: 78, windSpeed: 1.8, pressure: 1012.2 },
        },
        {
          uid: 1452,
          providerId: 'waqi',
          lat: chengdu.latitude,
          lon: chengdu.longitude,
          aqi: '180',
          station: { name: '三瓦窑', time: new Date().toISOString() },
          pollutants: { pm25: 130 },
          weather: { temp: 15.0, humidity: 74, windSpeed: 2.2, pressure: 1013.8 },
        },
      ],
      chengdu,
      'CN',
      false
    );
    expect(comp.pollutants.pm25).toBe(44); // QWeather pollutant strictly preserved
    expect(comp.weather).toEqual({
      temp: 14,
      humidity: 76,
      windSpeed: 2,
      pressure: 1013,
    });
  });
});
