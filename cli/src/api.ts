// Thin client for the Postflare REST API (`Authorization: Bearer pf_...`).

import { ApiError } from "./errors.js";
import { VERSION } from "./version.js";

export type FetchLike = (input: string, init?: RequestInit & { duplex?: "half" }) => Promise<Response>;

export interface RequestOptions {
  /** JSON body. */
  body?: unknown;
  /** Raw body (uploads); `headers` should then carry content-type / content-length. */
  raw?: RequestInit["body"] | ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | null | undefined>;
}

/** 429 handling: how often to retry and how to wait (injectable in tests). */
export interface RetryOptions {
  /** Retries after a 429 (default 4; env POSTFLARE_MAX_RETRIES, 0 = off). */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each wait (default: a note on stderr). */
  onRetry?: (waitMs: number, attempt: number, max: number) => void;
}

/** Wait when a 429 has no usable Retry-After: Postflare's edge limit counts requests per 10 s window. */
const DEFAULT_RETRY_AFTER_MS = 10_000;
const MAX_RETRY_AFTER_MS = 120_000;

/** Retry-After (seconds or an HTTP date) → ms, or null when missing / unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const s = header.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : Math.max(t - now, 0);
}

export class Api {
  private readonly retry: Required<RetryOptions>;

  constructor(
    readonly baseUrl: string,
    private readonly key: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init as RequestInit),
    retry: RetryOptions = {},
  ) {
    const envMax = Number(process.env.POSTFLARE_MAX_RETRIES);
    this.retry = {
      maxRetries: retry.maxRetries ?? (process.env.POSTFLARE_MAX_RETRIES !== undefined && Number.isFinite(envMax) ? Math.max(0, envMax) : 4),
      sleep: retry.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      onRetry:
        retry.onRetry ??
        ((ms, attempt, max) => process.stderr.write(`postflare: rate limited (HTTP 429), retrying in ${Math.ceil(ms / 1000)}s (${attempt}/${max})\n`)),
    };
  }

  url(path: string, query?: RequestOptions["query"]): string {
    const u = new URL(`${this.baseUrl}/api${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    return u.toString();
  }

  async request<T = any>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.key}`,
      accept: "application/json",
      "user-agent": `postflare-cli/${VERSION}`,
      ...(opts.headers ?? {}),
    };
    let body: any = opts.raw;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const stream = typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
    let res: Response;
    // A 429 (edge rate limit, or the server's own) is refused before anything happens, so any request can be sent
    // again: wait for Retry-After (plus jitter so parallel loops do not retry in lockstep). Streams cannot be replayed.
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.fetchImpl(this.url(path, opts.query), { method, headers, body, ...(stream ? { duplex: "half" as const } : {}) });
      } catch (err) {
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        throw new ApiError(`Cannot reach ${this.baseUrl}: ${cause?.code ?? cause?.message ?? (err as Error).message}`, 0);
      }
      if (res.status !== 429 || stream || attempt >= this.retry.maxRetries) break;
      const wait = Math.min(retryAfterMs(res.headers.get("retry-after")) ?? DEFAULT_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS) + Math.floor(Math.random() * 2000);
      await res.body?.cancel().catch(() => {});
      this.retry.onRetry(wait, attempt + 1, this.retry.maxRetries);
      await this.retry.sleep(wait);
    }
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      let message: string = data?.error ?? (text && !text.trimStart().startsWith("<") ? text.slice(0, 300) : `HTTP ${res.status} ${res.statusText}`);
      if (res.status === 401) message += " (check your API key: postflare login)";
      if (res.status === 429)
        message = `Rate limited (HTTP 429) after ${this.retry.maxRetries} retries. Slow down, or read many posts at once: postflare analytics top --json`;
      // Hosted instances: the workspace's plan does not allow it (limit reached, no API access, or no active plan).
      if (res.status === 402 && data?.code === "plan_limit" && typeof data.upgradeUrl === "string") message += ` Manage the plan: ${data.upgradeUrl}`;
      throw new ApiError(message, res.status, data);
    }
    if (data === null && text) throw new ApiError(`Unexpected response from ${this.baseUrl} (not JSON). Is the URL right?`, res.status);
    return data as T;
  }

  get<T = any>(path: string, query?: RequestOptions["query"]) {
    return this.request<T>("GET", path, { query });
  }
  post<T = any>(path: string, body?: unknown) {
    return this.request<T>("POST", path, { body: body ?? {} });
  }
  patch<T = any>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, { body });
  }
  delete<T = any>(path: string) {
    return this.request<T>("DELETE", path);
  }
}
