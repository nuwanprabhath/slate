import { useState } from 'react'
import { DEFAULT_PALETTE, SURFACES, SURFACE_TOKEN, type PaletteToken, type ThemeSpec } from '../../../shared/theme/spec'
import { CloseIcon, DuplicateIcon, RenameIcon } from '../toolbarIcons'

/** A surface's look: its gradient where the theme gives the sidebar or toolbar one, else its colour. */
function surface(spec: ThemeSpec, token: PaletteToken): string {
  const s = SURFACES.find((n) => SURFACE_TOKEN[n] === token)
  const g = s === undefined ? undefined : spec.surfaces?.[s]?.gradient
  return g === undefined ? colour(spec, token) : `linear-gradient(${String(Math.round(g.angle))}deg, ${colour(spec, g.from)}, ${colour(spec, g.to)})`
}

const colour = (spec: ThemeSpec, t: PaletteToken): string => spec.palette[t] ?? DEFAULT_PALETTE[t]

/** The window in miniature: the frame, two library rows with one open, and a page with a title, text and a link. */
function Preview({ spec }: { spec: ThemeSpec }) {
  // Colours Slate re-serialised (validate.ts), set as style values.
  const bar = (token: PaletteToken, width: string, className = 'theme-line') => <span className={className} style={{ background: colour(spec, token), width }} />
  return (
    <span className="theme-preview" aria-hidden="true" style={{ backgroundColor: colour(spec, 'bg') }}>
      <span className="theme-preview-frame" style={{ background: surface(spec, 'toolbar-bg') }}>
        <span className="theme-preview-side" style={{ background: surface(spec, 'sidebar-bg') }}>
          {bar('accent', '70%')}
          {bar('muted', '88%')}
          {bar('muted', '60%')}
        </span>
        <span className="theme-preview-page" style={{ background: `linear-gradient(${colour(spec, 'page')}, ${colour(spec, 'page')}), ${colour(spec, 'bg')}` }}>
          {bar('text', '52%', 'theme-line title')}
          {bar('muted', '90%')}
          {bar('muted', '74%')}
          {bar('link', '38%')}
        </span>
      </span>
    </span>
  )
}

function describe(spec: ThemeSpec): string {
  const parts: string[] = []
  if (spec.material === 'glass') parts.push('Liquid glass')
  if (spec.texture !== 'none') parts.push(`${spec.texture[0]!.toUpperCase()}${spec.texture.slice(1)} texture`)
  if (spec.effects.some((e) => e.kind === 'gradient-drift')) parts.push('Drift')
  if (spec.effects.some((e) => e.kind === 'grain')) parts.push('Grain')
  return parts.length === 0 ? 'Plain' : parts.join(' · ')
}

export interface ThemeEntry {
  id: string
  spec: ThemeSpec
  saved: boolean
}

/** Every theme as a card with a small picture of the app in it; a click applies it. Saved themes can be renamed and deleted, any can be duplicated. */
export function ThemeGrid({ all, activeId, onChoose, onDuplicate, onRename, onDelete }: {
  all: ThemeEntry[]
  activeId: string
  onChoose: (id: string) => void
  onDuplicate: (t: ThemeEntry) => void
  onRename: (id: string, name: string) => void
  onDelete: (id: string) => void
}) {
  const [renaming, setRenaming] = useState<string | null>(null)
  return (
    <div className="theme-grid" role="list" data-testid="theme-grid">
      {all.map((t) => (
        <div key={t.id} className="theme-card-wrap" role="listitem">
          <button type="button" className="theme-card" data-testid="theme-card" data-theme-id={t.id} data-active={t.id === activeId} onClick={() => onChoose(t.id)}>
            <Preview spec={t.spec} />
            {renaming === t.id ? (
              <input
                className="theme-rename"
                spellCheck={false}
                data-testid="theme-rename-input"
                autoFocus
                defaultValue={t.spec.name}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') {
                    onRename(t.id, e.currentTarget.value)
                    setRenaming(null)
                  } else if (e.key === 'Escape') setRenaming(null)
                }}
                onBlur={() => setRenaming(null)}
              />
            ) : (
              <span className="theme-card-name">{t.spec.name}</span>
            )}
            <span className="theme-card-effects">{describe(t.spec)}</span>
          </button>
          <span className="theme-card-actions">
            <button type="button" data-testid="theme-duplicate" title="Duplicate" aria-label={`Duplicate ${t.spec.name}`} onClick={() => onDuplicate(t)}><DuplicateIcon /></button>
            {t.saved && (
              <>
                <button type="button" data-testid="theme-rename" title="Rename" aria-label={`Rename ${t.spec.name}`} onClick={() => setRenaming(t.id)}><RenameIcon /></button>
                <button type="button" data-testid="theme-delete" title="Delete" aria-label={`Delete ${t.spec.name}`} onClick={() => onDelete(t.id)}><CloseIcon /></button>
              </>
            )}
          </span>
        </div>
      ))}
    </div>
  )
}
