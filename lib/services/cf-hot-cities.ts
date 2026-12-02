import { findCity } from '../constants/cities';
import { HOT_CITY_PACKS, HOT_CITY_WAQI_HUB_IDX } from '../constants/hot-cities';
export { HOT_CITY_PACKS, HOT_CITY_WAQI_HUB_IDX };
import type { AirQualityRecord, CityMeta } from '../types';
import { calculateCNIAQI, evaluateAQI } from '../aqi-calculator';
import {
  aggregateCompositeRecord,
  extractStationMetricsFromIaqi,
  StationCompositeSample,
} from './composite-aggregator';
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
export const HOURLY_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 72h 历史轨迹正常每 50m 刷新，遇上游抖动最长容灾保留 6 小时避免闪断转圈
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
  try {
    const prevRaw = await kv.get(getHotPackKey(packIndex));
    if (prevRaw) {
      const prevPack = JSON.parse(prevRaw) as HotCitiesPackPayload;
      if (prevPack && prevPack.cities) {
        prevPackCities = prevPack.cities;
      }
    }
  } catch {}

  // 预检：哪些城市已配置了优先于 WAQI 的低延迟区域源（如中国大陆配了和风、香港免费直连 EPD、台湾/北美配了 OpenAQ）
  const multiSourceResults: Record<string, EdgeCityRealtimeResult> = {};
  const waqiFallbackCityIds: string[] = [];
  let subrequestsUsed = 0;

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
      multiSourceResults[city.id] = prevCity;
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

    // 仅当存在明确优先的非 WAQI 区域源且余量充足时直接走策略 A 多源编排
    if (hasPreferredSource && subrequestsUsed + 8 <= MAX_SUBREQUESTS_PER_PACK) {
      try {
        const res = await fetchCityRealtimeMultiSource(
          city,
          {
            secrets,
            fetchImpl,
            nowMs,
            isServer: true,
            maxStations: 8,
            concurrency: EDGE_CONCURRENCY,
            timeoutMs: FETCH_TIMEOUT_MS,
          },
          { maxFallbackProbes: 1 }
        );
        if (res && res.success) {
          multiSourceResults[city.id] = res;
          // Conservatively account for bounds/stations/weather enrichment subrequests within CF 50-subrequest limit
          subrequestsUsed += Math.max(2, Math.min(10, res.sampledStations + 2));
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

  const cityContexts: Array<{ city: CityMeta; stations: StationCompositeSample[] }> = [];

  for (const cityId of activeTokens.length > 0 ? waqiFallbackCityIds : []) {
    const city = findCity(cityId);
    if (!city) continue;

    // 优先从 ranking:draft 提取该城活跃官方站（按距市中心由近到远排序）
    let stations: StationCompositeSample[] = extractStationsFromRankingDraft(draftCities, city, nowMs);

    // 若该城位于排行 Batch 7（如伦敦/柏林/莫斯科）或冷启动草稿尚空，花 1 次 bounds 子请求补齐官方站列表
    if (stations.length === 0 && subrequestsUsed < MAX_SUBREQUESTS_PER_PACK) {
      subrequestsUsed++;
      const minLat = (city.latitude - 0.35).toFixed(4);
      const minLon = (city.longitude - 0.35).toFixed(4);
      const maxLat = (city.latitude + 0.35).toFixed(4);
      const maxLon = (city.longitude + 0.35).toFixed(4);
      const boundsUrl = `https://api.waqi.info/v2/map/bounds?latlng=${minLat},${minLon},${maxLat},${maxLon}&token=${nextToken()}`;
      try {
        const res = await fetchImpl(boundsUrl, { signal: createTimeoutSignal(FETCH_TIMEOUT_MS) });
        if (res.ok) {
          const json = (await res.json()) as any;
          if (json?.status === 'ok' && Array.isArray(json.data)) {
            stations = filterStationsEdge(json.data, city, nowMs);
          }
        }
      } catch {}
    }

    cityContexts.push({ city, stations });
  }

  // 2. 为本批需要刷新 72h 逐小时轨迹（50m 复用）及非 WAQI 城未来 5 天预报（3h 复用）的城市预留子请求预算（0 额外 KV 写入）
  const HOURLY_REUSE_WINDOW_MS = 50 * 60 * 1000;
  const citiesNeedingHourlyCount = cityIds.filter((cid) => {
    const prev = prevPackCities[cid];
    return !(
      prev?.hourlyTrend?.isReal &&
      prev.hourlyTrend.points.length >= 3 &&
      prev.hourlyTrendUpdatedAtMs &&
      nowMs - prev.hourlyTrendUpdatedAtMs < HOURLY_REUSE_WINDOW_MS
    );
  }).length;
  const nonWaqiNeedingForecastCount = Object.keys(multiSourceResults).filter((cid) => {
    const cityMeta = findCity(cid);
    const prev = prevPackCities[cid];
    if (!cityMeta) return false;
    const todayStr = formatLocalTimeForCityWithTz(
      nowMs,
      cityMeta.country,
      cityMeta.longitude,
      cityMeta.latitude
    ).localTime.slice(0, 10);
    return !(
      prev?.forecast5Day &&
      filterValidForecastDays(prev.forecast5Day.list, todayStr).length >= 3 &&
      prev.forecast5DayUpdatedAtMs &&
      nowMs - prev.forecast5DayUpdatedAtMs < FORECAST_REUSE_WINDOW_MS
    );
  }).length;
  const auxReserve = Math.min(
    citiesNeedingHourlyCount * 2 + nonWaqiNeedingForecastCount * 2,
    Math.max(0, MAX_SUBREQUESTS_PER_PACK - subrequestsUsed - cityContexts.length)
  );

  // 动态注水分配剩余子请求预算（严格 <= 44 subrequests）
  const remainingBudget = Math.max(0, MAX_SUBREQUESTS_PER_PACK - subrequestsUsed - auxReserve);
  const budgets = allocateStationBudgets(
    cityContexts.map((ctx) => ctx.stations.length),
    remainingBudget,
    MAX_STATIONS_PER_HOT_CITY
  );

  interface StationTask {
    cityIdx: number;
    stationIdx: number;
    city: CityMeta;
    station: StationCompositeSample;
  }

  const tasks: StationTask[] = [];
  const enrichedByCity: StationCompositeSample[][] = cityContexts.map((ctx) => [...ctx.stations]);
  const baseRecordByCity: Array<AirQualityRecord | null> = cityContexts.map(() => null);

  cityContexts.forEach((ctx, cityIdx) => {
    const count = budgets[cityIdx];
    for (let sIdx = 0; sIdx < count; sIdx++) {
      tasks.push({
        cityIdx,
        stationIdx: sIdx,
        city: ctx.city,
        station: ctx.stations[sIdx],
      });
    }
  });

  // 3. 6 并发 + 5-Token 轮询拉取全部选中官方站的 6 项污染物 + 4 项气象 + 预报
  let cursor = 0;
  let stationsFetched = 0;

  const worker = async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      subrequestsUsed++;
      try {
        const url = `https://api.waqi.info/feed/@${task.station.uid}/?token=${nextToken()}`;
        const res = await fetchImpl(url, { signal: createTimeoutSignal(FETCH_TIMEOUT_MS) });
        if (!res.ok) continue;
        const json = (await res.json()) as any;
        if (json?.status !== 'ok' || !json.data) continue;

        stationsFetched++;
        const metrics = extractStationMetricsFromIaqi(json.data.iaqi);
        enrichedByCity[task.cityIdx][task.stationIdx] = {
          ...task.station,
          pm25: metrics.pm25,
          pm25IaqiUS: metrics.pm25IaqiUS,
          pm25IaqiCN: metrics.pm25IaqiCN,
          pollutants: metrics.pollutants,
          weather: metrics.weather,
        };

        // 优先取距市中心最近的官方站 (stationIdx === 0) 作为基准元数据与预报源
        if (task.stationIdx === 0 || !baseRecordByCity[task.cityIdx]) {
          baseRecordByCity[task.cityIdx] = parseWaqiStationResponse(json.data, task.city, nowMs);
        }
      } catch {
        // 单站超时静默容灾
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(EDGE_CONCURRENCY, tasks.length) }, () => worker())
  );

  // 4. 聚合每座城市的全 6 项污染物 + 4 项气象多站均值，打包写入独立 KV 分包 hot:{packIndex}
  const updatedIso = new Date(nowMs).toISOString();
  const citiesMap: Record<string, EdgeCityRealtimeResult> = { ...multiSourceResults };
  const perCitySampled: Record<string, number> = {};
  for (const [cid, res] of Object.entries(multiSourceResults)) {
    perCitySampled[cid] = res.sampledStations;
    stationsFetched += res.sampledStations;
  }

  cityContexts.forEach((ctx, cityIdx) => {
    const enriched = enrichedByCity[cityIdx];
    let baseRecord = baseRecordByCity[cityIdx];

    if (!baseRecord) {
      const fb = enriched.find((s) => s.pollutants && (s.pollutants.pm25 || s.pollutants.pm10));
      if (!fb) return;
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
    };
  });

  // 5. 透传已验证的 WAQI 官方站 idx，并按“串行错峰（每批最多 2 城）+ 多候选回退（粘性有效站 -> 官方主站 -> 草稿前 2 官方站）”
  //    预热 72h 逐小时实测轨迹，彻底避开 api2.waqi.info 的 20s 并发静默限流与单站 nug 无图问题（0 额外 KV 写入）。
  interface HourlyPrewarmTask {
    cityId: string;
    city: CityMeta;
    candidates: number[];
    prevCity?: EdgeCityRealtimeResult;
    priorityAgeMs: number; // Infinity 表示尚无缓存（最高优先），否则按距上次刷新时长降序
  }
  const hourlyCandidatesQueue: HourlyPrewarmTask[] = [];

  for (const [cid, cityRes] of Object.entries(citiesMap)) {
    const cityMeta = findCity(cid);
    const prevCity = prevPackCities[cid];

    // 若和风/OpenAQ 主源热城（含 50m 复用快照）未携带子站列表，直接从 ranking:draft 零外网请求补齐本地官方 WAQI 国控站
    if (cityMeta && (!cityRes.stations || cityRes.stations.length === 0)) {
      const draftStations = extractStationsFromRankingDraft(draftCities, cityMeta, nowMs);
      if (draftStations.length > 0) {
        cityRes.stations = draftStations;
        cityRes.totalOfficialStations = draftStations.length;
      }
    }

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

    const hasPrevValidHourly = Boolean(
      prevCity?.hourlyTrend?.isReal &&
        prevCity.hourlyTrend.points.length >= 3 &&
        prevCity.hourlyTrendUpdatedAtMs
    );
    const prevHourlyAgeMs =
      hasPrevValidHourly && prevCity?.hourlyTrendUpdatedAtMs
        ? nowMs - prevCity.hourlyTrendUpdatedAtMs
        : Infinity;

    if (hasPrevValidHourly && prevHourlyAgeMs < HOURLY_REUSE_WINDOW_MS && prevCity) {
      cityRes.hourlyTrend = prevCity.hourlyTrend;
      cityRes.hourlyTrendUpdatedAtMs = prevCity.hourlyTrendUpdatedAtMs;
      continue;
    }

    // 先保留仍在 2 小时容灾期内的旧小时流；若被本轮抽中刷新且成功，下方会覆盖为最新整点
    if (hasPrevValidHourly && prevHourlyAgeMs < HOURLY_CACHE_MAX_AGE_MS && prevCity) {
      cityRes.hourlyTrend = prevCity.hourlyTrend;
      cityRes.hourlyTrendUpdatedAtMs = prevCity.hourlyTrendUpdatedAtMs;
    }

    if (cityMeta && candidates.length > 0) {
      hourlyCandidatesQueue.push({
        cityId: cid,
        city: cityMeta,
        candidates,
        prevCity,
        priorityAgeMs: prevHourlyAgeMs,
      });
    }
  }

  // 优先刷新完全无缓存的城市，其次按距上次刷新最久排序；全批串行刷完（不设硬 2 城上限，避免失败城饿死成功城）
  hourlyCandidatesQueue.sort((a, b) => b.priorityAgeMs - a.priorityAgeMs);
  let waqiApi2Throttled = false;

  for (let taskIdx = 0; taskIdx < hourlyCandidatesQueue.length; taskIdx++) {
    const { cityId, city, candidates } = hourlyCandidatesQueue[taskIdx];
    const cityRes = citiesMap[cityId];
    if (!cityRes) continue;
    if (subrequestsUsed + 2 > MAX_SUBREQUESTS_PER_PACK) break;

    // 真实运行环境下在城市之间留 250ms 礼貌间隔，规避 api2.waqi.info 同 IP 突发限流
    if (taskIdx > 0 && fetchImpl === fetch) {
      await new Promise((r) => setTimeout(r, 250));
    }

    let refreshedThisCity = false;

    // 5a. 首选 WAQI api2（后台 Cron 放宽至 6.5s / 8.5s 避免误杀 4~7s 正常慢响应；命中 20s 限流空壳则对本批后续城跳过 api2）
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
                cityRes.hourlyTrend = {
                  points: pts,
                  isReal: true,
                  providerId: 'waqi',
                  providerName: 'WAQI',
                  timezoneOffset: tz,
                  source: 'WAQI 官方测站 72h 逐小时实测',
                };
                cityRes.hourlyTrendUpdatedAtMs = nowMs;
                cityRes.hourlyWaqiIdx = candidateUid;
                cityRes.waqiStationIdx = candidateUid;
                refreshedThisCity = true;
                break;
              }
            } else {
              // 检测 api2.waqi.info 20s 惩罚空壳（如 {"dt":"20.000s"}），立即停止本批继续撞限流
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

    // 5b. 海外热城若 WAQI api2 暂不可用且已配置 OpenAQ，顺手回落 OpenAQ 72h 实测流补位
    if (
      !refreshedThisCity &&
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
          cityRes.hourlyTrend = oaqTrend;
          cityRes.hourlyTrendUpdatedAtMs = nowMs;
        }
      } catch {
        // OpenAQ 备源异常静默跳过，保留容灾期内旧曲线
      }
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

    // 6a. 若实况本身已携带有效 WAQI 5 天预报，0 额外请求直接规范化挂载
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

  await kv.put(getHotPackKey(packIndex), JSON.stringify(payload), {
    expirationTtl: 3 * 60 * 60, // 3 小时兜底过期
  });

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
