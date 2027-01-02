import { CITIES_REGISTRY } from '../constants/cities';
import type { CityMeta } from '../types';
import type { WaqiBoundStation } from './waqi';
import { isSameSovereignCountry } from '../datasources/freshness';
import { getDistanceKm } from '../utils/common';

export { getDistanceKm };

/**
 * 客户端零依赖版 Voronoi + 主权国家排他测站过滤：
 * 复用 Cloudflare Worker `/api/waqi/bounds` 在边缘端通过 `@rapideditor/country-coder` 预标注的 `station.cc`（ISO-2），
 * 避免将 600KB+ 的 country-coder 地理边界数据打进浏览器客户端包。
 */
export function filterStationsForCity(
  stations: WaqiBoundStation[],
  targetCity: CityMeta,
  allCities: CityMeta[] = CITIES_REGISTRY
): WaqiBoundStation[] {
  if (!stations || stations.length === 0) return [];

  const neighborCities = allCities.filter((c) => {
    if (c.id === targetCity.id) return false;
    const dist = getDistanceKm(c.latitude, c.longitude, targetCity.latitude, targetCity.longitude);
    return dist <= 160;
  });

  return stations.filter((s) => {
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) return false;

    const distToTarget = getDistanceKm(s.lat, s.lon, targetCity.latitude, targetCity.longitude);
    if (distToTarget > 35) return false;

    // 若边缘代理已下发主权 ISO-2 标注，严格执行主权国家排他；未标注时回退纯物理 Voronoi
    const hasCountryTag = s.cc !== undefined;
    if (hasCountryTag && !isSameSovereignCountry(s.cc ?? undefined, targetCity.country)) {
      return false;
    }

    for (const neighbor of neighborCities) {
      if (hasCountryTag) {
        if (!isSameSovereignCountry(s.cc ?? undefined, neighbor.country)) continue;
      } else if (!isSameSovereignCountry(targetCity.country, neighbor.country)) {
        continue;
      }
      const distToNeighbor = getDistanceKm(s.lat, s.lon, neighbor.latitude, neighbor.longitude);
      if (distToNeighbor < distToTarget) {
        return false;
      }
    }

    return true;
  });
}
