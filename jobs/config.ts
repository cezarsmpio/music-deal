export const QUEUE_BACKOFF_SCHEDULE = [1_000, 5_000] as const;
export const MAX_JOB_ATTEMPTS = QUEUE_BACKOFF_SCHEDULE.length + 1;
export const KV_PATH = Deno.env.get("KV_PATH") ?? "music-deal.sqlite3";
