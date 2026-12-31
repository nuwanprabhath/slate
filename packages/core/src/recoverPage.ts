import { LoroDoc } from 'loro-crdt'
import { importParts } from './importParts'
import { noteLoroError } from './loroFaults'
import { PageDoc, type BoxState } from './page'
import type { PMJSON } from './plaintext'

/** What could be read of a page that does not open. Counts only: the text is in `page`. */
export interface RecoveredPage {
  /** False when the whole page reads: whatever kept it from opening, it was not what is stored. */
  damaged: boolean
  /** A new page document holding every box that could be read, each marked private; null when none could. */
  page: Uint8Array | null
  /** Boxes known to be on the page that could not be read. */
  unreadable: number
  /** Stored changes that could not be read together with the others. Edits built on them may be missing. */
  leftOut: number
  /** Boxes that are in `page` twice, because the two ways of reading them differ. */
  twice: number
  /** The search was cut short: more may be readable than was found. */
  gaveUp: boolean
}

export const WITHOUT_CHANGE = 'Without the change Slate could not read:'
export const NOT_IN_LATEST = 'Not on the latest version of the page Slate could read:'

/**
 * Failed reads allowed to each of the three searches below, so that none leaves the next without. Each costs some of
 * Loro's memory for good and counts towards `loroIsWorn`, so whoever goes on using Loro afterwards runs this where it
 * has an instance of its own.
 */
const MAX_FAILURES = 30

/** Far deeper than anyone nests a list, and well within what a window can draw. */
const MAX_DEPTH = 200

function tooDeep(content: PMJSON | null): boolean {
  let level = content?.content ?? []
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > MAX_DEPTH) return true
    level = level.flatMap((node) => node.content ?? [])
  }
  return false
}

/** A number a damaged change may have left as anything, within what a page can show. */
const within = (n: number, min: number, max: number): number => (Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min)

type Boxes = Map<string, { box: BoxState; content: PMJSON | null }>

/**
 * Reads what can still be read of a page that does not open. `parts` are its stored rows, and are only read. No one
 * way of reading gets everything: box by box from all the rows that load gives the latest text, but not a box that a
 * damaged change broke; without that change such a box reads, but edits built on the change are missing. So both are
 * done, and a box on which they differ is given both ways.
 */
export function recoverPage(parts: readonly Uint8Array[], maxFailures = MAX_FAILURES): RecoveredPage {
  let failures = 0
  let allowed = maxFailures
  let gaveUp = false
  /** `read` on a doc of its own, since a doc that failed inside Loro cannot be used again; undefined when it fails. */
  const withRows = <T>(rows: readonly Uint8Array[], read: (page: PageDoc) => T): T | undefined => {
    if (failures >= allowed) {
      gaveUp = true
      return undefined
    }
    const doc = new LoroDoc()
    try {
      importParts(doc, rows)
      return read(new PageDoc(doc))
    } catch (err) {
      failures++
      noteLoroError(err)
      return undefined
    } finally {
      try {
        doc.free()
      } catch {
        // The read that failed left it borrowed.
      }
    }
  }
  /**
   * Undefined for a box whose content is not a box's content at all (`boxContent` calls that empty, as it is to an
   * editor), or is nested too deep to be drawn.
   */
  const readBox = (page: PageDoc, id: string) => {
    const box = page.copyBox(id) && page.getBox(id)
    if (!box) return undefined
    const content = page.boxContent(id)
    return tooDeep(content) ? undefined : { box, content }
  }
  const allBoxes = (page: PageDoc): Boxes =>
    new Map(
      page.boxIds().map((id) => {
        const found = readBox(page, id)
        if (!found) throw new Error('A box that cannot be shown')
        return [id, found]
      }),
    )

  const whole = withRows(parts, allBoxes)
  if (whole) return { damaged: false, page: null, unreadable: 0, leftOut: 0, twice: 0, gaveUp: false }

  /** The rows that read together, as `read` has it. Damaged rows are few, so a group that fails is halved. */
  const together = <T>(rows: readonly Uint8Array[], read: (page: PageDoc) => T): { kept: Uint8Array[]; found: T | undefined } => {
    let kept: Uint8Array[] = []
    let found: T | undefined
    const add = (group: readonly Uint8Array[]): void => {
      if (group.length === 0) return
      const all = withRows([...kept, ...group], read)
      if (all !== undefined) {
        kept = [...kept, ...group]
        found = all
      } else if (group.length > 1) {
        const half = group.length >> 1
        add(group.slice(0, half))
        add(group.slice(half))
      }
    }
    add(rows)
    return { kept, found }
  }

  const loaded = together(parts, (page) => page.boxIds())
  allowed = failures + maxFailures
  const ids = loaded.found ?? []
  const latest: Boxes = new Map()
  const unreadable = new Set<string>()
  for (let next = 0; next < ids.length; next++) {
    // One doc for as many boxes as it lasts, and a new one after a box that fails.
    withRows(loaded.kept, (page) => {
      for (; next < ids.length; next++) {
        const id = ids[next]!
        const found = readBox(page, id)
        if (found) latest.set(id, found)
        else unreadable.add(id)
      }
    })
    if (next < ids.length) unreadable.add(ids[next]!)
  }
  allowed = failures + maxFailures
  const { kept, found: without = new Map() as Boxes } = unreadable.size === 0 ? { kept: loaded.kept } : together(loaded.kept, allBoxes)

  const out = new PageDoc()
  let count = 0
  let twice = 0
  const put = ({ box, content }: { box: BoxState; content: PMJSON | null }, label?: string): void => {
    const blocks = content?.content ?? []
    const height = box.height === undefined ? {} : { height: within(box.height, 1, 20_000) }
    const first: PMJSON[] = label === undefined ? [] : [{ type: 'paragraph', content: [{ type: 'text', text: label }] }]
    // Private whatever it says itself: the change that made it private may be the one that cannot be read.
    out.addBoxCopies([{ x: within(box.x, 0, 50_000), y: within(box.y, 0, 1_000_000), width: within(box.width, 120, 5000), ...height, private: true, content: [...first, ...blocks] }])
    count++
  }
  const back = (boxes: Boxes) => [...boxes.values()].sort((a, b) => a.box.z - b.box.z || (a.box.id < b.box.id ? -1 : 1))
  for (const found of back(latest)) put(found)
  for (const found of back(without)) {
    const { id } = found.box
    const other = [...latest.values()].find((l) => l.box.id === id)
    if (other) {
      if (JSON.stringify(other.content) === JSON.stringify(found.content)) continue
      twice++
      put(found, WITHOUT_CHANGE)
    } else put(found, unreadable.has(id) ? undefined : NOT_IN_LATEST)
    unreadable.delete(id)
  }
  // Two versions of a box lie on the same spot: the editor moves them apart once it knows their heights.
  if (twice > 0) out.setNeedsLayout(true)
  const page = count === 0 ? null : out.doc.export({ mode: 'snapshot' })
  out.doc.free()
  return { damaged: true, page, unreadable: unreadable.size, leftOut: parts.length - kept.length, twice, gaveUp }
}
