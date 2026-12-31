import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { PageDoc, type BoxState, type NotebookDoc, type RecoveredPage } from '@slate/core'
import { pageDocId, renderStaticHtml, schema } from '@slate/editor'
import { findCopy, saveRecovered, type Copy } from './saveRecovered'
import './recover.css'

const count = (n: number, one: string, many: string): string => (n === 1 ? `1 ${one}` : `${n} ${many}`)

/** What could not be read, one sentence each. */
function losses(r: RecoveredPage): string[] {
  return [
    ...(r.unreadable > 0 ? [`${count(r.unreadable, 'box', 'boxes')} could not be read.`] : []),
    ...(r.leftOut > 0 ? [`${count(r.leftOut, 'stored change', 'stored changes')} could not be read. Edits made after ${r.leftOut === 1 ? 'it' : 'them'} may be missing.`] : []),
    ...(r.twice > 0 ? [`${count(r.twice, 'box is', 'boxes are')} shown twice: the latest text that could be read, and the text without the unreadable change.`] : []),
    ...(r.gaveUp ? ['Slate stopped looking after many unreadable changes, so there may be more.'] : []),
  ]
}

function ReadOnlyBox({ page, box }: { page: PageDoc; box: BoxState }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    let shown: Node | string | null
    try {
      shown = renderStaticHtml(schema, page.doc, box.contentId, document)
    } catch {
      shown = 'This box cannot be shown here.'
    }
    ref.current!.replaceChildren(...(shown === null ? [] : [shown]))
  }, [page, box])
  // A link would lead the window away from the notes; it opens from the saved page.
  return <div ref={ref} className="slate-box-content recovered-box" data-testid="recovered-box" style={{ width: box.width }} onClick={(e) => e.preventDefault()} />
}

export const CannotOpen = () => (
  <div className="recovered">
    <div className="recovered-notice" role="status" data-testid="recovered-notice">
      <h2>Slate could not open this page</h2>
      <p>It is still stored. Restart Slate and open it again.</p>
    </div>
  </div>
)

/** Shown in place of a page that does not open: what can be read of it, what cannot, and a way to keep it. */
export function RecoveredView({ nb, pageId, onOpen }: { nb: NotebookDoc; pageId: string; onOpen: (id: string) => void }) {
  const [result, setResult] = useState<RecoveredPage | 'failed' | null>(null)
  const [saved, setSaved] = useState<Copy | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    let current = true
    window.slate.docs.recover(pageDocId(pageId)).then(
      (r) => current && setResult(r),
      () => current && setResult('failed'),
    )
    return () => {
      current = false
    }
  }, [pageId])

  const bytes = result !== null && result !== 'failed' ? result.page : null
  const page = useMemo(() => (bytes ? PageDoc.fromUpdates([bytes]) : null), [bytes])
  // No heights here to lay the boxes out by, so they follow each other in reading order.
  const boxes = useMemo(() => page?.listBoxes().sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z) ?? [], [page])

  if (result === null)
    return (
      <div className="recovered">
        <p className="recovered-notice" role="status">
          Reading what can be read of this page…
        </p>
      </div>
    )
  if (result === 'failed' || !result.damaged) return <CannotOpen />

  const copy = saved ?? findCopy(nb, pageId)
  const save = () => {
    if (!bytes || saving) return
    setSaving(true)
    setError(false)
    saveRecovered(nb, pageId, bytes, window.slate.docs)
      .then(setSaved, () => setError(true))
      .finally(() => setSaving(false))
  }
  return (
    <div className="slate-scroll recovered" data-testid="recovered">
      <div className="recovered-notice" role="status" data-testid="recovered-notice">
        <h2>This page cannot be opened for editing</h2>
        <p>
          It holds a change that Slate cannot read. {bytes ? 'What could be read is below, for reading only.' : 'Nothing on it could be read.'} The page itself stays stored as it is.
        </p>
        {(bytes ? losses(result) : []).map((line) => (
          <p key={line} className="recovered-loss">
            {line}
          </p>
        ))}
        {bytes && <p className="recovered-loss">In the new page every box starts out private, hidden from AI agents, as Slate cannot tell which ones were. The lock on a box changes that.</p>}
        {copy && <p data-testid="recovered-saved">{saved ? `Saved as “${copy.title}”.` : `“${copy.title}” is already in this section.`}</p>}
        {error && (
          <p className="recovered-error" role="alert">
            The new page could not be saved. Nothing was changed.
          </p>
        )}
        <div className="recovered-actions">
          {copy && (
            <button type="button" className="btn primary" data-testid="recovered-open" onClick={() => onOpen(copy.id)}>
              Open it
            </button>
          )}
          {bytes && !saved && (
            <button type="button" className={copy ? 'btn' : 'btn primary'} data-testid="recovered-save" disabled={saving} onClick={save}>
              {copy ? 'Save another copy' : 'Save as a new page'}
            </button>
          )}
        </div>
      </div>
      {page && boxes.map((box) => <ReadOnlyBox key={box.id} page={page} box={box} />)}
    </div>
  )
}
