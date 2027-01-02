import type { HourlyTrendResult } from './realtime-trend';
import {
  AirQualityRecord,
  PollutantValues,
  CityMeta,
  ForecastDay,
  WeatherInfo,
  DataProvenance,
  FreshnessMeta,
} from '../types';
import { findCity } from '../constants/cities';
import {
  aggregateCompositeRecord,
  extractStationMetricsFromIaqi,
  parseWaqiStationResponse,
  preferOfficialStations,
} from './composite-aggregator';
import {
  parseObservedTimeMs,
  pruneStaleStations,
  sortStationsByFreshnessAndDistance,
} from '../datasources/freshness';
import { createTimeoutSignal } from '../datasources/units';
import { encodeWaqiTarget, extractCleanStationName, getDistanceKm } from '../utils/common';

export { extractCleanStationName, getDistanceKm };

// 零源码硬编码 Token：浏览器端统一走同源 Cloudflare Worker /api/waqi/* 零 Token 代理；Node 单测环境可读 process.env.WAQI_TOKENS
const WAQI_TOKENS: string[] = (
  typeof process !== 'undefined' && process.env ? process.env.WAQI_TOKENS || '' : ''
)
  .split(/[,\s]+/)
  .map((t) => t.trim())
  .filter((t) => Boolean(t) && !t.startsWith('your_'));

let waqiTokenCursor = 0;
function getNextWaqiToken(): string {
  if (WAQI_TOKENS.length === 0) return '';
  const token = WAQI_TOKENS[waqiTokenCursor % WAQI_TOKENS.length];
  waqiTokenCursor = (waqiTokenCursor + 1) % WAQI_TOKENS.length;
  return token;
}

function buildWaqiFeedUrl(target: string): string {
  const token = getNextWaqiToken();
  if (token) {
    return `https://api.waqi.info/feed/${encodeWaqiTarget(target)}/?token=${encodeURIComponent(token)}`;
  }
  return `/api/waqi/feed?target=${encodeURIComponent(target)}`;
}

function buildWaqiBoundsUrl(minLat: number, minLng: number, maxLat: number, maxLng: number): string {
  const latlng = `${minLat},${minLng},${maxLat},${maxLng}`;
  const token = getNextWaqiToken();
  if (token) {
    return `https://api.waqi.info/v2/map/bounds?latlng=${latlng}&token=${encodeURIComponent(token)}`;
  }
  return `/api/waqi/bounds?latlng=${encodeURIComponent(latlng)}`;
}

export async function fetchWAQICityData(cityIdentifier: string): Promise<AirQualityRecord> {
  const cityMeta = findCity(cityIdentifier);

  // 核心原则：城市实况全面采用“市中心法定经纬度核心基准站”
  // 1. 优先从该城市在册实测站池中，严格选取距离市中心最近的在册活跃基准站 (Center Station)
  // 彻底告别对个别城市 slug 的依赖，杜绝停更一年的死站残留数据 (如达卡)
  if (cityMeta && typeof cityMeta.latitude === 'number' && typeof cityMeta.longitude === 'number') {
    try {
      const stations = await fetchWAQICityStations(cityMeta);
      if (stations.length > 0 && stations[0].uid) {
        return await fetchWAQIStationByUid(stations[0].uid, cityMeta, stations[0].station?.name);
      }
    } catch {
      // 容灾继续往下探测
    }

    // 2. 若无活跃实测站 (例如全城测站暂时停更或维护)，优先检查官方 slug 并如实展示其离线/停更状态（严格校验 <= 35km）
    if (cityMeta.waqiSlug) {
      try {
        const url = buildWaqiFeedUrl(cityMeta.waqiSlug);
        const res = await fetch(url, { cache: 'no-store', signal: createTimeoutSignal(8000) });
        if (res.ok) {
          const json = await res.json();
          if (json.status === 'ok' && json.data) {
            const geo = json.data.city?.geo;
            const geoOk =
              !Array.isArray(geo) ||
              geo.length < 2 ||
              (Number.isFinite(Number(geo[0])) &&
                Number.isFinite(Number(geo[1])) &&
                getDistanceKm(Number(geo[0]), Number(geo[1]), cityMeta.latitude, cityMeta.longitude) <= 35);
            if (geoOk) {
              return parseWaqiStationResponse(json.data, cityMeta);
            }
          }
        }
      } catch {}
    }
  }

  // 兼容直接传入 slug 或非注册标识符的兜底场景
  const targetSlug = cityMeta?.waqiSlug || cityIdentifier;
  const url = buildWaqiFeedUrl(targetSlug);

  try {
    const res = await fetch(url, { cache: 'no-store', signal: createTimeoutSignal(8000) });
    if (!res.ok) {
      throw new Error(`WAQI HTTP status ${res.status}`);
    }
    const json = await res.json();
    if (json.status !== 'ok' || !json.data) {
      throw new Error(`WAQI API error: ${json.data || 'Unknown error'}`);
    }
    if (cityMeta && Array.isArray(json.data.city?.geo) && json.data.city.geo.length >= 2) {
      const gLat = Number(json.data.city.geo[0]);
      const gLon = Number(json.data.city.geo[1]);
      if (
        Number.isFinite(gLat) &&
        Number.isFinite(gLon) &&
        getDistanceKm(gLat, gLon, cityMeta.latitude, cityMeta.longitude) > 35
      ) {
        throw new Error(`WAQI 返回站点距目标城市超过 35km 物理边界红线`);
      }
    }

    return parseWaqiStationResponse(json.data, cityMeta);
  } catch (err: any) {
    console.warn(`[WAQI] Fetch failed for ${cityIdentifier}:`, err?.message || err);
    throw new Error(err?.message || `WAQI 暂未收录该站点或当前无数据发布`);
  }
}

export async function fetchWAQIStationByUid(
  uid: number,
  cityMeta?: CityMeta,
  stationName?: string
): Promise<AirQualityRecord> {
  const url = buildWaqiFeedUrl(`@${uid}`);

  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`WAQI HTTP status ${res.status}`);
    const json = await res.json();
    if (json.status !== 'ok' || !json.data) throw new Error('该测站暂无最新数据发布');

    // 自动回填单站完整 6 项污染物 + 4 项气象内存快照，避免 enrichStationsWithPM25 重复请求市中心基准站
    const metrics = extractStationMetricsFromIaqi(json.data.iaqi);
    setStationDetailCache(uid, {
      ...metrics,
      timestamp: Date.now(),
    });

    const cleanName = stationName || extractCleanStationName(json.data.city?.name || '', cityMeta?.nameZh);
    const displayName = cityMeta ? cityMeta.nameZh : cleanName;

    const parsed = parseWaqiStationResponse(json.data, cityMeta);
    return {
      ...parsed,
      name: displayName,
      nameEn: cityMeta ? cityMeta.nameEn : (json.data.city?.name ? json.data.city.name.split(',')[0] : parsed.nameEn),
    };
  } catch (err: any) {
    console.warn(`[WAQI] Station fetch failed for @${uid}:`, err?.message || err);
    throw new Error(err?.message || `获取该测站数据失败`);
  }
}

export interface WaqiBoundStation {
  lat: number;
  lon: number;
  uid: number;
  aqi: string;
  station: {
    name: string;
    time: string;
  };
  pm25?: number; // 实测 PM2.5 质量浓度 (μg/m³)
  pm25IaqiUS?: number; // 实测美标 PM2.5 分指数
  pm25IaqiCN?: number; // 实测国标 PM2.5 分指数
  pollutants?: PollutantValues; // 完整 6 项实测物理浓度
  weather?: WeatherInfo; // 完整 4 项气象实测
  cc?: string | null; // 边缘端预标注的主权国家 ISO-2（避免客户端打包 country-coder）
}

export interface EdgeCityRealtimePayload {
  success: boolean;
  cityId: string;
  baseRecord: AirQualityRecord;
  stations: WaqiBoundStation[];
  compositeRecord: AirQualityRecord;
  totalOfficialStations: number;
  sampledStations: number;
  updatedAt: string;
  provenance?: DataProvenance;
  freshness?: FreshnessMeta;
  waqiStationIdx?: number;
  hourlyTrend?: HourlyTrendResult;
  hourlyTrendUpdatedAtMs?: number;
  forecast5Day?: { list: ForecastDay[]; source: string };
  forecast5DayUpdatedAtMs?: number;
}

interface StationDetailEntry {
  pm25?: number;
  pm25IaqiUS?: number;
  pm25IaqiCN?: number;
  pollutants: PollutantValues;
  weather: WeatherInfo;
  timestamp: number;
}

// 测站实测内存快照缓存池 (5分钟保鲜，带容量上限与过期清理防长会话内存增长) + 同站/同城并发去重池
const STATION_DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_STATION_DETAIL_CACHE = 500;
const stationDetailCache = new Map<number, StationDetailEntry>();
const stationDetailInFlight = new Map<number, Promise<StationDetailEntry | null>>();
const cityStationsInFlight = new Map<string, Promise<WaqiBoundStation[]>>();
const edgeCityInFlight = new Map<string, Promise<EdgeCityRealtimePayload | null>>();

function setStationDetailCache(uid: number, entry: StationDetailEntry) {
  if (stationDetailCache.size >= MAX_STATION_DETAIL_CACHE) {
    const now = Date.now();
    stationDetailCache.forEach((v, k) => {
      if (now - v.timestamp >= STATION_DETAIL_CACHE_TTL_MS) {
        stationDetailCache.delete(k);
      }
    });
    while (stationDetailCache.size >= MAX_STATION_DETAIL_CACHE) {
      const oldestKey = stationDetailCache.keys().next().value;
      if (oldestKey === undefined) break;
      stationDetailCache.delete(oldestKey);
    }
  }
  // Refresh insertion order for basic LRU behavior
  stationDetailCache.delete(uid);
  stationDetailCache.set(uid, entry);
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * 优先请求 Cloudflare Worker 边缘加速聚合接口 (/api/city-realtime?city=...)
 * 命中 5 分钟 Edge Cache 时 < 100ms 秒开；Worker 暂不可用时自动回落前端并发通道。
 * 并发去重池不绑定单个调用方的 AbortSignal，避免调用方 A 取消请求时误杀复用的调用方 B。
 */
export async function fetchEdgeCityRealtime(
  cityId: string,
  signal?: AbortSignal
): Promise<EdgeCityRealtimePayload | null> {
  if (typeof window === 'undefined') return null;

  let task = edgeCityInFlight.get(cityId);
  if (!task) {
    task = (async (): Promise<EdgeCityRealtimePayload | null> => {
      try {
        const res = await fetch(`/api/city-realtime?city=${encodeURIComponent(cityId)}`, {
          cache: 'no-store',
          signal: createTimeoutSignal(8000),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as EdgeCityRealtimePayload;
        if (json && json.success && json.baseRecord && json.compositeRecord) {
          // 仅将 WAQI 同源单站分项同步写入内存缓存，避免与非 WAQI 哈希 UID 混淆
          const now = Date.now();
          if (Array.isArray(json.stations)) {
            for (const st of json.stations) {
              const stProv = (st as { providerId?: string }).providerId;
              if (st.pollutants && (!stProv || stProv === 'waqi')) {
                setStationDetailCache(st.uid, {
                  pm25: st.pm25,
                  pm25IaqiUS: st.pm25IaqiUS,
                  pm25IaqiCN: st.pm25IaqiCN,
                  pollutants: st.pollutants,
                  weather: st.weather || {},
                  timestamp: now,
                });
              }
            }
          }
          return json;
        }
        return null;
      } catch {
        return null;
      } finally {
        edgeCityInFlight.delete(cityId);
      }
    })();

    edgeCityInFlight.set(cityId, task);
  }

  return raceWithSignal(task, signal);
}

function fetchSingleStationPm25(uid: number, signal?: AbortSignal): Promise<StationDetailEntry | null> {
  if (signal?.aborted) return Promise.resolve(null);

  let task = stationDetailInFlight.get(uid);
  if (!task) {
    task = (async (): Promise<StationDetailEntry | null> => {
      try {
        const url = buildWaqiFeedUrl(`@${uid}`);
        const res = await fetch(url, { cache: 'no-store', signal: createTimeoutSignal(6000) });
        if (res.ok) {
          const json = await res.json();
          if (json.status === 'ok' && json.data) {
            const metrics = extractStationMetricsFromIaqi(json.data.iaqi);
            const entry: StationDetailEntry = {
              ...metrics,
              timestamp: Date.now(),
            };
            setStationDetailCache(uid, entry);
            return entry;
          }
        }
        return null;
      } catch {
        return null;
      } finally {
        stationDetailInFlight.delete(uid);
      }
    })();

    stationDetailInFlight.set(uid, task);
  }

  return raceWithSignal(task, signal);
}

/**
 * 异步高并发补齐微站完整 6 项污染物 + 4 项气象实测指标
 * 借助 5-Token 轮询池 + 10 并发 HTTP/2 多路复用 + 同站请求去重 + 单站 6 秒长尾熔断
 */
export async function enrichStationsWithPM25(
  stations: WaqiBoundStation[],
  options?: { concurrency?: number; signal?: AbortSignal; maxStations?: number }
): Promise<WaqiBoundStation[]> {
  if (!stations || stations.length === 0) return [];
  const now = Date.now();
  const CACHE_TTL = 5 * 60 * 1000;
  const concurrency = Math.max(1, options?.concurrency ?? 10);
  const signal = options?.signal;
  const maxStations = options?.maxStations ?? stations.length;

  const result: WaqiBoundStation[] = [...stations];
  const pendingIndices: number[] = [];

  for (let i = 0; i < Math.min(stations.length, maxStations); i++) {
    const st = stations[i];
    if (st.pollutants && st.pm25 !== undefined && !isNaN(st.pm25) && st.pm25 > 0) continue;
    const cached = stationDetailCache.get(st.uid);
    if (cached && now - cached.timestamp < CACHE_TTL) {
      result[i] = {
        ...st,
        pm25: cached.pm25,
        pm25IaqiUS: cached.pm25IaqiUS,
        pm25IaqiCN: cached.pm25IaqiCN,
        pollutants: cached.pollutants,
        weather: cached.weather,
      };
    } else {
      pendingIndices.push(i);
    }
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < pendingIndices.length) {
      if (signal?.aborted) return;
      const idx = pendingIndices[cursor++];
      const st = stations[idx];
      const entry = await fetchSingleStationPm25(st.uid, signal);
      if (entry) {
        result[idx] = {
          ...st,
          pm25: entry.pm25,
          pm25IaqiUS: entry.pm25IaqiUS,
          pm25IaqiCN: entry.pm25IaqiCN,
          pollutants: entry.pollutants,
          weather: entry.weather,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, pendingIndices.length) }, () => worker()));
  return result;
}

export async function fetchWAQIMapBounds(
  minLat: number,
  minLng: number,
  maxLat: number,
  maxLng: number
): Promise<WaqiBoundStation[]> {
  const url = buildWaqiBoundsUrl(minLat, minLng, maxLat, maxLng);
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`WAQI bounds HTTP error ${res.status}`);
    }
    const json = await res.json();
    if (json.status !== 'ok' || !Array.isArray(json.data)) {
      return [];
    }
    return json.data;
  } catch (err: any) {
    console.warn('[WAQI] Bounds fetch failed:', err?.message || err);
    return [];
  }
}

/**
 * 获取特定城市在册的全部官方与国控微站列表（自动过滤跨城污染源与邻城测站）
 * 复用边缘端 `/api/waqi/bounds` 预标注的 ISO-2 国家码，零 country-coder 客户端体积
 */
export async function fetchWAQICityStations(city: CityMeta): Promise<WaqiBoundStation[]> {
  const existing = cityStationsInFlight.get(city.id);
  if (existing) return existing;

  const task = (async () => {
    const [stations, { filterStationsForCity }] = await Promise.all([
      fetchWAQIMapBounds(
        city.latitude - 0.35,
        city.longitude - 0.35,
        city.latitude + 0.35,
        city.longitude + 0.35
      ),
      import('./geo-filter-client'),
    ]);

    const valid = stations.filter((s) => {
      const a = parseInt(s.aqi, 10);
      return !isNaN(a) && a > 0 && a <= 500;
    });

    const cityOnly = preferOfficialStations(filterStationsForCity(valid, city));

    // 剔除 >4 小时僵尸探头，并采用「新鲜度优先（最新整点窗内）+ 距市中心距离次之」排序
    // 彻底杜绝单座滞后基准站（如北京东城天坛/台北信义站）拖累全城时间戳
    const nowMs = Date.now();
    const withMeta = cityOnly.map((s) => ({
      station: s,
      distKm: getDistanceKm(s.lat, s.lon, city.latitude, city.longitude),
      observedAtMs: parseObservedTimeMs(s.station?.time) ?? undefined,
    }));
    const alive = pruneStaleStations(withMeta, nowMs);
    const ranked = sortStationsByFreshnessAndDistance(alive);
    return ranked.map((item) => item.station);
  })().finally(() => {
    cityStationsInFlight.delete(city.id);
  });

  cityStationsInFlight.set(city.id, task);
  return task;
}

/**
 * 拉取城市全城多站实测全项均值记录（Concentration-First 口径，与首页主卡片严格同源）
 * 优先走 Cloudflare Worker /api/city-realtime 边缘聚合加速接口，不可用时回落前端两段并行流水线
 */
export async function fetchWAQICityCompositeData(
  cityIdentifier: string,
  signal?: AbortSignal
): Promise<AirQualityRecord> {
  const cityMeta = findCity(cityIdentifier);
  if (!cityMeta) {
    return fetchWAQICityData(cityIdentifier);
  }

  // 优先走 Cloudflare Edge 聚合加速接口（3 分钟边缘缓存，<100ms 秒开）
  const edgePayload = await fetchEdgeCityRealtime(cityMeta.id, signal);
  if (edgePayload?.compositeRecord) {
    return edgePayload.compositeRecord;
  }

  // 回落前端两段并行流水线：Wave 1 单次拉取官方站点列表 -> Wave 2 市中心站详情 + 其余微站 5-Token 10并发同时拉取
  const stations = await fetchWAQICityStations(cityMeta).catch(() => [] as WaqiBoundStation[]);
  if (stations.length === 0) {
    return fetchWAQICityData(cityMeta.id);
  }

  const [baseRecord, restEnriched] = await Promise.all([
    fetchWAQIStationByUid(stations[0].uid, cityMeta, stations[0].station?.name),
    stations.length > 1
      ? enrichStationsWithPM25(stations.slice(1), {
          concurrency: 10,
          signal,
          maxStations: 19,
        }).catch(() => stations.slice(1))
      : Promise.resolve([] as WaqiBoundStation[]),
  ]);

  if (signal?.aborted) {
    return baseRecord;
  }

  const firstStation: WaqiBoundStation = {
    ...stations[0],
    pm25: baseRecord.pollutants.pm25,
    pm25IaqiUS: baseRecord.iaqiUS?.pm25,
    pm25IaqiCN: baseRecord.iaqiCN?.pm25,
    pollutants: baseRecord.pollutants,
    weather: baseRecord.weather,
  };
  const enriched = [firstStation, ...restEnriched];

  return aggregateCompositeRecord(baseRecord, enriched, cityMeta, 'CN', false);
}



