export interface AudioFile {
  path: string;
  filename: string;
  title: string;
}

export interface DownloadContext {
  exists(filename: string): Promise<boolean>;
  upload(audio: AudioFile): Promise<void>;
}

export interface Downloader {
  readonly id: string;
  readonly domains: readonly string[];
  download(url: string, context: DownloadContext): Promise<void>;
}
