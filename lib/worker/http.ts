import {
  KVNamespaceLike,
  RANKING_DRAFT_KEY,
  RankingDraftState,
  extractBestWaqiStationIdxFromDraft,
} from '../services/cf-ranking-engine';
import type { ProviderId } from '../types';
import type { WorkerExecutionContext } from './types';

export const CORS_BASE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
} as const;

export const ALLOWED_PROVIDERS = new Set<ProviderId>([
  'waqi',
  'openaq',
  'qweather',
  'open-meteo',
]);

// 按 KVNamespace 实例隔离的 5 分钟 Isolate 内存索引（ranking:draft 城市站桶 + 最近活跃 WAQI 官方站 UID），
// 0 外网请求为和风/OpenAQ 城市补齐本地国控站下拉列表与 0 跳小时流寻站，WeakMap 避免测试间串扰。
const draftCacheByKv = new WeakMap<
  KVNamespaceLike,
  {
    draftCities: RankingDraftState['cities'];
    idxMap: Map<string, number>;
    expiresAtMs: number;
  }
>();

export async function loadRankingDraftCached(
  kv: KVNamespaceLike | undefined,
  nowMs = Date.now()
): Promise<{ draftCities: RankingDraftState['cities']; idxMap: Map<string, number> } | null> {
  if (!kv) return null;
  const cached = draftCacheByKv.get(kv);
  if (cached && cached.expiresAtMs > nowMs) {
    return { draftCities: cached.draftCities, idxMap: cached.idxMap };
  }
  try {
    const raw = await kv.get(RANKING_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RankingDraftState;
    if (!parsed?.cities) return null;
    const idxMap = new Map<string, number>();
    for (const cid of Object.keys(parsed.cities)) {
      const idx = extractBestWaqiStationIdxFromDraft(parsed.cities, cid, nowMs);
      if (idx) idxMap.set(cid, idx);
    }
    draftCacheByKv.set(kv, {
      draftCities: parsed.cities,
      idxMap,
      expiresAtMs: nowMs + 5 * 60 * 1000,
    });
    return { draftCities: parsed.cities, idxMap };
  } catch {
    return null;
  }
}

export async function lookupWaqiIdxFromRankingDraft(
  kv: KVNamespaceLike | undefined,
  cityId: string,
  nowMs = Date.now()
): Promise<number | undefined> {
  const entry = await loadRankingDraftCached(kv, nowMs);
  return entry?.idxMap.get(cityId);
}

export function getEdgeDefaultCache(): Cache | null {
  try {
    const cfCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return cfCaches?.default ?? null;
  } catch {
    return null;
  }
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(payload, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      ...(status >= 400 ? { 'Cache-Control': 'no-store' } : {}),
      ...extraHeaders,
    },
  });
}

export async function withEdgeCache(
  cacheUrl: string,
  ctx: WorkerExecutionContext | undefined,
  producer: () => Promise<{ response: Response; cacheable: boolean }>
): Promise<Response> {
  const edgeCache = getEdgeDefaultCache();
  const cacheKey = new Request(cacheUrl, { method: 'GET' });
  if (edgeCache) {
    const cached = await edgeCache.match(cacheKey);
    if (cached) return cached;
  }

  const { response, cacheable } = await producer();
  if (edgeCache && ctx && cacheable) {
    ctx.waitUntil(edgeCache.put(cacheKey, response.clone()));
  }
  return response;
}

export function parseFiniteCoord(
  raw: string | null,
  fallback: number | undefined,
  min: number,
  max: number
): number {
  const trimmed = raw?.trim();
  const val = trimmed && trimmed.length > 0 ? Number(trimmed) : fallback;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    return NaN;
  }
  return val;
}

export function isValidTileCoords(zStr: string, xStr: string, yStr: string): boolean {
  const z = Number(zStr);
  const x = Number(xStr);
  const y = Number(yStr);
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) return false;
  if (z < 0 || z > 20) return false;
  const maxTile = Math.pow(2, z);
  return x >= 0 && x < maxTile && y >= 0 && y < maxTile;
}

export function pickRandomToken(tokens: string[]): string {
  return tokens[Math.floor(Math.random() * tokens.length)];
}

/**
 * WAQI API returns HTTP 200 even on business errors like `{"status":"error","data":"Over quota"}`.
 * Verify the payload actually has `"status":"ok"` before allowing Edge or browser caching.
 */
export function isWaqiOkPayload(rawText: string): boolean {
  try {
    const parsed = JSON.parse(rawText) as { status?: string };
    return parsed?.status === 'ok';
  } catch {
    return false;
  }
}

/**
 * Snap map bounds outward to a 0.05° grid (~5.5km) so tiny Leaflet float deltas share Edge Cache
 * without ever shrinking the requested viewport.
 */
export function normalizeOutwardBounds(latlng: string): string | null {
  const parts = latlng.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  let [minLat, minLon, maxLat, maxLon] = parts;
  if (minLat > maxLat) [minLat, maxLat] = [maxLat, minLat];
  if (minLon > maxLon) [minLon, maxLon] = [maxLon, minLon];
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const step = 20; // 0.05° resolution
  const sMinLat = clamp(Math.floor(minLat * step) / step, -90, 90);
  const sMinLon = clamp(Math.floor(minLon * step) / step, -180, 180);
  const sMaxLat = clamp(Math.ceil(maxLat * step) / step, -90, 90);
  const sMaxLon = clamp(Math.ceil(maxLon * step) / step, -180, 180);
  return `${sMinLat.toFixed(2)},${sMinLon.toFixed(2)},${sMaxLat.toFixed(2)},${sMaxLon.toFixed(2)}`;
}
