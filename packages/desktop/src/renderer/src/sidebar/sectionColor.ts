import { SECTION_COLORS, type TreeItem } from '@slate/core'

function colours(items: readonly TreeItem[]): string[] {
  return items.flatMap((i) => [...(i.kind === 'section' ? [i.color ?? SECTION_COLORS[0]!] : []), ...colours(i.children)])
}

/** The colour a new section gets: the one the notebook uses least, earliest in the palette first, so neighbours tell apart. */
export function nextSectionColor(items: readonly TreeItem[]): string {
  const used = colours(items)
  const count = (c: string) => used.filter((u) => u === c).length
  return SECTION_COLORS.reduce((best, c) => (count(c) < count(best) ? c : best))
}
