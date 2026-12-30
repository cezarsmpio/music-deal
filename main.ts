import { startServer } from "./http/server.ts";

export { handleRequest } from "./http/jobs.ts";
export { parseMusicUrl, parseYoutubeUrl } from "./jobs/validation.ts";
export { processJob, retryJob } from "./jobs/worker.ts";
export { formatErrorDetails, logOperation } from "./jobs/operations.ts";
export {
  isPermanentMediaError,
  processWithConcurrency,
  TaskQueue,
} from "./downloaders/shared/concurrency.ts";
export { downloadQueue, getRemoteFilePath } from "./downloaders/youtube.ts";

if (import.meta.main) {
  await startServer();
}
