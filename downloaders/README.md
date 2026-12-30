# Downloaders

Each provider implements the `Downloader` interface from `types.ts` and owns its
provider-specific download and temporary-file handling.

To add a provider:

1. Add a module that exports a `Downloader` with a stable `id` and its domain
   list.
2. Implement `download(url, context)`. Check `context.exists(filename)` before
   uploading where possible, then pass each local file to `context.upload`.
3. Add the module to the `downloaders` list in `registry.ts`.

The registry matches exact domains and their subdomains, so `spotify.com`
matches `open.spotify.com` but not `spotify.com.example.org`.
