import { findCity } from '../constants/cities';
import { HOT_CITY_PACKS, HOT_CITY_WAQI_HUB_IDX } from '../constants/hot-cities';
export { HOT_CITY_PACKS, HOT_CITY_WAQI_HUB_IDX };
import type { AirQualityRecord, CityMeta } from '../types';
import { calculateCNIAQI, evaluateAQI } from '../aqi-calculator';
import {
  aggregateCompositeRecord,
  aggregateWeatherFromStations,
  extractStationMetricsFromIaqi,
  StationCompositeSample,
} from './composite-aggregator';
import { mergeWeatherInfo } from '../utils/common';
import {
  DEFAULT_WAQI_TOKENS,
  KVNamespaceLike,
  RANKING_DRAFT_KEY,
  RankingDraftState,
  extractBestWaqiStationIdxFromDraft,
  extractStationsFromRankingDraft,
} from './cf-ranking-engine';
import {
  EdgeCityRealtimeResult,
  filterStationsEdge,
  parseWaqiStationResponse,
} from './cf-city-realtime';
import {
  build24HourPointsFromWaqiObs,
  extractWaqiObsFromJson,
  fetchWaqiHourlyRawText,
} from './waqi-decoder';
import type { HourlyTrendResult } from './realtime-trend';
import {
  buildHourlyRingPointFromStations,
  composeHourlyTrendWithRing,
  HOURLY_RING_MAX_HOURS,
  upsertHourlyRingPoints,
} from './hourly-ring';
import {
  createTimeoutSignal,
  defaultProviderRegistry,
  fetch5DayForecastMultiSource,
  fetchCityRealtimeMultiSource,
  formatLocalTimeForCityWithTz,
  getCityUtcOffsetMinutes,
  getRealtimeChainForCountry,
  RawEnvBag,
  refreshFreshnessMeta,
  resolveProviderSecrets,
} from '../datasources';
import {
  QWEATHER_STALL_THRESHOLD_MIN,
  seedQWeatherContentTag,
} from '../datasources/providers/qweather.provider';
import { openaqProvider } from '../datasources/providers/openaq.provider';

// HOT_CITY_PACKS 由 lib/constants/hot-cities.ts 统一维护并在此 re-export，确保 Cron 与前端共享单一事实源。
// 对应 Cron #2：`9-18,39-48 * * * *`（每 30 分钟全量更新，10 批 × 2 轮/时 × 24 时 = 480 次 KV 写/天）

export const HOT_PACK_KEY_PREFIX = 'hot:';
export const HOT_PACK_START_MINUTE = 9;
export const MAX_SUBREQUESTS_PER_PACK = 44; // 44 fetch + 2 KV ops = 46 < 50 免费版硬上限
export const MAX_STATIONS_PER_HOT_CITY = 24;
export const HOT_CACHE_MAX_AGE_MS = 90 * 60 * 1000; // 实况超过 90 分钟未刷新视为过期回源
export const MULTI_STATION_REUSE_WINDOW_MS = 50 * 60 * 1000; // 同城 WAQI 多站分项采样 50m 错峰复用，实现一小时两轮 88 subrequests 翻倍
export const HOURLY_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 72h 历史轨迹正常每小时由多站均值自动续写，遇上游抖动最长容灾保留 6 小时
export const FORECAST_REUSE_WINDOW_MS = 3 * 60 * 60 * 1000; // 未来 5 天预报 3 小时复用一次
export const FORECAST_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 超过 6 小时或跨日失效视为过期
const EDGE_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 4500;

function filterValidForecastDays(
  list: Array<{ day: string; min: number; max: number; avg: number }> | undefined,
  cityTodayStr: string
) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((f) => f && f.day >= cityTodayStr && typeof f.avg === 'number' && Number.isFinite(f.avg) && f.avg > 0)
    .slice(0, 5);
}

const HOT_CITY_TO_PACK = new Map<string, number>();
HOT_CITY_PACKS.forEach((pack, packIdx) => {
  pack.forEach((cityId) => HOT_CITY_TO_PACK.set(cityId, packIdx));
});

export function getHotPackKey(packIndex: number): string {
  return `${HOT_PACK_KEY_PREFIX}${packIndex}`;
}

export function getHotCityPackIndex(cityQuery: string): { city: CityMeta; packIndex: number } | null {
  const city = findCity(cityQuery);
  if (!city) return null;
  const packIndex = HOT_CITY_TO_PACK.get(city.id);
  if (packIndex === undefined) return null;
  return { city, packIndex };
}

/**
 * 对应 Cron 表达式 `9-18,39-48 * * * *`（每 30 分钟 1 轮，10 个分包互不与排行 Cron `0-7,30-37` 冲突）
 */
export function getHotCitiesPackIndexFromDate(date: Date): number {
  const minute = date.getUTCMinutes();
  const offset = minute % 30;
  if (offset >= HOT_PACK_START_MINUTE && offset < HOT_PACK_START_MINUTE + HOT_CITY_PACKS.length) {
    return offset - HOT_PACK_START_MINUTE;
  }
  return -1;
}

/**
 * 批内动态注水配额分配算法：
 * 在严格不超过 totalBudget（44）前提下，让小站数城市 100% 全量采齐，余量均匀分配给大站群都市（单城封顶 24 站）
 */
export function allocateStationBudgets(
  availableCounts: number[],
  totalBudget: number,
  maxPerCity = MAX_STATIONS_PER_HOT_CITY
): number[] {
  const caps = availableCounts.map((n) => Math.max(0, Math.min(n, maxPerCity)));
  const alloc = availableCounts.map(() => 0);
  let remaining = Math.max(0, totalBudget);

  while (remaining > 0) {
    let grantedAny = false;
    for (let i = 0; i < caps.length && remaining > 0; i++) {
      if (alloc[i] < caps[i]) {
        alloc[i]++;
        remaining--;
        grantedAny = true;
      }
    }
    if (!grantedAny) break;
  }

  return alloc;
}

export interface HotCitiesPackPayload {
  packIndex: number;
  updatedAt: string;
  updatedAtMs: number;
  cities: Record<string, EdgeCityRealtimeResult>;
}

export interface HotPackRunSummary {
  packIndex: number;
  citiesProcessed: number;
  subrequestsUsed: number;
  stationsFetched: number;
  perCitySampled: Record<string, number>;
  hourlyCached?: number;
}

/**
 * 从 KV 分包秒读热门大都市预热快照（内网 ~10ms，0 WAQI 外部请求）
 */
export async function readHotCityFromKV(
  kv: KVNamespaceLike,
  cityQuery: string,
  nowMs = Date.now()
): Promise<EdgeCityRealtimeResult | null> {
  const match = getHotCityPackIndex(cityQuery);
  if (!match) return null;

  try {
    const raw = await kv.get(getHotPackKey(match.packIndex));
    if (!raw) return null;
    const pack = JSON.parse(raw) as HotCitiesPackPayload;
    if (!pack || !pack.cities) return null;
    if (typeof pack.updatedAtMs === 'number' && nowMs - pack.updatedAtMs > HOT_CACHE_MAX_AGE_MS) {
      return null;
    }
    const cityResult = pack.cities[match.city.id];
    if (!cityResult || !cityResult.success) return null;
    // 单城复用快照同样严守 90 分钟时效上限，防止包时间戳刷新掩盖单城实际超期
    const cityUpdatedMs = cityResult.updatedAt ? Date.parse(cityResult.updatedAt) : NaN;
    if (Number.isFinite(cityUpdatedMs) && nowMs - cityUpdatedMs > HOT_CACHE_MAX_AGE_MS) {
      return null;
    }
    // 刷新缓存快照中的动态 delayMinutes / isStale，避免复用窗口导致延迟角标冻结
    const refreshedFreshness = refreshFreshnessMeta(cityResult.freshness, nowMs);
    const hasFreshHourly = Boolean(
      cityResult.hourlyTrend?.isReal &&
        Array.isArray(cityResult.hourlyTrend.points) &&
        cityResult.hourlyTrend.points.length >= 3 &&
        (!cityResult.hourlyTrendUpdatedAtMs ||
          nowMs - cityResult.hourlyTrendUpdatedAtMs <= HOURLY_CACHE_MAX_AGE_MS)
    );
    const cityTodayStr = formatLocalTimeForCityWithTz(
      nowMs,
      match.city.country,
      match.city.longitude,
      match.city.latitude
    ).localTime.slice(0, 10);
    const validForecastList = filterValidForecastDays(cityResult.forecast5Day?.list, cityTodayStr);
    const hasFreshForecast = Boolean(
      validForecastList.length >= 3 &&
        (!cityResult.forecast5DayUpdatedAtMs ||
          nowMs - cityResult.forecast5DayUpdatedAtMs <= FORECAST_CACHE_MAX_AGE_MS)
    );
    const {
      hourlyTrend: _oldTrend,
      hourlyTrendUpdatedAtMs: _oldTrendMs,
      hourlyRingPoints: _internalRing,
      forecast5Day: _oldForecast,
      forecast5DayUpdatedAtMs: _oldForecastMs,
      ...restCityResult
    } = cityResult;
    return {
      ...restCityResult,
      ...(hasFreshHourly
        ? {
            hourlyTrend: cityResult.hourlyTrend,
            hourlyTrendUpdatedAtMs: cityResult.hourlyTrendUpdatedAtMs,
          }
        : {}),
      ...(hasFreshForecast && cityResult.forecast5Day
        ? {
            forecast5Day: {
              list: validForecastList,
              source: cityResult.forecast5Day.source,
            },
            forecast5DayUpdatedAtMs: cityResult.forecast5DayUpdatedAtMs,
          }
        : {}),
      ...(refreshedFreshness ? { freshness: refreshedFreshness } : {}),
      ...(cityResult.baseRecord
        ? {
            baseRecord: {
              ...cityResult.baseRecord,
              freshness: refreshFreshnessMeta(cityResult.baseRecord.freshness, nowMs),
            },
          }
        : {}),
      ...(cityResult.compositeRecord
        ? {
            compositeRecord: {
              ...cityResult.compositeRecord,
              freshness: refreshFreshnessMeta(cityResult.compositeRecord.freshness, nowMs),
            },
          }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 执行单批（4 座大都市）高密度官方站预热并写入独立 KV 分包 `hot:{packIndex}`
 * 支持策略 A 多源路由：当该城具备更低延迟的区域优先源（如和风天气 / OpenAQ）且已配置时，
 * 直接通过多源编排器抓取（通常仅消耗 1~7 subrequests）；否则无缝复用 ranking:draft 执行 WAQI 零 bounds 预热。
 */
export async function runHotCitiesCronPack(
  kv: KVNamespaceLike,
  tokens: string[],
  packIndex: number,
  nowMs = Date.now(),
  fetchImpl: typeof fetch = fetch,
  rawEnv?: RawEnvBag
): Promise<HotPackRunSummary> {
  const cityIds = HOT_CITY_PACKS[packIndex];
  if (!cityIds || cityIds.length === 0) {
    return {
      packIndex,
      citiesProcessed: 0,
      subrequestsUsed: 0,
      stationsFetched: 0,
      perCitySampled: {},
    };
  }

  const activeTokens = tokens.length > 0 ? tokens : [...DEFAULT_WAQI_TOKENS];
  let tokenIdx = packIndex * 11;
  const nextToken = () =>
    activeTokens.length > 0 ? activeTokens[tokenIdx++ % activeTokens.length] : '';

  // Never object-spread Cloudflare Worker `env` (bindings/secrets may be non-enumerable getters)
  const resolved = resolveProviderSecrets(rawEnv);
  const secrets = {
    ...resolved,
    waqiTokens: activeTokens.length > 0 ? activeTokens : resolved.waqiTokens,
  };

  // 预检：读取上一轮热城分包缓存（1 次 KV 读），用于和风免费月配额保护：
  // 和风月免费 50,000 次，若同城上一轮由和风更新且距今 < 50 分钟（同整点），直接复用不重复扣额度
  // （20 城 × 24 次/天 × 30 天 = 14,400 次/月，稳稳控制在免费额度的 30% 以内！）
  const QWEATHER_REUSE_WINDOW_MS = 50 * 60 * 1000;
  let prevPackCities: Record<string, EdgeCityRealtimeResult> = {};
  let prevPackReadFailed = false;
  try {
    const prevRaw = await kv.get(getHotPackKey(packIndex));
    if (prevRaw) {
      const prevPack = JSON.parse(prevRaw) as HotCitiesPackPayload;
      if (prevPack && prevPack.cities) {
        prevPackCities = prevPack.cities;
      }
    }
  } catch {
    prevPackReadFailed = true;
  }

  // 若读取上一轮 KV 分包发生异常，立即中止本轮写入以防销毁已沉淀 72h 环形曲线与和风配额指纹
  if (prevPackReadFailed) {
    return {
      packIndex,
      citiesProcessed: 0,
      subrequestsUsed: 0,
      stationsFetched: 0,
      perCitySampled: {},
      hourlyCached: 0,
    };
  }

  // 预检：哪些城市已配置了优先于 WAQI 的低延迟区域源（如中国大陆配了和风、香港免费直连 EPD、台湾/北美配了 OpenAQ）
  const multiSourceResults: Record<string, EdgeCityRealtimeResult> = {};
  const waqiFallbackCityIds: string[] = [];
  let subrequestsUsed = 0;

  // 统一全流程硬预算 fetch 包装器，确保每条真实外网子请求（无论成功/失败）严格计入预算且不突破 Cloudflare Free 50 子请求红线
  const budgetFetch: typeof fetch = (input, init) => {
    if (subrequestsUsed >= MAX_SUBREQUESTS_PER_PACK) {
      return Promise.reject(new Error('Pack subrequest budget exhausted'));
    }
    subrequestsUsed++;
    return fetchImpl(input, init);
  };

  for (const cityId of cityIds) {
    const city = findCity(cityId);
    if (!city) continue;

    // 若该城上轮由和风成功预热且距今 < 50 分钟（且指纹未卡死 > 3 小时），直接复用节省月度配额
    const prevCity = prevPackCities[city.id];
    const prevUpdatedMs = prevCity?.updatedAt ? Date.parse(prevCity.updatedAt) : 0;
    const prevTag = prevCity?.freshness?.contentTag;
    const prevTagFirstSeenMs = prevCity?.freshness?.tagFirstSeenMs ?? prevUpdatedMs;
    const prevTagUnchangedMin =
      prevTag && prevTagFirstSeenMs > 0
        ? Math.round((nowMs - prevTagFirstSeenMs) / 60_000)
        : 0;
    if (
      prevCity &&
      prevCity.success &&
      prevCity.provenance?.providerId === 'qweather' &&
      prevUpdatedMs > 0 &&
      nowMs - prevUpdatedMs < QWEATHER_REUSE_WINDOW_MS &&
      prevTagUnchangedMin < QWEATHER_STALL_THRESHOLD_MIN
    ) {
      multiSourceResults[city.id] = { ...prevCity };
      continue;
    }

    // 把上一轮 KV 中的和风内容指纹安全种入跟踪器（不覆盖同 Isolate 已观测到的新指纹）
    if (prevTag && prevTagFirstSeenMs > 0) {
      seedQWeatherContentTag(city.id, prevTag, prevTagFirstSeenMs);
    }

    const chain = getRealtimeChainForCountry(city.country);
    const nonWaqiPreferred = chain[0] !== 'waqi';
    const checkCtx = { env: secrets, fetchImpl, nowMs, isServer: true };
    const preferredProvider = nonWaqiPreferred ? defaultProviderRegistry.get(chain[0]) : undefined;
    const hasPreferredSource = Boolean(
      preferredProvider &&
        preferredProvider.realtime &&
        preferredProvider.isAvailable(checkCtx) &&
        !defaultProviderRegistry.breaker.isOpen(preferredProvider.id, nowMs)
    );

    // 仅当存在明确优先的非 WAQI 区域源且余量充足时直接走策略 A 多源编排（通过 budgetFetch 精确记账所有真实外网请求）
    if (hasPreferredSource && subrequestsUsed + 4 <= MAX_SUBREQUESTS_PER_PACK) {
      try {
        const res = await fetchCityRealtimeMultiSource(
          city,
          {
            secrets,
            fetchImpl: budgetFetch,
            nowMs,
            isServer: true,
            enrichWeather: true,
            maxStations: 8,
            concurrency: EDGE_CONCURRENCY,
            timeoutMs: FETCH_TIMEOUT_MS,
          },
          { maxFallbackProbes: 1 }
        );
        if (res && res.success) {
          multiSourceResults[city.id] = res;
          continue;
        }
      } catch {
        // 失败则回落下方 WAQI 通道
      }
    }

    waqiFallbackCityIds.push(cityId);
  }

  // 1. 读取 ranking:draft（1 次 KV 读），同时服务于：
  //    a) WAQI 城零 bounds 复用官方站 UID；
  //    b) 和风/OpenAQ 城 0 外网请求获取最近活跃 WAQI 官方站 idx，用于顺带预热 72h 逐小时轨迹
  let draftCities: RankingDraftState['cities'] = {};
  try {
    const draftRaw = await kv.get(RANKING_DRAFT_KEY);
    if (draftRaw) {
      const parsed = JSON.parse(draftRaw) as RankingDraftState;
      if (parsed && parsed.cities) {
        draftCities = parsed.cities;
      }
    }
  } catch {}

  interface WaqiCityContext {
    city: CityMeta;
    stations: StationCompositeSample[];
    mode: 'waqi-primary' | 'qweather-aux';
    prevCity?: EdgeCityRealtimeResult;
    multiStationAgeMs: number;
    mustFetchRealtime: boolean;
  }

  const allWaqiContexts: WaqiCityContext[] = [];
  const reusedWaqiPrimaryMap: Record<string, EdgeCityRealtimeResult> = {};

  // 1a. WAQI 主源热城（东京/首尔/伦敦/巴黎/柏林/莫斯科/台北/悉尼/墨尔本/曼谷/新加坡/新德里/马德里/罗马等）
  for (const cityId of activeTokens.length > 0 ? waqiFallbackCityIds : []) {
    const city = findCity(cityId);
    if (!city) continue;
    const prevCity = prevPackCities[city.id];
    const hasFreshPrevWaqi = Boolean(
      prevCity &&
        prevCity.success &&
        prevCity.provenance?.providerId === 'waqi' &&
        prevCity.multiStationSampledAtMs &&
        nowMs - prevCity.multiStationSampledAtMs < MULTI_STATION_REUSE_WINDOW_MS
    );
    const multiStationAgeMs =
      prevCity?.multiStationSampledAtMs && prevCity.multiStationSampledAtMs <= nowMs
        ? nowMs - prevCity.multiStationSampledAtMs
        : Infinity;

    // 优先从 ranking:draft 提取该城活跃官方站（按距市中心由近到远排序）
    let stations: StationCompositeSample[] = extractStationsFromRankingDraft(draftCities, city, nowMs);

    // 若该城位于排行 Batch 7（如伦敦/柏林/莫斯科）或冷启动草稿尚空，花 1 次 bounds 子请求补齐官方站列表
    if (stations.length === 0 && !hasFreshPrevWaqi && subrequestsUsed < MAX_SUBREQUESTS_PER_PACK) {
      subrequestsUsed++;
      const minLat = (city.latitude - 0.35).toFixed(4);
      const minLon = (city.longitude - 0.35).toFixed(4);
      const maxLat = (city.latitude + 0.35).toFixed(4);
      const maxLon = (city.longitude + 0.35).toFixed(4);
      const boundsUrl = `https://api.waqi.info/v2/map/bounds?latlng=${minLat},${minLon},${maxLat},${maxLon}&token=${encodeURIComponent(nextToken())}`;
      try {
        const res = await fetchImpl(boundsUrl, { signal: createTimeoutSignal(FETCH_TIMEOUT_MS) });
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          defaultProviderRegistry.breaker.recordFailure('waqi', { status: res.status, nowMs });
        } else if (res.ok) {
          const json = (await res.json()) as any;
          if (json?.status === 'ok' && Array.isArray(json.data)) {
            stations = filterStationsEdge(json.data, city, nowMs);
          } else if (
            json?.status === 'error' &&
            /over\s*quota|invalid\s*key/i.test(String(json?.data || ''))
          ) {
            defaultProviderRegistry.breaker.recordFailure('waqi', { status: 429, nowMs });
          }
        }
      } catch {}
    } else if (stations.length === 0 && hasFreshPrevWaqi && prevCity?.stations?.length) {
      stations = prevCity.stations;
    }

    allWaqiContexts.push({
      city,
      stations,
      mode: 'waqi-primary',
      prevCity,
      multiStationAgeMs,
      mustFetchRealtime: !hasFreshPrevWaqi,
    });
  }

  // 1b. 国内/港澳和风主源热城：接入 WAQI 官方多站实测采样（最多 24 站/城），
  //     同时完成：(1) 下拉框国控站真实 6 项分项与 PM2.5 填充；(2) 全城多站均值 72h 滚动沉淀；(3) 零成本自带 5 天预报。
  //     严格保留 providerId: 'waqi'，绝不混入或污染和风主卡片！
  if (activeTokens.length > 0) {
    for (const [cid, res] of Object.entries(multiSourceResults)) {
      if (res.provenance?.providerId !== 'qweather') continue;
      const city = findCity(cid);
      if (!city) continue;
      const prevCity = prevPackCities[cid];

      const hasFreshEnrichedAux = Boolean(
        prevCity?.multiStationSampledAtMs &&
          nowMs - prevCity.multiStationSampledAtMs < MULTI_STATION_REUSE_WINDOW_MS &&
          prevCity.stations?.some(
            (s) => s.providerId === 'waqi' && s.pollutants && (s.pollutants.pm25 || s.pollutants.pm10)
          )
      );
      if (hasFreshEnrichedAux && prevCity) {
        res.stations = prevCity.stations;
        res.totalOfficialStations = prevCity.stations.length;
        res.multiStationSampledAtMs = prevCity.multiStationSampledAtMs;
        const auxWeather = aggregateWeatherFromStations(prevCity.stations);
        if (auxWeather) {
          res.baseRecord = {
            ...res.baseRecord,
            weather: mergeWeatherInfo(auxWeather, res.baseRecord.weather),
          };
          res.compositeRecord = {
            ...res.compositeRecord,
            weather: mergeWeatherInfo(auxWeather, res.compositeRecord.weather),
          };
        }
        continue;
      }

      const draftStations = extractStationsFromRankingDraft(draftCities, city, nowMs);
      const waqiStations =
        draftStations.length > 0
          ? draftStations
          : (res.stations || []).filter((s) => s.providerId === 'waqi' || s.uid > 0);
      if (waqiStations.length > 0) {
        const multiStationAgeMs =
          prevCity?.multiStationSampledAtMs && prevCity.multiStationSampledAtMs <= nowMs
            ? nowMs - prevCity.multiStationSampledAtMs
            : Infinity;
        allWaqiContexts.push({
          city,
          stations: waqiStations.map((s) => ({
            ...s,
            providerId: 'waqi',
            stationId: s.stationId || `waqi:${s.uid}`,
          })),
          mode: 'qweather-aux',
          prevCity,
          multiStationAgeMs,
          mustFetchRealtime: false,
        });
      }
    }
  }

  // 2. 一小时两轮错峰预算分配（严格 <= 44 subrequests/轮，双轮合计 ~88 subrequests/小时）：
  //    - 仅给尚未攒满 48 点且无有效历史回填的城市预留一次性 api2/OpenAQ 回填预算；
  //    - Tier 1（本小时尚未采样 >= 50m 的城市）优先拿满全城站（最高 24 站/城），超额城顺延至半小时后的下半轮（此时前轮城 0 消耗复用）！
  const HOURLY_REUSE_WINDOW_MS = 50 * 60 * 1000;
  const citiesNeedingBackfillCount = cityIds.filter((cid) => {
    const prev = prevPackCities[cid];
    const ringLen = prev?.hourlyRingPoints?.length || 0;
    if (ringLen >= HOURLY_RING_MAX_HOURS) return false;
    const hasFreshBackfill = Boolean(
      prev?.hourlyTrend?.isReal &&
        prev.hourlyTrend.points.length >= 3 &&
        prev.hourlyTrendUpdatedAtMs &&
        nowMs - prev.hourlyTrendUpdatedAtMs < HOURLY_CACHE_MAX_AGE_MS
    );
    return !hasFreshBackfill;
  }).length;
  const backfillReserve = Math.min(
    citiesNeedingBackfillCount * 2,
    Math.max(0, MAX_SUBREQUESTS_PER_PACK - subrequestsUsed - allWaqiContexts.filter((c) => c.mustFetchRealtime).length)
  );

  const availStationBudget = Math.max(0, MAX_SUBREQUESTS_PER_PACK - subrequestsUsed - backfillReserve);
  const tier1Raw = allWaqiContexts.filter(
    (c) => c.mustFetchRealtime || c.multiStationAgeMs >= MULTI_STATION_REUSE_WINDOW_MS
  );
  const tier2Raw = allWaqiContexts.filter(
    (c) => !c.mustFetchRealtime && c.multiStationAgeMs < MULTI_STATION_REUSE_WINDOW_MS
  );

  // 优先必采实时城，其次按距上次多站采样最久降序，尽量让本轮选中的城都能拉满（>=12 站或 100% 全站），其余城顺延至半小时后另一轮全满
  tier1Raw.sort((a, b) => {
    if (a.mustFetchRealtime !== b.mustFetchRealtime) return a.mustFetchRealtime ? -1 : 1;
    return b.multiStationAgeMs - a.multiStationAgeMs;
  });

  const activeContexts: WaqiCityContext[] = [];
  let demandSoFar = 0;
  for (const ctx of tier1Raw) {
    const cap = Math.min(ctx.stations.length, MAX_STATIONS_PER_HOT_CITY);
    if (ctx.mustFetchRealtime || activeContexts.length === 0) {
      activeContexts.push(ctx);
      demandSoFar += cap;
    } else {
      const remainingForNext = availStationBudget - demandSoFar;
      if (remainingForNext >= Math.min(cap, 12)) {
        activeContexts.push(ctx);
        demandSoFar += cap;
      } else if (ctx.mode === 'qweather-aux' && ctx.prevCity?.stations?.length) {
        // 顺延至半小时后的另一轮前，平滑保留上一小时已富化的国控站分项与气象均值
        const target = multiSourceResults[ctx.city.id];
        if (target) {
          target.stations = ctx.prevCity.stations;
          target.totalOfficialStations = ctx.prevCity.stations.length;
          const auxWeather = aggregateWeatherFromStations(ctx.prevCity.stations);
          if (auxWeather) {
            target.baseRecord = {
              ...target.baseRecord,
              weather: mergeWeatherInfo(auxWeather, target.baseRecord.weather),
            };
            target.compositeRecord = {
              ...target.compositeRecord,
              weather: mergeWeatherInfo(auxWeather, target.compositeRecord.weather),
            };
          }
        }
      }
    }
  }

  // 若 Tier 1 分配后仍有充裕剩余预算，顺手刷新 Tier 2 的 WAQI 主源城；否则复用 30m 内的前轮快照（0 消耗）
  const leftoverForTier2 = Math.max(0, availStationBudget - demandSoFar);
  const tier2Demand = tier2Raw.reduce(
    (sum, c) => sum + Math.min(c.stations.length, MAX_STATIONS_PER_HOT_CITY),
    0
  );
  if (tier2Raw.length > 0 && tier2Demand > 0 && leftoverForTier2 >= tier2Demand) {
    activeContexts.push(...tier2Raw);
  } else {
    for (const ctx of tier2Raw) {
      if (ctx.mode === 'waqi-primary' && ctx.prevCity) {
        reusedWaqiPrimaryMap[ctx.city.id] = { ...ctx.prevCity };
      }
    }
  }

  const budgets = allocateStationBudgets(
    activeContexts.map((ctx) => ctx.stations.length),
    availStationBudget,
    MAX_STATIONS_PER_HOT_CITY
  );

  interface StationTask {
    cityIdx: number;
    stationIdx: number;
    city: CityMeta;
    station: StationCompositeSample;
    mode: 'waqi-primary' | 'qweather-aux';
  }

  const tasks: StationTask[] = [];
  const enrichedByCity: StationCompositeSample[][] = activeContexts.map((ctx) => [...ctx.stations]);
  const baseRecordByCity: Array<AirQualityRecord | null> = activeContexts.map(() => null);
  const auxForecastByCity: Array<{ list: Array<{ day: string; min: number; max: number; avg: number }>; source: string } | null> =
    activeContexts.map(() => null);

  activeContexts.forEach((ctx, cityIdx) => {
    const count = budgets[cityIdx];
    for (let sIdx = 0; sIdx < count; sIdx++) {
      tasks.push({
        cityIdx,
        stationIdx: sIdx,
        city: ctx.city,
        station: ctx.stations[sIdx],
        mode: ctx.mode,
      });
    }
  });

  // 3. 6 并发 + 5-Token 轮询拉取全部选中官方站的真实 6 项污染物 + 4 项气象 + 预报
  let cursor = 0;
  let stationsFetched = 0;

  const worker = async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      subrequestsUsed++;
      try {
        const url = `https://api.waqi.info/feed/@${task.station.uid}/?token=${encodeURIComponent(nextToken())}`;
        const res = await fetchImpl(url, { signal: createTimeoutSignal(FETCH_TIMEOUT_MS) });
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          defaultProviderRegistry.breaker.recordFailure('waqi', { status: res.status, nowMs });
          continue;
        }
        if (!res.ok) continue;
        const json = (await res.json()) as any;
        if (
          json?.status === 'error' &&
          /over\s*quota|invalid\s*key/i.test(String(json?.data || ''))
        ) {
          defaultProviderRegistry.breaker.recordFailure('waqi', { status: 429, nowMs });
          continue;
        }
        if (json?.status !== 'ok' || !json.data) continue;

        stationsFetched++;
        const metrics = extractStationMetricsFromIaqi(json.data.iaqi);
        const obsIso = json.data.time?.iso || json.data.time?.s;
        enrichedByCity[task.cityIdx][task.stationIdx] = {
          ...task.station,
          providerId: 'waqi',
          stationId: task.station.stationId || `waqi:${task.station.uid}`,
          station: {
            ...task.station.station,
            ...(obsIso ? { time: obsIso } : {}),
          },
          pm25: metrics.pm25,
          pm25IaqiUS: metrics.pm25IaqiUS,
          pm25IaqiCN: metrics.pm25IaqiCN,
          pollutants: metrics.pollutants,
          weather: metrics.weather,
        };

        if (task.mode === 'waqi-primary') {
          // 优先取距市中心最近的官方站 (stationIdx === 0) 作为基准元数据与预报源
          if (task.stationIdx === 0 || !baseRecordByCity[task.cityIdx]) {
            baseRecordByCity[task.cityIdx] = parseWaqiStationResponse(json.data, task.city, nowMs);
          }
        } else if (!auxForecastByCity[task.cityIdx] && json.data.forecast?.daily?.pm25) {
          // 国内和风城顺手白嫖官方站响应自带的 5 天预报（0 额外子请求）
          const parsedRec = parseWaqiStationResponse(json.data, task.city, nowMs);
          const todayStr = formatLocalTimeForCityWithTz(
            nowMs,
            task.city.country,
            task.city.longitude,
            task.city.latitude
          ).localTime.slice(0, 10);
          const validDays = filterValidForecastDays(parsedRec.forecast?.pm25, todayStr);
          if (validDays.length >= 3) {
            auxForecastByCity[task.cityIdx] = {
              list: validDays,
              source: 'WAQI 官方站点扩散模型',
            };
          }
        }
      } catch {
        // 单站超时静默容灾
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(EDGE_CONCURRENCY, tasks.length) }, () => worker())
  );

  // 4. 聚合每座城市的全 6 项污染物 + 4 项气象多站均值，并追踪本轮完成多站实测的城市集合
  const updatedIso = new Date(nowMs).toISOString();
  const citiesMap: Record<string, EdgeCityRealtimeResult> = {
    ...reusedWaqiPrimaryMap,
    ...multiSourceResults,
  };
  const sampledThisRun = new Set<string>();
  const perCitySampled: Record<string, number> = {};
  for (const [cid, res] of Object.entries(reusedWaqiPrimaryMap)) {
    perCitySampled[cid] = res.sampledStations;
  }
  for (const [cid, res] of Object.entries(multiSourceResults)) {
    perCitySampled[cid] = res.sampledStations;
    stationsFetched += res.sampledStations;
    if (res.provenance?.providerId === 'openaq' || res.provenance?.providerId === 'waqi') {
      sampledThisRun.add(cid);
    }
  }

  activeContexts.forEach((ctx, cityIdx) => {
    const enriched = enrichedByCity[cityIdx];
    const hasAnyEnriched = enriched.some(
      (s) => s.pollutants && (s.pollutants.pm25 || s.pollutants.pm10 || s.pollutants.o3 || s.pollutants.no2)
    );

    if (ctx.mode === 'qweather-aux') {
      const target = citiesMap[ctx.city.id];
      if (!target) return;
      if (hasAnyEnriched) {
        target.stations = enriched;
        target.totalOfficialStations = enriched.length;
        target.multiStationSampledAtMs = nowMs;
        sampledThisRun.add(ctx.city.id);
        const auxWeather = aggregateWeatherFromStations(enriched);
        if (auxWeather) {
          target.baseRecord = {
            ...target.baseRecord,
            weather: mergeWeatherInfo(auxWeather, target.baseRecord.weather),
          };
          target.compositeRecord = {
            ...target.compositeRecord,
            weather: mergeWeatherInfo(auxWeather, target.compositeRecord.weather),
          };
        }
      }
      const inlineFc = auxForecastByCity[cityIdx];
      if (inlineFc) {
        target.forecast5Day = inlineFc;
        target.forecast5DayUpdatedAtMs = nowMs;
      }
      return;
    }

    let baseRecord = baseRecordByCity[cityIdx];
    if (!baseRecord) {
      const fb = enriched.find((s) => s.pollutants && (s.pollutants.pm25 || s.pollutants.pm10));
      if (!fb) {
        if (ctx.prevCity) citiesMap[ctx.city.id] = ctx.prevCity;
        return;
      }
      const pollutants = fb.pollutants || {};
      const iaqiCN = calculateCNIAQI(pollutants);
      baseRecord = {
        id: ctx.city.id,
        name: ctx.city.nameZh,
        nameEn: ctx.city.nameEn,
        country: ctx.city.country,
        isDomestic: Boolean(ctx.city.isDomestic),
        stationIdx: fb.uid,
        latitude: fb.lat,
        longitude: fb.lon,
        updateTime: fb.station?.time || updatedIso,
        pollutants,
        iaqi: iaqiCN,
        iaqiCN,
        evaluationCN: evaluateAQI(pollutants, 'CN'),
        evaluationUS: evaluateAQI(pollutants, 'US'),
        weather: fb.weather,
      };
    }

    const compositeRecord = {
      ...aggregateCompositeRecord(baseRecord, enriched, ctx.city, 'CN', false),
      freshness: baseRecord.freshness,
      provenance: baseRecord.provenance,
    };
    const sampledCount = compositeRecord.compositeStationCount || budgets[cityIdx];
    perCitySampled[ctx.city.id] = sampledCount;
    if (hasAnyEnriched) {
      sampledThisRun.add(ctx.city.id);
    }

    citiesMap[ctx.city.id] = {
      success: true,
      cityId: ctx.city.id,
      baseRecord,
      stations: enriched,
      compositeRecord,
      totalOfficialStations: ctx.stations.length,
      sampledStations: sampledCount,
      updatedAt: updatedIso,
      provenance: baseRecord.provenance,
      freshness: baseRecord.freshness,
      multiStationSampledAtMs: nowMs,
    };
  });

  // 4.5 自建 72h 全城多站算术平均滚动沉淀（0 额外外网请求，0 受 api2 限流影响）：
  //     本轮完成真实多站采样的城市立即把当小时多站 6 项均值写入 hourlyRingPoints，并与已有历史回填无缝合成！
  const ringSampledCountByCity: Record<string, number> = {};
  for (const [cid, cityRes] of Object.entries(citiesMap)) {
    const cityMeta = findCity(cid);
    const prevCity = prevPackCities[cid];
    if (!cityMeta) continue;

    // 兜底补齐和风城空下拉列表（若未命中 WAQI 采样且 stations 为空）
    if (!cityRes.stations || cityRes.stations.length === 0) {
      const draftStations = extractStationsFromRankingDraft(draftCities, cityMeta, nowMs);
      if (draftStations.length > 0) {
        cityRes.stations = draftStations;
        cityRes.totalOfficialStations = draftStations.length;
      }
    }

    const ringSample = sampledThisRun.has(cid)
      ? buildHourlyRingPointFromStations(cityRes.stations || [], cityMeta, nowMs)
      : null;
    const updatedRing = upsertHourlyRingPoints(
      prevCity?.hourlyRingPoints,
      ringSample?.point ?? null,
      nowMs
    );
    cityRes.hourlyRingPoints = updatedRing;
    const ringStationCount =
      ringSample?.sampledStations ||
      (cityRes.stations || []).filter((s) => s.pollutants && (s.pollutants.pm25 || s.pollutants.pm10)).length ||
      cityRes.sampledStations ||
      1;
    ringSampledCountByCity[cid] = ringStationCount;

    const ringProviderId = cityRes.provenance?.providerId === 'openaq' ? 'openaq' : 'waqi';
    const prevBackfillFresh =
      prevCity?.hourlyTrend?.isReal &&
      prevCity.hourlyTrend.points.length >= 3 &&
      (!prevCity.hourlyTrendUpdatedAtMs || nowMs - prevCity.hourlyTrendUpdatedAtMs < HOURLY_CACHE_MAX_AGE_MS)
        ? prevCity.hourlyTrend
        : undefined;

    const composed = composeHourlyTrendWithRing({
      ringPoints: updatedRing,
      backfillTrend: prevBackfillFresh,
      city: cityMeta,
      nowMs,
      sampledStations: ringStationCount,
      ringProviderId,
    });
    if (composed) {
      cityRes.hourlyTrend = composed;
      cityRes.hourlyTrendUpdatedAtMs = ringSample ? nowMs : (prevCity?.hourlyTrendUpdatedAtMs ?? nowMs);
    }
  }

  // 5. 72h 冷启动早期历史一次性回填（仅当某城自建 ring 尚不足 72h 且合成点数 < 48 或尚无有效底稿时才触发，
  //    一旦 ring 滚满 72h 彻底不再调用 api2.waqi.info！）
  interface HourlyPrewarmTask {
    cityId: string;
    city: CityMeta;
    candidates: number[];
    prevCity?: EdgeCityRealtimeResult;
    priorityAgeMs: number;
  }
  const hourlyCandidatesQueue: HourlyPrewarmTask[] = [];

  for (const [cid, cityRes] of Object.entries(citiesMap)) {
    const cityMeta = findCity(cid);
    const prevCity = prevPackCities[cid];

    // 构造去重有序的小时流候选站池：上次验证成功站 -> 已验证城市主站 -> 主实况 WAQI 站 -> ranking:draft 最近 2 个官方站
    const candidateSet = new Set<number>();
    const addCandidate = (uid?: number) => {
      if (typeof uid === 'number' && Number.isFinite(uid) && uid > 0) {
        candidateSet.add(uid);
      }
    };
    addCandidate(prevCity?.hourlyWaqiIdx);
    addCandidate(HOT_CITY_WAQI_HUB_IDX[cid]);
    addCandidate(cityRes.baseRecord?.stationIdx);
    if (cityMeta) {
      const draftList = extractStationsFromRankingDraft(draftCities, cityMeta, nowMs);
      for (const st of draftList.slice(0, 2)) {
        addCandidate(st.uid);
      }
    }
    addCandidate(extractBestWaqiStationIdxFromDraft(draftCities, cid, nowMs));
    addCandidate(prevCity?.waqiStationIdx);
    const candidates = Array.from(candidateSet);

    if (candidates[0]) {
      cityRes.waqiStationIdx = candidates[0];
    }
    if (prevCity?.hourlyWaqiIdx) {
      cityRes.hourlyWaqiIdx = prevCity.hourlyWaqiIdx;
    }

    const ringLen = cityRes.hourlyRingPoints?.length || 0;
    if (ringLen >= HOURLY_RING_MAX_HOURS) {
      // 已攒满纯自建 72h 全城多站平均，彻底告别 api2.waqi.info！
      continue;
    }

    const prevBackfillExists = Boolean(
      prevCity?.hourlyTrend?.isReal &&
        prevCity.hourlyTrend.points.length >= 3 &&
        prevCity.hourlyTrendUpdatedAtMs
    );
    const prevBackfillAgeMs =
      prevBackfillExists && prevCity?.hourlyTrendUpdatedAtMs
        ? nowMs - prevCity.hourlyTrendUpdatedAtMs
        : Infinity;

    // 已有新鲜底稿（<50m，或合成曲线已有 >=48h 历史且未超 6h）时无需重复打 api2
    if (
      prevBackfillExists &&
      (prevBackfillAgeMs < HOURLY_REUSE_WINDOW_MS ||
        ((cityRes.hourlyTrend?.points.length || 0) >= 48 && prevBackfillAgeMs < HOURLY_CACHE_MAX_AGE_MS))
    ) {
      continue;
    }

    if (cityMeta && candidates.length > 0) {
      hourlyCandidatesQueue.push({
        cityId: cid,
        city: cityMeta,
        candidates,
        prevCity,
        priorityAgeMs: prevBackfillAgeMs,
      });
    }
  }

  // 优先给尚无早期历史底稿的城市回填，串行执行并感知 api2 20s 限流空壳
  hourlyCandidatesQueue.sort((a, b) => b.priorityAgeMs - a.priorityAgeMs);
  let waqiApi2Throttled = false;

  for (let taskIdx = 0; taskIdx < hourlyCandidatesQueue.length; taskIdx++) {
    const { cityId, city, candidates } = hourlyCandidatesQueue[taskIdx];
    const cityRes = citiesMap[cityId];
    if (!cityRes) continue;
    if (subrequestsUsed + 2 > MAX_SUBREQUESTS_PER_PACK) break;

    if (taskIdx > 0 && fetchImpl === fetch) {
      await new Promise((r) => setTimeout(r, 250));
    }

    let fetchedBackfill: HourlyTrendResult | null = null;

    if (!waqiApi2Throttled) {
      for (const candidateUid of candidates.slice(0, 2)) {
        if (subrequestsUsed + 2 > MAX_SUBREQUESTS_PER_PACK) break;
        let timedOut = false;
        try {
          const raw = await fetchWaqiHourlyRawText(candidateUid, {
            fetchImpl,
            nowMs,
            tokenTimeoutMs: 6500,
            feedTimeoutMs: 8500,
          });
          subrequestsUsed += raw.subrequestsUsed;
          if (raw.ok) {
            const feedJson = JSON.parse(raw.text) as any;
            const obs = extractWaqiObsFromJson(feedJson);
            if (obs) {
              const offsetMin = getCityUtcOffsetMinutes(
                nowMs,
                city.country,
                city.longitude,
                city.latitude
              );
              const pts = build24HourPointsFromWaqiObs(obs, 'US', offsetMin);
              if (pts.length >= 3) {
                const tz = formatLocalTimeForCityWithTz(
                  nowMs,
                  city.country,
                  city.longitude,
                  city.latitude
                ).timezoneOffset;
                fetchedBackfill = {
                  points: pts,
                  isReal: true,
                  providerId: 'waqi',
                  providerName: 'WAQI',
                  timezoneOffset: tz,
                  source: 'WAQI 官方测站 72h 逐小时实测',
                };
                cityRes.hourlyWaqiIdx = candidateUid;
                cityRes.waqiStationIdx = candidateUid;
                break;
              }
            } else {
              const dtSec = typeof feedJson?.dt === 'string' ? parseFloat(feedJson.dt) : 0;
              if (Number.isFinite(dtSec) && dtSec >= 15) {
                waqiApi2Throttled = true;
                break;
              }
            }
          }
        } catch (err: any) {
          if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
            timedOut = true;
          }
        }
        if (timedOut) break;
      }
    }

    // 海外热城若 WAQI api2 暂不可用且已配置 OpenAQ，顺手回落 OpenAQ 72h 实测流补位
    if (
      !fetchedBackfill &&
      city.country !== 'CN' &&
      secrets.openaqApiKey &&
      openaqProvider.hourlyTrend &&
      subrequestsUsed + 2 <= MAX_SUBREQUESTS_PER_PACK
    ) {
      const countedOpenAqFetch: typeof fetch = (input, init) => {
        if (subrequestsUsed >= MAX_SUBREQUESTS_PER_PACK) {
          return Promise.reject(new Error('Pack subrequest budget exhausted'));
        }
        subrequestsUsed++;
        return fetchImpl(input, init);
      };
      try {
        const oaqTrend = await openaqProvider.hourlyTrend.fetchHourlyTrend(
          { city, standard: 'US' },
          {
            env: secrets,
            fetchImpl: countedOpenAqFetch,
            nowMs,
            isServer: true,
            timeoutMs: 5500,
          }
        );
        if (oaqTrend?.isReal && oaqTrend.points.length >= 3) {
          fetchedBackfill = oaqTrend;
        }
      } catch {}
    }

    if (fetchedBackfill) {
      const ringProviderId = cityRes.provenance?.providerId === 'openaq' ? 'openaq' : 'waqi';
      const composed = composeHourlyTrendWithRing({
        ringPoints: cityRes.hourlyRingPoints || [],
        backfillTrend: fetchedBackfill,
        city,
        nowMs,
        sampledStations: ringSampledCountByCity[cityId] || cityRes.sampledStations || 1,
        ringProviderId,
      });
      cityRes.hourlyTrend = composed ?? fetchedBackfill;
      cityRes.hourlyTrendUpdatedAtMs = nowMs;
    }
  }

  // 6. 同包预热未来 5 天预报（WAQI 城直接零成本复用 baseRecord.forecast；和风/OpenAQ 城 3 小时刷一次，0 额外 KV 写入）
  interface ForecastPrewarmTask {
    cityId: string;
    city: CityMeta;
    todayStr: string;
    prevCity?: EdgeCityRealtimeResult;
  }
  const forecastTasks: ForecastPrewarmTask[] = [];
  let reservedForecastSlots = 0;

  for (const [cid, cityRes] of Object.entries(citiesMap)) {
    const cityMeta = findCity(cid);
    if (!cityMeta) continue;
    const prevCity = prevPackCities[cid];
    const todayStr = formatLocalTimeForCityWithTz(
      nowMs,
      cityMeta.country,
      cityMeta.longitude,
      cityMeta.latitude
    ).localTime.slice(0, 10);

    // 6a. 若本轮已由 WAQI 多站采样顺带附带有效 5 天预报，0 额外请求直接跳过
    if (
      cityRes.forecast5Day &&
      filterValidForecastDays(cityRes.forecast5Day.list, todayStr).length >= 3 &&
      cityRes.forecast5DayUpdatedAtMs &&
      nowMs - cityRes.forecast5DayUpdatedAtMs < FORECAST_REUSE_WINDOW_MS
    ) {
      continue;
    }

    // 6b. 若实况本身已携带有效 WAQI 5 天预报，0 额外请求直接规范化挂载
    const inlineForecast = filterValidForecastDays(cityRes.baseRecord?.forecast?.pm25, todayStr);
    if (inlineForecast.length >= 3) {
      cityRes.forecast5Day = {
        list: inlineForecast,
        source: 'WAQI 官方站点扩散模型',
      };
      cityRes.forecast5DayUpdatedAtMs = nowMs;
      continue;
    }

    // 6b. 3 小时内已有新鲜预热预报且未跨日失效，0 额外请求直接复用
    const prevValidForecast = filterValidForecastDays(prevCity?.forecast5Day?.list, todayStr);
    if (
      prevValidForecast.length >= 3 &&
      prevCity?.forecast5Day &&
      prevCity.forecast5DayUpdatedAtMs &&
      nowMs - prevCity.forecast5DayUpdatedAtMs < FORECAST_REUSE_WINDOW_MS
    ) {
      cityRes.forecast5Day = {
        list: prevValidForecast,
        source: prevCity.forecast5Day.source,
      };
      cityRes.forecast5DayUpdatedAtMs = prevCity.forecast5DayUpdatedAtMs;
      continue;
    }

    // 6c. 预算充足时拉取多源 5 天预报（WAQI 扩散模型首选 -> Open-Meteo ECMWF/CAMS -> 和风）
    if (subrequestsUsed + reservedForecastSlots + 2 <= MAX_SUBREQUESTS_PER_PACK) {
      reservedForecastSlots += 2;
      forecastTasks.push({ cityId: cid, city: cityMeta, todayStr, prevCity });
    } else if (
      prevValidForecast.length >= 3 &&
      prevCity?.forecast5Day &&
      prevCity.forecast5DayUpdatedAtMs &&
      nowMs - prevCity.forecast5DayUpdatedAtMs < FORECAST_CACHE_MAX_AGE_MS
    ) {
      cityRes.forecast5Day = {
        list: prevValidForecast,
        source: prevCity.forecast5Day.source,
      };
      cityRes.forecast5DayUpdatedAtMs = prevCity.forecast5DayUpdatedAtMs;
    }
  }

  if (forecastTasks.length > 0) {
    await Promise.all(
      forecastTasks.map(async ({ cityId, city, todayStr, prevCity }) => {
        const cityRes = citiesMap[cityId];
        if (!cityRes) return;
        let fetched = false;
        const countedFetch: typeof fetch = (input, init) => {
          if (subrequestsUsed >= MAX_SUBREQUESTS_PER_PACK) {
            return Promise.reject(new Error('Pack subrequest budget exhausted'));
          }
          subrequestsUsed++;
          return fetchImpl(input, init);
        };
        try {
          const res = await fetch5DayForecastMultiSource(
            city.latitude,
            city.longitude,
            {
              secrets,
              fetchImpl: countedFetch,
              nowMs,
              isServer: true,
              timeoutMs: FETCH_TIMEOUT_MS,
            },
            city
          );
          const valid = filterValidForecastDays(res.list, todayStr);
          if (valid.length >= 3) {
            cityRes.forecast5Day = {
              list: valid,
              source: res.source || 'WAQI 官方站点扩散模型',
            };
            cityRes.forecast5DayUpdatedAtMs = nowMs;
            fetched = true;
          }
        } catch {
          // 预报瞬时失败不影响实况写入
        }

        if (!fetched && prevCity?.forecast5Day) {
          const prevValid = filterValidForecastDays(prevCity.forecast5Day.list, todayStr);
          if (
            prevValid.length >= 3 &&
            prevCity.forecast5DayUpdatedAtMs &&
            nowMs - prevCity.forecast5DayUpdatedAtMs < FORECAST_CACHE_MAX_AGE_MS
          ) {
            cityRes.forecast5Day = {
              list: prevValid,
              source: prevCity.forecast5Day.source,
            };
            cityRes.forecast5DayUpdatedAtMs = prevCity.forecast5DayUpdatedAtMs;
          }
        }
      })
    );
  }

  const payload: HotCitiesPackPayload = {
    packIndex,
    updatedAt: updatedIso,
    updatedAtMs: nowMs,
    cities: citiesMap,
  };

  if (Object.keys(citiesMap).length > 0) {
    await kv.put(getHotPackKey(packIndex), JSON.stringify(payload), {
      expirationTtl: 3 * 60 * 60, // 3 小时兜底过期
    });
  }

  const hourlyCached = Object.values(citiesMap).filter(
    (c) => c.hourlyTrend?.isReal && c.hourlyTrend.points.length >= 3
  ).length;

  return {
    packIndex,
    citiesProcessed: Object.keys(citiesMap).length,
    subrequestsUsed,
    stationsFetched,
    perCitySampled,
    hourlyCached,
  };
}
