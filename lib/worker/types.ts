import type { KVNamespaceLike } from '../services/cf-ranking-engine';

export interface R2ObjectBodyLike {
  body: ReadableStream | string | ArrayBuffer | null;
  httpEtag?: string;
}

export interface R2BucketLike {
  get: (key: string) => Promise<R2ObjectBodyLike | null>;
  head?: (key: string) => Promise<{ httpEtag?: string } | null>;
}

export interface Env {
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
  RANKING_KV?: KVNamespaceLike;
  HISTORY_R2?: R2BucketLike;
  WAQI_TOKENS?: string;
  CARTO_API_KEY?: string;
  // 多数据源密钥（和风天气 + OpenAQ）
  QWEATHER_API_HOST?: string;
  QWEATHER_API_KEY?: string;
  QWEATHER_JWT?: string;
  QWEATHER_DEVELOPER_ID?: string;
  QWEATHER_PROJECT_ID?: string;
  QWEATHER_CREDENTIAL_ID?: string;
  QWEATHER_PRIVATE_KEY?: string;
  OPENAQ_API_KEY?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerScheduledController {
  scheduledTime: number;
  cron: string;
}
