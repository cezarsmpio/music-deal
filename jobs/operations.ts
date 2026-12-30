import type { Job } from "./types.ts";

export async function logOperation(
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

export function formatErrorDetails(error: unknown): string {
  if (error instanceof Error) {
    const details = error.stack ?? `${error.name}: ${error.message}`;
    if (error instanceof AggregateError && error.errors.length > 0) {
      return `${details}\nErrors:\n${
        error.errors
          .map((cause) => `- ${formatErrorDetails(cause)}`)
          .join("\n")
      }`;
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
