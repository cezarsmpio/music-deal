import { spotifyDownloader } from "./spotify.ts";
import { youtubeDownloader } from "./youtube.ts";
import type { Downloader } from "./types.ts";

export const downloaders: readonly Downloader[] = [
  youtubeDownloader,
  spotifyDownloader,
];

export function getDownloaderForUrl(url: string): Downloader | undefined {
  if (!URL.canParse(url)) return undefined;

  const hostname = new URL(url).hostname.toLowerCase();
  return downloaders.find((downloader) =>
    downloader.domains.some((domain) =>
      hostname === domain || hostname.endsWith(`.${domain}`)
    )
  );
}
