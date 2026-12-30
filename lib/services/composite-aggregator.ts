import type {
  AirQualityRecord,
  CityMeta,
  DataProvenance,
  IAQIValues,
  PollutantValues,
  StandardType,
  WeatherInfo,
} from '../types';
import {
  calculateCNIAQI,
  calculatePM25AQI,
  calculateUSIAQI,
  convertWaqiIAQIToConcentration,
  evaluateAQI,
} from '../aqi-calculator';
import {
  computeFreshness,
  extractUtcOffsetLabel,
  parseObservedTimeMs,
} from '../datasources/freshness';
import { filterSpatialOutliersByValue, getDistanceKm, mergeWeatherInfo } from '../utils/common';

export interface StationCompositeSample {
  uid: number;
  stationId?: string;
  providerId?: string;
  lat: number;
  lon: number;
  aqi: string;
  station: {
    name: string;
    time: string;
  };
  pm25?: number;
  pm25IaqiUS?: number;
  pm25IaqiCN?: number;
  pollutants?: PollutantValues;
  weather?: WeatherInfo;
}

/**
 * 官方监测站优先过滤：
 * 在 WAQI 体系中 uid > 0 为政府环保署参考站，uid < 0 为民间廉价微感器（仅含 PM2.5/PM10 且常漂移）。
 * 只要同城存在官方正 uid 监测站，严格只采用官方参考站；仅当偏远地区全城无官方站时回退使用微感器。
 */
export function preferOfficialStations<T extends { uid: number }>(stations: T[]): T[] {
  const official = stations.filter((s) => s.uid > 0);
  return official.length > 0 ? official : stations;
}

/**
 * 从 WAQI 单站原始 iaqi 对象提取完整 6 项物理污染物浓度 + 4 项气象指标
 */
export function extractStationMetricsFromIaqi(iaqiRaw: Record<string, { v?: number } | undefined> | undefined): {
  pollutants: PollutantValues;
  weather: WeatherInfo;
  pm25?: number;
  pm25IaqiUS?: number;
  pm25IaqiCN?: number;
} {
  const raw = iaqiRaw || {};
  const toConc = (key: keyof PollutantValues) => {
    const v = raw[key]?.v;
    if (v === undefined || v === null || isNaN(v)) return undefined;
    return convertWaqiIAQIToConcentration(key, v);
  };

  const pollutants: PollutantValues = {
    pm25: toConc('pm25'),
    pm10: toConc('pm10'),
    o3: toConc('o3'),
    no2: toConc('no2'),
    so2: toConc('so2'),
    co: toConc('co'),
  };

  const numOrUndef = (v: unknown, decimals = 1): number | undefined => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    const f = Math.pow(10, decimals);
    return Math.round(v * f) / f;
  };

  const weather: WeatherInfo = {
    temp: numOrUndef(raw.t?.v, 1),
    humidity: numOrUndef(raw.h?.v, 0),
    windSpeed: numOrUndef(raw.w?.v, 1),
    pressure: numOrUndef(raw.p?.v, 1),
  };

  const pm25 = pollutants.pm25;
  const pm25IaqiUS =
    pm25 !== undefined && pm25 > 0 ? calculatePM25AQI(pm25, 'US') : undefined;
  const pm25IaqiCN =
    pm25 !== undefined && pm25 > 0 ? calculatePM25AQI(pm25, 'CN') : undefined;

  return { pollutants, weather, pm25, pm25IaqiUS, pm25IaqiCN };
}

function averagePositive(values: Array<number | undefined>, decimals = 1): number | undefined {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (valid.length === 0) return undefined;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const factor = Math.pow(10, decimals);
  return Math.round(mean * factor) / factor;
}

function averageFinite(values: Array<number | undefined>, decimals = 1): number | undefined {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return undefined;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const factor = Math.pow(10, decimals);
  return Math.round(mean * factor) / factor;
}

/**
 * 聚合一组监测站的气象四项实测均值（优先官方参考站，缺项跳过、绝不填 0）
 */
export function aggregateWeatherFromStations(
  stations: StationCompositeSample[]
): WeatherInfo | undefined {
  if (!stations || stations.length === 0) return undefined;
  const official = preferOfficialStations(stations);
  const weather: WeatherInfo = {
    temp: averageFinite(official.map((s) => s.weather?.temp), 1),
    humidity: averageFinite(official.map((s) => s.weather?.humidity), 0),
    windSpeed: averageFinite(official.map((s) => s.weather?.windSpeed), 1),
    pressure: averageFinite(official.map((s) => s.weather?.pressure), 1),
  };
  return weather.temp !== undefined ||
    weather.humidity !== undefined ||
    weather.windSpeed !== undefined ||
    weather.pressure !== undefined
    ? weather
    : undefined;
}

/**
 * 全城多站全项均值聚合器（单一事实源 SSOT）：
 * - 对已采样的全部有效站点分别计算 PM2.5 / PM10 / O3 / NO2 / SO2 / CO 空间算术均值（缺项跳过、绝不填 0）
 * - 对气温 / 湿度 / 风速 / 气压同样做多站空间均值，彻底消除因单站缺某项导致全城显示 `--` 的问题
 */
export function aggregateCompositeRecord(
  baseRecord: AirQualityRecord,
  stations: StationCompositeSample[],
  targetCity: CityMeta,
  standard: StandardType = 'CN',
  onlyPm25 = false
): AirQualityRecord {
  // 若 stations 携带了 providerId（例如和风主卡片附带 WAQI 辅助子站列表），严格只聚合与主源同源的站点，绝不让旧源子站污染最新主卡片
  const baseProviderId = baseRecord.provenance?.providerId;
  const sameSourceStations = baseProviderId
    ? stations.filter((s) => !s.providerId || s.providerId === baseProviderId)
    : stations;
  const pool = filterSpatialOutliersByValue(
    preferOfficialStations(sameSourceStations),
    (s) => s.pollutants?.pm25 ?? s.pm25
  );

  const pollutants: PollutantValues = {
    pm25:
      averagePositive(pool.map((s) => s.pollutants?.pm25 ?? s.pm25), 1) ??
      baseRecord.pollutants.pm25,
    pm10:
      averagePositive(pool.map((s) => s.pollutants?.pm10), 1) ??
      baseRecord.pollutants.pm10,
    o3:
      averagePositive(pool.map((s) => s.pollutants?.o3), 1) ??
      baseRecord.pollutants.o3,
    no2:
      averagePositive(pool.map((s) => s.pollutants?.no2), 1) ??
      baseRecord.pollutants.no2,
    so2:
      averagePositive(pool.map((s) => s.pollutants?.so2), 1) ??
      baseRecord.pollutants.so2,
    co:
      averagePositive(pool.map((s) => s.pollutants?.co), 2) ??
      baseRecord.pollutants.co,
  };

  const sameSourceWeather: WeatherInfo = {
    temp: averageFinite(pool.map((s) => s.weather?.temp), 1),
    humidity: averageFinite(pool.map((s) => s.weather?.humidity), 0),
    windSpeed: averageFinite(pool.map((s) => s.weather?.windSpeed), 1),
    pressure: averageFinite(pool.map((s) => s.weather?.pressure), 1),
  };
  // 气象四项与污染物独立：若主源为无气象字段的空气质量源（如和风空气质量/OpenAQ），
  // 允许用同城官方辅助站的气象实测均值补齐缺失的气温/湿度/风速/气压，绝不触碰污染物均值
  const auxOfficialWeather =
    sameSourceStations.length < stations.length
      ? aggregateWeatherFromStations(stations)
      : undefined;
  const weather: WeatherInfo =
    mergeWeatherInfo(
      auxOfficialWeather,
      mergeWeatherInfo(baseRecord.weather, sameSourceWeather)
    ) || {};

  let evalCN = evaluateAQI(pollutants, 'CN', onlyPm25);
  let evalUS = evaluateAQI(pollutants, 'US', onlyPm25);
  const iaqiCN = calculateCNIAQI(pollutants);
  const iaqiUS = calculateUSIAQI(pollutants);

  const sampledStations = pool.filter(
    (s) =>
      (s.pollutants?.pm25 !== undefined && s.pollutants.pm25 > 0) ||
      (s.pm25 !== undefined && s.pm25 > 0) ||
      (s.pollutants?.pm10 !== undefined && s.pollutants.pm10 > 0) ||
      (s.pollutants?.o3 !== undefined && s.pollutants.o3 > 0) ||
      (s.pollutants?.no2 !== undefined && s.pollutants.no2 > 0) ||
      (s.pollutants?.so2 !== undefined && s.pollutants.so2 > 0) ||
      (s.pollutants?.co !== undefined && s.pollutants.co > 0)
  );

  // AGENTS.md §9.1: 若全城无活跃实测站且基准站已标记离线，严格保留离线灰色降级语义
  const isOffline = Boolean(baseRecord.isOffline && sampledStations.length === 0);
  if (isOffline) {
    evalCN = {
      ...evalCN,
      color: '#64748b',
      textColor: '#ffffff',
      isOffline: true,
    };
    evalUS = {
      ...evalUS,
      color: '#64748b',
      textColor: '#ffffff',
      isOffline: true,
    };
  }

  let compositeCentroid: [number, number] = [targetCity.latitude, targetCity.longitude];
  const centroidPool = sampledStations.length >= 2 ? sampledStations : pool;
  if (centroidPool.length >= 2) {
    const avgLat = centroidPool.reduce((sum, s) => sum + s.lat, 0) / centroidPool.length;
    const avgLon = centroidPool.reduce((sum, s) => sum + s.lon, 0) / centroidPool.length;
    if (getDistanceKm(avgLat, avgLon, targetCity.latitude, targetCity.longitude) <= 15) {
      compositeCentroid = [avgLat, avgLon];
    }
  }

  return {
    ...baseRecord,
    country: baseRecord.country || targetCity.country || 'CN',
    id: `${targetCity.id}-composite`,
    name: targetCity.nameZh,
    nameEn: targetCity.nameEn,
    isOffline,
    pollutants,
    weather,
    iaqi: standard === 'CN' ? iaqiCN : iaqiUS,
    iaqiCN,
    iaqiUS,
    evaluationUS: evalUS,
    evaluationCN: evalCN,
    compositeStationCount: isOffline ? 0 : (sampledStations.length || pool.length || 1),
    compositeCentroid,
  };
}

/**
 * 统一解析 WAQI `/feed/...` 单站响应为标准 AirQualityRecord（浏览器与 Cloudflare Worker 单一事实源）
 */
export function parseWaqiStationResponse(
  data: any,
  cityMeta?: CityMeta,
  nowMs = Date.now()
): AirQualityRecord {
  const iaqiRaw = data.iaqi || {};

  // WAQI 返回的 iaqiRaw 键值均为旧版 US EPA 2012 分指数，先精确反演为客观物理质量浓度 (μg/m³，CO 为 mg/m³)
  const validIaqiNum = (raw: unknown): number | undefined =>
    typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;

  const pm25Raw = validIaqiNum(iaqiRaw.pm25?.v);
  const pm10Raw = validIaqiNum(iaqiRaw.pm10?.v);
  const o3Raw = validIaqiNum(iaqiRaw.o3?.v);
  const no2Raw = validIaqiNum(iaqiRaw.no2?.v);
  const so2Raw = validIaqiNum(iaqiRaw.so2?.v);
  const coRaw = validIaqiNum(iaqiRaw.co?.v);

  const pollutants: PollutantValues = {
    pm25: pm25Raw !== undefined ? convertWaqiIAQIToConcentration('pm25', pm25Raw) : undefined,
    pm10: pm10Raw !== undefined ? convertWaqiIAQIToConcentration('pm10', pm10Raw) : undefined,
    o3: o3Raw !== undefined ? convertWaqiIAQIToConcentration('o3', o3Raw) : undefined,
    no2: no2Raw !== undefined ? convertWaqiIAQIToConcentration('no2', no2Raw) : undefined,
    so2: so2Raw !== undefined ? convertWaqiIAQIToConcentration('so2', so2Raw) : undefined,
    co: coRaw !== undefined ? convertWaqiIAQIToConcentration('co', coRaw) : undefined,
  };

  // 由真实物理浓度统一按平台标准（US EPA 2024 + 国标 HJ 633-2012）重算双标分指数，与和风/OpenAQ 完全对齐
  const iaqiUS: IAQIValues = calculateUSIAQI(pollutants);
  const iaqiCN = calculateCNIAQI(pollutants);
  const geo = data.city?.geo || (cityMeta ? [cityMeta.latitude, cityMeta.longitude] : [0, 0]);
  const isDomestic = cityMeta ? Boolean(cityMeta.isDomestic) : false;
  const isNoLiveData = data.aqi === '-' || data.aqi === null || data.aqi === undefined;

  let evaluationCN = evaluateAQI(pollutants, 'CN');
  let evaluationUS = evaluateAQI(pollutants, 'US');

  if (isNoLiveData) {
    const lastAqiCN = evaluationCN.aqi || 0;
    const lastAqiUS = evaluationUS.aqi || 0;
    evaluationCN = {
      ...evaluationCN,
      aqi: lastAqiCN,
      level: lastAqiCN > 0 ? evaluationCN.level : '暂无数据',
      levelEn: lastAqiCN > 0 ? evaluationCN.levelEn : 'No Data',
      color: '#64748b',
      textColor: '#ffffff',
      isOffline: true,
    };
    evaluationUS = {
      ...evaluationUS,
      aqi: lastAqiUS,
      level: lastAqiUS > 0 ? evaluationUS.level : 'No Data',
      levelEn: lastAqiUS > 0 ? evaluationUS.levelEn : 'No Data',
      color: '#64748b',
      textColor: '#ffffff',
      isOffline: true,
    };
  } else if (evaluationUS.aqi === 0 && typeof data.aqi === 'number' && !isNaN(data.aqi) && data.aqi > 0) {
    const officialAqi = Math.round(data.aqi);
    const estPm25 = convertWaqiIAQIToConcentration('pm25', officialAqi);
    evaluationUS = evaluateAQI({ pm25: estPm25 }, 'US');
    evaluationCN = evaluateAQI({ pm25: estPm25 }, 'CN');
  }

  const obsMs = parseObservedTimeMs(data.time?.iso || data.time?.s, data.time?.tz);
  const tzLabel = extractUtcOffsetLabel(data.time?.tz || data.time?.iso);
  const freshness = computeFreshness(
    obsMs,
    nowMs,
    undefined,
    data.time?.iso || data.time?.s || undefined,
    tzLabel
  );
  const provenance: DataProvenance = {
    providerId: 'waqi',
    providerName: 'WAQI',
    tier: 'ground-official',
  };

  return {
    id: cityMeta?.id || `station-${data.idx || 'unknown'}`,
    name: cityMeta?.nameZh || data.city?.name || '未知监测点',
    nameEn: cityMeta?.nameEn || data.city?.name || 'Unknown Location',
    country: cityMeta?.country || (isDomestic ? 'CN' : 'GLOBAL'),
    isDomestic,
    isOffline: isNoLiveData,
    stationIdx: typeof data.idx === 'number' ? data.idx : undefined,
    latitude:
      typeof geo[0] === 'number' && Number.isFinite(geo[0]) ? geo[0] : (cityMeta?.latitude ?? 0),
    longitude:
      typeof geo[1] === 'number' && Number.isFinite(geo[1]) ? geo[1] : (cityMeta?.longitude ?? 0),
    updateTime: data.time?.s || new Date(nowMs).toISOString(),
    pollutants,
    iaqi: iaqiUS,
    iaqiCN,
    iaqiUS,
    evaluationCN,
    evaluationUS,
    freshness,
    provenance,
    weather: {
      temp: iaqiRaw.t?.v,
      humidity: iaqiRaw.h?.v,
      windSpeed: iaqiRaw.w?.v,
      pressure: iaqiRaw.p?.v,
    },
    forecast: data.forecast?.daily
      ? {
          pm25: (data.forecast.daily.pm25 || []).map((f: any) => ({
            day: f.day,
            min: typeof f.min === 'number' ? convertWaqiIAQIToConcentration('pm25', f.min) : 0,
            max: typeof f.max === 'number' ? convertWaqiIAQIToConcentration('pm25', f.max) : 0,
            avg: typeof f.avg === 'number' ? convertWaqiIAQIToConcentration('pm25', f.avg) : 0,
          })),
          pm10: (data.forecast.daily.pm10 || []).map((f: any) => ({
            day: f.day,
            min: typeof f.min === 'number' ? convertWaqiIAQIToConcentration('pm10', f.min) : 0,
            max: typeof f.max === 'number' ? convertWaqiIAQIToConcentration('pm10', f.max) : 0,
            avg: typeof f.avg === 'number' ? convertWaqiIAQIToConcentration('pm10', f.avg) : 0,
          })),
          o3: (data.forecast.daily.o3 || []).map((f: any) => ({
            day: f.day,
            min: typeof f.min === 'number' ? convertWaqiIAQIToConcentration('o3', f.min) : 0,
            max: typeof f.max === 'number' ? convertWaqiIAQIToConcentration('o3', f.max) : 0,
            avg: typeof f.avg === 'number' ? convertWaqiIAQIToConcentration('o3', f.avg) : 0,
          })),
          uvi: data.forecast.daily.uvi || [],
        }
      : undefined,
    sourceAttribution: data.attributions || [
      { name: 'World Air Quality Index Project', url: 'https://waqi.info/' },
    ],
  };
}
