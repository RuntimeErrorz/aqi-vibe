import { iso1A2Code } from '@rapideditor/country-coder';
import { parseWaqiTokens, encodeWaqiTarget } from '../utils/common';
import { createTimeoutSignal } from '../datasources/units';
import { extractWaqiObsFromJson, fetchWaqiHourlyRawText } from '../services/waqi-decoder';
import type { Env, WorkerExecutionContext } from './types';
import {
  isValidTileCoords,
  isWaqiOkPayload,
  jsonResponse,
  normalizeOutwardBounds,
  pickRandomToken,
  withEdgeCache,
} from './http';

function formatUpstreamWaqiResponse(
  upstreamStatus: number,
  upstreamOk: boolean,
  body: string,
  sMaxAgeSec: number
): { cacheable: boolean; response: Response } {
  const okToCache = upstreamOk && isWaqiOkPayload(body);
  if (upstreamStatus === 204 || upstreamStatus === 304) {
    return {
      cacheable: false,
      response: jsonResponse(
        { status: 'error', data: `Unexpected upstream status ${upstreamStatus}` },
        502,
        { 'Cache-Control': 'no-store' }
      ),
    };
  }
  let isJsonBody = okToCache;
  if (!isJsonBody) {
    try {
      JSON.parse(body);
      isJsonBody = true;
    } catch {
      isJsonBody = false;
    }
  }
  return {
    cacheable: okToCache,
    response: jsonResponse(
      isJsonBody ? body : { status: 'error', data: `Upstream HTTP ${upstreamStatus}` },
      isJsonBody ? upstreamStatus : 502,
      {
        'Cache-Control': okToCache ? `public, max-age=0, s-maxage=${sMaxAgeSec}` : 'no-store',
      }
    ),
  };
}

/**
 * 处理 WAQI 零前端 Token 边缘代理（bounds / feed / tile / waqi-hourly）与 CartoDB 底图代理。
 * 未命中路由返回 null 交由后续路由处理。
 */
export async function handleEdgeProxyRoute(
  url: URL,
  env: Env,
  ctx?: WorkerExecutionContext
): Promise<Response | null> {
  // 1. /api/waqi/bounds
  if (url.pathname === '/api/waqi/bounds') {
    const latlng = url.searchParams.get('latlng')?.trim() || '';
    if (!/^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(latlng)) {
      return jsonResponse({ status: 'error', data: 'Invalid latlng' }, 400);
    }
    const normalizedBounds = normalizeOutwardBounds(latlng);
    if (!normalizedBounds) {
      return jsonResponse({ status: 'error', data: 'Invalid latlng' }, 400);
    }
    const tokens = parseWaqiTokens(env.WAQI_TOKENS);
    if (tokens.length === 0) {
      return jsonResponse({ status: 'error', data: 'WAQI_TOKENS not configured' }, 503);
    }

    const cacheUrl = `${url.origin}/api/waqi/bounds?latlng=${encodeURIComponent(normalizedBounds)}`;
    return withEdgeCache(cacheUrl, ctx, async () => {
      try {
        const token = pickRandomToken(tokens);
        const upstream = await fetch(
          `https://api.waqi.info/v2/map/bounds?latlng=${normalizedBounds}&token=${encodeURIComponent(token)}`,
          { signal: createTimeoutSignal(8000) }
        );
        const rawBody = await upstream.text();
        let body = rawBody;
        if (upstream.ok && isWaqiOkPayload(rawBody)) {
          try {
            const parsed = JSON.parse(rawBody) as { status?: string; data?: unknown };
            if (parsed?.status === 'ok' && Array.isArray(parsed.data)) {
              for (const item of parsed.data) {
                if (
                  item &&
                  typeof item === 'object' &&
                  Number.isFinite((item as { lat?: number }).lat) &&
                  Number.isFinite((item as { lon?: number }).lon)
                ) {
                  const st = item as { lat: number; lon: number; cc?: string | null };
                  st.cc = iso1A2Code([st.lon, st.lat]) || null;
                }
              }
              body = JSON.stringify(parsed);
            }
          } catch {
            // Preserve original body if JSON annotation fails
          }
        }
        return formatUpstreamWaqiResponse(upstream.status, upstream.ok, body, 60);
      } catch (err: any) {
        return {
          cacheable: false,
          response: jsonResponse(
            { status: 'error', data: err?.message || 'Upstream bounds fetch failed' },
            502,
            { 'Cache-Control': 'no-store' }
          ),
        };
      }
    });
  }

  // 2. /api/waqi/feed
  if (url.pathname === '/api/waqi/feed') {
    const target = url.searchParams.get('target')?.trim() || '';
    if (
      target.length === 0 ||
      target.length > 80 ||
      !/^(@-?\d{1,12}|[a-zA-Z0-9._\-\u4e00-\u9fa5% ]+)$/.test(target) ||
      target.includes('..') ||
      target.includes('/')
    ) {
      return jsonResponse({ status: 'error', data: 'Invalid target' }, 400);
    }
    const tokens = parseWaqiTokens(env.WAQI_TOKENS);
    if (tokens.length === 0) {
      return jsonResponse({ status: 'error', data: 'WAQI_TOKENS not configured' }, 503);
    }

    const cacheUrl = `${url.origin}/api/waqi/feed?target=${encodeURIComponent(target)}`;
    return withEdgeCache(cacheUrl, ctx, async () => {
      try {
        const token = pickRandomToken(tokens);
        const upstream = await fetch(
          `https://api.waqi.info/feed/${encodeWaqiTarget(target)}/?token=${encodeURIComponent(token)}`,
          { signal: createTimeoutSignal(8000) }
        );
        const body = await upstream.text();
        return formatUpstreamWaqiResponse(upstream.status, upstream.ok, body, 120);
      } catch (err: any) {
        return {
          cacheable: false,
          response: jsonResponse(
            { status: 'error', data: err?.message || 'Upstream feed fetch failed' },
            502,
            { 'Cache-Control': 'no-store' }
          ),
        };
      }
    });
  }

  // 3. /api/waqi/tile/:z/:x/:y.png
  const tileMatch = url.pathname.match(/^\/api\/waqi\/tile\/(\d{1,2})\/(\d+)\/(\d+)\.png$/);
  if (tileMatch) {
    const [, z, x, y] = tileMatch;
    if (!isValidTileCoords(z, x, y)) {
      return new Response('Invalid tile coordinates', {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const tokens = parseWaqiTokens(env.WAQI_TOKENS);
    if (tokens.length === 0) {
      return new Response('WAQI_TOKENS not configured', {
        status: 503,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    const cacheUrl = `${url.origin}/api/waqi/tile/${z}/${x}/${y}.png`;
    return withEdgeCache(cacheUrl, ctx, async () => {
      try {
        const token = pickRandomToken(tokens);
        const upstream = await fetch(
          `https://tiles.aqicn.org/tiles/usepa-aqi/${z}/${x}/${y}.png?token=${encodeURIComponent(token)}`,
          { signal: createTimeoutSignal(8000) }
        );
        return {
          cacheable: upstream.ok,
          response: new Response(upstream.body, {
            status: upstream.status,
            headers: {
              'Content-Type': upstream.headers.get('Content-Type') || 'image/png',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': upstream.ok
                ? 'public, max-age=600, stale-while-revalidate=600'
                : 'no-store',
            },
          }),
        };
      } catch {
        return {
          cacheable: false,
          response: new Response('Tile upstream unavailable', {
            status: 502,
            headers: { 'Cache-Control': 'no-store' },
          }),
        };
      }
    });
  }

  // 4. /api/carto/:style/:z/:x/:y.png
  const cartoMatch = url.pathname.match(
    /^\/api\/carto\/(voyager|dark_all)\/(\d{1,2})\/(\d+)\/(\d+)\.png$/
  );
  if (cartoMatch) {
    const [, style, z, x, y] = cartoMatch;
    if (!isValidTileCoords(z, x, y)) {
      return new Response('Invalid tile coordinates', {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const cacheUrl = `${url.origin}/api/carto/${style}/${z}/${x}/${y}.png`;
    return withEdgeCache(cacheUrl, ctx, async () => {
      try {
        const pathPrefix = style === 'dark_all' ? 'dark_all' : 'rastertiles/voyager';
        const keyQuery = env.CARTO_API_KEY
          ? `?key=${encodeURIComponent(env.CARTO_API_KEY)}`
          : '';
        const upstream = await fetch(
          `https://basemaps.cartocdn.com/${pathPrefix}/${z}/${x}/${y}@2x.png${keyQuery}`,
          { signal: createTimeoutSignal(8000) }
        );
        return {
          cacheable: upstream.ok,
          response: new Response(upstream.body, {
            status: upstream.status,
            headers: {
              'Content-Type': upstream.headers.get('Content-Type') || 'image/png',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': upstream.ok ? 'public, max-age=2592000, immutable' : 'no-store',
            },
          }),
        };
      } catch {
        return {
          cacheable: false,
          response: new Response('Basemap tile upstream unavailable', {
            status: 502,
            headers: { 'Cache-Control': 'no-store' },
          }),
        };
      }
    });
  }

  // 5. /api/waqi-hourly
  if (url.pathname === '/api/waqi-hourly') {
    const idx = url.searchParams.get('idx')?.trim() || '';
    if (!/^-?\d{1,12}$/.test(idx) || idx === '0') {
      return jsonResponse({ error: 'Invalid or missing numeric idx' }, 400);
    }

    const cacheUrl = `${url.origin}/api/waqi-hourly?idx=${encodeURIComponent(idx)}`;
    return withEdgeCache(cacheUrl, ctx, async () => {
      try {
        const raw = await fetchWaqiHourlyRawText(idx, {
          fetchImpl: fetch,
          tokenTimeoutMs: 4000,
          feedTimeoutMs: 5000,
        });
        if (!raw.ok) {
          return {
            cacheable: false,
            response: jsonResponse({ error: raw.error }, raw.status, {
              'Cache-Control': 'no-store',
            }),
          };
        }
        let hasValidObs = false;
        try {
          hasValidObs = Boolean(extractWaqiObsFromJson(JSON.parse(raw.text)));
        } catch {
          hasValidObs = false;
        }
        if (!hasValidObs) {
          return {
            cacheable: false,
            response: jsonResponse({ error: 'WAQI hourly obs empty or rate-limited' }, 502, {
              'Cache-Control': 'no-store',
            }),
          };
        }
        return {
          cacheable: true,
          response: jsonResponse(raw.text, 200, {
            'Cache-Control': 'public, max-age=0, s-maxage=600',
          }),
        };
      } catch (err: any) {
        return {
          cacheable: false,
          response: jsonResponse(
            { error: err?.message || 'Fetch failed' },
            500,
            { 'Cache-Control': 'no-store' }
          ),
        };
      }
    });
  }

  return null;
}
