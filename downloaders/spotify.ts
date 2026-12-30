import { basename, join } from "@std/path";
import type { AudioFile, DownloadContext, Downloader } from "./types.ts";

const SPOTDL_PATH = Deno.env.get("SPOTDL_PATH") ?? "spotdl";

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

export const spotifyDownloader: Downloader = {
  id: "spotify",
  domains: ["spotify.com"],
  async download(url: string, context: DownloadContext) {
    const directory = await Deno.makeTempDir({
      prefix: "music-deal-spotify-",
    });
    try {
      console.log("Downloading Spotify selection with spotDL...");
      await downloadSpotify(url, directory);
      const files = await findFiles(directory);
      if (files.length === 0) {
        throw new Error("spotDL completed without producing any MP3 files");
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
    } finally {
      await Deno.remove(directory, { recursive: true }).catch(() => undefined);
    }
  },
};
