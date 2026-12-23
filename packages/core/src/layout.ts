export interface BoxRect {
  id: string
  x: number
  y: number
  width: number
  height: number
}

function overlapsX(a: BoxRect, b: BoxRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width
}

/**
 * When box `grownId` grows from `oldHeight` to `newHeight`, every box that sits at or below
 * its old bottom edge and overlaps it horizontally moves down by the growth delta. Pushed
 * boxes push the boxes under them in turn. Shrinking never pulls boxes up.
 * Returns the new y for every moved box.
 */
export function computePush(boxes: BoxRect[], grownId: string, oldHeight: number, newHeight: number): Map<string, number> {
  const moved = new Map<string, number>()
  const delta = newHeight - oldHeight
  const grown = boxes.find((b) => b.id === grownId)
  if (delta <= 0 || !grown) return moved

  const queue: Array<{ rect: BoxRect; bottom: number }> = [{ rect: grown, bottom: grown.y + oldHeight }]
  while (queue.length > 0) {
    const pusher = queue.shift()!
    for (const b of boxes) {
      if (b.id === grownId || moved.has(b.id)) continue
      if (b.y >= pusher.bottom && overlapsX(pusher.rect, b)) {
        moved.set(b.id, b.y + delta)
        queue.push({ rect: b, bottom: b.y + b.height })
      }
    }
  }
  return moved
}

/**
 * Imported pages keep the source app's coordinates, but Slate renders text taller, so a box can
 * run into the one below it. Walks the boxes top to bottom and moves a box down until it clears
 * every earlier box that overlaps it horizontally, leaving `gap` between them. Earlier boxes count
 * at their moved position, so moves cascade down a column. Boxes only ever move down.
 * Returns the new y for every box that moved.
 */
export function settleOverlaps(boxes: BoxRect[], gap = 12): Map<string, number> {
  const moved = new Map<string, number>()
  const placed: BoxRect[] = []
  for (const box of [...boxes].sort((a, b) => a.y - b.y || a.x - b.x)) {
    let y = box.y
    for (const above of placed) {
      if (overlapsX(above, box) && above.y + above.height > box.y - gap) y = Math.max(y, above.y + above.height + gap)
    }
    if (y !== box.y) moved.set(box.id, y)
    placed.push({ ...box, y })
  }
  return moved
}

function overlaps(a: BoxRect, b: BoxRect): boolean {
  return overlapsX(a, b) && overlapsY(a, b)
}

/** Whether any two boxes overlap (touching edges do not count). */
export function hasOverlaps(boxes: BoxRect[]): boolean {
  return boxes.some((a, i) => boxes.some((b, j) => i < j && overlaps(a, b)))
}

/**
 * Height of the handle bar drawn above a box's top edge. Mirrors `.slate-box-bar` (`height` and
 * `top`) in packages/editor/src/canvas.css.
 */
export const HANDLE_BAR_HEIGHT = 18

/** How far apart two left edges may be and still be meant as one column. */
const COLUMN_TOLERANCE = 120

function overlapsY(a: BoxRect, b: BoxRect): boolean {
  return a.y < b.y + b.height && b.y < a.y + a.height
}

/** Whether `box`, moved to `anchor`, belongs to the column of `members`. */
function joins(box: BoxRect, anchor: number, members: BoxRect[]): boolean {
  if (box.x - anchor > COLUMN_TOLERANCE) return false
  // Boxes side by side (level with each other, sharing no width) are a layout, not a crooked column.
  if (members.some((m) => overlapsY(m, box) && !overlapsX(m, box))) return false
  return members.some((m) => {
    const shared = Math.min(anchor + m.width, box.x + box.width) - Math.max(anchor, box.x)
    return shared >= Math.min(m.width, box.width) / 2
  })
}

/**
 * Gives boxes that almost share a left edge the leftmost one. Offsets are measured from that
 * anchor only, so a staircase of boxes cannot chain across the page. Returns whether any moved.
 */
function alignColumns(boxes: BoxRect[]): boolean {
  const columns: Array<{ anchor: number; members: BoxRect[] }> = []
  const joined: Array<[BoxRect, number]> = []
  for (const box of [...boxes].sort((a, b) => a.x - b.x || a.y - b.y)) {
    const column = columns.findLast((c) => joins(box, c.anchor, c.members))
    if (!column) columns.push({ anchor: box.x, members: [box] })
    else {
      column.members.push(box)
      if (box.x !== column.anchor) joined.push([box, column.anchor])
    }
  }
  // Moved only now: the side-by-side test above reads the positions as they are.
  for (const [box, x] of joined) box.x = x
  return joined.length > 0
}

/**
 * Moves each box down until it is `gap` below every earlier one (in reading order) it shares width
 * with; one that already clears them all by the handle bar stays. Returns whether any moved.
 */
function clearBars(inOrder: BoxRect[], gap: number): boolean {
  const clearance = Math.min(gap, HANDLE_BAR_HEIGHT)
  let changed = false
  for (const [i, box] of inOrder.entries()) {
    let bottom = -Infinity
    for (let j = 0; j < i; j++) {
      const above = inOrder[j]!
      if (overlapsX(above, box)) bottom = Math.max(bottom, above.y + above.height)
    }
    if (box.y >= bottom + clearance) continue
    box.y = bottom + gap
    changed = true
  }
  return changed
}

/**
 * "Re-arrange boxes": lines up the left edges of boxes stacked in a column, then moves boxes down
 * until no body or handle bar is covered, keeping the reading order (y, then x). Widths never
 * change and no box moves up or right. Returns the new x and/or y of every box that moved.
 */
export function arrangeBoxes(boxes: BoxRect[], gap = 24): Map<string, { x?: number; y?: number }> {
  // Reading order as the page has it now; `placed` keeps it while the boxes move.
  const from = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x)
  const placed = from.map((b) => ({ ...b }))
  // Moving down can put a box in reach of a column it ran beside before, so both passes repeat
  // until neither changes anything: a second "Re-arrange" must find nothing to do. It ends because
  // x only ever takes a smaller value from the page and, x settled, y is final after one pass.
  for (let changed = true; changed; ) {
    const aligned = alignColumns(placed)
    changed = clearBars(placed, gap) || aligned
  }
  const moved = new Map<string, { x?: number; y?: number }>()
  for (const [i, { id, x, y }] of placed.entries()) {
    const was = from[i]!
    if (x !== was.x || y !== was.y) moved.set(id, { ...(x === was.x ? {} : { x }), ...(y === was.y ? {} : { y }) })
  }
  return moved
}
