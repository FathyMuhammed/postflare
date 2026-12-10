// CLI ↔ server compatibility. The server reports its REST API contract version at GET /api/version (`apiVersion`,
// bumped on breaking API changes only). Servers older than the endpoint answer 404: they are treated as API 1.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Api } from "./api.js";
import type { VersionDTO } from "./types.js";

/** Oldest server API version this CLI works with. */
export const MIN_API_VERSION = 1;
/** Newest server API version this CLI knows. */
export const MAX_API_VERSION = 1;

const cache = new Map<string, Promise<VersionDTO | null>>();
const warned = new Set<string>();
const fromDisk = new Set<string>();

/** How long a server version read from GET /api/version is reused across CLI runs (`cachePath`). */
export const VERSION_CACHE_TTL_MS = 24 * 3600_000;

type DiskCache = Record<string, { at: number; version: VersionDTO }>;

function readDisk(path: string): DiskCache {
  try {
    const d = JSON.parse(readFileSync(path, "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

function writeDisk(path: string, baseUrl: string, version: VersionDTO) {
  try {
    const d = readDisk(path);
    d[baseUrl] = { at: Date.now(), version };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    /* the cache is best effort */
  }
}

/**
 * The server's version (once per process and server), or null when it is unknown (old server, network error...).
 * With `cachePath`, a version fetched in the last 24 h is reused, so loops of CLI commands do not double their
 * requests (each request counts against the instance's per-IP rate limit).
 */
export function serverVersion(api: Api, cachePath?: string, opts: { fresh?: boolean } = {}): Promise<VersionDTO | null> {
  let p = cache.get(api.baseUrl);
  // `fresh` (postflare version): ignore a version that came from the disk cache.
  if (p && opts.fresh && fromDisk.has(api.baseUrl)) p = undefined;
  if (!p) {
    fromDisk.delete(api.baseUrl);
    const hit = cachePath && !opts.fresh ? readDisk(cachePath)[api.baseUrl] : undefined;
    if (hit && typeof hit.version?.apiVersion === "number" && Date.now() - hit.at < VERSION_CACHE_TTL_MS) {
      p = Promise.resolve(hit.version);
      fromDisk.add(api.baseUrl);
    } else
      p = api.get<VersionDTO>("/version").then(
        (v) => {
          if (!v || typeof v.apiVersion !== "number") return null;
          if (cachePath) writeDisk(cachePath, api.baseUrl, v);
          return v;
        },
        () => null,
      );
    cache.set(api.baseUrl, p);
  }
  return p;
}

/** The warning to print for this server, or null when the CLI and the server are compatible (or it is unknown). */
export function compatWarning(server: VersionDTO | null, cliVersion: string): string | null {
  if (!server) return null;
  if (server.apiVersion < MIN_API_VERSION) {
    return (
      `this Postflare server (v${server.version}, API ${server.apiVersion}) is older than postflare CLI ${cliVersion} supports ` +
      `(API ${MIN_API_VERSION}+). Update the server, or install an older CLI.`
    );
  }
  if (server.apiVersion > MAX_API_VERSION) {
    return (
      `this Postflare server (v${server.version}, API ${server.apiVersion}) is newer than postflare CLI ${cliVersion} knows ` +
      `(API ${MAX_API_VERSION}). Update the CLI: npm i -g postflare@latest`
    );
  }
  return null;
}

/** Waits (at most `timeoutMs`) for the version check and returns its warning, once per server and process. */
export async function pendingWarning(api: Api, cliVersion: string, timeoutMs = 2000): Promise<string | null> {
  if (warned.has(api.baseUrl)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  const server = await Promise.race([serverVersion(api), timeout]);
  clearTimeout(timer);
  const warning = compatWarning(server, cliVersion);
  if (warning) warned.add(api.baseUrl);
  return warning;
}

/** Tests: forget cached versions and warnings. */
export function resetCompatCache() {
  cache.clear();
  warned.clear();
  fromDisk.clear();
}
