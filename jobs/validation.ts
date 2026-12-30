import { getDownloaderForUrl } from "../downloaders/registry.ts";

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
  if (!getDownloaderForUrl(parsedUrl.toString())) {
    throw new Error("URL domain is not supported");
  }
  return parsedUrl.toString();
}

export async function hashUrl(url: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
