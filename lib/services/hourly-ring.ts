import type { CityMeta, PollutantValues, ProviderId } from '../types';
import { calculateUSIAQI } from '../aqi-calculator';
import {
  formatLocalTimeForCityWithTz,
  parseObservedTimeMs,
} from '../datasources/freshness';
import { filterSpatialOutliersByValue } from '../utils/common';
import type { StationCompositeSample } from './composite-aggregator';
import type { HourlyTrendPoint, HourlyTrendResult } from './realtime-trend';

export const HOURLY_RING_MAX_HOURS = 72;
const HOUR_MS = 3_600_000;
const MAX_STATION_OBS_AGE_FOR_RING_MS = 4 * HOUR_MS;

function averagePositive(values: Array<number | undefined>, decimals = 1): number | undefined {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (valid.length === 0) return undefined;
  const mean = valid.reduce((sum, v) => sum + v, 0) / valid.length;
  const factor = Math.pow(10, decimals);
  return Math.round(mean * factor) / factor;
}

/**
 * 从某城已拉取真实分项浓度的多个官方站点，计算该小时的全城多站算术平均点位：
 * - 先按 PM2.5 做空间离群值剔除（复用 common.ts 单一事实源），防止个别故障站拉偏；
 * - 分母仅统计有效正值项（> 0），严守 AGENTS.md §10.4；
 * - 对齐至最近有效观测整点 UTC 时间戳，前端按浏览器本地时区统一渲染并本地重算国标/美标。
 */
export function buildHourlyRingPointFromStations(
  stations: StationCompositeSample[],
  city: CityMeta,
  nowMs: number
): { point: HourlyTrendPoint; sampledStations: number } | null {
  const withPollutants = stations.filter((s) => {
    const p = s.pollutants;
    if (!p) return false;
    return (
      (typeof p.pm25 === 'number' && p.pm25 > 0) ||
      (typeof p.pm10 === 'number' && p.pm10 > 0) ||
      (typeof p.o3 === 'number' && p.o3 > 0) ||
      (typeof p.no2 === 'number' && p.no2 > 0) ||
      (typeof p.so2 === 'number' && p.so2 > 0) ||
      (typeof p.co === 'number' && p.co > 0)
    );
  });

  if (withPollutants.length === 0) return null;

  // 优先使用官方站（uid > 0）
  const official = withPollutants.filter((s) => s.uid > 0);
  const basePool = official.length > 0 ? official : withPollutants;
  const pool = filterSpatialOutliersByValue(basePool, (s) => s.pollutants?.pm25 ?? s.pm25);
  if (pool.length === 0) return null;

  const pollutants: PollutantValues = {
    pm25: averagePositive(pool.map((s) => s.pollutants?.pm25), 1),
    pm10: averagePositive(pool.map((s) => s.pollutants?.pm10), 1),
    o3: averagePositive(pool.map((s) => s.pollutants?.o3), 1),
    no2: averagePositive(pool.map((s) => s.pollutants?.no2), 1),
    so2: averagePositive(pool.map((s) => s.pollutants?.so2), 1),
    co: averagePositive(pool.map((s) => s.pollutants?.co), 2),
  };

  const iaqiUS = calculateUSIAQI(pollutants);
  const iaqiVals = Object.values(iaqiUS).filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
  );
  if (iaqiVals.length === 0) return null;

  // 选取站群内最新有效观测整点（不超过当前时间 +15m，不早于 4h）；若全部携带时间戳的站均已停更超 4h，严禁伪造当前整点
  let bestObsMs = 0;
  let sawAnyTimestamp = false;
  for (const s of pool) {
    const obsMs =
      typeof (s as { observedAtMs?: number }).observedAtMs === 'number'
        ? (s as { observedAtMs?: number }).observedAtMs!
        : parseObservedTimeMs(s.station?.time);
    if (obsMs && Number.isFinite(obsMs)) {
      sawAnyTimestamp = true;
      if (
        obsMs <= nowMs + 15 * 60_000 &&
        nowMs - obsMs <= MAX_STATION_OBS_AGE_FOR_RING_MS &&
        obsMs > bestObsMs
      ) {
        bestObsMs = obsMs;
      }
    }
  }
  if (sawAnyTimestamp && bestObsMs === 0) {
    return null;
  }
  const bucketMs = Math.floor((bestObsMs || nowMs) / HOUR_MS) * HOUR_MS;
  const local = formatLocalTimeForCityWithTz(bucketMs, city.country, city.longitude, city.latitude);

  return {
    sampledStations: pool.length,
    point: {
      hour: local.localTime.slice(11, 16),
      fullTime: local.localTime.slice(5, 16),
      timestampMs: bucketMs,
      aqi: Math.max(...iaqiVals),
      pm25: pollutants.pm25 ?? 0,
      ...(pollutants.pm10 !== undefined ? { pm10: pollutants.pm10 } : {}),
      ...(pollutants.o3 !== undefined ? { o3: pollutants.o3 } : {}),
      ...(pollutants.no2 !== undefined ? { no2: pollutants.no2 } : {}),
      ...(pollutants.so2 !== undefined ? { so2: pollutants.so2 } : {}),
      ...(pollutants.co !== undefined ? { co: pollutants.co } : {}),
      iaqi: iaqiUS,
      isReal: true,
    },
  };
}

/**
 * 将新整点写入 72h 环形时间序列：按 UTC 小时桶去重更新、剔除超过 72 小时的旧点并按时间升序排列。
 */
export function upsertHourlyRingPoints(
  existing: HourlyTrendPoint[] | undefined,
  newPoint: HourlyTrendPoint | null,
  nowMs: number,
  maxHours = HOURLY_RING_MAX_HOURS
): HourlyTrendPoint[] {
  const cutoffMs = nowMs - (maxHours + 1) * HOUR_MS;
  const futureGuardMs = nowMs + 15 * 60_000;
  const byBucket = new Map<number, HourlyTrendPoint>();

  if (Array.isArray(existing)) {
    for (const p of existing) {
      if (typeof p.timestampMs !== 'number' || !Number.isFinite(p.timestampMs)) continue;
      if (p.timestampMs < cutoffMs || p.timestampMs > futureGuardMs) continue;
      byBucket.set(Math.floor(p.timestampMs / HOUR_MS), p);
    }
  }

  if (
    newPoint &&
    typeof newPoint.timestampMs === 'number' &&
    Number.isFinite(newPoint.timestampMs) &&
    newPoint.timestampMs >= cutoffMs &&
    newPoint.timestampMs <= futureGuardMs
  ) {
    byBucket.set(Math.floor(newPoint.timestampMs / HOUR_MS), newPoint);
  }

  return Array.from(byBucket.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, pt]) => pt)
    .slice(-maxHours);
}

/**
 * 合成最终对外展示的 72h 逐小时曲线：
 * - 自建多站平均整点（ringPoints）严格优先覆盖对应小时桶；
 * - 72 小时冷启动过渡期内，若存在上游历史回填（api2 / OpenAQ），仅用于填补尚缺失的早期小时桶；
 * - 一旦 ringPoints 满 72 小时或无回填需求，100% 输出纯自建全城多站算术平均曲线。
 */
export function composeHourlyTrendWithRing(params: {
  ringPoints: HourlyTrendPoint[];
  backfillTrend?: HourlyTrendResult;
  city: CityMeta;
  nowMs: number;
  sampledStations: number;
  ringProviderId: ProviderId;
}): HourlyTrendResult | null {
  const { ringPoints, backfillTrend, city, nowMs, sampledStations, ringProviderId } = params;
  const cutoffMs = nowMs - (HOURLY_RING_MAX_HOURS + 1) * HOUR_MS;
  const futureGuardMs = nowMs + 15 * 60_000;
  const byBucket = new Map<number, HourlyTrendPoint>();
  let usedBackfill = false;

  // 1. 若回填历史存在，先作为早期空白小时底稿（仅接受带精确 timestampMs 且在 72h 窗口内的点）
  if (
    ringPoints.length < HOURLY_RING_MAX_HOURS &&
    backfillTrend?.isReal &&
    Array.isArray(backfillTrend.points)
  ) {
    for (const p of backfillTrend.points) {
      if (typeof p.timestampMs !== 'number' || !Number.isFinite(p.timestampMs)) continue;
      if (p.timestampMs < cutoffMs || p.timestampMs > futureGuardMs) continue;
      byBucket.set(Math.floor(p.timestampMs / HOUR_MS), p);
    }
  }

  // 2. 自建全城多站平均整点覆盖对应小时桶
  const ringBuckets = new Set<number>();
  for (const p of ringPoints) {
    if (typeof p.timestampMs !== 'number' || !Number.isFinite(p.timestampMs)) continue;
    if (p.timestampMs < cutoffMs || p.timestampMs > futureGuardMs) continue;
    const b = Math.floor(p.timestampMs / HOUR_MS);
    ringBuckets.add(b);
    byBucket.set(b, p);
  }

  // 检查是否实际保留了回填点
  byBucket.forEach((_, b) => {
    if (!ringBuckets.has(b)) usedBackfill = true;
  });

  const merged = Array.from(byBucket.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, pt]) => pt)
    .slice(-HOURLY_RING_MAX_HOURS);

  if (merged.length < 3) {
    // 冷启动前 2 小时若 ring 不足 3 点但无时间戳回填存在，原样返回回填曲线
    if (backfillTrend?.isReal && backfillTrend.points.length >= 3) {
      return backfillTrend;
    }
    return null;
  }

  const tz = formatLocalTimeForCityWithTz(
    nowMs,
    city.country,
    city.longitude,
    city.latitude
  ).timezoneOffset;
  const providerLabel = ringProviderId === 'openaq' ? 'OpenAQ' : 'WAQI';
  const stationSuffix = sampledStations > 1 ? `(${sampledStations}站均值)` : '(官方实测)';

  return {
    points: merged,
    isReal: true,
    providerId: ringProviderId,
    providerName: providerLabel,
    timezoneOffset: tz,
    source: usedBackfill
      ? `${providerLabel} 全城多站实测${stationSuffix} · 72h 过渡衔接`
      : `${providerLabel} 全城多站实测${stationSuffix} · 72h 滚动沉淀`,
  };
}
