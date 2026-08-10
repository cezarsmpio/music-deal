FROM denoland/deno:2.9.5 AS build

RUN apt-get update \
  && apt-get install --yes --no-install-recommends nodejs npm python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY deno.json deno.lock main.ts ./

RUN deno compile \
  --unstable-kv \
  --allow-all \
  --frozen \
  --app-name music-deal \
  --output /music-deal \
  main.ts

RUN ytdlp_binary=$(find node_modules -type f -path '*/ytdlp-nodejs/bin/yt-dlp_linux_*' -print -quit) \
  && test -n "$ytdlp_binary" \
  && install -m 755 "$ytdlp_binary" /yt-dlp

FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates ffmpeg \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home app \
  && mkdir /data \
  && chown app:app /data

COPY --from=build /music-deal /usr/local/bin/music-deal
COPY --from=build /yt-dlp /usr/local/bin/yt-dlp

USER app
ENV KV_PATH=/data/music-deal.sqlite3 \
  YTDLP_PATH=/usr/local/bin/yt-dlp \
  FFMPEG_PATH=/usr/bin/ffmpeg
VOLUME ["/data"]
EXPOSE 8000

ENTRYPOINT ["music-deal"]
