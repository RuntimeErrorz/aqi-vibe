import { findCity } from '../constants/cities';
import type {
  AirQualityRecord,
  CityMeta,
  DataProvenance,
  FreshnessMeta,
} from '../types';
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
    concurrency: EDGE_CONCURRENCY,
    maxStations: MAX_SAMPLED_STATIONS,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
}
