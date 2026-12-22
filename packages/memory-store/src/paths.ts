/**
 * Compute the R2 object key for a memory. Anthropic paths typically lead with
 * "/" (e.g. "/preferences/formatting.md"). We strip a leading "/" before
 * concatenating to avoid R2 keys with double slashes that confuse `list`.
 */
export function r2Key(storeId: string, memoryPath: string): string {
  const p = memoryPath.startsWith("/") ? memoryPath.slice(1) : memoryPath;
  return `${storeId}/${p}`;
}

/** Reverse of `r2Key`. Returns null if the key isn't <store_id>/<path>. */
export function parseR2Key(key: string): { storeId: string; memoryPath: string } | null {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return null;
  return {
    storeId: key.slice(0, slash),
    memoryPath: "/" + key.slice(slash + 1),
  };
}

/** All paths that `r2Key` maps to the same object: with and without the
 *  leading slash. Callers and older index rows use both. */
export function memoryPathSpellings(memoryPath: string): string[] {
  const bare = memoryPath.startsWith("/") ? memoryPath.slice(1) : memoryPath;
  return bare === "" || bare.startsWith("/") ? [`/${bare}`] : [`/${bare}`, bare];
}
