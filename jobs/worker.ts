import { getDownloaderForUrl } from "../downloaders/registry.ts";
import { createDownloadContext } from "../downloaders/shared/transfer.ts";
import { MAX_JOB_ATTEMPTS, QUEUE_BACKOFF_SCHEDULE } from "./config.ts";
import { logOperation } from "./operations.ts";
import type { Job, JobStatus } from "./types.ts";

export async function processJob(job: Job, kv: Deno.Kv): Promise<void> {
  const statusEntry = await kv.get<JobStatus>(["jobs", job.id]);
  if (
    !statusEntry.value ||
    statusEntry.value.status === "completed" ||
    statusEntry.value.status === "failed" ||
    statusEntry.value.status === "cancelled" ||
    statusEntry.value.status === "processing"
  ) {
    return;
  }

  const status: JobStatus = {
    ...statusEntry.value,
    status: "processing",
    attempts: statusEntry.value.attempts + 1,
  };
  const processing = await kv
    .atomic()
    .check(statusEntry)
    .set(["jobs", job.id], status)
    .commit();
  if (!processing.ok) return;

  await logOperation(kv, job, "processing", status.attempts);
  const downloader = getDownloaderForUrl(job.url);
  if (!downloader) throw new Error(`No downloader supports ${job.url}`);
  console.log(`[${job.id}] Starting ${downloader.id} downloader...`);
  await downloader.download(job.url, createDownloadContext());

  await kv
    .atomic()
    .set(["jobs", job.id], { ...status, status: "completed" })
    .delete(["job-urls", job.urlHash])
    .commit();
  await logOperation(kv, job, "completed");
}

export async function retryJob(
  job: Job,
  kv: Deno.Kv,
  error: unknown,
): Promise<void> {
  const statusEntry = await kv.get<JobStatus>(["jobs", job.id]);
  const attempts = statusEntry.value?.attempts;
  if (!statusEntry.value || !attempts) return;

  if (attempts >= MAX_JOB_ATTEMPTS) {
    await kv.set(["jobs", job.id], { ...statusEntry.value, status: "failed" });
    await logOperation(kv, job, "failed", attempts, error);
    return;
  }

  const delay = QUEUE_BACKOFF_SCHEDULE[attempts - 1];
  await kv
    .atomic()
    .check(statusEntry)
    .set(["jobs", job.id], { ...statusEntry.value, status: "queued" })
    .enqueue(job, {
      delay,
      keysIfUndelivered: [["jobs", job.id, "undelivered"]],
    })
    .commit();
  await logOperation(kv, job, "retrying", attempts, error);
}

export function createJobWorker(kv: Deno.Kv): (job: Job) => Promise<void> {
  return async (job) => {
    try {
      await processJob(job, kv);
    } catch (error) {
      await retryJob(job, kv, error);
    }
  };
}
