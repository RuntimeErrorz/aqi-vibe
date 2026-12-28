import {
  RANKING_LATEST_KEY,
  extractStationsFromRankingDraft,
  getBatchIndexFromDate,
  parseWaqiTokens,
  runRankingCronBatch,
} from './lib/services/cf-ranking-engine';
import { fetchEdgeCityRealtimePayload } from './lib/services/cf-city-realtime';
import {
  getHotCitiesPackIndexFromDate,
  readHotCityFromKV,
  runHotCitiesCronPack,
} from './lib/services/cf-hot-cities';
import { findCity } from './lib/constants/cities';
import { HOT_CITY_WAQI_HUB_IDX } from './lib/constants/hot-cities';
import {
  fetch5DayForecastMultiSource,
  fetchHourlyTrendMultiSource,
} from './lib/datasources';
import { getDistanceKm } from './lib/utils/common';
import type { ProviderId } from './lib/types';
import type {
  Env,
  R2BucketLike,
  R2ObjectBodyLike,
  WorkerExecutionContext,
  WorkerScheduledController,
} from './lib/worker/types';
import {
  ALLOWED_PROVIDERS,
  CORS_BASE_HEADERS,
  jsonResponse,
  loadRankingDraftCached,
  lookupWaqiIdxFromRankingDraft,
  parseFiniteCoord,
  withEdgeCache,
} from './lib/worker/http';
import { handleEdgeProxyRoute } from './lib/worker/proxy-routes';
import { handleR2HistoryRoute } from './lib/worker/r2-history';

export type { Env, R2BucketLike, R2ObjectBodyLike };

export default {
  async fetch(request: Request, env: Env, ctx?: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 统一处理所有 /api/* 的 CORS OPTIONS 预检请求与非只读方法拦截
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_BASE_HEADERS });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse({ success: false, error: 'Method not allowed' }, 405, {
          Allow: 'GET, HEAD, OPTIONS',
          'Cache-Control': 'no-store',
        });
      }
    }

    // 0. 全球与国内实时空气质量排行榜接口（Cloudflare Edge Cache + KV 0ms 极速读取）
    if (url.pathname === '/api/ranking/realtime') {
      if (!env.RANKING_KV) {
        return jsonResponse(
          { success: false, initializing: true, error: 'RANKING_KV namespace is not bound yet' },
          503,
          { 'Cache-Control': 'no-store' }
        );
      }

      return withEdgeCache(`${url.origin}/api/ranking/realtime`, ctx, async () => {
        const snapshotJson = await env.RANKING_KV!.get(RANKING_LATEST_KEY);
        if (!snapshotJson) {
          return {
            cacheable: false,
            response: jsonResponse(
              {
                success: false,
                initializing: true,
                error: 'Ranking KV snapshot initializing, waiting for first Cron cycle',
              },
              503,
              { 'Cache-Control': 'no-store' }
            ),
          };
        }
        return {
          cacheable: true,
          response: jsonResponse(snapshotJson, 200, {
            'Cache-Control': 'public, max-age=0, s-maxage=60',
            'X-Ranking-Source': 'cloudflare-kv',
          }),
        };
      });
    }

    // 0.5 单城实况边缘加速聚合接口 (Cloudflare Edge Cache 5 分钟，优先 KV 热城分包)
    if (url.pathname === '/api/city-realtime') {
      const cityParam = url.searchParams.get('city')?.trim();
      if (!cityParam) {
        return jsonResponse({ success: false, error: 'Missing city parameter' }, 400);
      }

      const canonicalCity = findCity(cityParam);
      if (!canonicalCity) {
        return jsonResponse(
          { success: false, error: 'City not found or no live station data' },
          404,
          { 'Cache-Control': 'no-store' }
        );
      }

      const cacheUrl = `${url.origin}/api/city-realtime?city=${encodeURIComponent(canonicalCity.id)}`;
      return withEdgeCache(cacheUrl, ctx, async () => {
        try {
          let sourceHeader = 'cloudflare-edge';
          let payload = env.RANKING_KV
            ? await readHotCityFromKV(env.RANKING_KV, canonicalCity.id)
            : null;
          if (payload) {
            sourceHeader = 'cloudflare-kv-hot';
          } else {
            const tokens = parseWaqiTokens(env.WAQI_TOKENS);
            payload = await fetchEdgeCityRealtimePayload(canonicalCity.id, tokens, fetch, env);
          }

          if (!payload) {
            return {
              cacheable: false,
              response: jsonResponse(
                { success: false, error: 'City not found or no live station data' },
                404,
                { 'Cache-Control': 'no-store' }
              ),
            };
          }

          // 0 外网请求复用 ranking:draft 补齐官方站下拉列表与已验证小时流站 idx
          const needsStationsBackfill = !payload.stations || payload.stations.length === 0;
          const verifiedHubIdx = payload.hourlyWaqiIdx || HOT_CITY_WAQI_HUB_IDX[canonicalCity.id];
          const needsWaqiIdx =
            !payload.waqiStationIdx || (verifiedHubIdx && payload.waqiStationIdx !== verifiedHubIdx);
          if (needsStationsBackfill || needsWaqiIdx) {
            const draftEntry = env.RANKING_KV ? await loadRankingDraftCached(env.RANKING_KV) : null;
            const patchedStations =
              needsStationsBackfill && draftEntry
                ? extractStationsFromRankingDraft(draftEntry.draftCities, canonicalCity)
                : payload.stations;
            const resolvedWaqiIdx =
              verifiedHubIdx ||
              payload.waqiStationIdx ||
              payload.baseRecord?.stationIdx ||
              draftEntry?.idxMap.get(canonicalCity.id);
            if (
              (patchedStations && patchedStations.length > (payload.stations?.length || 0)) ||
              (resolvedWaqiIdx && resolvedWaqiIdx !== payload.waqiStationIdx)
            ) {
              payload = {
                ...payload,
                ...(patchedStations && patchedStations.length > (payload.stations?.length || 0)
                  ? {
                      stations: patchedStations,
                      totalOfficialStations: patchedStations.length,
                    }
                  : {}),
                ...(resolvedWaqiIdx ? { waqiStationIdx: resolvedWaqiIdx } : {}),
              };
            }
          }

          return {
            cacheable: true,
            response: jsonResponse(payload, 200, {
              'Cache-Control': 'public, max-age=0, s-maxage=300',
              'X-City-Source': sourceHeader,
              'X-Data-Provider':
                payload.provenance?.providerId || payload.baseRecord?.provenance?.providerId || 'waqi',
            }),
          };
        } catch (err: any) {
          return {
            cacheable: false,
            response: jsonResponse(
              { success: false, error: err?.message || 'Edge city fetch failed' },
              502,
              { 'Cache-Control': 'no-store' }
            ),
          };
        }
      });
    }

    // 0.8 多数据源 24~72 小时逐小时实测网关（热城直读 KV，冷城 0 跳复用 ranking:draft，10 分钟标准无关边缘缓存）
    if (url.pathname === '/api/hourly-trend') {
      const cityParam = url.searchParams.get('city')?.trim();
      const rawProviderParam = url.searchParams.get('provider')?.trim() || undefined;
      if (rawProviderParam && !ALLOWED_PROVIDERS.has(rawProviderParam as ProviderId)) {
        return jsonResponse({ points: [], isReal: false, source: '未知数据源' }, 400);
      }
      const providerParam = rawProviderParam as ProviderId | undefined;
      const stationParam = url.searchParams.get('station')?.trim() || undefined;
      if (stationParam) {
        const validStation =
          providerParam === 'qweather'
            ? /^[A-Za-z0-9_-]{1,32}$/.test(stationParam)
            : /^-?\d{1,12}$/.test(stationParam) && stationParam !== '0';
        if (!validStation) {
          return jsonResponse({ points: [], isReal: false, source: '无效测站参数' }, 400);
        }
      }
      const waqiIdxRaw = url.searchParams.get('waqiIdx')?.trim();
      const waqiIdxParam =
        waqiIdxRaw && /^-?\d{1,12}$/.test(waqiIdxRaw) && Number(waqiIdxRaw) !== 0
          ? Number(waqiIdxRaw)
          : undefined;

      const city = cityParam ? findCity(cityParam) : undefined;
      if (!city) {
        return jsonResponse({ points: [], isReal: false, source: '未知城市' }, 400);
      }

      const cacheUrl = `${url.origin}/api/hourly-trend?city=${encodeURIComponent(city.id)}&station=${encodeURIComponent(stationParam || '')}${stationParam && providerParam ? `&provider=${encodeURIComponent(providerParam)}` : ''}`;
      return withEdgeCache(cacheUrl, ctx, async () => {
        try {
          if (!stationParam && env.RANKING_KV) {
            const hotCity = await readHotCityFromKV(env.RANKING_KV, city.id);
            if (hotCity?.hourlyTrend?.isReal && hotCity.hourlyTrend.points.length >= 3) {
              return {
                cacheable: true,
                response: jsonResponse(hotCity.hourlyTrend, 200, {
                  'Cache-Control': 'public, max-age=0, s-maxage=600',
                  'X-Hourly-Source': 'cloudflare-kv-hot',
                }),
              };
            }
          }

          const waqiStationIdxHint = !stationParam
            ? HOT_CITY_WAQI_HUB_IDX[city.id] ??
              waqiIdxParam ??
              (await lookupWaqiIdxFromRankingDraft(env.RANKING_KV, city.id))
            : undefined;

          const result = await fetchHourlyTrendMultiSource(
            {
              city,
              preferredProviderId: stationParam ? providerParam : undefined,
              stationRawId: stationParam,
              waqiStationIdxHint,
              standard: 'US',
            },
            { rawEnv: env, isServer: true }
          );
          return {
            cacheable: result.isReal,
            response: jsonResponse(result, 200, {
              'Cache-Control': result.isReal ? 'public, max-age=0, s-maxage=600' : 'no-store',
              'X-Hourly-Source': result.isReal ? result.providerId || 'edge' : 'empty',
            }),
          };
        } catch (err: any) {
          return {
            cacheable: false,
            response: jsonResponse(
              { points: [], isReal: false, source: err?.message || 'Fetch failed' },
              502,
              { 'Cache-Control': 'no-store' }
            ),
          };
        }
      });
    }

    // 0.9 多数据源未来 5 天预报网关（WAQI 官方站点扩散模型首选，自动回落 Open-Meteo ECMWF/CAMS，30 分钟边缘缓存）
    if (url.pathname === '/api/forecast') {
      const cityParam = url.searchParams.get('city')?.trim();
      const city = cityParam ? findCity(cityParam) : undefined;
      const lat = parseFiniteCoord(url.searchParams.get('lat'), city?.latitude, -90, 90);
      const lon = parseFiniteCoord(url.searchParams.get('lon'), city?.longitude, -180, 180);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return jsonResponse({ list: [], source: '参数无效' }, 400);
      }

      const cityMatchesCoords = Boolean(
        city && getDistanceKm(lat, lon, city.latitude, city.longitude) <= 35
      );
      const cacheUrl = `${url.origin}/api/forecast?city=${encodeURIComponent(cityMatchesCoords && city ? city.id : '')}&lat=${lat.toFixed(2)}&lon=${lon.toFixed(2)}`;
      return withEdgeCache(cacheUrl, ctx, async () => {
        try {
          if (city && cityMatchesCoords && env.RANKING_KV) {
            const hotCity = await readHotCityFromKV(env.RANKING_KV, city.id);
            if (hotCity?.forecast5Day && hotCity.forecast5Day.list.length > 0) {
              return {
                cacheable: true,
                response: jsonResponse(hotCity.forecast5Day, 200, {
                  'Cache-Control': 'public, max-age=0, s-maxage=1800',
                  'X-Forecast-Source': 'cloudflare-kv-hot',
                }),
              };
            }
          }

          const result = await fetch5DayForecastMultiSource(
            lat,
            lon,
            { rawEnv: env, isServer: true },
            cityMatchesCoords ? city : undefined
          );
          const hasData = result.list.length > 0;
          return {
            cacheable: hasData,
            response: jsonResponse(result, 200, {
              'Cache-Control': hasData ? 'public, max-age=0, s-maxage=1800' : 'no-store',
              'X-Forecast-Source': hasData ? 'edge-live' : 'empty',
            }),
          };
        } catch (err: any) {
          return {
            cacheable: false,
            response: jsonResponse(
              { list: [], source: err?.message || 'Forecast failed' },
              502,
              { 'Cache-Control': 'no-store' }
            ),
          };
        }
      });
    }

    // 1. WAQI / CartoDB 边缘代理路由
    const proxyRes = await handleEdgeProxyRoute(url, env, ctx);
    if (proxyRes) return proxyRes;

    // 1.5 历史空气质量归档专线（Cloudflare R2 + Edge Cache 1 小时）
    const r2Res = await handleR2HistoryRoute(request, url, env, ctx);
    if (r2Res) return r2Res;

    // 2. 优先交由 Cloudflare Workers Assets 静态托管分发
    const response = await env.ASSETS.fetch(request);
    if (response.status !== 404) {
      return response;
    }

    // 3. 针对 Next.js 无后缀路由（如 /map, /history, /compare），同源安全回退尝试 .html 后缀
    if (!url.pathname.includes('.')) {
      const cleanPath = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
      const htmlUrl = new URL(request.url);
      htmlUrl.pathname = `${cleanPath}.html`;
      const htmlResponse = await env.ASSETS.fetch(new Request(htmlUrl.toString(), request));
      if (htmlResponse.status !== 404) {
        return htmlResponse;
      }
    }

    return response;
  },

  /**
   * Cloudflare 双 Cron Trigger（严守免费版 1,000 KV 写/天与 50 subrequests/次上限）：
   * - Cron #1 `0-7,30-37 * * * *`：每 30 分钟 8 批滚动拉完 337 个全球高清切片（384 写/天）
   * - Cron #2 `9-18,39-48 * * * *`：每 30 分钟 10 批预热 40 座全球核心大都市高密度官方站（480 写/天）
   * - 合计 864 次 KV 写/天（留 13.6% 安全余量）
   */
  async scheduled(
    controller: WorkerScheduledController,
    env: Env,
    ctx: WorkerExecutionContext
  ): Promise<void> {
    if (!env.RANKING_KV) {
      console.warn('[Cron] RANKING_KV binding missing; skipping scheduled update.');
      return;
    }

    const scheduledDate = new Date(controller.scheduledTime);
    const tokens = parseWaqiTokens(env.WAQI_TOKENS);

    const batchIndex = getBatchIndexFromDate(scheduledDate);
    if (batchIndex >= 0) {
      const task = runRankingCronBatch(env.RANKING_KV, tokens, batchIndex, controller.scheduledTime)
        .then((summary) => {
          console.log(
            `[RankingCron] Batch ${summary.batchIndex}/7 done: ${summary.slicesSucceeded}/${summary.slicesRequested} slices, ` +
              `${summary.subrequestsUsed} subrequests, ${summary.stationsMatched} stations matched, ` +
              `cities=${summary.totalCities}, published=${summary.published}`
          );
        })
        .catch((err) => {
          console.error(`[RankingCron] Batch ${batchIndex} failed:`, err);
        });
      ctx.waitUntil(task);
      return;
    }

    const hotPackIndex = getHotCitiesPackIndexFromDate(scheduledDate);
    if (hotPackIndex >= 0) {
      const task = runHotCitiesCronPack(
        env.RANKING_KV,
        tokens,
        hotPackIndex,
        controller.scheduledTime,
        fetch,
        env
      )
        .then((summary) => {
          console.log(
            `[HotCitiesCron] Pack ${summary.packIndex}/9 done: ${summary.citiesProcessed} cities, ` +
              `hourly=${summary.hourlyCached ?? 0}/${summary.citiesProcessed}, ` +
              `${summary.stationsFetched} stations fetched, ${summary.subrequestsUsed} subrequests, ` +
              `sampled=${JSON.stringify(summary.perCitySampled)}`
          );
        })
        .catch((err) => {
          console.error(`[HotCitiesCron] Pack ${hotPackIndex} failed:`, err);
        });
      ctx.waitUntil(task);
      return;
    }

    console.log(`[Cron] Off-window minute (${scheduledDate.toISOString()}); skipped.`);
  },
};
