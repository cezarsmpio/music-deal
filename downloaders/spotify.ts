import { basename, join } from "@std/path";
import { withCookiesFile } from "./shared/cookies.ts";
import type { AudioFile, DownloadContext, Downloader } from "./types.ts";

const SPOTDL_PATH = Deno.env.get("SPOTDL_PATH") ?? "spotdl";
const YTDLP_COOKIES_BASE64 = Deno.env.get("YTDLP_COOKIES_BASE64");
const MAX_DIAGNOSTIC_LENGTH = 12_000;

export function buildSpotdlArgs(
  url: string,
  outputTemplate: string,
  denoPath: string,
  cookiesFile?: string,
): string[] {
  return [
    "download",
    url,
    "--audio",
    "youtube",
    "youtube-music",
    "--format",
    "mp3",
    "--output",
    outputTemplate,
    "--print-errors",
    "--log-level",
    "DEBUG",
    "--yt-dlp-args",
    `--js-runtimes deno:${denoPath}`,
    ...(cookiesFile ? ["--cookie-file", cookiesFile] : []),
  ];
}

export function formatSpotdlDiagnostics(
  stdout: string,
  stderr: string,
): string {
  const sections = [
    stdout.trim() ? `stdout:\n${stdout.trim()}` : "",
    stderr.trim() ? `stderr:\n${stderr.trim()}` : "",
  ].filter(Boolean);
  if (sections.length === 0) return "spotDL returned no diagnostic output.";

  const output = sections.join("\n");
  return output.length > MAX_DIAGNOSTIC_LENGTH
    ? `${output.slice(0, MAX_DIAGNOSTIC_LENGTH)}\n...[spotDL output truncated]`
    : output;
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

async function downloadSpotify(
  url: string,
  directory: string,
  cookiesFile: string | undefined,
): Promise<{ stdout: string; stderr: string }> {
  const outputTemplate = join(directory, "{artists} - {title}.{output-ext}");
  const command = new Deno.Command(SPOTDL_PATH, {
    args: buildSpotdlArgs(url, outputTemplate, Deno.execPath(), cookiesFile),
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
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  if (!result.success) {
    throw new Error(
      `spotDL exited with code ${result.code}\n${
        formatSpotdlDiagnostics(stdout, stderr)
      }`,
    );
  }
  return { stdout, stderr };
}

export const spotifyDownloader: Downloader = {
  id: "spotify",
  domains: ["spotify.com"],
  async download(url: string, context: DownloadContext) {
    const directory = await Deno.makeTempDir({
      prefix: "music-deal-spotify-",
    });
    try {
      console.log("Downloading Spotify selection with spotDL...");
      await withCookiesFile(YTDLP_COOKIES_BASE64, async (cookiesFile) => {
        const output = await downloadSpotify(url, directory, cookiesFile);
        const files = await findFiles(directory);
        if (files.length === 0) {
          throw new Error(
            `spotDL completed without producing any MP3 files.\n${
              formatSpotdlDiagnostics(output.stdout, output.stderr)
            }`,
          );
        }

        for (const file of files) {
          const filename = basename(file);
          const title = filename.replace(/\.mp3$/i, "");
          if (await context.exists(filename)) {
            console.log(`Already exists, skipping: ${filename}`);
            continue;
          }
          console.log(`Uploading: ${filename}`);
          const audio: AudioFile = { path: file, filename, title };
          await context.upload(audio);
        }
      });
    } finally {
      await Deno.remove(directory, { recursive: true }).catch(() => undefined);
    }
  },
};
