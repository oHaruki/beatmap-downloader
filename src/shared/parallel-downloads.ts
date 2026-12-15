// How many maps download at the same time. Shared so the settings window offers
// exactly what the main process accepts.

export const MAX_PARALLEL_DOWNLOADS = 10;
export const DEFAULT_PARALLEL_DOWNLOADS = 3;

export function isParallelDownloads(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= MAX_PARALLEL_DOWNLOADS;
}
