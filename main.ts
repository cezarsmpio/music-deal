import { join } from "@std/path";
import SftpClient from "sftp";
import { type VideoInfo, YtDlp } from "ytdlp-nodejs";

const UPLOAD_MUSIC_DIR =
  Deno.env.get("UPLOAD_MUSIC_DIR") ?? "/opt/navidrome/music/.untagged";
const MAX_CONCURRENT_SONGS = Number(
  Deno.env.get("MAX_CONCURRENT_SONGS") ?? "3",
);
const QUEUE_BACKOFF_SCHEDULE = [1_000, 5_000];
const MAX_JOB_ATTEMPTS = QUEUE_BACKOFF_SCHEDULE.length + 1;
const KV_PATH = Deno.env.get("KV_PATH") ?? "music-deal.sqlite3";
const YTDLP_PATH = Deno.env.get("YTDLP_PATH");
const FFMPEG_PATH = Deno.env.get("FFMPEG_PATH");
const YTDLP_COOKIES_BASE64 = Deno.env.get("YTDLP_COOKIES_BASE64");

interface Job {
  id: string;
  url: string;
  urlHash: string;
}

interface JobStatus {
  url: string;
  status: "queued" | "processing" | "completed" | "failed" | "cancelled";
  attempts: number;
}

export function parseYoutubeUrl(url: unknown): string {
  if (typeof url !== "string" || !URL.canParse(url)) {
    throw new Error("No URL provided or invalid URL");
  }

  const parsedUrl = new URL(url);
  if (
    parsedUrl.hostname !== "youtube.com" &&
    !parsedUrl.hostname.endsWith(".youtube.com")
  ) {
    throw new Error("Invalid youtube.com URL");
  }

  return parsedUrl.toString();
}

async function hashUrl(url: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function getRemoteFilePath(song: VideoInfo): string {
  const filename = `${song.channel} - ${song.title}`.replace(/[\/\0]/g, "_");
  return join(UPLOAD_MUSIC_DIR, `${filename}.mp3`);
}

export function isPermanentMediaError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return /video unavailable|video is private|private video|requires premium|subscriber_only/i.test(
    error.message,
  );
}

function getSongUrl(song: VideoInfo): string {
  return song.url || `https://www.youtube.com/watch?v=${song.id}`;
}

async function createDownloadPath(): Promise<{
  directory: string;
  file: string;
}> {
  const directory = await Deno.makeTempDir({ prefix: "music-deal-" });
  return { directory, file: join(directory, "audio.mp3") };
}

async function withCookies<T>(
  callback: (cookiesFile: string | undefined) => Promise<T>,
): Promise<T> {
  if (!YTDLP_COOKIES_BASE64) {
    return await callback(undefined);
  }

  const cookiesFile = await Deno.makeTempFile({
    prefix: "music-deal-cookies-",
  });
  try {
    await Deno.writeTextFile(cookiesFile, atob(YTDLP_COOKIES_BASE64));
    return await callback(cookiesFile);
  } finally {
    await Deno.remove(cookiesFile).catch(() => undefined);
  }
}

function configureCookies(
  download: ReturnType<YtDlp["download"]>,
  cookiesFile: string | undefined,
): void {
  if (cookiesFile) {
    download.cookies(cookiesFile);
  } else {
    download.cookiesFromBrowser("chrome");
  }
}

async function downloadSong(
  yt: YtDlp,
  url: string,
  filePath: string,
  cookiesFile: string | undefined,
): Promise<string> {
  const download = yt.download(url, { jsRuntime: "deno" });
  configureCookies(download, cookiesFile);

  const result = await download
    .extractAudio("mp3")
    .audioFormat("mp3")
    .audioQuality("0")
    .embedThumbnail()
    .embedMetadata()
    .setOutputTemplate(filePath)
    .run();

  const downloadedFile = result.filePaths.at(-1);
  if (!downloadedFile) {
    throw new Error("yt-dlp did not report an output file");
  }
  return downloadedFile;
}

async function connectSftp(sftp: SftpClient): Promise<void> {
  await sftp.connect({
    host: Deno.env.get("SFTP_HOST"),
    username: Deno.env.get("SFTP_USERNAME"),
    password: Deno.env.get("SFTP_PASSWORD"),
  });
}

async function processSong(
  song: VideoInfo,
  yt: YtDlp,
  cookiesFile: string | undefined,
): Promise<void> {
  const sftp = new SftpClient();
  let downloadDirectory: string | undefined;

  try {
    await connectSftp(sftp);

    const remoteFile = getRemoteFilePath(song);

    if (await sftp.exists(remoteFile)) {
      console.log(`Already exists, skipping: ${song.title}`);
      return;
    }

    const download = await createDownloadPath();
    downloadDirectory = download.directory;

    console.log(`Downloading: ${song.title}`);
    const downloadedFile = await downloadSong(
      yt,
      getSongUrl(song),
      download.file,
      cookiesFile,
    );

    console.log(`Uploading: ${song.title}`);
    await sftp.put(downloadedFile, remoteFile);
    console.log(`Uploaded: ${song.title}`);
  } catch (error) {
    console.error(
      `Failed: ${song.title}: ${
        error instanceof Error ? error.message : error
      }`,
    );
    throw error;
  } finally {
    if (downloadDirectory) {
      await Deno.remove(downloadDirectory, { recursive: true }).catch(
        () => undefined,
      );
    }
    await sftp.end().catch(() => undefined);
  }
}

export async function processWithConcurrency<T>(
  items: T[],
  concurrency: number,
  processItem: (item: T) => Promise<void>,
): Promise<void> {
  const pendingItems = [...items];
  const workerCount = Math.min(concurrency, pendingItems.length);
  let stopScheduling = false;

  const results = await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (!stopScheduling && pendingItems.length > 0) {
        const item = pendingItems.shift();
        if (item) {
          try {
            await processItem(item);
          } catch (error) {
            if (isPermanentMediaError(error)) {
              continue;
            }
            stopScheduling = true;
            throw error;
          }
        }
      }
    }),
  );

  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      "One or more song transfers failed",
    );
  }
}

async function processSongs(
  songs: VideoInfo[],
  yt: YtDlp,
  cookiesFile: string | undefined,
): Promise<void> {
  await processWithConcurrency(songs, MAX_CONCURRENT_SONGS, (song) =>
    processSong(song, yt, cookiesFile),
  );
}

async function processJob(job: Job, kv: Deno.Kv): Promise<void> {
  const yt = new YtDlp({
    ...(YTDLP_PATH ? { binaryPath: YTDLP_PATH } : {}),
    ...(FFMPEG_PATH ? { ffmpegPath: FFMPEG_PATH } : {}),
  });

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
  if (!processing.ok) {
    return;
  }

  await logOperation(kv, job, "processing", status.attempts);

  console.log(`[${job.id}] Getting song info...`);
  await withCookies(async (cookiesFile) => {
    const result = await yt.getInfoAsync(
      job.url,
      cookiesFile ? { cookies: cookiesFile } : { cookiesFromBrowser: "chrome" },
    );

    if (result._type === "video") {
      await processSong(result, yt, cookiesFile);
    } else {
      console.log(
        `[${job.id}] Processing playlist: ${result.title} (${result.entries.length} songs)`,
      );
      await processSongs(result.entries, yt, cookiesFile);
    }
  });

  await kv
    .atomic()
    .set(["jobs", job.id], { ...status, status: "completed" })
    .delete(["job-urls", job.urlHash])
    .commit();
  await logOperation(kv, job, "completed");
}

async function logOperation(
  kv: Deno.Kv,
  job: Job,
  operation: string,
  attempt?: number,
  error?: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : error;
  console.log(
    `[${job.id}] ${operation}${attempt ? ` (attempt ${attempt})` : ""}`,
  );
  await kv.set(
    ["jobs", job.id, "operations", Date.now(), crypto.randomUUID()],
    { operation, attempt, error: message, timestamp: new Date().toISOString() },
  );
}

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
    const { force: requestForce, url: requestUrl } = await request.json();
    if (requestForce !== undefined && typeof requestForce !== "boolean") {
      throw new Error("Force must be a boolean");
    }
    force = requestForce ?? false;
    url = parseYoutubeUrl(requestUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request";
    return Response.json({ error: message }, { status: 400 });
  }

  const urlHash = await hashUrl(url);
  const urlKey: Deno.KvKey = ["job-urls", urlHash];
  const existing = await kv.get<string>(urlKey);
  if (existing.value && !force) {
    return Response.json(
      { jobId: existing.value, deduplicated: true },
      {
        status: 202,
      },
    );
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
      backoffSchedule: QUEUE_BACKOFF_SCHEDULE,
      keysIfUndelivered: [["jobs", job.id, "undelivered"]],
    })
    .commit();

  if (!queued.ok) {
    const winner = await kv.get<string>(urlKey);
    if (winner.value && !force) {
      return Response.json(
        { jobId: winner.value, deduplicated: true },
        {
          status: 202,
        },
      );
    }
    return Response.json({ error: "Could not queue job" }, { status: 503 });
  }

  console.log(`[${job.id}] queued`);
  return Response.json({ jobId: job.id, deduplicated: false }, { status: 202 });
}

export async function retryJob(
  job: Job,
  kv: Deno.Kv,
  error: unknown,
): Promise<void> {
  const statusEntry = await kv.get<JobStatus>(["jobs", job.id]);
  const attempts = statusEntry.value?.attempts;
  if (!statusEntry.value || !attempts) {
    return;
  }

  const terminal = attempts >= MAX_JOB_ATTEMPTS;
  if (terminal) {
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

async function main(): Promise<void> {
  const kv = await Deno.openKv(KV_PATH);

  kv.listenQueue(async (job: Job) => {
    try {
      await processJob(job, kv);
    } catch (error) {
      await retryJob(job, kv, error);
    }
  });

  Deno.serve((request) => handleRequest(request, kv));
}

if (import.meta.main) {
  await main();
}
