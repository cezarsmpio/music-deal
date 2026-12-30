import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { getRemoteFilePath } from "./downloaders/youtube.ts";
import {
  isPermanentMediaError,
  processWithConcurrency,
  TaskQueue,
} from "./downloaders/shared/concurrency.ts";
import { handleRequest } from "./http/jobs.ts";
import { parseMusicUrl, parseYoutubeUrl } from "./jobs/validation.ts";
import { retryJob } from "./jobs/worker.ts";
import { getDownloaderForUrl } from "./downloaders/registry.ts";

Deno.test("parseYoutubeUrl accepts YouTube URLs", () => {
  assertEquals(
    parseYoutubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  );
});

Deno.test("parseYoutubeUrl rejects URLs outside YouTube", () => {
  assertThrows(() => parseYoutubeUrl("https://example.com/video"));
});

Deno.test("parseMusicUrl accepts Spotify tracks, playlists, and albums", () => {
  assertEquals(
    parseMusicUrl("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"),
    "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
  );
  assertEquals(
    parseMusicUrl("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"),
    "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
  );
  assertEquals(
    parseMusicUrl("https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy"),
    "https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy",
  );
});

Deno.test("parseMusicUrl rejects unsupported hosts and non-web URLs", () => {
  assertThrows(() => parseMusicUrl("https://example.com/track/123"));
  assertThrows(() => parseMusicUrl("spotify:track:4uLU6hMCjMI75M1A2tKUQC"));
});

Deno.test("downloader registry selects a module by domain", () => {
  assertEquals(
    getDownloaderForUrl("https://open.spotify.com/track/example")?.id,
    "spotify",
  );
  assertEquals(
    getDownloaderForUrl("https://music.youtube.com/watch?v=example")?.id,
    "youtube",
  );
  assertEquals(
    getDownloaderForUrl("https://spotify.com.evil.test/track/1"),
    undefined,
  );
});

Deno.test("jobs endpoint queues Spotify URLs", async () => {
  const directory = await Deno.makeTempDir({ prefix: "music-deal-test-" });
  const kv = await Deno.openKv(`${directory}/jobs.sqlite3`);
  const url = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";

  try {
    const response = await handleRequest(
      new Request("http://localhost/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      }),
      kv,
    );
    const body = await response.json();

    assertEquals(response.status, 202);
    assertEquals(
      (await kv.get<{ url: string; status: string; attempts: number }>([
        "jobs",
        body.jobId,
      ]))
        .value,
      { url, status: "queued", attempts: 0 },
    );
  } finally {
    kv.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("getRemoteFilePath sanitizes path separators in metadata", () => {
  assertEquals(
    getRemoteFilePath({
      channel: "Jay-Z",
      title: "Numb / Encore",
    } as never),
    "/opt/navidrome/music/.untagged/Jay-Z - Numb _ Encore.mp3",
  );
});

Deno.test("isPermanentMediaError identifies unavailable private videos", () => {
  assertEquals(
    isPermanentMediaError(
      new Error("Video unavailable. This video is private"),
    ),
    true,
  );
  assertEquals(
    isPermanentMediaError(new Error("SFTP connection reset")),
    false,
  );
});

Deno.test(
  "processWithConcurrency waits for started work before failing",
  async () => {
    let releaseSecondTask!: () => void;
    const secondTaskFinished = new Promise<void>((resolve) => {
      releaseSecondTask = resolve;
    });
    let settled = false;
    const processedItems: string[] = [];

    const processing = processWithConcurrency(
      ["fails", "waits", "must-not-start"],
      2,
      async (item) => {
        processedItems.push(item);
        if (item === "fails") {
          throw new Error("transfer failed");
        }
        await secondTaskFinished;
        settled = true;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(settled, false);
    releaseSecondTask();
    await assertRejects(() => processing, AggregateError);
    assertEquals(settled, true);
    assertEquals(processedItems.includes("must-not-start"), false);
  },
);

Deno.test(
  "processWithConcurrency skips permanently unavailable media",
  async () => {
    const processedItems: string[] = [];

    await processWithConcurrency(["private", "available"], 1, async (item) => {
      processedItems.push(item);
      if (item === "private") {
        throw new Error("Video unavailable. This video is private");
      }
    });

    assertEquals(processedItems, ["private", "available"]);
  },
);

Deno.test(
  "retryJob explicitly schedules another KV queue delivery",
  async () => {
    const directory = await Deno.makeTempDir({ prefix: "music-deal-test-" });
    const kv = await Deno.openKv(`${directory}/jobs.sqlite3`);
    const job = {
      id: crypto.randomUUID(),
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      urlHash: "test-url-hash",
    };
    let resolveRetry!: () => void;
    const retried = new Promise<void>((resolve) => {
      resolveRetry = resolve;
    });

    kv.listenQueue((message) => {
      if ((message as { id?: string }).id === job.id) {
        resolveRetry();
      }
    });

    try {
      await kv.set(["jobs", job.id], {
        url: job.url,
        status: "processing",
        attempts: 1,
      });
      await retryJob(job, kv, new Error("temporary download failure"));
      await Promise.race([
        retried,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("retry was not delivered")), 2_000)
        ),
      ]);
      assertEquals(
        (await kv.get<{ status: string }>(["jobs", job.id])).value?.status,
        "queued",
      );
    } finally {
      kv.close();
      await Deno.remove(directory, { recursive: true });
    }
  },
);

Deno.test("retryJob logs detailed errors after the final attempt", async () => {
  const directory = await Deno.makeTempDir({ prefix: "music-deal-test-" });
  const kv = await Deno.openKv(`${directory}/jobs.sqlite3`);
  const job = {
    id: crypto.randomUUID(),
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    urlHash: "test-url-hash",
  };
  const messages: string[] = [];
  const originalError = console.error;

  try {
    await kv.set(["jobs", job.id], {
      url: job.url,
      status: "processing",
      attempts: 3,
    });
    console.error = (...args: unknown[]) => messages.push(args.join(" "));

    await retryJob(
      job,
      kv,
      new AggregateError(
        [new Error("connection reset")],
        "Song transfer failed",
      ),
    );

    assertEquals(messages.length, 1);
    assert(messages[0].includes("failed (attempt 3)"));
    assert(messages[0].includes("Song transfer failed"));
    assert(messages[0].includes("connection reset"));
    assertEquals(
      (await kv.get<{ status: string }>(["jobs", job.id])).value?.status,
      "failed",
    );
  } finally {
    console.error = originalError;
    kv.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test(
  "concurrent identical job requests share one queued job",
  async () => {
    const directory = await Deno.makeTempDir({ prefix: "music-deal-test-" });
    const kv = await Deno.openKv(`${directory}/jobs.sqlite3`);
    const request = () =>
      new Request("http://localhost/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        }),
      });

    try {
      const [first, second] = await Promise.all([
        handleRequest(request(), kv),
        handleRequest(request(), kv),
      ]);
      const firstBody = await first.json();
      const secondBody = await second.json();

      assertEquals(first.status, 202);
      assertEquals(second.status, 202);
      assertEquals(firstBody.jobId, secondBody.jobId);
      assert(firstBody.deduplicated || secondBody.deduplicated);
    } finally {
      kv.close();
      await Deno.remove(directory, { recursive: true });
    }
  },
);

Deno.test("force replaces a queued deduplicated job", async () => {
  const directory = await Deno.makeTempDir({ prefix: "music-deal-test-" });
  const kv = await Deno.openKv(`${directory}/jobs.sqlite3`);
  const request = (force = false) =>
    new Request("http://localhost/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url:
          "https://music.youtube.com/playlist?list=OLAK5uy_nE-SkwNA6lYF99wd-MHzJVqThnUIJGe3I",
        force,
      }),
    });

  try {
    const first = await handleRequest(request(), kv);
    const firstBody = await first.json();
    const forced = await handleRequest(request(true), kv);
    const forcedBody = await forced.json();

    assertEquals(forced.status, 202);
    assertEquals(forcedBody.deduplicated, false);
    assert(firstBody.jobId !== forcedBody.jobId);
    assertEquals(
      (await kv.get<{ status: string }>(["jobs", firstBody.jobId])).value
        ?.status,
      "cancelled",
    );
  } finally {
    kv.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("TaskQueue limits concurrency and executes tasks", async () => {
  const queue = new TaskQueue(2);
  let activeCount = 0;
  let maxActiveCount = 0;
  const executed: number[] = [];

  const tasks = Array.from({ length: 6 }, (_, i) =>
    queue.run(async () => {
      activeCount++;
      maxActiveCount = Math.max(maxActiveCount, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 10));
      executed.push(i);
      activeCount--;
    }));

  await Promise.all(tasks);
  assertEquals(maxActiveCount, 2);
  assertEquals(executed, [0, 1, 2, 3, 4, 5]);
});

Deno.test(
  "multiple concurrent jobs share the same download queue respecting max concurrency",
  async () => {
    const queue = new TaskQueue(3);
    let activeDownloads = 0;
    let peakActiveDownloads = 0;
    const completedItems: string[] = [];

    const job1Songs = ["J1-S1", "J1-S2", "J1-S3", "J1-S4", "J1-S5"];
    const job2Songs = ["J2-S1", "J2-S2", "J2-S3", "J2-S4"];

    const processItem = async (song: string) => {
      activeDownloads++;
      peakActiveDownloads = Math.max(peakActiveDownloads, activeDownloads);
      await new Promise((resolve) => setTimeout(resolve, 15));
      completedItems.push(song);
      activeDownloads--;
    };

    // Simulate 2 jobs starting at the same time and processing their songs
    const job1Promise = processWithConcurrency(job1Songs, queue, processItem);
    const job2Promise = processWithConcurrency(job2Songs, queue, processItem);

    await Promise.all([job1Promise, job2Promise]);

    assertEquals(peakActiveDownloads, 3);
    assertEquals(completedItems.length, 9);
    // Job 1's initial batch should start first in FIFO order
    assertEquals(completedItems.slice(0, 3), ["J1-S1", "J1-S2", "J1-S3"]);
  },
);
