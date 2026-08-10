import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  getRemoteFilePath,
  handleRequest,
  parseYoutubeUrl,
  processWithConcurrency,
} from "./main.ts";

Deno.test("parseYoutubeUrl accepts YouTube URLs", () => {
  assertEquals(
    parseYoutubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  );
});

Deno.test("parseYoutubeUrl rejects URLs outside YouTube", () => {
  assertThrows(() => parseYoutubeUrl("https://example.com/video"));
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
        url: "https://music.youtube.com/playlist?list=OLAK5uy_nE-SkwNA6lYF99wd-MHzJVqThnUIJGe3I",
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
