import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fcRuns, fuzzTimeout } from '../../desktop/test/fuzz'
import { arrangeBoxes, HANDLE_BAR_HEIGHT, type BoxRect } from '../src/layout'

// Crowded on purpose: overlaps, near-columns and side-by-side pairs all have to be common.
const rect = fc.record({
  x: fc.integer({ min: 0, max: 600 }),
  y: fc.integer({ min: 0, max: 600 }),
  width: fc.integer({ min: 60, max: 400 }),
  height: fc.integer({ min: 20, max: 200 }),
})
const page = fc.array(rect, { maxLength: 14 }).map((rs) => rs.map((r, i): BoxRect => ({ id: `b${String(i)}`, ...r })))

const apply = (boxes: BoxRect[]): BoxRect[] => {
  const moved = arrangeBoxes(boxes)
  return boxes.map((b) => ({ ...b, ...moved.get(b.id) }))
}
const shareWidth = (a: BoxRect, b: BoxRect) => a.x < b.x + b.width && b.x < a.x + a.width

describe('arrangeBoxes properties', () => {
  it('T-ARR-01: clears every bar, moves nothing up, keeps widths and column order, and is done in one go', () => {
    fc.assert(
      fc.property(page, (boxes) => {
        const after = apply(boxes)
        for (const [i, b] of after.entries()) {
          const was = boxes[i]!
          expect(b.y).toBeGreaterThanOrEqual(was.y)
          expect(b.x).toBeLessThanOrEqual(was.x)
          expect([b.width, b.height]).toEqual([was.width, was.height])
          for (const [j, o] of after.entries()) {
            if (i === j || !shareWidth(b, o)) continue
            // One is wholly above the other's handle bar.
            expect(b.y + b.height + HANDLE_BAR_HEIGHT <= o.y || o.y + o.height + HANDLE_BAR_HEIGHT <= b.y).toBe(true)
            if (was.y < boxes[j]!.y) expect(b.y).toBeLessThan(o.y)
          }
        }
        expect(arrangeBoxes(after).size).toBe(0)
      }),
      fcRuns(2, 500),
    )
  }, fuzzTimeout(10_000))
})
