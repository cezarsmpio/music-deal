import { assert, assertEquals } from "@std/assert";
import { buildSpotdlArgs, formatSpotdlDiagnostics } from "./spotify.ts";

Deno.test("spotDL receives an explicit yt-dlp JavaScript runtime", () => {
  const args = buildSpotdlArgs(
    "https://open.spotify.com/track/example",
    "/tmp/audio/{title}.{output-ext}",
    "/opt/homebrew/bin/deno",
  );

  const runtimeArg = args[args.indexOf("--yt-dlp-args") + 1];
  assertEquals(runtimeArg, "--js-runtimes deno:/opt/homebrew/bin/deno");
  assert(args.includes("DEBUG"));
  const audioIndex = args.indexOf("--audio");
  assertEquals(args.slice(audioIndex, audioIndex + 3), [
    "--audio",
    "youtube",
    "youtube-music",
  ]);
});

Deno.test("spotDL receives the configured YouTube cookie file", () => {
  const args = buildSpotdlArgs(
    "https://open.spotify.com/track/example",
    "/tmp/audio/{title}.{output-ext}",
    "/opt/homebrew/bin/deno",
    "/tmp/youtube-cookies.txt",
  );

  const cookieIndex = args.indexOf("--cookie-file");
  assertEquals(args[cookieIndex + 1], "/tmp/youtube-cookies.txt");
});

Deno.test("formatSpotdlDiagnostics keeps stdout and stderr from spotDL", () => {
  const details = formatSpotdlDiagnostics(
    "Could not match this Spotify track",
    "FFmpeg could not be started",
  );

  assert(details.includes("Could not match this Spotify track"));
  assert(details.includes("FFmpeg could not be started"));
});

Deno.test("formatSpotdlDiagnostics reports when spotDL produced no output", () => {
  assertEquals(
    formatSpotdlDiagnostics("", ""),
    "spotDL returned no diagnostic output.",
  );
});
