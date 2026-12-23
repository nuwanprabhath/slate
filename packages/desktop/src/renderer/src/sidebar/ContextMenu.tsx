import { Fragment, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export type MenuItem =
  | { label: string; onSelect: () => void; confirm?: boolean; /** A choice: shows a check mark when true. */ checked?: boolean }
  | { swatches: readonly string[]; onPick: (color: string) => void }

export interface MenuState {
  x: number
  y: number
  items: MenuItem[]
}

/** A rule goes above the AI access choices and above a destructive item, so each stands apart from the everyday ones. */
function startsGroup(items: readonly MenuItem[], i: number): boolean {
  const item = items[i]!
  const before = items[i - 1]
  if (before === undefined || !('label' in item)) return false
  return item.confirm === true || (item.checked !== undefined && !('checked' in before && before.checked !== undefined))
}

/** In-app context menu. Destructive items need a second click instead of a blocking dialog. */
export function ContextMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [armed, setArmed] = useState<string | null>(null)
  // When any item is a choice, every label leaves room for the check mark (has-checks) so they all start at one edge.
  const checks = menu.items.some((i) => 'label' in i && i.checked !== undefined)
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('keydown', key)
    }
  }, [onClose])
  // On the body: Glass gives the sidebar a layer of its own, and a menu inside it was drawn under the page.
  return createPortal(
    <div ref={ref} className={checks ? 'context-menu has-checks' : 'context-menu'} style={{ left: menu.x, top: menu.y }} role="menu">
      {menu.items.map((item, i) =>
        'swatches' in item ? (
          <div key={i} className="swatches">
            {item.swatches.map((c) => (
              <button
                key={c}
                type="button"
                className="swatch"
                style={{ background: c }}
                aria-label={`Colour ${c}`}
                onClick={() => {
                  item.onPick(c)
                  onClose()
                }}
              />
            ))}
          </div>
        ) : (
          <Fragment key={i}>
            {startsGroup(menu.items, i) && <div className="menu-rule" role="separator" />}
            <button
              type="button"
              role="menuitem"
              className={item.confirm ? 'menu-item danger' : 'menu-item'}
              onClick={() => {
                if (item.confirm && armed !== item.label) return setArmed(item.label)
                item.onSelect()
                onClose()
              }}
            >
              {item.checked === true && <span className="menu-check">✓ </span>}
              {item.confirm && armed === item.label ? `Click again to ${item.label.toLowerCase()}` : item.label}
            </button>
          </Fragment>
        ),
      )}
    </div>,
    document.body,
  )
}
