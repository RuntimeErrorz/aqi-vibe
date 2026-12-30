import type { CityMeta, ForecastDay, PollutantValues, WeatherInfo } from '../../types';
import { calculateCNIAQI, calculateUSIAQI, evaluateAQI } from '../../aqi-calculator';
import {
  computeFreshness,
  hasValidPollutants,
  hashStationIdToUid,
  parseObservedTimeMs,
} from '../freshness';
import { createTimeoutSignal, normalizePollutantUnit } from '../units';
import { createHttpError } from '../../utils/common';
import type {
  AirQualityProvider,
  NormalizedStationSample,
  ProviderCitySnapshot,
  ProviderRuntimeContext,
} from '../types';

// ============================================================
// Zero-dependency Web Crypto Ed25519 JWT Signer (Cloudflare Workers + Node 20+)
// Spec: Header { alg: "EdDSA", kid: CREDENTIAL_ID }, Payload { sub: PROJECT_ID, iat: now-30, exp: iat+900 }
// ============================================================
interface CachedJwtEntry {
  cacheKey: string;
  token: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

let cachedJwt: CachedJwtEntry | null = null;

function fnv1aHash(str: string): string {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlEncodeJson(obj: Record<string, unknown>): string {
  const utf8 = new TextEncoder().encode(JSON.stringify(obj));
  return base64UrlEncodeBytes(utf8);
}

function pemToPkcs8Bytes(pem: string): Uint8Array {
  const cleaned = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');

  if (typeof atob === 'function') {
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(cleaned, 'base64'));
}

export async function signQWeatherJwt(params: {
  developerId?: string;
  projectId: string;
  credentialId: string;
  privateKeyPem: string;
  nowMs?: number;
  ttlSeconds?: number;
}): Promise<string> {
  const nowMs = params.nowMs ?? Date.now();
  const ttlSeconds = Math.min(Math.max(params.ttlSeconds ?? 900, 60), 82800); // 15 min default, < 24h QWeather max
  const cacheKey = `${params.developerId || ''}:${params.projectId}:${params.credentialId}:${fnv1aHash(params.privateKeyPem)}`;

  if (
    cachedJwt &&
    cachedJwt.cacheKey === cacheKey &&
    cachedJwt.issuedAtMs <= nowMs &&
    cachedJwt.expiresAtMs - nowMs > 120_000
  ) {
    return cachedJwt.token;
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable for Ed25519 JWT signing');
  }

  const pkcs8Bytes = pemToPkcs8Bytes(params.privateKeyPem);
  // Copy into a clean ArrayBuffer to satisfy strict BufferSource typing across Workers & Node
  const keyBuffer = pkcs8Bytes.buffer.slice(
    pkcs8Bytes.byteOffset,
    pkcs8Bytes.byteOffset + pkcs8Bytes.byteLength
  ) as ArrayBuffer;

  // Support both standard W3C WebCrypto "Ed25519" and legacy Cloudflare workerd "NODE-ED25519"
  let cryptoKey: CryptoKey;
  let signAlgo: AlgorithmIdentifier = 'Ed25519';
  try {
    cryptoKey = await subtle.importKey('pkcs8', keyBuffer, { name: 'Ed25519' }, false, ['sign']);
  } catch {
    const legacyAlgo = { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' };
    cryptoKey = await subtle.importKey('pkcs8', keyBuffer, legacyAlgo, false, ['sign']);
    signAlgo = 'NODE-ED25519';
  }

  const iat = Math.floor(nowMs / 1000) - 30; // 30s clock-skew tolerance per QWeather docs
  const exp = iat + ttlSeconds;

  const headerB64 = base64UrlEncodeJson({ alg: 'EdDSA', kid: params.credentialId });
  const payloadObj: Record<string, unknown> = params.developerId
    ? { iss: params.developerId, sub: params.projectId, iat, exp }
    : { sub: params.projectId, iat, exp };
  const payloadB64 = base64UrlEncodeJson(payloadObj);
  const signingInput = `${headerB64}.${payloadB64}`;

  const signatureBuffer = await subtle.sign(
    signAlgo,
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const sigB64 = base64UrlEncodeBytes(new Uint8Array(signatureBuffer));
  const token = `${signingInput}.${sigB64}`;

  cachedJwt = {
    cacheKey,
    token,
    issuedAtMs: iat * 1000,
    expiresAtMs: exp * 1000,
  };

  return token;
}

interface QWeatherTagRecord {
  tag: string;
  firstSeenMs: number;
}

// Per-isolate content fingerprint tracker: detects QWeather frozen feeds (> 3h unchanged metadata.tag)
const MAX_QWEATHER_TAG_ENTRIES = 500;
const qweatherTagTracker = new Map<string, QWeatherTagRecord>();
export const QWEATHER_STALL_THRESHOLD_MIN = 180; // 3 hours unchanged tag -> suspected upstream stall

// Dedicated cooldown for `/v7/weather/now` when quota (402/429) or endpoint auth (401/403) fails,
// preventing weather errors from disrupting the primary Air Quality feed.
const QWEATHER_WEATHER_COOLDOWN_MS = 30 * 60 * 1000;
let qweatherWeatherCooldownUntilMs = 0;

export function clearQWeatherWeatherCooldown(): void {
  qweatherWeatherCooldownUntilMs = 0;
}

export function isQWeatherWeatherCoolingDown(nowMs: number): boolean {
  return nowMs < qweatherWeatherCooldownUntilMs;
}

function setQWeatherTagBounded(cityId: string, record: QWeatherTagRecord): void {
  if (qweatherTagTracker.has(cityId)) {
    qweatherTagTracker.delete(cityId);
  } else if (qweatherTagTracker.size >= MAX_QWEATHER_TAG_ENTRIES) {
    const oldest = qweatherTagTracker.keys().next().value;
    if (oldest !== undefined) qweatherTagTracker.delete(oldest);
  }
  qweatherTagTracker.set(cityId, record);
}

export function clearQWeatherTagTracker(): void {
  qweatherTagTracker.clear();
}

/**
 * Non-destructive KV seed for per-isolate QWeather content-tag stall tracking:
 * only initializes when the isolate has no tracker entry yet (or merges an earlier firstSeenMs for the same tag),
 * never overwriting a newer tag already observed in this isolate.
 */
export function seedQWeatherContentTag(
  cityId: string,
  tag: string | undefined,
  firstSeenMs: number
): void {
  if (!tag || !Number.isFinite(firstSeenMs) || firstSeenMs <= 0) return;
  const existing = qweatherTagTracker.get(cityId);
  if (!existing) {
    setQWeatherTagBounded(cityId, { tag, firstSeenMs });
  } else if (existing.tag === tag && firstSeenMs < existing.firstSeenMs) {
    setQWeatherTagBounded(cityId, { tag, firstSeenMs });
  }
}

export function trackQWeatherContentTag(
  cityId: string,
  tag: string | undefined,
  nowMs: number,
  seed?: QWeatherTagRecord
): { contentTag?: string; tagFirstSeenMs?: number; unchangedMinutes?: number; isStalled: boolean } {
  if (!tag) return { isStalled: false };
  const existing = qweatherTagTracker.get(cityId) || seed;
  if (existing && existing.tag === tag) {
    const firstSeenMs = Math.min(existing.firstSeenMs, nowMs);
    setQWeatherTagBounded(cityId, { tag, firstSeenMs });
    const unchangedMinutes = Math.max(0, Math.round((nowMs - firstSeenMs) / 60_000));
    return {
      contentTag: tag,
      tagFirstSeenMs: firstSeenMs,
      unchangedMinutes,
      isStalled: unchangedMinutes >= QWEATHER_STALL_THRESHOLD_MIN,
    };
  }
  setQWeatherTagBounded(cityId, { tag, firstSeenMs: nowMs });
  return {
    contentTag: tag,
    tagFirstSeenMs: nowMs,
    unchangedMinutes: 0,
    isStalled: false,
  };
}

export function clearQWeatherJwtCache(): void {
  cachedJwt = null;
}

async function buildAuthHeaders(ctx: ProviderRuntimeContext): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (
    ctx.env.qweatherProjectId &&
    ctx.env.qweatherCredentialId &&
    ctx.env.qweatherPrivateKey
  ) {
    const jwt = await signQWeatherJwt({
      developerId: ctx.env.qweatherDeveloperId,
      projectId: ctx.env.qweatherProjectId,
      credentialId: ctx.env.qweatherCredentialId,
      privateKeyPem: ctx.env.qweatherPrivateKey,
      nowMs: ctx.nowMs,
    });
    headers.Authorization = `Bearer ${jwt}`;
  } else if (ctx.env.qweatherJwt) {
    headers.Authorization = `Bearer ${ctx.env.qweatherJwt}`;
  } else if (ctx.env.qweatherApiKey) {
    headers['X-QW-Api-Key'] = ctx.env.qweatherApiKey;
  }

  return headers;
}

function getBaseHost(ctx: ProviderRuntimeContext): string {
  const raw = ctx.env.qweatherHost || 'https://devapi.qweather.com';
  return raw.startsWith('http') ? raw.replace(/\/+$/, '') : `https://${raw.replace(/\/+$/, '')}`;
}

/**
 * QWeather Real-Time Weather API (`/v7/weather/now`):
 * - Uses official CMA-fused ground meteorological observations in China/HK/MO.
 * - `location` MUST be `longitude,latitude` (max 2 decimals per QWeather spec).
 * - Under `unit=m`, `windSpeed` is returned in km/h -> converted to m/s (`kmh / 3.6`).
 * - Shares the 50,000 req/month free quota with Air Quality; gracefully enters 30m cooldown on 402/403/429
 *   so weather falls back to WAQI official ground stations -> Open-Meteo without affecting AQ.
 */
async function fetchQWeatherCurrentWeather(
  city: CityMeta,
  host: string,
  headers: Record<string, string>,
  ctx: ProviderRuntimeContext,
  timeoutMs: number
): Promise<WeatherInfo | undefined> {
  if (!ctx.enrichWeather || isQWeatherWeatherCoolingDown(ctx.nowMs) || ctx.signal?.aborted) {
    return undefined;
  }

  const location = `${city.longitude.toFixed(2)},${city.latitude.toFixed(2)}`;
  const url = `${host}/v7/weather/now?location=${encodeURIComponent(location)}&lang=zh&unit=m`;

  try {
    const res = await ctx.fetchImpl(url, {
      headers,
      signal: createTimeoutSignal(Math.min(timeoutMs, 3000), ctx.signal),
    });

    if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) {
      qweatherWeatherCooldownUntilMs = ctx.nowMs + QWEATHER_WEATHER_COOLDOWN_MS;
      return undefined;
    }
    if (!res.ok) return undefined;

    const json = (await res.json()) as any;
    const code = String(json?.code || '');
    if (code === '401' || code === '402' || code === '403' || code === '429') {
      qweatherWeatherCooldownUntilMs = ctx.nowMs + QWEATHER_WEATHER_COOLDOWN_MS;
      return undefined;
    }
    if (code !== '200' || !json?.now || typeof json.now !== 'object') {
      return undefined;
    }

    const now = json.now;
    const parseFinite = (raw: unknown): number | undefined => {
      if (raw === null || raw === undefined || raw === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };

    const tempRaw = parseFinite(now.temp);
    const humidityRaw = parseFinite(now.humidity);
    const windKmhRaw = parseFinite(now.windSpeed);
    const pressureRaw = parseFinite(now.pressure);

    const weather: WeatherInfo = {
      temp: tempRaw !== undefined ? Math.round(tempRaw * 10) / 10 : undefined,
      humidity:
        humidityRaw !== undefined && humidityRaw >= 0 && humidityRaw <= 100
          ? Math.round(humidityRaw)
          : undefined,
      // QWeather metric windSpeed is km/h; platform displays m/s
      windSpeed:
        windKmhRaw !== undefined && windKmhRaw >= 0
          ? Math.round((windKmhRaw / 3.6) * 10) / 10
          : undefined,
      pressure:
        pressureRaw !== undefined && pressureRaw > 0
          ? Math.round(pressureRaw * 10) / 10
          : undefined,
    };

    return weather.temp !== undefined ||
      weather.humidity !== undefined ||
      weather.windSpeed !== undefined ||
      weather.pressure !== undefined
      ? weather
      : undefined;
  } catch {
    return undefined;
  }
}

function extractPollutantsFromQWeather(rawList: any[]): PollutantValues {
  const pollutants: PollutantValues = {};
  if (!Array.isArray(rawList)) return pollutants;

  for (const item of rawList) {
    const code = String(item?.code || '').toLowerCase();
    const val = Number(item?.concentration?.value);
    const unit = item?.concentration?.unit as string | undefined;
    if (!Number.isFinite(val) || val < 0) continue;

    if (code === 'pm2p5' || code === 'pm25') {
      pollutants.pm25 = normalizePollutantUnit('pm25', val, unit);
    } else if (code === 'pm10') {
      pollutants.pm10 = normalizePollutantUnit('pm10', val, unit);
    } else if (code === 'o3') {
      pollutants.o3 = normalizePollutantUnit('o3', val, unit);
    } else if (code === 'no2') {
      pollutants.no2 = normalizePollutantUnit('no2', val, unit);
    } else if (code === 'so2') {
      pollutants.so2 = normalizePollutantUnit('so2', val, unit);
    } else if (code === 'co') {
      pollutants.co = normalizePollutantUnit('co', val, unit);
    }
  }
  return pollutants;
}

/**
 * QWeather (和风天气) Air Quality API v1 Provider:
 * - Connects directly to CNEMC national/provincial stations in China (typical latency 10-25 min)
 * - Global 1x1km coverage with multi-standard & physical concentrations
 * - Supports automatic Ed25519 JWT dynamic signing (`QWEATHER_PROJECT_ID` + `QWEATHER_CREDENTIAL_ID` + `QWEATHER_PRIVATE_KEY`),
 *   as well as static `QWEATHER_JWT` or `QWEATHER_API_KEY` + custom `QWEATHER_API_HOST`
 */
export const qweatherProvider: AirQualityProvider = {
  id: 'qweather',
  name: '和风天气空气质量',
  shortName: '和风天气',
  tier: 'station-grid-fusion',
  supportedCountries: '*',
  supportsBrowserDirect: false, // Server/Edge only to protect QWeather credentials

  isAvailable(ctx: ProviderRuntimeContext): boolean {
    const hasDynamicJwt = Boolean(
      ctx.env.qweatherProjectId &&
        ctx.env.qweatherCredentialId &&
        ctx.env.qweatherPrivateKey
    );
    return Boolean(
      ctx.env.qweatherHost &&
        (hasDynamicJwt || ctx.env.qweatherJwt || ctx.env.qweatherApiKey)
    );
  },

  realtime: {
    async fetchCitySnapshot(
      city: CityMeta,
      ctx: ProviderRuntimeContext
    ): Promise<ProviderCitySnapshot | null> {
      const host = getBaseHost(ctx);
      const headers = await buildAuthHeaders(ctx);
      const timeoutMs = ctx.timeoutMs ?? 4500;
      let subrequestsUsed = 0;

      const lat = city.latitude.toFixed(4);
      const lon = city.longitude.toFixed(4);
      const url = `${host}/airquality/v1/current/${lat}/${lon}?lang=zh`;

      // Launch official CMA-fused weather (`/v7/weather/now`) in parallel with Air Quality (0ms added RTT)
      const shouldFetchWeather = Boolean(
        ctx.enrichWeather && !isQWeatherWeatherCoolingDown(ctx.nowMs) && !ctx.signal?.aborted
      );
      const weatherCtrl =
        shouldFetchWeather && typeof AbortController !== 'undefined'
          ? new AbortController()
          : null;
      const onParentAbort = () => weatherCtrl?.abort();
      if (weatherCtrl && ctx.signal) {
        if (ctx.signal.aborted) {
          weatherCtrl.abort();
        } else {
          ctx.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      if (shouldFetchWeather) subrequestsUsed++;
      const weatherPromise = shouldFetchWeather
        ? fetchQWeatherCurrentWeather(
            city,
            host,
            headers,
            weatherCtrl ? { ...ctx, signal: weatherCtrl.signal } : ctx,
            timeoutMs
          )
        : Promise.resolve(undefined);

      let json: any;
      let pollutants: PollutantValues;
      let currentWeather: WeatherInfo | undefined;
      try {
        subrequestsUsed++;
        const res = await ctx.fetchImpl(url, {
          headers,
          signal: createTimeoutSignal(timeoutMs, ctx.signal),
        });

        if (res.status === 401 || res.status === 403 || res.status === 429) {
          throw createHttpError(res.status, `QWeather HTTP ${res.status}`);
        }
        if (!res.ok) return null;

        json = (await res.json()) as any;
        pollutants = extractPollutantsFromQWeather(json?.pollutants);
        if (!hasValidPollutants(pollutants)) return null;

        currentWeather = await weatherPromise;
      } finally {
        if (weatherCtrl && ctx.signal) {
          ctx.signal.removeEventListener('abort', onParentAbort);
        }
        weatherCtrl?.abort();
      }

      const explicitObsMs = parseObservedTimeMs(json?.updateTime || json?.metadata?.updateTime);
      const isEstimatedTime = !explicitObsMs;
      const rawTag = typeof json?.metadata?.tag === 'string' && json.metadata.tag.trim()
        ? json.metadata.tag.trim()
        : undefined;
      const tagState = trackQWeatherContentTag(city.id, rawTag, ctx.nowMs);

      const obsMs = explicitObsMs ?? Math.floor(ctx.nowMs / 3_600_000) * 3_600_000;
      const baseFreshness = computeFreshness(obsMs, ctx.nowMs);
      const freshness = baseFreshness
        ? {
            ...baseFreshness,
            isEstimatedTime,
            ...(tagState.contentTag ? { contentTag: tagState.contentTag } : {}),
            ...(tagState.tagFirstSeenMs ? { tagFirstSeenMs: tagState.tagFirstSeenMs } : {}),
            ...(tagState.isStalled
              ? {
                  delayMinutes: Math.max(baseFreshness.delayMinutes, tagState.unchangedMinutes ?? QWEATHER_STALL_THRESHOLD_MIN),
                  isStale: true,
                }
              : {}),
          }
        : undefined;

      const usIndex = Array.isArray(json?.indexes)
        ? json.indexes.find((idx: any) => String(idx?.code || '').toLowerCase() === 'us-epa')
        : undefined;
      const rawUsAqi =
        typeof usIndex?.aqi === 'number' && usIndex.aqi > 0
          ? Math.round(usIndex.aqi)
          : evaluateAQI(pollutants, 'US').aqi;

      const cityCanonicalId = `qweather:${city.id}` as const;
      const directReading: NormalizedStationSample = {
        stationId: cityCanonicalId,
        providerId: 'qweather',
        rawId: city.id,
        numericUid: hashStationIdToUid(cityCanonicalId),
        name: `${city.nameZh}城区融合观测`,
        latitude: city.latitude,
        longitude: city.longitude,
        isOfficial: true,
        freshness,
        pollutants,
        ...(currentWeather ? { weather: currentWeather } : {}),
        rawUsAqi,
        pm25IaqiUS: calculateUSIAQI(pollutants).pm25,
        pm25IaqiCN: calculateCNIAQI(pollutants).pm25,
      };

      const linkedStations = Array.isArray(json?.stations) ? json.stations : [];
      const maxLinked = Math.min(linkedStations.length, ctx.isServer ? 6 : 8);
      const stationSamples: NormalizedStationSample[] = [];

      let linkedBreakerError: (Error & { status?: number }) | null = null;
      if (maxLinked > 0) {
        const tasks = linkedStations.slice(0, maxLinked).map(async (st: any) => {
          const stId = String(st?.id || '').trim();
          if (!stId) return;
          subrequestsUsed++;
          try {
            const stRes = await ctx.fetchImpl(
              `${host}/airquality/v1/stations/${encodeURIComponent(stId)}?lang=zh`,
              {
                headers,
                signal: createTimeoutSignal(timeoutMs, ctx.signal),
              }
            );
            if (stRes.status === 401 || stRes.status === 403 || stRes.status === 429) {
              linkedBreakerError = createHttpError(stRes.status, `QWeather station HTTP ${stRes.status}`);
              return;
            }
            if (!stRes.ok) return;
            const stJson = (await stRes.json()) as any;
            const stPollutants = extractPollutantsFromQWeather(stJson?.pollutants);
            if (!hasValidPollutants(stPollutants)) return;

            const explicitStObsMs = parseObservedTimeMs(stJson?.updateTime);
            const stObsMs = explicitStObsMs ?? obsMs;
            const stBaseFreshness = computeFreshness(stObsMs, ctx.nowMs);
            const stIsEstimated = !explicitStObsMs;
            const stFreshness = stBaseFreshness
              ? {
                  ...stBaseFreshness,
                  isEstimatedTime: stIsEstimated,
                  ...(tagState.contentTag ? { contentTag: tagState.contentTag } : {}),
                  ...(tagState.tagFirstSeenMs ? { tagFirstSeenMs: tagState.tagFirstSeenMs } : {}),
                  ...(tagState.isStalled
                    ? {
                        delayMinutes: Math.max(
                          stBaseFreshness.delayMinutes,
                          tagState.unchangedMinutes ?? QWEATHER_STALL_THRESHOLD_MIN
                        ),
                        isStale: true,
                      }
                    : {}),
                }
              : undefined;
            const stCanonical = `qweather:${stId}` as const;
            stationSamples.push({
              stationId: stCanonical,
              providerId: 'qweather',
              rawId: stId,
              numericUid: hashStationIdToUid(stCanonical),
              name: st.name || stId,
              latitude: typeof st.latitude === 'number' ? st.latitude : city.latitude,
              longitude: typeof st.longitude === 'number' ? st.longitude : city.longitude,
              isOfficial: true,
              freshness: stFreshness,
              pollutants: stPollutants,
              rawUsAqi: evaluateAQI(stPollutants, 'US').aqi,
              pm25IaqiUS: calculateUSIAQI(stPollutants).pm25,
              pm25IaqiCN: calculateCNIAQI(stPollutants).pm25,
            });
          } catch {
            // Skip individual station timeout
          }
        });
        await Promise.all(tasks);
      }

      if (linkedBreakerError && stationSamples.length === 0) {
        throw linkedBreakerError;
      }

      return {
        providerId: 'qweather',
        providerName: '和风天气',
        tier: stationSamples.length > 0 ? 'ground-official' : 'station-grid-fusion',
        stations: stationSamples,
        directCityReading: directReading,
        attributions: [{ name: '和风天气 QWeather Air Quality', url: 'https://www.qweather.com/' }],
        subrequestsUsed,
      };
    },
  },

  // Note: QWeather `/airquality/v1/hourly/` returns FUTURE hourly forecasts rather than past 24h observations,
  // so per AGENTS.md §9 we intentionally omit `hourlyTrend` here and let past 24h charts use real historical feeds.

  forecast: {
    async fetch5DayForecast(lat, lon, ctx) {
      const host = getBaseHost(ctx);
      const headers = await buildAuthHeaders(ctx);
      const res = await ctx.fetchImpl(
        `${host}/airquality/v1/daily/${lat.toFixed(4)}/${lon.toFixed(4)}?lang=zh`,
        {
          headers,
          signal: createTimeoutSignal(ctx.timeoutMs ?? 4500, ctx.signal),
        }
      );
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        throw createHttpError(res.status, `QWeather forecast HTTP ${res.status}`);
      }
      if (!res.ok) return null;
      const json = (await res.json()) as any;
      const days: any[] = Array.isArray(json?.days) ? json.days : [];
      if (days.length === 0) return null;

      const list: ForecastDay[] = days
        .slice(0, 5)
        .map((d) => {
          const day = String(d?.forecastStartTime || '').slice(0, 10);
          const pollutants = extractPollutantsFromQWeather(d?.pollutants);
          const avg = Math.round(pollutants.pm25 ?? 0);
          // QWeather daily forecast only provides daily mean; do not fabricate synthetic +/-20% min/max bounds.
          return {
            day,
            avg,
            min: avg,
            max: avg,
          };
        })
        .filter((d) => d.day.length === 10 && d.avg > 0);

      if (list.length === 0) return null;
      return {
        list,
        source: '和风天气空气质量预报',
      };
    },
  },
};
