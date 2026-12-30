import { join } from "@std/path";
import SftpClient from "sftp";
import type { AudioFile, DownloadContext } from "../types.ts";

const UPLOAD_MUSIC_DIR = Deno.env.get("UPLOAD_MUSIC_DIR") ??
  "/opt/navidrome/music/.untagged";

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

function getRemotePath(filename: string): string {
  const safeFilename = filename.replace(/[\/\0]/g, "_");
  return join(UPLOAD_MUSIC_DIR, safeFilename);
}

export function createDownloadContext(): DownloadContext {
  return {
    exists: async (filename) =>
      Boolean(await withSftp((sftp) => sftp.exists(getRemotePath(filename)))),
    upload: async (audio: AudioFile) => {
      await withSftp((sftp) =>
        sftp.put(audio.path, getRemotePath(audio.filename))
      );
      console.log(`Uploaded: ${audio.title}`);
    },
  };
}

export function getRemoteFilePath(filename: string): string {
  return getRemotePath(filename);
}
