import { expect, it } from 'vitest'
import { PageDoc } from '../src/index'

/** 300 characters that do not compress to nothing: what counts is the size of the page's encoded state. */
const paragraph = (seed: number): string => {
  let n = seed + 1
  return Array.from({ length: 50 }, () => (n = (n * 48_271) % 2_147_483_647).toString(36).slice(-5).padStart(5, 'x')).join(' ')
}

const BOX = 100

/** A page of `kb` KB of text, and the milliseconds per paragraph that reading every box of it takes. */
function pageOf(kb: number): () => number {
  const count = Math.round((kb * 1000) / 300)
  const page = new PageDoc()
  for (let i = 0; i < count; i += BOX)
    page.addBox({ x: 0, y: i, width: 400, content: Array.from({ length: Math.min(BOX, count - i) }, (_, n) => ({ type: 'paragraph', content: [{ type: 'text', text: paragraph(i + n) }] })) })
  // As a page comes from the database: its state is encoded, not built up in memory.
  const stored = PageDoc.fromUpdates([page.doc.export({ mode: 'snapshot' })])
  return () => {
    const start = performance.now()
    const blocks = stored.listBoxes().reduce((n, box) => n + (stored.boxContent(box.id)?.content?.length ?? 0), 0)
    const took = performance.now() - start
    expect(blocks).toBe(count)
    return took / count
  }
}

// loro-crdt 1.21.1 read the whole document for each paragraph once it passed 1 MB, 6 to 16 s for a page of 2 MB; the
// search index reads pages in main, which stood still meanwhile. A ratio, so a slow machine does not matter.
it('a paragraph costs no more to read on a page of 1.5 MB than on one of 300 KB', { timeout: 60_000 }, () => {
  // About 2 with 1.20.0, 146 with 1.21.1.
  const [large, small] = [pageOf(1500), pageOf(300)]
  // In turns, and the best of six of each: whatever else the machine does then slows both.
  const times = Array.from({ length: 6 }, () => [large(), small()] as const)
  expect(Math.min(...times.map(([t]) => t)) / Math.min(...times.map(([, t]) => t))).toBeLessThan(8)
})
