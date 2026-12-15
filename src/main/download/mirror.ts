import { promises as fs } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { enabledMirrorTemplates } from "../../shared/mirrors";
import { validateArchive } from "./validate-archive";

const DEFAULT_MIRRORS = enabledMirrorTemplates([]);

// Bump alongside package.json on every release.
const USER_AGENT = "beatmap-downloader/0.5.1 (+https://github.com/oHaruki/beatmap-downloader)";
// A mirror that sends nothing for this long is treated as stuck. The overall
// limit is generous because parallel downloads share the connection.
const IDLE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEMOTION_MS = 5 * 60_000;
const BLOCKED_MS = 10 * 60_000;
const MAX_RATE_LIMIT_MS = 60 * 60_000;
// Waiting holds up a download slot, so longer rate limits fail the map instead
// and leave it for a retry.
const MAX_WAIT_MS = 60_000;
const MISSES_BEFORE_DEMOTION = 5;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export interface MirrorDownloadResult {
  bytesDownloaded: number;
  mirror: string;
}

export type ProgressCallback = (bytesDownloaded: number, totalBytes: number | null) => void;

export interface MirrorDownloadOptions {
  signal?: AbortSignal;
  onProgress?: ProgressCallback;
  /** Called while every mirror is cooling down, so a stalled batch looks busy
   *  rather than frozen. */
  onWaiting?: (seconds: number) => void;
}

export interface MirrorDownloadDeps {
  fetch?: typeof fetch;
  mirrors?: readonly string[];
  now?: () => number;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  idleTimeoutMs?: number;
}

/** What earlier maps taught us about a mirror, shared by the whole batch. */
interface MirrorHealth {
  /** Rate limited: not asked before this time, but worth a short wait. */
  limitedUntil: number;
  /** Refusing us (401/403): not asked before this time, and not waited for. */
  blockedUntil: number;
  /** Down, stuck or missing everything: only asked after the other mirrors. */
  demotedUntil: number;
  /** Maps in a row this mirror answered without a file. */
  misses: number;
}

const mirrorHealth = new Map<string, MirrorHealth>();

function healthOf(template: string): MirrorHealth {
  let health = mirrorHealth.get(template);
  if (!health) {
    health = { limitedUntil: 0, blockedUntil: 0, demotedUntil: 0, misses: 0 };
    mirrorHealth.set(template, health);
  }
  return health;
}

/** Cascade order, with the mirrors that are currently struggling moved to the end. */
function byHealth(mirrors: readonly string[], now: number): string[] {
  const demoted = (template: string): boolean => now < healthOf(template).demotedUntil;
  return [...mirrors.filter((m) => !demoted(m)), ...mirrors.filter(demoted)];
}

function abortError(): Error {
  const error = new Error("Download cancelled");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

interface RequestGuard {
  signal: AbortSignal;
  /** Restarts the idle timer; called whenever the mirror sends something. */
  touch: () => void;
  stop: () => void;
}

function guardRequest(signal: AbortSignal | undefined, idleTimeoutMs: number): RequestGuard {
  const controller = new AbortController();
  const giveUp = (): void => controller.abort(new Error("mirror stopped responding"));
  const overall = setTimeout(giveUp, REQUEST_TIMEOUT_MS);
  let idle = setTimeout(giveUp, idleTimeoutMs);
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    touch() {
      clearTimeout(idle);
      idle = setTimeout(giveUp, idleTimeoutMs);
    },
    stop() {
      clearTimeout(overall);
      clearTimeout(idle);
    },
  };
}

function responseLength(response: Response): number | null {
  // Fetch decodes HTTP compression; its wire length is not the decoded size.
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding !== "identity") return null;
  const header = response.headers.get("content-length");
  if (!header) return null;
  const value = Number(header);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function retryAfterMs(response: Response, now: number): number {
  const header = response.headers.get("retry-after");
  if (!header) return 5_000;

  const seconds = Number(header);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(delay) ? Math.max(1_000, Math.min(delay, MAX_RATE_LIMIT_MS)) : 5_000;
}

function describeNonZip(data: Uint8Array): string {
  const text = Buffer.from(data.subarray(0, 200)).toString("utf8").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 120) : `${data.length} bytes of unknown data`;
}

async function writeResponseToFile(
  response: Response,
  destination: string,
  options: MirrorDownloadOptions,
  onData: () => void,
): Promise<number> {
  const total = responseLength(response);
  if (total !== null && total > MAX_DOWNLOAD_BYTES) {
    throw new Error(`download is larger than the ${MAX_DOWNLOAD_BYTES / 1024 / 1024 / 1024} GB safety limit`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("mirror response did not contain a file body");

  const handle = await fs.open(destination, "w");
  let received = 0;
  let header = Buffer.alloc(0);
  let headerValidated = false;
  let completed = false;
  try {
    for (;;) {
      throwIfAborted(options.signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      onData();

      received += value.byteLength;
      if (received > MAX_DOWNLOAD_BYTES) {
        throw new Error(`download exceeded the ${MAX_DOWNLOAD_BYTES / 1024 / 1024 / 1024} GB safety limit`);
      }

      if (!headerValidated) {
        header = Buffer.concat([header, value]);
        if (header.length < 4) continue;
        if (header.readUInt32LE(0) !== 0x04034b50) {
          throw new Error(`not a zip (${describeNonZip(header)})`);
        }
        headerValidated = true;
        await handle.write(header);
        header = Buffer.alloc(0);
      } else {
        await handle.write(value);
      }
      options.onProgress?.(received, total);
    }

    if (!headerValidated) throw new Error("not a zip (empty response)");
    if (total !== null && received !== total) throw new Error("download length does not match Content-Length");
    await handle.sync();
    completed = true;
    return received;
  } finally {
    await handle.close();
    if (!completed) await reader.cancel().catch(() => undefined);
  }
}

export async function downloadFromMirrorToFile(
  beatmapsetId: number,
  destination: string,
  options: MirrorDownloadOptions = {},
  deps: MirrorDownloadDeps = {},
): Promise<MirrorDownloadResult> {
  const fetchRequest = deps.fetch ?? fetch;
  const mirrors = deps.mirrors ?? DEFAULT_MIRRORS;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const idleTimeoutMs = deps.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  // Mirrors that already failed for this map; only rate limits are worth a retry.
  const failed = new Set<string>();
  let lastError: Error | null = null;

  // Retry temporary rate limits at most three times per file.
  for (let attempt = 0; attempt <= 3; attempt++) {
    let soonestRetry: number | null = null;
    let soonestHost = "";

    for (const template of byHealth(mirrors, now())) {
      throwIfAborted(options.signal);
      if (failed.has(template)) continue;
      const health = healthOf(template);
      const url = template.replace("{id}", String(beatmapsetId));
      const { hostname } = new URL(url);
      if (now() < health.blockedUntil) {
        lastError ??= new Error(`${hostname} is refusing downloads right now`);
        continue;
      }
      if (now() < health.limitedUntil) {
        if (soonestRetry === null || health.limitedUntil < soonestRetry) {
          soonestRetry = health.limitedUntil;
          soonestHost = hostname;
        }
        lastError ??= new Error(`${hostname} is rate limiting downloads`);
        continue;
      }

      const guard = guardRequest(options.signal, idleTimeoutMs);
      try {
        const response = await fetchRequest(url, {
          headers: { "User-Agent": USER_AGENT },
          signal: guard.signal,
        });
        guard.touch();
        if (!response.ok) {
          await response.body?.cancel();
          lastError = new Error(`${hostname} returned HTTP ${response.status}`);
          if (response.status === 429) {
            health.limitedUntil = now() + retryAfterMs(response, now());
            if (soonestRetry === null || health.limitedUntil < soonestRetry) {
              soonestRetry = health.limitedUntil;
              soonestHost = hostname;
            }
            continue;
          }
          failed.add(template);
          if (response.status === 401 || response.status === 403) {
            health.blockedUntil = now() + BLOCKED_MS;
          } else if (++health.misses >= MISSES_BEFORE_DEMOTION) {
            // One missing map is normal. Several in a row means the mirror is
            // broken, and asking it first only slows every map down.
            health.demotedUntil = now() + DEMOTION_MS;
          }
          continue;
        }

        await fs.rm(destination, { force: true });
        const bytesDownloaded = await writeResponseToFile(response, destination, options, guard.touch);
        guard.stop();
        try { await validateArchive(destination, options.signal); }
        catch (error) { throw new Error(`not a zip (${error instanceof Error ? error.message : error})`); }
        throwIfAborted(options.signal);
        health.misses = 0;
        health.demotedUntil = 0;
        return { bytesDownloaded, mirror: hostname };
      } catch (error) {
        await fs.rm(destination, { force: true }).catch(() => undefined);
        if (options.signal?.aborted) throw abortError();
        lastError = error instanceof Error ? error : new Error(String(error));
        failed.add(template);
        // A bad archive may just be this map; an unreachable or stuck mirror
        // would cost every following map the same timeout.
        health.demotedUntil = now() + (lastError.message.startsWith("not a zip") ? 30_000 : DEMOTION_MS);
      } finally {
        guard.stop();
      }
    }

    if (soonestRetry === null || attempt === 3) break;
    const remaining = Math.max(1, soonestRetry - now());
    if (remaining > MAX_WAIT_MS) {
      const minutes = Math.ceil(remaining / 60_000);
      throw new Error(`not available elsewhere right now and ${soonestHost} is rate limited, retry in ${minutes} min`);
    }
    options.onWaiting?.(Math.ceil(remaining / 1000));
    await wait(remaining, options.signal);
  }
  throw lastError ?? new Error("no download mirrors are available");
}
