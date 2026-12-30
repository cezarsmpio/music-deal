export async function withCookiesFile<T>(
  cookiesBase64: string | undefined,
  callback: (cookiesFile: string | undefined) => Promise<T>,
): Promise<T> {
  if (!cookiesBase64) return await callback(undefined);

  const cookiesFile = await Deno.makeTempFile({
    prefix: "music-deal-cookies-",
  });
  try {
    await Deno.writeTextFile(cookiesFile, atob(cookiesBase64));
    return await callback(cookiesFile);
  } finally {
    await Deno.remove(cookiesFile).catch(() => undefined);
  }
}
