import { describe, expect, it } from 'vitest'
import { arrangeBoxes, hasOverlaps, type BoxRect } from '../src/layout'

const box = (id: string, x: number, y: number, width: number, height: number): BoxRect => ({ id, x, y, width, height })

function apply(boxes: BoxRect[], moved: ReturnType<typeof arrangeBoxes>): BoxRect[] {
  return boxes.map((b) => ({ ...b, ...moved.get(b.id) }))
}

const overlap = (a: BoxRect, b: BoxRect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

function anyOverlap(boxes: BoxRect[]): boolean {
  return boxes.some((a, i) => boxes.some((b, j) => i < j && overlap(a, b)))
}

describe('arrangeBoxes', () => {
  it('leaves a layout without overlaps untouched, even boxes closer than the gap', () => {
    const boxes = [box('a', 0, 0, 200, 100), box('b', 0, 118, 200, 50), box('c', 300, 0, 100, 400)]
    expect(arrangeBoxes(boxes).size).toBe(0)
  })

  it('moves an overlapping box down below the other with the gap, in line with it', () => {
    const boxes = [box('a', 0, 0, 200, 100), box('b', 50, 40, 200, 50)]
    const moved = arrangeBoxes(boxes)
    expect(moved).toEqual(new Map([['b', { x: 0, y: 124 }]]))
  })

  it('honours a custom gap', () => {
    expect(arrangeBoxes([box('a', 0, 0, 200, 100), box('b', 0, 50, 200, 50)], 0)).toEqual(new Map([['b', { y: 100 }]]))
  })

  it('moves the later box in (y, x) order, never the earlier one', () => {
    const boxes = [box('b', 100, 10, 200, 50), box('a', 0, 10, 200, 50)]
    expect(arrangeBoxes(boxes)).toEqual(new Map([['b', { x: 0, y: 84 }]]))
  })

  it('cascades a chain of overlaps down a column', () => {
    const boxes = [box('a', 0, 0, 200, 100), box('b', 0, 50, 200, 100), box('c', 0, 120, 200, 100)]
    const moved = arrangeBoxes(boxes)
    expect(moved.get('b')).toEqual({ y: 124 })
    expect(moved.get('c')).toEqual({ y: 248 })
  })

  it('does not move a box that only overlaps after it would be moved into it: it clears all placed boxes', () => {
    // b moves below a and lands on c's spot, so it must clear c too (c is placed first: it is higher), so it settles below c.
    const boxes = [box('a', 0, 0, 200, 100), box('c', 300, 40, 200, 100), box('b', 150, 50, 200, 50)]
    const after = apply(boxes, arrangeBoxes(boxes))
    expect(anyOverlap(after)).toBe(false)
    expect(after.find((b) => b.id === 'b')!.y).toBe(164)
  })

  it('preserves the vertical order of boxes', () => {
    const boxes = [box('a', 0, 0, 200, 100), box('b', 10, 20, 200, 30), box('c', 20, 40, 200, 30)]
    const after = apply(boxes, arrangeBoxes(boxes))
    const ys = Object.fromEntries(after.map((b) => [b.id, b.y]))
    expect(ys.a!).toBeLessThan(ys.b!)
    expect(ys.b!).toBeLessThan(ys.c!)
  })

  it('only ever moves boxes down or left and keeps every size', () => {
    const boxes = [box('a', 0, 30, 200, 100), box('b', 100, 0, 200, 100)]
    const moved = arrangeBoxes(boxes)
    for (const after of apply(boxes, moved)) {
      const before = boxes.find((b) => b.id === after.id)!
      expect(after.y).toBeGreaterThanOrEqual(before.y)
      expect(after.x).toBeLessThanOrEqual(before.x)
      expect([after.width, after.height]).toEqual([before.width, before.height])
    }
  })

  it('leaves no overlap among many random boxes and is stable on a second run', () => {
    let seed = 7
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    const boxes = Array.from({ length: 200 }, (_, i) => box(`b${String(i)}`, Math.floor(rnd() * 1500), Math.floor(rnd() * 3000), 120 + Math.floor(rnd() * 400), 20 + Math.floor(rnd() * 300)))
    const after = apply(boxes, arrangeBoxes(boxes))
    expect(anyOverlap(after)).toBe(false)
    expect(arrangeBoxes(after).size).toBe(0)
  })

  it('leaves boxes side by side that touch, and clears the handle bar of one touching from below', () => {
    const boxes = [box('a', 0, 0, 100, 100), box('b', 100, 0, 100, 100), box('c', 0, 100, 100, 10)]
    expect(arrangeBoxes(boxes)).toEqual(new Map([['c', { y: 124 }]]))
  })
})

describe('arrangeBoxes and handle bars', () => {
  it('counts the bar above a box as part of it: anything closer than it moves to 24px below', () => {
    expect(arrangeBoxes([box('a', 0, 0, 200, 100), box('b', 0, 117, 200, 50)])).toEqual(new Map([['b', { y: 124 }]]))
    expect(arrangeBoxes([box('a', 0, 0, 200, 100), box('b', 0, 118, 200, 50)]).size).toBe(0)
  })

  it('ignores bars of boxes that share no width', () => {
    expect(arrangeBoxes([box('a', 0, 0, 200, 100), box('b', 200, 101, 200, 50)]).size).toBe(0)
  })

  it('clears the lowest of several boxes above in one move', () => {
    const boxes = [box('a', 0, 0, 100, 100), box('b', 300, 0, 100, 200), box('wide', 0, 110, 400, 50)]
    expect(arrangeBoxes(boxes).get('wide')).toEqual({ y: 224 })
  })
})

describe('arrangeBoxes columns', () => {
  it('lines up left edges within 120px of the leftmost, also for boxes that do not overlap', () => {
    const boxes = [box('a', 140, 0, 400, 50), box('b', 100, 200, 400, 50), box('c', 220, 400, 400, 50)]
    expect(arrangeBoxes(boxes)).toEqual(new Map([['a', { x: 100 }], ['c', { x: 100 }]]))
  })

  it('measures from the anchor, so offsets do not chain', () => {
    const boxes = [box('a', 0, 0, 400, 50), box('b', 100, 200, 400, 50), box('c', 200, 400, 400, 50)]
    expect(arrangeBoxes(boxes)).toEqual(new Map([['b', { x: 0 }]]))
  })

  it('leaves a box more than 120px off where it is', () => {
    expect(arrangeBoxes([box('a', 0, 0, 400, 50), box('b', 121, 200, 400, 50)]).size).toBe(0)
  })

  it('keeps separate columns', () => {
    const boxes = [box('a', 0, 0, 200, 50), box('b', 300, 0, 200, 50), box('c', 30, 100, 200, 50), box('d', 310, 100, 200, 50)]
    expect(arrangeBoxes(boxes)).toEqual(new Map([['c', { x: 0 }], ['d', { x: 300 }]]))
  })

  it('keeps boxes placed side by side', () => {
    expect(arrangeBoxes([box('a', 0, 0, 80, 100), box('b', 100, 20, 80, 100)]).size).toBe(0)
    // Narrow neighbours under a wide box: the right one is not pulled under the left one.
    const under = [box('wide', 0, 0, 200, 50), box('left', 0, 100, 90, 50), box('right', 100, 100, 90, 50)]
    expect(arrangeBoxes(under).size).toBe(0)
  })

  it('needs a meaningful shared width, not a sliver', () => {
    expect(arrangeBoxes([box('a', 0, 0, 130, 50), box('b', 110, 200, 130, 50)]).size).toBe(0)
  })

  it('pushes a box down when lining it up puts it under a neighbour', () => {
    const boxes = [box('side', 0, 0, 90, 300), box('a', 100, 0, 200, 50), box('b', 60, 100, 200, 50)]
    const after = apply(boxes, arrangeBoxes(boxes))
    expect(anyOverlap(after)).toBe(false)
    expect(arrangeBoxes(after).size).toBe(0)
  })
})

describe('hasOverlaps', () => {
  it('is true only when two boxes overlap', () => {
    expect(hasOverlaps([box('a', 0, 0, 100, 100)])).toBe(false)
    expect(hasOverlaps([box('a', 0, 0, 100, 100), box('b', 100, 0, 100, 100)])).toBe(false)
    expect(hasOverlaps([box('a', 0, 0, 100, 100), box('b', 99, 99, 100, 100)])).toBe(true)
  })
})
