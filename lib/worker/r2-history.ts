import type { Env, WorkerExecutionContext } from './types';
import { getEdgeDefaultCache, jsonResponse, withEdgeCache } from './http';

/**
 * 历史空气质量归档专线（Cloudflare R2 + Edge Cache 1 小时）。
 * 严格隔离 HEAD 与 GET，防止冷缓存 HEAD 请求把 0 字节响应写入 GET Edge Cache。
 */
export async function handleR2HistoryRoute(
  request: Request,
  url: URL,
  env: Env,
  ctx?: WorkerExecutionContext
): Promise<Response | null> {
  if (!env.HISTORY_R2 || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return null;
  }

  let r2Key: string | null = null;
  if (url.pathname === '/data/history_summary.json') {
    r2Key = 'history_summary.json';
  } else {
    const histMatch = url.pathname.match(/^\/data\/history\/([a-zA-Z0-9_\-]+)\.json$/);
    if (histMatch) {
      r2Key = `history/${histMatch[1]}.json`;
    }
  }

  if (!r2Key) return null;

  const targetKey = r2Key;
  const cacheUrl = `${url.origin}${url.pathname}`;

  if (request.method === 'HEAD') {
    const edgeCache = getEdgeDefaultCache();
    if (edgeCache) {
      const cached = await edgeCache.match(new Request(cacheUrl, { method: 'GET' }));
      if (cached) {
        return new Response(null, { status: cached.status, headers: cached.headers });
      }
    }
    try {
      let httpEtag: string | undefined;
      if (typeof env.HISTORY_R2.head === 'function') {
        const meta = await env.HISTORY_R2.head(targetKey);
        if (!meta) {
          return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
        }
        httpEtag = meta.httpEtag;
      } else {
        const obj = await env.HISTORY_R2.get(targetKey);
        if (!obj || obj.body === null) {
          return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
        }
        httpEtag = obj.httpEtag;
        if (obj.body && typeof (obj.body as ReadableStream).cancel === 'function') {
          await (obj.body as ReadableStream).cancel().catch(() => {});
        }
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400',
        'X-History-Source': 'cloudflare-r2',
      };
      if (httpEtag) headers.ETag = httpEtag;
      return new Response(null, { status: 200, headers });
    } catch (err: any) {
      return jsonResponse(
        { error: err?.message || 'R2 head failed' },
        502,
        { 'Cache-Control': 'no-store' }
      );
    }
  }

  const r2Res = await withEdgeCache(cacheUrl, ctx, async () => {
    try {
      const obj = await env.HISTORY_R2!.get(targetKey);
      if (!obj || obj.body === null) {
        return {
          cacheable: false,
          response: new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } }),
        };
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400',
        'X-History-Source': 'cloudflare-r2',
      };
      if (obj.httpEtag) {
        headers.ETag = obj.httpEtag;
      }
      return {
        cacheable: true,
        response: new Response(obj.body as BodyInit, {
          status: 200,
          headers,
        }),
      };
    } catch (err: any) {
      return {
        cacheable: false,
        response: jsonResponse(
          { error: err?.message || 'R2 read failed' },
          502,
          { 'Cache-Control': 'no-store' }
        ),
      };
    }
  });

  return r2Res.status !== 404 ? r2Res : null;
}
