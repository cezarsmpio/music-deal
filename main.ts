import { basename, join } from "@std/path";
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
const SPOTDL_PATH = Deno.env.get("SPOTDL_PATH") ?? "spotdl";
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

export function parseMusicUrl(url: unknown): string {
  if (typeof url !== "string" || !URL.canParse(url)) {
    throw new Error("No URL provided or invalid URL");
  }

  const parsedUrl = new URL(url);
  const isYoutube =
    parsedUrl.hostname === "youtube.com" ||
    parsedUrl.hostname.endsWith(".youtube.com");
  const isSpotify =
    parsedUrl.hostname === "spotify.com" ||
    parsedUrl.hostname.endsWith(".spotify.com");
  if (!isYoutube && !isSpotify) {
    throw new Error("URL must be from youtube.com or spotify.com");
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

export class TaskQueue {
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(public readonly concurrency: number) {
    if (concurrency < 1) {
      throw new RangeError("Concurrency must be at least 1");
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.concurrency) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.running++;
        resolve();
      });
    });
  }

  private release(): void {
    this.running--;
    const next = this.queue.shift();
    if (next) {
      next();
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

export const downloadQueue = new TaskQueue(MAX_CONCURRENT_SONGS);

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

async function withSftp<T>(
  callback: (sftp: SftpClient) => Promise<T>,
): Promise<T> {
  const sftp = new SftpClient();
  try {
    await sftp.connect({
      host: Deno.env.get("SFTP_HOST"),
      port: Number(Deno.env.get("SFTP_PORT") ?? "22"),
      username: Deno.env.get("SFTP_USERNAME"),
      password: Deno.env.get("SFTP_PASSWORD"),
      readyTimeout: 30_000,
      keepaliveInterval: 10_000,
      keepaliveCountMax: 3,
    });
    return await callback(sftp);
  } finally {
    await sftp.end().catch(() => undefined);
  }
}

async function processSong(
  song: VideoInfo,
  yt: YtDlp,
  cookiesFile: string | undefined,
): Promise<void> {
  let downloadDirectory: string | undefined;

  try {
    const remoteFile = getRemoteFilePath(song);

    const exists = await withSftp(async (sftp) => {
      return Boolean(await sftp.exists(remoteFile));
    });

    if (exists) {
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
    await withSftp(async (sftp) => {
      await sftp.put(downloadedFile, remoteFile);
    });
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
  }
}

export async function processWithConcurrency<T>(
  items: T[],
  concurrencyOrQueue: number | TaskQueue,
  processItem: (item: T) => Promise<void>,
): Promise<void> {
  const queue =
    typeof concurrencyOrQueue === "number"
      ? new TaskQueue(concurrencyOrQueue)
      : concurrencyOrQueue;

  let stopScheduling = false;

  const results = await Promise.allSettled(
    items.map((item) =>
      queue.run(async () => {
        if (stopScheduling) {
          return;
        }
        try {
          await processItem(item);
        } catch (error) {
          if (isPermanentMediaError(error)) {
            return;
          }
          stopScheduling = true;
          throw error;
        }
      }),
    ),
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
  queue: TaskQueue = downloadQueue,
): Promise<void> {
  await processWithConcurrency(songs, queue, (song) =>
    processSong(song, yt, cookiesFile),
  );
}

async function findFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory) {
      files.push(...(await findFiles(path)));
    } else if (entry.isFile && entry.name.toLowerCase().endsWith(".mp3")) {
      files.push(path);
    }
  }
  return files;
}

async function downloadSpotify(url: string, directory: string): Promise<void> {
  const outputTemplate = join(directory, "{artists} - {title}.{output-ext}");
  const command = new Deno.Command(SPOTDL_PATH, {
    args: [
      "download",
      url,
      "--format",
      "mp3",
      "--output",
      outputTemplate,
      "--print-errors",
    ],
    stdout: "piped",
    stderr: "piped",
  });

  let result: Deno.CommandOutput;
  try {
    result = await command.output();
  } catch (error) {
    throw new Error(`Could not start spotDL (${SPOTDL_PATH})`, {
      cause: error,
    });
  }
  if (!result.success) {
    const stdout = new TextDecoder().decode(result.stdout).trim();
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(
      `spotDL exited with code ${result.code}${
        stderr ? `\nstderr: ${stderr}` : ""
      }${stdout ? `\nstdout: ${stdout}` : ""}`,
    );
  }
}

async function processSpotifyJob(url: string): Promise<void> {
  const directory = await Deno.makeTempDir({ prefix: "music-deal-spotify-" });
  try {
    console.log("Downloading Spotify selection with spotDL...");
    await downloadSpotify(url, directory);
    const files = await findFiles(directory);
    if (files.length === 0) {
      throw new Error("spotDL completed without producing any MP3 files");
    }

    for (const file of files) {
      const filename = basename(file);
      const remoteFile = join(UPLOAD_MUSIC_DIR, filename);
      const exists = await withSftp((sftp) => sftp.exists(remoteFile));
      if (exists) {
        console.log(`Already exists, skipping: ${filename}`);
        continue;
      }
      console.log(`Uploading: ${filename}`);
      await withSftp((sftp) => sftp.put(file, remoteFile));
      console.log(`Uploaded: ${filename}`);
    }
  } finally {
    await Deno.remove(directory, { recursive: true }).catch(() => undefined);
  }
}

async function processJob(job: Job, kv: Deno.Kv): Promise<void> {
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

  const hostname = new URL(job.url).hostname;
  if (hostname === "spotify.com" || hostname.endsWith(".spotify.com")) {
    await processSpotifyJob(job.url);
  } else {
    const yt = new YtDlp({
      ...(YTDLP_PATH ? { binaryPath: YTDLP_PATH } : {}),
      ...(FFMPEG_PATH ? { ffmpegPath: FFMPEG_PATH } : {}),
    });
    console.log(`[${job.id}] Getting song info...`);
    await withCookies(async (cookiesFile) => {
      const result = await yt.getInfoAsync(
        job.url,
        cookiesFile
          ? { cookies: cookiesFile }
          : { cookiesFromBrowser: "chrome" },
      );

      const songs = result._type === "video" ? [result] : result.entries;
      if (result._type !== "video") {
        console.log(
          `[${job.id}] Processing playlist: ${result.title} (${result.entries.length} songs)`,
        );
      }
      await processSongs(songs, yt, cookiesFile);
    });
  }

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
  const label = `[${job.id}] ${operation}${
    attempt ? ` (attempt ${attempt})` : ""
  }`;
  if (operation === "failed") {
    console.error(`${label}: ${formatErrorDetails(error)}`);
  } else {
    console.log(label);
  }
  await kv.set(
    ["jobs", job.id, "operations", Date.now(), crypto.randomUUID()],
    { operation, attempt, error: message, timestamp: new Date().toISOString() },
  );
}

function formatErrorDetails(error: unknown): string {
  if (error instanceof Error) {
    const details = error.stack ?? `${error.name}: ${error.message}`;
    if (error instanceof AggregateError && error.errors.length > 0) {
      return `${details}\nErrors:\n${error.errors
        .map((cause) => `- ${formatErrorDetails(cause)}`)
        .join("\n")}`;
    }
    if (error.cause !== undefined) {
      return `${details}\nCaused by: ${formatErrorDetails(error.cause)}`;
    }
    return details;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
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
    url = parseMusicUrl(requestUrl);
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
