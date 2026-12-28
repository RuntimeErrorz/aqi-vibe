import type { CityMeta, ForecastData, PollutantValues, WeatherInfo } from '../../types';
import { convertWaqiIAQIToConcentration } from '../../aqi-calculator';
import { extractStationMetricsFromIaqi } from '../../services/composite-aggregator';
import {
  build24HourPointsFromWaqiObs,
  extractWaqiObsFromJson,
  fetchWaqiHourlyDirect,
  fetchWaqiHourlyRawText,
} from '../../services/waqi-decoder';
import { iso1A2Code } from '@rapideditor/country-coder';
import {
  computeFreshness,
  extractUtcOffsetLabel,
  formatLocalTimeForCityWithTz,
  getCityUtcOffsetMinutes,
  isSameSovereignCountry,
  parseObservedTimeMs,
} from '../freshness';
import { filterAndRankStationsForCity } from '../orchestrator';
import { createTimeoutSignal } from '../units';
import { createHttpError, encodeWaqiTarget, getDistanceKm } from '../../utils/common';
import type {
  AirQualityProvider,
  NormalizedStationSample,
  ProviderCitySnapshot,
  ProviderRuntimeContext,
} from '../types';

let tokenCursor = 0;

function pickToken(tokens: string[]): string {
  const tok = tokens[tokenCursor % tokens.length];
  tokenCursor = (tokenCursor + 1) % tokens.length;
  return encodeURIComponent(tok);
}

/**
 * AGENTS.md §9.1 hard physical distance + sovereign boundary guard for WAQI slug lookups:
 * prevents aliased slugs (e.g. "los-angeles" for Los Ángeles, Chile) from silently returning stations >35km away.
 */
function isWaqiFeedGeoValidForCity(geo: unknown, city: CityMeta): boolean {
  if (!Array.isArray(geo) || geo.length < 2) return true;
  const lat = Number(geo[0]);
  const lon = Number(geo[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (getDistanceKm(lat, lon, city.latitude, city.longitude) > 35) return false;
  const stCountry = iso1A2Code([lon, lat]);
  return isSameSovereignCountry(stCountry, city.country);
}

// 24h cache mapping city.id -> WAQI reference station idx so 72h historical trend works seamlessly
// even when realtime snapshot is served by QWeather / OpenAQ (capability decoupling).
const MAX_CITY_WAQI_IDX_CACHE = 500;
const cityWaqiIdxCache = new Map<string, { idx: number; expiresAtMs: number }>();

function setCityWaqiIdxCache(cityId: string, idx: number, nowMs: number) {
  if (cityWaqiIdxCache.size >= MAX_CITY_WAQI_IDX_CACHE) {
    cityWaqiIdxCache.forEach((v, k) => {
      if (v.expiresAtMs <= nowMs) cityWaqiIdxCache.delete(k);
    });
    while (cityWaqiIdxCache.size >= MAX_CITY_WAQI_IDX_CACHE) {
      const oldest = cityWaqiIdxCache.keys().next().value;
      if (oldest === undefined) break;
      cityWaqiIdxCache.delete(oldest);
    }
  }
  cityWaqiIdxCache.delete(cityId);
  cityWaqiIdxCache.set(cityId, { idx, expiresAtMs: nowMs + 24 * 3600 * 1000 });
}

/**
 * WAQI returns HTTP 200 even on quota exhaustion ("Over quota") or bad tokens ("Invalid key").
 * Detect those business-level errors and throw typed HTTP errors so ProviderCircuitBreaker trips!
 */
function assertWaqiNotRateLimitedOrAuthError(json: any, label: string): void {
  if (!json || json.status !== 'error') return;
  const msg = String(json.data || '').toLowerCase();
  if (msg.includes('over quota') || msg.includes('quota') || msg.includes('limit')) {
    throw createHttpError(429, `${label}: ${json.data}`);
  }
  if (msg.includes('invalid key') || msg.includes('invalid token') || msg.includes('unauthorized')) {
    throw createHttpError(401, `${label}: ${json.data}`);
  }
}

async function resolveWaqiStationIdxForCity(
  city: CityMeta,
  tokens: string[],
  ctx: ProviderRuntimeContext
): Promise<number | null> {
  const cached = cityWaqiIdxCache.get(city.id);
  if (cached && cached.expiresAtMs > ctx.nowMs) {
    return cached.idx;
  }

  if (tokens.length === 0) return null;
  const timeoutMs = Math.min(ctx.timeoutMs ?? 3500, 3500);

  // 1. Fast 1-request resolution via registered WAQI slug
  const slug = city.waqiSlug || city.nameEn.toLowerCase();
  try {
    const res = await ctx.fetchImpl(
      `https://api.waqi.info/feed/${encodeURIComponent(slug)}/?token=${pickToken(tokens)}`,
      { cache: 'no-store', signal: createTimeoutSignal(timeoutMs, ctx.signal) }
    );
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      throw createHttpError(res.status, `WAQI slug HTTP ${res.status}`);
    }
    if (res.ok) {
      const json = (await res.json()) as any;
      assertWaqiNotRateLimitedOrAuthError(json, 'WAQI slug');
      const idx = json?.data?.idx;
      if (
        json?.status === 'ok' &&
        typeof idx === 'number' &&
        idx > 0 &&
        isWaqiFeedGeoValidForCity(json?.data?.city?.geo, city)
      ) {
        setCityWaqiIdxCache(city.id, idx, ctx.nowMs);
        return idx;
      }
    }
  } catch (err: any) {
    if (err?.status === 401 || err?.status === 403 || err?.status === 429) throw err;
    // Fall through to bounds resolution
  }

  // 2. Fallback: single bounds query within ±0.35° selecting freshest official station
  try {
    const minLat = (city.latitude - 0.35).toFixed(4);
    const minLon = (city.longitude - 0.35).toFixed(4);
    const maxLat = (city.latitude + 0.35).toFixed(4);
    const maxLon = (city.longitude + 0.35).toFixed(4);
    const res = await ctx.fetchImpl(
      `https://api.waqi.info/v2/map/bounds?latlng=${minLat},${minLon},${maxLat},${maxLon}&token=${pickToken(tokens)}`,
      { cache: 'no-store', signal: createTimeoutSignal(timeoutMs, ctx.signal) }
    );
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      throw createHttpError(res.status, `WAQI bounds HTTP ${res.status}`);
    }
    if (res.ok) {
      const json = (await res.json()) as any;
      assertWaqiNotRateLimitedOrAuthError(json, 'WAQI bounds');
      if (json?.status === 'ok' && Array.isArray(json.data)) {
        const normalized = json.data
          .map((item: any) => boundItemToNormalized(item, ctx.nowMs))
          .filter((x: NormalizedStationSample | null): x is NormalizedStationSample =>
            Boolean(x && !x.isOffline)
          );
        const ranked = filterAndRankStationsForCity(normalized, city, ctx.nowMs);
        if (ranked[0]?.numericUid > 0) {
          const idx = ranked[0].numericUid;
          setCityWaqiIdxCache(city.id, idx, ctx.nowMs);
          return idx;
        }
      }
    }
  } catch (err: any) {
    if (err?.status === 401 || err?.status === 403 || err?.status === 429) throw err;
  }

  return null;
}

async function fetchWaqiHourlyWithFetch(
  stationIdx: number,
  standard: 'CN' | 'US',
  ctx: ProviderRuntimeContext,
  cityUtcOffsetMinutes?: number
) {
  if (ctx.signal?.aborted) return null;
  try {
    const raw = await fetchWaqiHourlyRawText(stationIdx, {
      fetchImpl: ctx.fetchImpl,
      nowMs: ctx.nowMs,
      tokenTimeoutMs: 3500,
      feedTimeoutMs: 4500,
      signal: ctx.signal,
    });
    if (!raw.ok) return null;
    const feedJson = JSON.parse(raw.text) as any;
    const obs = extractWaqiObsFromJson(feedJson);
    if (!obs) return null;

    const pts = build24HourPointsFromWaqiObs(obs, standard, cityUtcOffsetMinutes);
    return pts.length >= 3 ? pts : null;
  } catch {
    return null;
  }
}

function parseWaqiForecast(daily: any): ForecastData | undefined {
  if (!daily) return undefined;
  const decodeDailyList = (list: any[] | undefined, pollutant: 'pm25' | 'pm10' | 'o3') =>
    (list || []).map((f: any) => ({
      day: f.day,
      min: typeof f.min === 'number' ? convertWaqiIAQIToConcentration(pollutant, f.min) : 0,
      max: typeof f.max === 'number' ? convertWaqiIAQIToConcentration(pollutant, f.max) : 0,
      avg: typeof f.avg === 'number' ? convertWaqiIAQIToConcentration(pollutant, f.avg) : 0,
    }));
  return {
    pm25: decodeDailyList(daily.pm25, 'pm25'),
    pm10: decodeDailyList(daily.pm10, 'pm10'),
    o3: decodeDailyList(daily.o3, 'o3'),
    uvi: daily.uvi || [],
  };
}

function boundItemToNormalized(item: any, nowMs: number): NormalizedStationSample | null {
  if (!item || typeof item.uid !== 'number') return null;
  if (typeof item.lat !== 'number' || typeof item.lon !== 'number') return null;

  const aqiNum = parseInt(String(item.aqi), 10);
  const isOffline = isNaN(aqiNum) || aqiNum <= 0 || aqiNum > 500;
  const obsMs = parseObservedTimeMs(item.station?.time);
  const freshness = computeFreshness(obsMs, nowMs);

  // AGENTS.md §9.1: Bounds response only carries aggregate WAQI EPA 2012 AQI;
  // do NOT fabricate physical pm25 concentration here (otherwise unenriched stations contaminate composite PM2.5).
  // Real 6-pollutant physical readings are populated exclusively by Wave 2 `/feed/@uid/` detail fetches.
  const pollutants: PollutantValues = {};

  return {
    stationId: `waqi:${item.uid}`,
    providerId: 'waqi',
    rawId: String(item.uid),
    numericUid: item.uid,
    name: item.station?.name || `Station ${item.uid}`,
    latitude: item.lat,
    longitude: item.lon,
    isOfficial: item.uid > 0,
    freshness,
    pollutants,
    rawUsAqi: isOffline ? undefined : aqiNum,
    isOffline,
  };
}

function feedDataToNormalized(
  data: any,
  fallbackLat: number,
  fallbackLon: number,
  fallbackName: string,
  nowMs: number
): NormalizedStationSample {
  const uid = typeof data.idx === 'number' ? data.idx : 0;
  const geo = Array.isArray(data.city?.geo) ? data.city.geo : [fallbackLat, fallbackLon];
  const metrics = extractStationMetricsFromIaqi(data.iaqi);
  const obsMs = parseObservedTimeMs(data.time?.iso || data.time?.s, data.time?.tz);
  const tzLabel = extractUtcOffsetLabel(data.time?.tz || data.time?.iso);
  const freshness = computeFreshness(
    obsMs,
    nowMs,
    undefined,
    data.time?.iso || data.time?.s || undefined,
    tzLabel
  );
  const isOffline = data.aqi === '-' || data.aqi === null || data.aqi === undefined;
  const rawUsAqi = typeof data.aqi === 'number' && !isNaN(data.aqi) && data.aqi > 0 ? data.aqi : undefined;

  return {
    stationId: `waqi:${uid}`,
    providerId: 'waqi',
    rawId: String(uid),
    numericUid: uid,
    name: fallbackName || data.city?.name || `Station ${uid}`,
    latitude: typeof geo[0] === 'number' ? geo[0] : fallbackLat,
    longitude: typeof geo[1] === 'number' ? geo[1] : fallbackLon,
    isOfficial: uid > 0,
    freshness,
    pollutants: metrics.pollutants,
    weather: metrics.weather as WeatherInfo,
    rawUsAqi,
    pm25IaqiUS: metrics.pm25IaqiUS,
    pm25IaqiCN: metrics.pm25IaqiCN,
    isOffline,
  };
}

export const waqiProvider: AirQualityProvider = {
  id: 'waqi',
  name: 'WAQI 全球空气质量监测网',
  shortName: 'WAQI',
  tier: 'ground-official',
  supportedCountries: '*',
  supportsBrowserDirect: true,

  isAvailable(ctx: ProviderRuntimeContext): boolean {
    return Array.isArray(ctx.env.waqiTokens) && ctx.env.waqiTokens.length > 0;
  },

  bounds: {
    async fetchStationsInBounds(bbox, ctx): Promise<NormalizedStationSample[]> {
      const tokens = ctx.env.waqiTokens || [];
      if (tokens.length === 0) return [];
      const timeoutMs = ctx.timeoutMs ?? 5500;
      const url = `https://api.waqi.info/v2/map/bounds?latlng=${bbox.minLat.toFixed(4)},${bbox.minLon.toFixed(4)},${bbox.maxLat.toFixed(4)},${bbox.maxLon.toFixed(4)}&token=${pickToken(tokens)}`;

      const res = await ctx.fetchImpl(url, {
        cache: 'no-store',
        signal: createTimeoutSignal(timeoutMs, ctx.signal),
      });
      if (!res.ok) {
        throw createHttpError(res.status, `WAQI bounds HTTP ${res.status}`);
      }
      const json = (await res.json()) as any;
      assertWaqiNotRateLimitedOrAuthError(json, 'WAQI bounds');
      if (json?.status !== 'ok' || !Array.isArray(json.data)) return [];

      const out: NormalizedStationSample[] = [];
      for (const item of json.data) {
        const normalized = boundItemToNormalized(item, ctx.nowMs);
        if (normalized) out.push(normalized);
      }
      return out;
    },
  },

  realtime: {
    async fetchCitySnapshot(city: CityMeta, ctx: ProviderRuntimeContext): Promise<ProviderCitySnapshot | null> {
      const tokens = ctx.env.waqiTokens || [];
      if (tokens.length === 0) return null;

      const timeoutMs = ctx.timeoutMs ?? 4500;
      const concurrency = Math.max(1, ctx.concurrency ?? (ctx.isServer ? 6 : 10));
      const maxStations = Math.max(1, ctx.maxStations ?? (ctx.isServer ? 12 : 20));
      let subrequestsUsed = 0;

      // Wave 1: 1 bounds request within ±0.35° (~35km urban boundary)
      const minLat = (city.latitude - 0.35).toFixed(4);
      const minLon = (city.longitude - 0.35).toFixed(4);
      const maxLat = (city.latitude + 0.35).toFixed(4);
      const maxLon = (city.longitude + 0.35).toFixed(4);
      const boundsUrl = `https://api.waqi.info/v2/map/bounds?latlng=${minLat},${minLon},${maxLat},${maxLon}&token=${pickToken(tokens)}`;

      let rawBoundStations: NormalizedStationSample[] = [];
      subrequestsUsed++;
      try {
        const res = await ctx.fetchImpl(boundsUrl, {
          cache: 'no-store',
          signal: createTimeoutSignal(timeoutMs, ctx.signal),
        });
        if (res.status === 429 || res.status === 401 || res.status === 403) {
          throw createHttpError(res.status, `WAQI bounds HTTP ${res.status}`);
        }
        if (res.ok) {
          const json = (await res.json()) as any;
          assertWaqiNotRateLimitedOrAuthError(json, 'WAQI bounds');
          if (json?.status === 'ok' && Array.isArray(json.data)) {
            rawBoundStations = json.data
              .map((item: any) => boundItemToNormalized(item, ctx.nowMs))
              .filter((x: NormalizedStationSample | null): x is NormalizedStationSample =>
                Boolean(x && !x.isOffline)
              );
          }
        }
      } catch (err: any) {
        if (err?.status === 429 || err?.status === 401 || err?.status === 403) throw err;
        rawBoundStations = [];
      }

      // Pre-filter and rank by Freshness-First + Distance-Second BEFORE sampling detail feeds!
      // This ensures we prioritize the freshest official stations (e.g., Beijing 15:00 stations over 13:00 center).
      const rankedCandidates = filterAndRankStationsForCity(rawBoundStations, city, ctx.nowMs);

      // If zero active stations in bounds, honestly inspect official slug to detect offline status
      if (rankedCandidates.length === 0) {
        const slug = city.waqiSlug || city.nameEn.toLowerCase();
        subrequestsUsed++;
        const res = await ctx.fetchImpl(
          `https://api.waqi.info/feed/${encodeURIComponent(slug)}/?token=${pickToken(tokens)}`,
          {
            cache: 'no-store',
            signal: createTimeoutSignal(timeoutMs, ctx.signal),
          }
        );
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          throw createHttpError(res.status, `WAQI slug HTTP ${res.status}`);
        }
        if (!res.ok) return null;
        const json = (await res.json()) as any;
        assertWaqiNotRateLimitedOrAuthError(json, 'WAQI slug');
        if (json?.status !== 'ok' || !json.data) return null;
        if (!isWaqiFeedGeoValidForCity(json.data.city?.geo, city)) return null;

        const direct = feedDataToNormalized(
          json.data,
          city.latitude,
          city.longitude,
          city.nameZh,
          ctx.nowMs
        );
        return {
          providerId: 'waqi',
          providerName: 'WAQI',
          tier: 'ground-official',
          stations: [],
          directCityReading: direct,
          forecast: parseWaqiForecast(json.data.forecast?.daily),
          attributions: json.data.attributions,
          subrequestsUsed,
          isOffline: direct.isOffline,
        };
      }

      // Wave 2: Enrich top N freshest official stations with full 6 pollutants + 4 weather metrics
      // Optimization: if Wave 1 already indicates the entire city is stale (>90m) AND a backup provider
      // is available, only enrich 1 center station so Strategy A immediately probes backups in parallel.
      const wave1Stale = Boolean(rankedCandidates[0]?.freshness?.isStale);
      const effectiveMax = wave1Stale && ctx.hasBackupCandidate ? 1 : maxStations;
      const sampleCount = Math.min(rankedCandidates.length, effectiveMax);
      const enriched: NormalizedStationSample[] = [...rankedCandidates];
      let forecast: ForecastData | undefined;
      let attributions: Array<{ name: string; url?: string }> | undefined;
      let cursor = 0;
      let wave2Succeeded = 0;
      let breakerError: (Error & { status?: number }) | null = null;

      const worker = async () => {
        while (cursor < sampleCount) {
          if (ctx.signal?.aborted || breakerError) return;
          const idx = cursor++;
          const st = rankedCandidates[idx];
          subrequestsUsed++;
          try {
            const url = `https://api.waqi.info/feed/@${st.numericUid}/?token=${pickToken(tokens)}`;
            const res = await ctx.fetchImpl(url, {
              cache: 'no-store',
              signal: createTimeoutSignal(timeoutMs, ctx.signal),
            });
            if (res.status === 401 || res.status === 403 || res.status === 429) {
              breakerError = createHttpError(res.status, `WAQI detail HTTP ${res.status}`);
              return;
            }
            if (!res.ok) continue;
            const json = (await res.json()) as any;
            assertWaqiNotRateLimitedOrAuthError(json, 'WAQI detail');
            if (json?.status !== 'ok' || !json.data) continue;

            wave2Succeeded++;
            const detailed = feedDataToNormalized(
              json.data,
              st.latitude,
              st.longitude,
              st.name,
              ctx.nowMs
            );
            // Keep accurate bounds coordinates if feed omits geo
            enriched[idx] = {
              ...detailed,
              latitude: st.latitude,
              longitude: st.longitude,
              freshness: detailed.freshness ?? st.freshness,
            };

            if (idx === 0 || (!forecast && json.data.forecast?.daily)) {
              forecast = parseWaqiForecast(json.data.forecast?.daily) ?? forecast;
            }
            if (idx === 0 || (!attributions && Array.isArray(json.data.attributions))) {
              attributions = json.data.attributions ?? attributions;
            }
          } catch (err: any) {
            if (err?.status === 401 || err?.status === 403 || err?.status === 429) {
              breakerError = err;
              return;
            }
            // Single-station timeout gracefully skipped
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, sampleCount) }, () => worker())
      );

      if (breakerError && wave2Succeeded === 0) {
        throw breakerError;
      }

      // Re-rank after detail enrichment because detail feeds contain exact tz-aware ISO timestamps
      const finalStations = filterAndRankStationsForCity(enriched, city, ctx.nowMs);
      if (finalStations.length === 0) return null;

      return {
        providerId: 'waqi',
        providerName: 'WAQI',
        tier: 'ground-official',
        stations: finalStations,
        directCityReading: finalStations[0],
        forecast,
        attributions: attributions || [
          { name: 'World Air Quality Index Project', url: 'https://waqi.info/' },
        ],
        subrequestsUsed,
        isOffline: finalStations.every((s) => s.isOffline),
      };
    },
  },

  hourlyTrend: {
    async fetchHourlyTrend(query, ctx) {
      const cityUtcOffsetMinutes = getCityUtcOffsetMinutes(
        ctx.nowMs,
        query.city.country,
        query.city.longitude,
        query.city.latitude
      );

      const fetchPointsForUid = async (targetUid: number) => {
        const raceCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const onParentAbort = () => raceCtrl?.abort();
        if (ctx.signal) {
          if (ctx.signal.aborted) return null;
          ctx.signal.addEventListener('abort', onParentAbort, { once: true });
        }
        const raceSignal = raceCtrl?.signal ?? ctx.signal;
        const racers: Promise<ReturnType<typeof build24HourPointsFromWaqiObs>>[] = [];

        if (ctx.origin && !ctx.isServer) {
          racers.push(
            (async () => {
              const res = await ctx.fetchImpl(`${ctx.origin}/api/waqi-hourly?idx=${targetUid}`, {
                cache: 'no-store',
                signal: createTimeoutSignal(4500, raceSignal),
              });
              if (!res.ok) throw new Error(`Edge HTTP ${res.status}`);
              const waqiJson = (await res.json()) as any;
              const obs = extractWaqiObsFromJson(waqiJson);
              if (!obs) {
                throw new Error('Empty edge obs');
              }
              const pts = build24HourPointsFromWaqiObs(obs, query.standard, cityUtcOffsetMinutes);
              if (pts.length < 3) throw new Error('Insufficient edge points');
              return pts;
            })()
          );
        }

        racers.push(
          (async () => {
            const pts =
              ctx.fetchImpl === fetch && !ctx.isServer
                ? await fetchWaqiHourlyDirect(targetUid, query.standard, cityUtcOffsetMinutes, {
                    signal: raceSignal,
                  })
                : await fetchWaqiHourlyWithFetch(
                    targetUid,
                    query.standard,
                    { ...ctx, signal: raceSignal },
                    cityUtcOffsetMinutes
                  );
            if (!pts || pts.length < 3) throw new Error('Insufficient direct points');
            return pts;
          })()
        );

        try {
          const winner = await Promise.any(racers);
          raceCtrl?.abort();
          return winner;
        } catch {
          return null;
        } finally {
          ctx.signal?.removeEventListener('abort', onParentAbort);
        }
      };

      const buildResult = (points: ReturnType<typeof build24HourPointsFromWaqiObs>) => {
        const cityTz = formatLocalTimeForCityWithTz(
          ctx.nowMs,
          query.city.country,
          query.city.longitude,
          query.city.latitude
        ).timezoneOffset;
        return {
          points,
          isReal: true,
          providerId: 'waqi' as const,
          providerName: 'WAQI',
          timezoneOffset: cityTz,
          source: 'WAQI 官方测站 72h 逐小时实测',
        };
      };

      // 1. Explicit single-station drilldown: strictly honor requested stationRawId without substitution
      const explicitUid = query.stationRawId ? parseInt(query.stationRawId, 10) : NaN;
      if (Number.isFinite(explicitUid) && explicitUid !== 0) {
        const points = await fetchPointsForUid(explicitUid);
        return points ? buildResult(points) : null;
      }

      // 2. City-level 0-hop fast path using hinted WAQI idx (e.g. from KV ranking:draft)
      const hintUid =
        typeof query.waqiStationIdxHint === 'number' &&
        Number.isFinite(query.waqiStationIdxHint) &&
        query.waqiStationIdxHint !== 0
          ? query.waqiStationIdxHint
          : null;
      if (hintUid !== null) {
        const hintedPoints = await fetchPointsForUid(hintUid);
        if (hintedPoints) {
          setCityWaqiIdxCache(query.city.id, hintUid, ctx.nowMs);
          return buildResult(hintedPoints);
        }
      }

      // 3. Fallback: resolve active city WAQI station idx via 24h cache -> slug -> bounds
      const hadCached = Boolean(cityWaqiIdxCache.get(query.city.id));
      const resolvedUid = await resolveWaqiStationIdxForCity(
        query.city,
        ctx.env.waqiTokens || [],
        ctx
      );
      if (!resolvedUid || resolvedUid === hintUid) return null;

      const points = await fetchPointsForUid(resolvedUid);
      if (points) {
        return buildResult(points);
      }

      // 若缓存的 station idx 已无法拉出小时流，主动失效缓存，下次自动重新探测新鲜活跃站
      if (hadCached) {
        cityWaqiIdxCache.delete(query.city.id);
      }
      return null;
    },
  },

  forecast: {
    async fetch5DayForecast(lat, lon, ctx, city) {
      const tokens = ctx.env.waqiTokens || [];
      if (tokens.length === 0) return null;

      const timeoutMs = ctx.timeoutMs ?? 4500;
      const cityTodayStr = formatLocalTimeForCityWithTz(
        ctx.nowMs,
        city?.country,
        city?.longitude ?? lon,
        city?.latitude ?? lat
      ).localTime.slice(0, 10);

      const extractValidForecast = (daily: any) => {
        const parsed = parseWaqiForecast(daily);
        const valid = (parsed?.pm25 || []).filter(
          (f) => f.day >= cityTodayStr && typeof f.avg === 'number' && !isNaN(f.avg) && f.avg > 0
        );
        return valid.length >= 3 ? valid.slice(0, 5) : null;
      };

      const fetchForecastByTarget = async (target: string) => {
        const res = await ctx.fetchImpl(
          `https://api.waqi.info/feed/${encodeWaqiTarget(target)}/?token=${pickToken(tokens)}`,
          { cache: 'no-store', signal: createTimeoutSignal(timeoutMs, ctx.signal) }
        );
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          throw createHttpError(res.status, `WAQI forecast HTTP ${res.status}`);
        }
        if (!res.ok) return null;
        const json = (await res.json()) as any;
        assertWaqiNotRateLimitedOrAuthError(json, 'WAQI forecast');
        if (json?.status !== 'ok' || !json.data) return null;
        if (city && !target.startsWith('@') && !isWaqiFeedGeoValidForCity(json.data.city?.geo, city)) {
          return null;
        }
        if (city && typeof json.data.idx === 'number' && json.data.idx > 0) {
          setCityWaqiIdxCache(city.id, json.data.idx, ctx.nowMs);
        }
        return extractValidForecast(json.data.forecast?.daily);
      };

      // 1. Prefer cached station idx or official city slug (1 subrequest, zero geo: spillover)
      if (city) {
        const cachedIdx = cityWaqiIdxCache.get(city.id);
        if (cachedIdx && cachedIdx.expiresAtMs > ctx.nowMs) {
          try {
            const list = await fetchForecastByTarget(`@${cachedIdx.idx}`);
            if (list) return { list, source: 'WAQI 官方站点扩散模型' };
          } catch (err: any) {
            if (err?.status === 401 || err?.status === 403 || err?.status === 429) throw err;
          }
        }

        const slug = city.waqiSlug || city.nameEn.toLowerCase();
        if (slug) {
          try {
            const list = await fetchForecastByTarget(slug);
            if (list) return { list, source: 'WAQI 官方站点扩散模型' };
          } catch (err: any) {
            if (err?.status === 401 || err?.status === 403 || err?.status === 429) throw err;
          }
        }

        // 2. Fallback: resolve freshest official station within ±0.35° urban boundary
        const resolvedIdx = await resolveWaqiStationIdxForCity(city, tokens, ctx);
        if (resolvedIdx) {
          try {
            const list = await fetchForecastByTarget(`@${resolvedIdx}`);
            if (list) return { list, source: 'WAQI 官方站点扩散模型' };
          } catch (err: any) {
            if (err?.status === 401 || err?.status === 403 || err?.status === 429) throw err;
          }
        }
      }

      return null;
    },
  },

  mapTiles: {
    getMapTileUrl(ctx: ProviderRuntimeContext): string {
      const token = ctx.env.waqiTokens?.[0] || '';
      return `https://tiles.aqicn.org/tiles/usepa-aqi/{z}/{x}/{y}.png?token=${token}`;
    },
  },
};
