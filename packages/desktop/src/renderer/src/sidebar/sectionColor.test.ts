import { SECTION_COLORS, type TreeItem } from '@slate/core'
import { describe, expect, it } from 'vitest'
import { nextSectionColor } from './sectionColor'

const section = (color: string | undefined, children: TreeItem[] = []) => ({ kind: 'section', color, children }) as unknown as TreeItem
const group = (children: TreeItem[]) => ({ kind: 'group', children }) as unknown as TreeItem

describe('nextSectionColor', () => {
  it('starts with the first colour of the palette', () => {
    expect(nextSectionColor([])).toBe(SECTION_COLORS[0])
  })

  it('goes through the palette before it repeats a colour', () => {
    const items: TreeItem[] = []
    for (const color of SECTION_COLORS) {
      expect(nextSectionColor(items)).toBe(color)
      items.push(section(color))
    }
    expect(nextSectionColor(items)).toBe(SECTION_COLORS[0])
  })

  it('counts sections inside groups, and one with no colour as the first colour it is drawn in', () => {
    expect(nextSectionColor([section(undefined), group([section(SECTION_COLORS[1])])])).toBe(SECTION_COLORS[2])
  })
})
