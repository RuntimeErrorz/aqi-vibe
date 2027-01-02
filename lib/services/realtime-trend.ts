import { StandardType, ForecastDay, ProviderId } from '../types';
import {
  build24HourPointsFromWaqiObs,
  extractWaqiObsFromJson,
  fetchWaqiHourlyDirect,
} from './waqi-decoder';
import { getCityUtcOffsetMinutes } from '../datasources/freshness';
import { createTimeoutSignal } from '../datasources/units';
import { findCity } from '../constants/cities';

export interface HourlyTrendPoint {
  hour: string;
  fullTime?: string;
  timestampMs?: number; // Exact UTC epoch milliseconds for uniform browser-timezone formatting
  aqi: number;
  pm25: number;   // μg/m³
  pm10?: number;  // μg/m³
  o3?: number;    // μg/m³
  no2?: number;   // μg/m³
  so2?: number;   // μg/m³
  co?: number;    // mg/m³
  iaqi?: {
    pm25?: number;
    pm10?: number;
    o3?: number;
    no2?: number;
    so2?: number;
    co?: number;
  };
  isReal?: boolean;
}

export interface HourlyTrendResult {
  points: HourlyTrendPoint[];
  isReal: boolean;
  source: string;
  providerId?: ProviderId;
  providerName?: string;
  timezoneOffset?: string;
  forecast?: ForecastDay[];
}

const HEDGE_DELAY_MS = 2500;
const WORKER_HOURLY_TIMEOUT_MS = 8500;

function linkAbortSignal(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) {
    child.abort();
    return () => {};
  }
  const onAbort = () => child.abort();
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

/**
 * 仅使用浏览器直连 WAQI 官方底层双步握手获取过去 24~72h 实测（用于错峰对冲与热兜底）
 */
export async function fetchWaqiHourlyFallback(
  lat: number,
  lng: number,
  stationIdx: number,
  standard: StandardType = 'US',
  options?: { cityId?: string; signal?: AbortSignal }
): Promise<HourlyTrendResult | null> {
  const cityMeta = options?.cityId ? findCity(options.cityId) : undefined;
  const cityOffsetMin = getCityUtcOffsetMinutes(
    Date.now(),
    cityMeta?.country,
    cityMeta?.longitude ?? lng,
    cityMeta?.latitude ?? lat
  );
  const directPoints = await fetchWaqiHourlyDirect(stationIdx, standard, cityOffsetMin, {
    signal: options?.signal,
    tokenTimeoutMs: 4000,
    feedTimeoutMs: 5000,
  });
  if (!directPoints || directPoints.length < 3) return null;
  return {
    points: directPoints,
    isReal: true,
    providerId: 'waqi',
    providerName: 'WAQI',
    source: 'WAQI 官方测站逐小时实测',
  };
}

/**
 * 过去 24~72 小时逐小时走势分析（已接入多数据源网关 + 2.5s 错峰对冲自救）：
 * 1. 优先请求同源 Cloudflare Worker `/api/hourly-trend` 多源网关（热城直读 KV，冷城 0 跳复用 ranking:draft，8.5s 超时）
 * 2. 若手头已有有效 WAQI stationIdx（含和风/OpenAQ 城透传的 waqiStationIdx），当 Worker 超过 2.5s 未返回或提前报错时，
 *    自动错峰起跑浏览器直连 `api2.waqi.info` 对冲竞速，谁先到用谁并立即取消慢路；命中边缘缓存时 0 浪费。
 * 绝不注入虚构或 CAMS 数值模拟曲线冒充地面实测。
 */
export async function fetch24HourHourlyTrend(
  lat: number,
  lng: number,
  standard: StandardType = 'US',
  stationIdx?: number,
  options?: {
    cityId?: string;
    providerId?: ProviderId;
    stationRawId?: string;
    waqiStationIdx?: number;
    signal?: AbortSignal;
  }
): Promise<HourlyTrendResult> {
  const emptyResult: HourlyTrendResult = {
    points: [],
    isReal: false,
    source: '该站点暂无逐小时实测发布',
  };

  if (options?.signal?.aborted) return emptyResult;

  const isExplicitNonWaqiStation = Boolean(
    options?.stationRawId && options?.providerId && options.providerId !== 'waqi'
  );
  const hedgeWaqiIdx = isExplicitNonWaqiStation
    ? undefined
    : stationIdx || options?.waqiStationIdx;

  // 通道 0：同源 Cloudflare Worker 多源小时流接口 (/api/hourly-trend) + 可选 2.5s 错峰直连对冲
  if (typeof window !== 'undefined' && window.location.origin && options?.cityId) {
    const params = new URLSearchParams({ city: options.cityId });
    if (options.stationRawId) {
      params.set('station', options.stationRawId);
      if (options.providerId) params.set('provider', options.providerId);
    } else if (stationIdx) {
      params.set('station', String(stationIdx));
      if (options.providerId) params.set('provider', options.providerId);
    } else if (options.waqiStationIdx) {
      // 城市级查询传 waqiIdx 提速提示（不进入 Edge Cache Key）
      params.set('waqiIdx', String(options.waqiStationIdx));
    }

    const channel0Ctrl = new AbortController();
    const hedgeCtrl = new AbortController();
    const unlink0 = linkAbortSignal(options.signal, channel0Ctrl);
    const unlinkHedge = linkAbortSignal(options.signal, hedgeCtrl);

    const runChannel0 = async (): Promise<HourlyTrendResult | null> => {
      try {
        const res = await fetch(`${window.location.origin}/api/hourly-trend?${params.toString()}`, {
          cache: 'no-store',
          signal: createTimeoutSignal(WORKER_HOURLY_TIMEOUT_MS, channel0Ctrl.signal),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as HourlyTrendResult;
        if (json && json.isReal && Array.isArray(json.points) && json.points.length >= 3) {
          return json;
        }
        return null;
      } catch {
        return null;
      }
    };

    try {
      if (!hedgeWaqiIdx) {
        const res = await runChannel0();
        return res ?? emptyResult;
      }

      // 错峰对冲：Channel 0 先跑；若在 2.5s 内成功直接返回（0 浪费），
      // 若提前失败或超过 2.5s 仍未返回，立即并发启动浏览器直连竞速，谁先返回有效实测即刻终止另一路。
      return await new Promise<HourlyTrendResult>((resolve) => {
        let settled = false;
        let ch0Done = false;
        let hedgeStarted = false;
        let hedgeDone = false;
        let hedgeTimer: ReturnType<typeof setTimeout> | null = null;

        const onExternalAbort = () => {
          finish(emptyResult);
        };

        const finish = (result: HourlyTrendResult) => {
          if (settled) return;
          settled = true;
          if (hedgeTimer) {
            clearTimeout(hedgeTimer);
            hedgeTimer = null;
          }
          if (options.signal) {
            options.signal.removeEventListener('abort', onExternalAbort);
          }
          channel0Ctrl.abort();
          hedgeCtrl.abort();
          resolve(result);
        };

        if (options.signal?.aborted) {
          finish(emptyResult);
          return;
        }
        options.signal?.addEventListener('abort', onExternalAbort, { once: true });

        const startHedge = () => {
          if (settled || hedgeStarted) return;
          if (options.signal?.aborted) {
            finish(emptyResult);
            return;
          }
          hedgeStarted = true;
          if (hedgeTimer) {
            clearTimeout(hedgeTimer);
            hedgeTimer = null;
          }
          fetchWaqiHourlyFallback(lat, lng, hedgeWaqiIdx, standard, {
            cityId: options.cityId,
            signal: hedgeCtrl.signal,
          })
            .then((directRes) => {
              hedgeDone = true;
              if (directRes) {
                finish(directRes);
              } else if (ch0Done) {
                finish(emptyResult);
              }
            })
            .catch(() => {
              hedgeDone = true;
              if (ch0Done) finish(emptyResult);
            });
        };

        hedgeTimer = setTimeout(startHedge, HEDGE_DELAY_MS);

        runChannel0().then((ch0Res) => {
          ch0Done = true;
          if (ch0Res) {
            finish(ch0Res);
            return;
          }
          if (!hedgeStarted) {
            // Channel 0 提前失败（如 Worker 502/超时），立即 0ms 触发直连兜底
            startHedge();
          } else if (hedgeDone) {
            finish(emptyResult);
          }
        });
      });
    } finally {
      unlink0();
      unlinkHedge();
    }
  }

  // 无 cityId 或非同源浏览器环境时，若持有 WAQI stationIdx 直接走 Edge 代理 + 直连竞速
  if (hedgeWaqiIdx) {
    const cityMeta = options?.cityId ? findCity(options.cityId) : undefined;
    const cityOffsetMin = getCityUtcOffsetMinutes(
      Date.now(),
      cityMeta?.country,
      cityMeta?.longitude ?? lng,
      cityMeta?.latitude ?? lat
    );
    const raceCtrl = new AbortController();
    const unlinkRace = linkAbortSignal(options?.signal, raceCtrl);
    const racers: Promise<HourlyTrendResult>[] = [];

    if (typeof window !== 'undefined' && window.location.origin) {
      racers.push(
        (async () => {
          const edgeRes = await fetch(`${window.location.origin}/api/waqi-hourly?idx=${hedgeWaqiIdx}`, {
            cache: 'no-store',
            signal: createTimeoutSignal(6000, raceCtrl.signal),
          });
          if (!edgeRes.ok) throw new Error(`Edge HTTP ${edgeRes.status}`);
          const waqiJson = await edgeRes.json();
          const obs = extractWaqiObsFromJson(waqiJson);
          if (!obs) throw new Error('Empty edge obs');
          const edgePoints = build24HourPointsFromWaqiObs(obs, standard, cityOffsetMin);
          if (edgePoints.length < 3) throw new Error('Insufficient edge points');
          return {
            points: edgePoints,
            isReal: true,
            providerId: 'waqi',
            providerName: 'WAQI',
            source: 'WAQI 官方测站逐小时实测',
          };
        })()
      );
    }

    racers.push(
      (async () => {
        const directPoints = await fetchWaqiHourlyDirect(hedgeWaqiIdx, standard, cityOffsetMin, {
          signal: raceCtrl.signal,
        });
        if (!directPoints || directPoints.length < 3) {
          throw new Error('Insufficient direct points');
        }
        return {
          points: directPoints,
          isReal: true,
          providerId: 'waqi',
          providerName: 'WAQI',
          source: 'WAQI 官方测站逐小时实测',
        };
      })()
    );

    try {
      const winner = await Promise.any(racers);
      raceCtrl.abort();
      return winner;
    } catch {
      // 双通道均无有效小时流，诚实返回空数据
    } finally {
      unlinkRace();
    }
  }

  return emptyResult;
}

/**
 * 获取未来 5 天大气质量预报（能力解耦独立链）：
 * 1. 优先请求同源 Worker `/api/forecast`（首选 WAQI 官方站点扩散模型，缺失时自动回落 Open-Meteo ECMWF/CAMS）
 * 2. 本地 dev 无 Worker 时自动直连多源链（WAQI -> Open-Meteo）
 */
export async function fetch5DayForecast(
  lat: number,
  lng: number,
  cityId?: string
): Promise<{ list: ForecastDay[]; source: string }> {
  const city = cityId ? findCity(cityId) : undefined;
  if (typeof window !== 'undefined' && window.location.origin) {
    try {
      const params = new URLSearchParams({
        lat: lat.toFixed(4),
        lon: lng.toFixed(4),
      });
      if (city?.id || cityId) params.set('city', city?.id || cityId!);
      const res = await fetch(`${window.location.origin}/api/forecast?${params.toString()}`, {
        signal: createTimeoutSignal(5000),
      });
      if (res.ok) {
        const json = (await res.json()) as { list?: ForecastDay[]; source?: string };
        if (Array.isArray(json?.list) && json.list.length > 0) {
          return {
            list: json.list,
            source: json.source || 'WAQI 官方站点扩散模型',
          };
        }
      }
    } catch {
      // Fall back to direct multi-source chain
    }
  }

  if (import.meta.env?.DEV) {
    try {
      // 仅在本地开发无 Worker 代理时按需动态导入多源编排，生产构建通过 import.meta.env.DEV 静态裁剪彻底剥离服务端代码与 country-coder
      const { fetch5DayForecastMultiSource } = await import('../datasources');
      return await fetch5DayForecastMultiSource(lat, lng, undefined, city);
    } catch {
      return { list: [], source: '官方预报暂未发布' };
    }
  }
  return { list: [], source: '官方预报暂未发布' };
}
