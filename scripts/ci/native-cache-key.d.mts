// Types for native-cache-key.mjs, so its test imports it under strict TypeScript.
export const INPUTS: string[]
export function cacheKey(o: { root?: string; target: string; image: string | undefined; toolchain: string }): string
