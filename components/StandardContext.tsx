'use client';

import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { StandardType, AirQualityRecord, AQIEvaluation } from '../lib/types';
import { evaluateAQI, getCNEvaluation, getUSEvaluation } from '../lib/aqi-calculator';
import { findCity } from '../lib/constants/cities';

export interface CachedCityAqiSummary {
  aqiCN: number;
  aqiUS: number;
  pm25AqiCN?: number;
  pm25AqiUS?: number;
  pm25?: number;
}

export const DEFAULT_FAVORITE_CITY_ID = 'cn-chengdu';

/**
 * 首次挂载对齐当前展示城市优先级：
 * 1. URL 显式指定的有效 `?city=` 参数（如深链刷新 `/?city=cn-shanghai`）；
 * 2. 本地持久化的最爱城市；
 * 3. 全局默认城市 (`DEFAULT_FAVORITE_CITY_ID`)。
 */
export function resolveInitialActiveCityId(
  urlSearch: string,
  savedFavoriteCityId: string | null | undefined
): string {
  if (urlSearch) {
    try {
      const urlCityParam = new URLSearchParams(urlSearch).get('city');
      if (urlCityParam) {
        const matched = findCity(urlCityParam);
        if (matched) return matched.id;
      }
    } catch {
      // ignore malformed query string
    }
  }
  const fav = savedFavoriteCityId?.trim();
  if (fav) {
    const matchedFav = findCity(fav);
    if (matchedFav) return matchedFav.id;
  }
  return DEFAULT_FAVORITE_CITY_ID;
}
export const CITY_COMPOSITE_TTL_MS = 10 * 60 * 1000; // 10 分钟客户端内存保鲜上限
const MAX_CITY_COMPOSITE_CACHE = 100; // 客户端内存缓存容量上限 (AGENTS.md §10.2)
const RANKING_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟搜索框排行索引保鲜上限
const STORAGE_KEY_FAVORITE_CITY = 'aqi_favorite_city_id_v1';
const STORAGE_KEY_WATCHLIST = 'aqi_watchlist_city_ids_v1';
const DEFAULT_WATCHLIST = ['cn-chengdu', 'cn-beijing', 'cn-shanghai', 'gl-tokyo', 'gl-london'];
const MAX_WATCHLIST = 8;

/**
 * 纯函数：将关注城市列表中的某一项从 fromIndex 平滑移动到 toIndex
 */
export function reorderWatchlistIds(
  ids: string[],
  fromIndex: number,
  toIndex: number
): string[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= ids.length ||
    toIndex >= ids.length
  ) {
    return ids;
  }
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * 单一事实源：从前端内存缓存中按当前标准与「只看 PM2.5」口径读取城市实时评估结果
 * 优先精确多站实测缓存 (fresh cityCompositeRecords)，其次边缘排行快照 (rankingAqiMap)。
 */
export function resolveCachedCityEvaluation(params: {
  cityId: string;
  standard: StandardType;
  onlyPm25: boolean;
  cityCompositeRecords: Record<string, AirQualityRecord>;
  isCityCompositeFresh: (cityId: string) => boolean;
  rankingAqiMap?: Record<string, CachedCityAqiSummary>;
  allowRankingFallback?: boolean;
}): AQIEvaluation | null {
  const {
    cityId,
    standard,
    onlyPm25,
    cityCompositeRecords,
    isCityCompositeFresh,
    rankingAqiMap,
    allowRankingFallback = true,
  } = params;

  const rec = isCityCompositeFresh(cityId) ? cityCompositeRecords[cityId] : undefined;
  if (rec) {
    if (onlyPm25) {
      const ev = evaluateAQI({ pm25: rec.pollutants.pm25 }, standard, true);
      if (rec.isOffline) {
        return { ...ev, color: '#64748b', textColor: '#ffffff', isOffline: true };
      }
      if (ev.aqi > 0 || !allowRankingFallback) return ev;
    } else {
      const ev = standard === 'CN' ? rec.evaluationCN : rec.evaluationUS;
      if (ev.aqi > 0 || !allowRankingFallback) return ev;
    }
  }

  if (!allowRankingFallback || !rankingAqiMap) return null;
  const snap = rankingAqiMap[cityId];
  if (!snap) return null;
  const val = onlyPm25
    ? standard === 'CN'
      ? (snap.pm25AqiCN ?? snap.aqiCN)
      : (snap.pm25AqiUS ?? snap.aqiUS)
    : standard === 'CN'
    ? snap.aqiCN
    : snap.aqiUS;
  if (!val || val <= 0) return null;
  return standard === 'CN' ? getCNEvaluation(val) : getUSEvaluation(val);
}

interface StandardContextProps {
  standard: StandardType;
  setStandard: (std: StandardType) => void;
  toggleStandard: () => void;
  onlyPm25: boolean;
  setOnlyPm25: (val: boolean) => void;
  toggleOnlyPm25: () => void;
  favoriteCityId: string;
  setFavoriteCityId: (cityId: string) => void;
  activeCityId: string;
  setActiveCityId: (cityId: string) => void;
  watchlistIds: string[];
  toggleWatchlistCity: (cityId: string) => void;
  removeWatchlistCity: (cityId: string) => void;
  reorderWatchlist: (nextIds: string[]) => void;
  cityCompositeRecords: Record<string, AirQualityRecord>;
  cityCompositeTimestamps: Record<string, number>;
  isCityCompositeFresh: (cityId: string) => boolean;
  reportCityCompositeRecord: (cityId: string, record: AirQualityRecord) => void;
  rankingAqiMap: Record<string, CachedCityAqiSummary>;
  reportRankingCities: (
    items: Array<{
      id: string;
      aqi?: number;
      aqiCN?: number;
      aqiUS?: number;
      pm25AqiCN?: number;
      pm25AqiUS?: number;
      pm25?: number;
    }>
  ) => void;
  ensureRankingAqiLoaded: () => void;
  mounted: boolean;
}

const StandardContext = createContext<StandardContextProps>({
  standard: 'US',
  setStandard: () => {},
  toggleStandard: () => {},
  onlyPm25: true,
  setOnlyPm25: () => {},
  toggleOnlyPm25: () => {},
  favoriteCityId: DEFAULT_FAVORITE_CITY_ID,
  setFavoriteCityId: () => {},
  activeCityId: DEFAULT_FAVORITE_CITY_ID,
  setActiveCityId: () => {},
  watchlistIds: DEFAULT_WATCHLIST,
  toggleWatchlistCity: () => {},
  removeWatchlistCity: () => {},
  reorderWatchlist: () => {},
  cityCompositeRecords: {},
  cityCompositeTimestamps: {},
  isCityCompositeFresh: () => false,
  reportCityCompositeRecord: () => {},
  rankingAqiMap: {},
  reportRankingCities: () => {},
  ensureRankingAqiLoaded: () => {},
  mounted: false,
});

export const StandardProvider: React.FC<{
  children: React.ReactNode;
  initialStandard?: StandardType;
  initialOnlyPm25?: boolean;
}> = ({ children, initialStandard = 'US', initialOnlyPm25 = true }) => {
  const [standard, setStandardState] = useState<StandardType>(initialStandard);
  const [onlyPm25, setOnlyPm25State] = useState<boolean>(initialOnlyPm25);
  const [favoriteCityId, setFavoriteCityIdState] = useState<string>(DEFAULT_FAVORITE_CITY_ID);
  const [activeCityId, setActiveCityIdState] = useState<string>(DEFAULT_FAVORITE_CITY_ID);
  const [watchlistIds, setWatchlistIdsState] = useState<string[]>(DEFAULT_WATCHLIST);
  // 纯内存态实时多站均值同步表（严禁写入 localStorage，带 10 分钟 TTL 防止长会话脏数据倒灌）
  const [cityCompositeRecords, setCityCompositeRecords] = useState<Record<string, AirQualityRecord>>({});
  const [cityCompositeTimestamps, setCityCompositeTimestamps] = useState<Record<string, number>>({});
  const cityCompositeTimestampsRef = useRef<Record<string, number>>({});
  // 纯内存态实时排行快照索引（来自 Cloudflare /api/ranking/realtime 边缘缓存，5 分钟自动刷新）
  const [rankingAqiMap, setRankingAqiMap] = useState<Record<string, CachedCityAqiSummary>>({});
  const rankingInFlightRef = useRef<boolean>(false);
  const rankingLastFetchedAtRef = useRef<number>(0);
  const [mounted, setMounted] = useState<boolean>(false);

  const isCityCompositeFresh = useCallback((cityId: string) => {
    const ts = cityCompositeTimestampsRef.current[cityId];
    return typeof ts === 'number' && Date.now() - ts < CITY_COMPOSITE_TTL_MS;
  }, []);

  const reportCityCompositeRecord = useCallback((cityId: string, record: AirQualityRecord) => {
    if (!cityId || !record) return;
    const now = Date.now();
    const nextTimestamps: Record<string, number> = {
      ...cityCompositeTimestampsRef.current,
      [cityId]: now,
    };

    const evictedKeys: string[] = [];
    const entries = Object.entries(nextTimestamps);
    if (entries.length > MAX_CITY_COMPOSITE_CACHE) {
      // 先淘汰超期条目，再按时间戳最旧淘汰至容量上限
      for (const [key, ts] of entries) {
        if (key !== cityId && now - ts >= CITY_COMPOSITE_TTL_MS) {
          delete nextTimestamps[key];
          evictedKeys.push(key);
        }
      }
      const remaining = Object.entries(nextTimestamps).sort((a, b) => a[1] - b[1]);
      while (remaining.length > MAX_CITY_COMPOSITE_CACHE) {
        const oldest = remaining.shift();
        if (!oldest) break;
        if (oldest[0] === cityId) continue;
        delete nextTimestamps[oldest[0]];
        evictedKeys.push(oldest[0]);
      }
    }

    cityCompositeTimestampsRef.current = nextTimestamps;
    setCityCompositeRecords((prev) => {
      const next = { ...prev, [cityId]: record };
      for (const k of evictedKeys) delete next[k];
      return next;
    });
    setCityCompositeTimestamps(nextTimestamps);
  }, []);

  const reportRankingCities = useCallback(
    (
      items: Array<{
        id: string;
        aqi?: number;
        aqiCN?: number;
        aqiUS?: number;
        pm25AqiCN?: number;
        pm25AqiUS?: number;
        pm25?: number;
      }>
    ) => {
      if (!Array.isArray(items) || items.length === 0) return;
      const next: Record<string, CachedCityAqiSummary> = {};
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || !it.id) continue;
        const aqiUS = it.aqiUS ?? it.aqi ?? 0;
        const aqiCN = it.aqiCN ?? it.aqi ?? 0;
        if (aqiUS <= 0 && aqiCN <= 0) continue;
        next[it.id] = {
          aqiCN,
          aqiUS,
          pm25AqiCN: it.pm25AqiCN,
          pm25AqiUS: it.pm25AqiUS,
          pm25: it.pm25,
        };
      }
      if (Object.keys(next).length > 0) {
        rankingLastFetchedAtRef.current = Date.now();
        setRankingAqiMap(next);
      }
    },
    []
  );

  const rankingFailedAtRef = useRef<number>(0);
  const RANKING_FAIL_COOLDOWN_MS = 60 * 1000;
  const ensureRankingAqiLoaded = useCallback(() => {
    if (typeof window === 'undefined' || rankingInFlightRef.current) return;
    const now = Date.now();
    if (
      rankingLastFetchedAtRef.current > 0 &&
      now - rankingLastFetchedAtRef.current < RANKING_CACHE_TTL_MS
    ) {
      return;
    }
    if (
      rankingFailedAtRef.current > 0 &&
      now - rankingFailedAtRef.current < RANKING_FAIL_COOLDOWN_MS
    ) {
      return;
    }
    rankingInFlightRef.current = true;
    fetch('/api/ranking/realtime', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        const list = json?.global?.cleanest;
        if (Array.isArray(list) && list.length > 0) {
          rankingFailedAtRef.current = 0;
          reportRankingCities(list);
        } else {
          rankingFailedAtRef.current = Date.now();
        }
      })
      .catch(() => {
        rankingFailedAtRef.current = Date.now();
      })
      .finally(() => {
        rankingInFlightRef.current = false;
      });
  }, [reportRankingCities]);

  useEffect(() => {
    let savedFavCity: string | null = null;
    try {
      const savedStd = (localStorage.getItem('aqi_standard_v2') || localStorage.getItem('aqi_standard')) as StandardType;
      const resolvedStd: StandardType = savedStd === 'CN' || savedStd === 'US' ? savedStd : initialStandard;
      if (savedStd === 'CN' || savedStd === 'US') {
        if (savedStd !== standard) {
          setStandardState(savedStd);
        }
      } else {
        localStorage.setItem('aqi_standard_v2', initialStandard);
      }
      document.documentElement.dataset.aqiStandard = resolvedStd;

      const savedOnlyPm25 = localStorage.getItem('aqi_only_pm25_v2');
      const resolvedOnlyPm25 = savedOnlyPm25 !== null ? savedOnlyPm25 === 'true' : initialOnlyPm25;
      if (savedOnlyPm25 !== null) {
        setOnlyPm25State(resolvedOnlyPm25);
      } else {
        setOnlyPm25State(initialOnlyPm25);
        localStorage.setItem('aqi_only_pm25_v2', String(initialOnlyPm25));
      }
      document.documentElement.dataset.aqiOnlyPm25 = String(resolvedOnlyPm25);

      savedFavCity = localStorage.getItem(STORAGE_KEY_FAVORITE_CITY);
      if (savedFavCity && savedFavCity.trim().length > 0) {
        const validFav = findCity(savedFavCity.trim());
        if (validFav) {
          setFavoriteCityIdState(validFav.id);
        }
      }

      const savedWatchlist = localStorage.getItem(STORAGE_KEY_WATCHLIST);
      if (savedWatchlist) {
        const parsed = JSON.parse(savedWatchlist);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const validUnique = Array.from(
            new Set(
              parsed
                .filter((id): id is string => typeof id === 'string')
                .map((id) => findCity(id)?.id)
                .filter((id): id is string => Boolean(id))
            )
          ).slice(0, MAX_WATCHLIST);
          if (validUnique.length > 0) {
            setWatchlistIdsState(validUnique);
          }
        }
      }
    } catch {
      // ignore storage restrictions
    }

    const initialActiveCityId = resolveInitialActiveCityId(
      typeof window !== 'undefined' ? window.location.search : '',
      savedFavCity
    );
    setActiveCityIdState(initialActiveCityId);
    setMounted(true);
  }, []);

  const setStandard = useCallback((std: StandardType) => {
    setStandardState(std);
    try {
      localStorage.setItem('aqi_standard_v2', std);
      document.documentElement.dataset.aqiStandard = std;
    } catch {}
  }, []);

  const toggleStandard = useCallback(() => {
    setStandardState((prev) => {
      const next: StandardType = prev === 'US' ? 'CN' : 'US';
      try {
        localStorage.setItem('aqi_standard_v2', next);
        document.documentElement.dataset.aqiStandard = next;
      } catch {}
      return next;
    });
  }, []);

  const setOnlyPm25 = useCallback((val: boolean) => {
    setOnlyPm25State(val);
    try {
      localStorage.setItem('aqi_only_pm25_v2', String(val));
      document.documentElement.dataset.aqiOnlyPm25 = String(val);
    } catch {}
  }, []);

  const toggleOnlyPm25 = useCallback(() => {
    setOnlyPm25State((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('aqi_only_pm25_v2', String(next));
        document.documentElement.dataset.aqiOnlyPm25 = String(next);
      } catch {}
      return next;
    });
  }, []);

  const setFavoriteCityId = useCallback((cityId: string) => {
    if (!cityId) return;
    setFavoriteCityIdState(cityId);
    try {
      localStorage.setItem(STORAGE_KEY_FAVORITE_CITY, cityId);
    } catch {}
    // 设为最爱城市时确保在关注列表中（若已在列表内则保留用户自定义拖动顺序）
    setWatchlistIdsState((prev) => {
      if (prev.includes(cityId)) return prev;
      const next = [cityId, ...prev].slice(0, MAX_WATCHLIST);
      try {
        localStorage.setItem(STORAGE_KEY_WATCHLIST, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const setActiveCityId = useCallback((cityId: string) => {
    if (!cityId) return;
    setActiveCityIdState(cityId);
  }, []);

  const toggleWatchlistCity = useCallback((cityId: string) => {
    if (!cityId) return;
    setWatchlistIdsState((prev) => {
      let next: string[];
      if (prev.includes(cityId)) {
        if (prev.length <= 1) return prev;
        next = prev.filter((id) => id !== cityId);
      } else {
        next = [cityId, ...prev.filter((id) => id !== cityId)].slice(0, MAX_WATCHLIST);
      }
      try {
        localStorage.setItem(STORAGE_KEY_WATCHLIST, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const removeWatchlistCity = useCallback((cityId: string) => {
    setWatchlistIdsState((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev.filter((id) => id !== cityId);
      try {
        localStorage.setItem(STORAGE_KEY_WATCHLIST, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const reorderWatchlist = useCallback((nextIds: string[]) => {
    if (!Array.isArray(nextIds) || nextIds.length === 0) return;
    setWatchlistIdsState((prev) => {
      const prevSet = new Set(prev);
      const seen = new Set<string>();
      const validNext: string[] = [];
      for (const id of nextIds) {
        if (prevSet.has(id) && !seen.has(id)) {
          seen.add(id);
          validNext.push(id);
        }
      }
      for (const id of prev) {
        if (!seen.has(id)) validNext.push(id);
      }
      if (
        validNext.length === prev.length &&
        validNext.every((id, idx) => id === prev[idx])
      ) {
        return prev;
      }
      try {
        localStorage.setItem(STORAGE_KEY_WATCHLIST, JSON.stringify(validNext));
      } catch {}
      return validNext;
    });
  }, []);

  const contextValue = useMemo<StandardContextProps>(
    () => ({
      standard,
      setStandard,
      toggleStandard,
      onlyPm25,
      setOnlyPm25,
      toggleOnlyPm25,
      favoriteCityId,
      setFavoriteCityId,
      activeCityId,
      setActiveCityId,
      watchlistIds,
      toggleWatchlistCity,
      removeWatchlistCity,
      reorderWatchlist,
      cityCompositeRecords,
      cityCompositeTimestamps,
      isCityCompositeFresh,
      reportCityCompositeRecord,
      rankingAqiMap,
      reportRankingCities,
      ensureRankingAqiLoaded,
      mounted,
    }),
    [
      standard,
      setStandard,
      toggleStandard,
      onlyPm25,
      setOnlyPm25,
      toggleOnlyPm25,
      favoriteCityId,
      setFavoriteCityId,
      activeCityId,
      setActiveCityId,
      watchlistIds,
      toggleWatchlistCity,
      removeWatchlistCity,
      reorderWatchlist,
      cityCompositeRecords,
      cityCompositeTimestamps,
      isCityCompositeFresh,
      reportCityCompositeRecord,
      rankingAqiMap,
      reportRankingCities,
      ensureRankingAqiLoaded,
      mounted,
    ]
  );

  return (
    <StandardContext.Provider value={contextValue}>
      {children}
    </StandardContext.Provider>
  );
};

export const useStandard = () => useContext(StandardContext);
