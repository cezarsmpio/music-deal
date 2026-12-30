import { QUEUE_BACKOFF_SCHEDULE } from "../jobs/config.ts";
import type { Job, JobStatus } from "../jobs/types.ts";
import { hashUrl, parseMusicUrl } from "../jobs/validation.ts";

export async function handleRequest(
  request: Request,
  kv: Deno.Kv,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method !== "POST" || pathname !== "/jobs") {
    return new Response("Not found", { status: 404 });
  }

  let force = false;
  let url: string;
  try {
    const body = await request.json();
    if (!body || typeof body !== "object") {
      throw new Error("Request body must be an object");
    }
    const { force: requestForce, url: requestUrl } = body;
    if (requestForce !== undefined && typeof requestForce !== "boolean") {
      throw new Error("Force must be a boolean");
    }
    force = requestForce ?? false;
    url = parseMusicUrl(requestUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request";
    return Response.json({ error: message }, { status: 400 });
  }

  const urlHash = await hashUrl(url);
  const urlKey: Deno.KvKey = ["job-urls", urlHash];
  const existing = await kv.get<string>(urlKey);
  if (existing.value && !force) {
    return Response.json({ jobId: existing.value, deduplicated: true }, {
      status: 202,
    });
  }

  const job: Job = { id: crypto.randomUUID(), url, urlHash };
  const queuedStatus: JobStatus = { url, status: "queued", attempts: 0 };
  const queueOperation = kv.atomic().check(existing);

  if (existing.value) {
    const existingStatus = await kv.get<JobStatus>(["jobs", existing.value]);
    if (existingStatus.value?.status === "processing") {
      return Response.json(
        { error: "Cannot force a job that is already processing" },
        { status: 409 },
      );
    }
    if (existingStatus.value?.status === "queued") {
      queueOperation.check(existingStatus).set(["jobs", existing.value], {
        ...existingStatus.value,
        status: "cancelled",
      });
    }
  }

  const queued = await queueOperation
    .set(urlKey, job.id)
    .set(["jobs", job.id], queuedStatus)
    .set(["jobs", job.id, "operations", Date.now(), crypto.randomUUID()], {
      operation: "queued",
      timestamp: new Date().toISOString(),
    })
    .enqueue(job, {
      backoffSchedule: [...QUEUE_BACKOFF_SCHEDULE],
      keysIfUndelivered: [["jobs", job.id, "undelivered"]],
    })
    .commit();

  if (!queued.ok) {
    const winner = await kv.get<string>(urlKey);
    if (winner.value && !force) {
      return Response.json({ jobId: winner.value, deduplicated: true }, {
        status: 202,
      });
    }
    return Response.json({ error: "Could not queue job" }, { status: 503 });
  }

  console.log(`[${job.id}] queued`);
  return Response.json({ jobId: job.id, deduplicated: false }, {
    status: 202,
  });
}
