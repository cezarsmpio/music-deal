import { join } from "@std/path";
import { type VideoInfo, YtDlp } from "ytdlp-nodejs";
import { processWithConcurrency, TaskQueue } from "./shared/concurrency.ts";
import { getRemoteFilePath as getRemotePath } from "./shared/transfer.ts";
import type { AudioFile, DownloadContext, Downloader } from "./types.ts";

const MAX_CONCURRENT_SONGS = Number(
  Deno.env.get("MAX_CONCURRENT_SONGS") ?? "3",
);
const YTDLP_PATH = Deno.env.get("YTDLP_PATH");
const FFMPEG_PATH = Deno.env.get("FFMPEG_PATH");
const YTDLP_COOKIES_BASE64 = Deno.env.get("YTDLP_COOKIES_BASE64");

export const downloadQueue = new TaskQueue(MAX_CONCURRENT_SONGS);

function getSongUrl(song: VideoInfo): string {
  return song.url || `https://www.youtube.com/watch?v=${song.id}`;
}

export function getRemoteFilePath(song: VideoInfo): string {
  return getRemotePath(`${song.channel} - ${song.title}.mp3`);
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
  if (!YTDLP_COOKIES_BASE64) return await callback(undefined);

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

async function downloadSong(
  yt: YtDlp,
  url: string,
  filePath: string,
  cookiesFile: string | undefined,
): Promise<string> {
  const download = yt.download(url, { jsRuntime: "deno" });
  if (cookiesFile) download.cookies(cookiesFile);
  else download.cookiesFromBrowser("chrome");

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

async function processSong(
  song: VideoInfo,
  yt: YtDlp,
  cookiesFile: string | undefined,
  context: DownloadContext,
): Promise<void> {
  let downloadDirectory: string | undefined;
  const title = song.title;
  const filename = `${song.channel} - ${title}.mp3`.replace(/[\/\0]/g, "_");

  try {
    if (await context.exists(filename)) {
      console.log(`Already exists, skipping: ${title}`);
      return;
    }

    const download = await createDownloadPath();
    downloadDirectory = download.directory;
    console.log(`Downloading: ${title}`);
    const downloadedFile = await downloadSong(
      yt,
      getSongUrl(song),
      download.file,
      cookiesFile,
    );

    console.log(`Uploading: ${title}`);
    const audio: AudioFile = { path: downloadedFile, filename, title };
    await context.upload(audio);
  } catch (error) {
    console.error(
      `Failed: ${title}: ${error instanceof Error ? error.message : error}`,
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

export const youtubeDownloader: Downloader = {
  id: "youtube",
  domains: ["youtube.com"],
  async download(url, context) {
    const yt = new YtDlp({
      ...(YTDLP_PATH ? { binaryPath: YTDLP_PATH } : {}),
      ...(FFMPEG_PATH ? { ffmpegPath: FFMPEG_PATH } : {}),
    });
    console.log("Getting song info...");
    await withCookies(async (cookiesFile) => {
      const result = await yt.getInfoAsync(
        url,
        cookiesFile
          ? { cookies: cookiesFile }
          : { cookiesFromBrowser: "chrome" },
      );
      const songs = result._type === "video" ? [result] : result.entries;
      if (result._type !== "video") {
        console.log(
          `Processing playlist: ${result.title} (${result.entries.length} songs)`,
        );
      }
      await processWithConcurrency(
        songs,
        downloadQueue,
        (song) => processSong(song, yt, cookiesFile, context),
      );
    });
  },
};
