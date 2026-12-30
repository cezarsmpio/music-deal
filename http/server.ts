import { KV_PATH } from "../jobs/config.ts";
import { handleRequest } from "./jobs.ts";
import { createJobWorker } from "../jobs/worker.ts";

export async function startServer(): Promise<void> {
  const kv = await Deno.openKv(KV_PATH);
  kv.listenQueue(createJobWorker(kv));
  Deno.serve((request) => handleRequest(request, kv));
}
