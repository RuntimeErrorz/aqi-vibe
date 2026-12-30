import { findCity } from '../constants/cities';
import type {
  AirQualityRecord,
  CityMeta,
  DataProvenance,
  ForecastDay,
  FreshnessMeta,
} from '../types';
import type { HourlyTrendPoint, HourlyTrendResult } from './realtime-trend';
import {
  parseWaqiStationResponse,
  preferOfficialStations,
  StationCompositeSample,
} from './composite-aggregator';
import { filterStationsForCity } from './geo-filter';
import { DEFAULT_WAQI_TOKENS } from './cf-ranking-engine';
import {
  fetchCityRealtimeMultiSource,
  parseObservedTimeMs,
  pruneStaleStations,
  RawEnvBag,
  resolveProviderSecrets,
  sortStationsByFreshnessAndDistance,
} from '../datasources';
import { getDistanceKm } from '../utils/common';

export { parseWaqiStationResponse };

const EDGE_CONCURRENCY = 6; // 精确贴合 Cloudflare Workers 单调用 6 并发外连上限
const MAX_SAMPLED_STATIONS = 12; // 长尾冷查采样距市中心最近 12 个官方站（2 轮并发 ≈ 2.2s，<= 13 subrequests）
const FETCH_TIMEOUT_MS = 4500;

export interface EdgeCityRealtimeResult {
  success: boolean;
  cityId: string;
  baseRecord: AirQualityRecord;
  stations: StationCompositeSample[];
  compositeRecord: AirQualityRecord;
  totalOfficialStations: number;
  sampledStations: number;
  updatedAt: string;
  provenance?: DataProvenance;
  freshness?: FreshnessMeta;
  /** 活跃 WAQI 官方站 UID（0 跳小时流与前端错峰兜底，和风/OpenAQ 主源城也会透传） */
  waqiStationIdx?: number;
  /** 最近一次验证成功拉出 72h obs 的 WAQI 官方站 UID（热城 Cron 粘性复用，跳过 nug 无图微站） */
  hourlyWaqiIdx?: number;
  /** 热城 KV 预热的过去 72 小时真实逐小时实测轨迹（按物理浓度存储，前端本地即时切国标/美标） */
  hourlyTrend?: HourlyTrendResult;
  /** 预热小时流抓取时间戳，用于 50 分钟复用与 6 小时过期剔除 */
  hourlyTrendUpdatedAtMs?: number;
  /** 自建全城多站算术平均 72h 滚动沉淀点位（内部 KV 状态，由 readHotCityFromKV 对外裁剪不重复下发） */
  hourlyRingPoints?: HourlyTrendPoint[];
  /** 最近一次完成全城 WAQI 多站分项采样时间戳（50 分钟内错峰复用，实现一小时两轮 88 subrequests 预算翻倍） */
  multiStationSampledAtMs?: number;
  /** 热城 KV 预热的未来 5 天空气质量预报（和风/OpenAQ/WAQI 40 城全覆盖，3 小时复用，0 额外 KV 写入） */
  forecast5Day?: { list: ForecastDay[]; source: string };
  /** 预热 5 天预报抓取时间戳，用于 3 小时复用与 6 小时过期剔除 */
  forecast5DayUpdatedAtMs?: number;
}

/**
 * 纯几何 Voronoi + 主权国家排他过滤（复用 geo-filter 单一事实源）+ 僵尸站剔除 + 新鲜度优先排序
 */
export function filterStationsEdge(
  rawStations: StationCompositeSample[],
  city: CityMeta,
  nowMs = Date.now()
): StationCompositeSample[] {
  const active = rawStations.filter((s) => {
    if (typeof s.lat !== 'number' || typeof s.lon !== 'number') return false;
    const aqiNum = parseInt(s.aqi, 10);
    return !isNaN(aqiNum) && aqiNum > 0 && aqiNum <= 500;
  });

  const owned = preferOfficialStations(filterStationsForCity(active, city));
  const withMeta = owned.map((st) => ({
    st,
    distKm: getDistanceKm(st.lat, st.lon, city.latitude, city.longitude),
    observedAtMs: parseObservedTimeMs(st.station?.time) ?? undefined,
  }));
  const alive = pruneStaleStations(withMeta, nowMs);
  const ranked = sortStationsByFreshnessAndDistance(alive);
  return ranked.map((k) => k.st);
}

/**
 * Cloudflare Worker 单城实况边缘加速聚合器（已升级为策略 A 多源无缝切源架构）：
 * - 按区域自动路由首选实测源（国内/港澳和风优先 / 北美与台湾 OpenAQ 优先 / 其余全球 WAQI 优先）
 * - 策略 A：主源延迟 > 90 分钟或离线时自动静默探测更鲜同等级备源并无缝替换
 * - 全程严守免费版 50 subrequests 硬红线，由外层 Edge Cache 缓存 5 分钟
 */
export async function fetchEdgeCityRealtimePayload(
  cityQuery: string,
  tokens: string[],
  fetchImpl: typeof fetch = fetch,
  rawEnv?: RawEnvBag
): Promise<EdgeCityRealtimeResult | null> {
  const city = findCity(cityQuery);
  if (!city) return null;

  const activeTokens = tokens.length > 0 ? tokens : [...DEFAULT_WAQI_TOKENS];
  // Never object-spread Cloudflare Worker `env` (bindings/secrets may be non-enumerable getters)
  const resolved = resolveProviderSecrets(rawEnv);
  const secrets = {
    ...resolved,
    waqiTokens: activeTokens.length > 0 ? activeTokens : resolved.waqiTokens,
  };

  return fetchCityRealtimeMultiSource(city, {
    secrets,
    fetchImpl,
    isServer: true,
    enrichWeather: true,
    concurrency: EDGE_CONCURRENCY,
    maxStations: MAX_SAMPLED_STATIONS,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
}
