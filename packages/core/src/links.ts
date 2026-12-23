/**
 * The only schemes a link may carry, anywhere: what the user types, what a paste keeps, what an import
 * writes and what the static renderer draws from a content map. A picture's schemes are a different list
 * (IMAGE_SCHEMES in the editor's clipboard.ts); neither restates the other.
 */
export const LINK_SCHEMES: ReadonlySet<string> = new Set(['http', 'https', 'mailto'])

/**
 * The scheme a URL parser reads, lower-cased, or null for none. Browsers ignore tabs and newlines
 * inside a scheme, so `java\tscript:` is `javascript`, and `pr:9` is the scheme `pr`. Every check of an
 * address that is already stored (links, image sources) uses this one.
 */
export function urlScheme(raw: string): string | null {
  // eslint-disable-next-line no-control-regex -- control characters are what the pattern strips before the scheme check
  const squashed = raw.trim().replace(/[\s\u0000-\u001f]/g, '')
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(squashed)
  return scheme ? scheme[1]!.toLowerCase() : null
}

/**
 * Whether a link mark may carry `href`. The Link extension's own check is a heuristic -- it reads
 * "letters then a non-letter" as a relative path, so any scheme holding a digit (`web3:`, `h323:`,
 * `l1ra:`) passed it, and the static renderer drew them (FX-50). This asks the product's own question
 * instead, through the one scheme reader, which also sees through `java\tscript:`.
 *
 * An address with no scheme is kept: nothing Slate writes is relative, but a pasted page's `/a` or `#x`
 * cannot name a program, and hardening refuses navigation off `app://slate/`.
 */
export function isLinkHref(href: string): boolean {
  const scheme = urlScheme(href)
  return scheme === null || LINK_SCHEMES.has(scheme)
}
