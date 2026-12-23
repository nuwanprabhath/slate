import type { ReactNode, SVGProps } from 'react'

/** Every icon is drawn in the text colour alone; only the two colour buttons' bars carry a colour, because that is what they say. */
function Icon({ children, ...rest }: { children: ReactNode } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  )
}

/** "A" over a bar in the colour the main button applies. */
export function TextColorIcon({ color }: { color: string }) {
  return (
    <Icon>
      <path d="M5.5 13 10 3l4.5 10M7.2 9.5h5.6" />
      <rect x="3" y="15.5" width="14" height="3" rx="0.5" fill={color} stroke="none" />
    </Icon>
  )
}

/** A slanted marker with its nib at the lower left, over a bar in the highlight colour. */
export function HighlightIcon({ color }: { color: string }) {
  return (
    <Icon>
      <path d="m8 11.5 6.5-6.5a1.4 1.4 0 0 1 2 2L10 13.5Z" />
      <path d="m8 11.5-1 1 2 2 1-1M7 12.5 4.5 14h3" />
      <rect x="3" y="15.5" width="14" height="3" rx="0.5" fill={color} stroke="none" />
    </Icon>
  )
}

/** OneNote's "Clear All Formatting": an A with an eraser at its lower right. */
export function ClearFormattingIcon() {
  return (
    <Icon>
      <path d="M3 14 7.5 3 12 14M4.8 10h5.4" />
      <path d="m12 17 4.5-4.5 2 2L14 19h-2l-1-1Z" strokeWidth="1.2" />
    </Icon>
  )
}

export function BulletListIcon() {
  return (
    <Icon>
      {[4, 10, 16].map((y) => (
        <g key={y}>
          <circle cx="4" cy={y} r="1.35" fill="currentColor" stroke="none" />
          <path d={`M8.5 ${y}H17.5`} />
        </g>
      ))}
    </Icon>
  )
}

export function NumberedListIcon() {
  return (
    <Icon>
      <g strokeWidth="1.2">
        <path d="M3 2.5 4 2v4" />
        <path d="M2.8 8.6a1.2 1.2 0 0 1 2.2.6c0 .9-2.2 1.8-2.2 2.8H5" />
        <path d="M2.8 14.2h2l-1 1.3a1.1 1.1 0 1 1-1.1 1.6" />
      </g>
      {[4, 10, 16].map((y) => (
        <path key={y} d={`M8.5 ${y}H17.5`} />
      ))}
    </Icon>
  )
}

/** A 3×3 grid whose header row is filled, as OneNote's Insert Table. */
export function TableIcon() {
  return (
    <Icon strokeWidth="1.4">
      <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
      <path d="M2.5 8h15M2.5 12.25h15M10 8v8.5" />
    </Icon>
  )
}

/** Down for an open or openable menu, right for something folded. */
export function ChevronIcon({ direction = 'down' }: { direction?: 'down' | 'right' }) {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={direction === 'down' ? 'm1.5 3 2.5 2.5L6.5 3' : 'm3 1.5 2.5 2.5L3 6.5'} />
    </svg>
  )
}

/** A 16px icon for buttons that sit beside text (the library's footers, theme cards). */
function SmallIcon({ children }: { children: ReactNode }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  )
}

export function PlusIcon() {
  return (
    <SmallIcon>
      <path d="M8 3.5v9M3.5 8h9" />
    </SmallIcon>
  )
}

/** A folder with a plus: a new section group. */
export function NewGroupIcon() {
  return (
    <SmallIcon>
      <path d="M8 12.5H3.5A1.5 1.5 0 0 1 2 11V4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.8h4.9A1.5 1.5 0 0 1 14 6.3V8M12 9.8v4.4M9.8 12h4.4" />
    </SmallIcon>
  )
}

export function CloseIcon() {
  return (
    <SmallIcon>
      <path d="m4 4 8 8M12 4l-8 8" />
    </SmallIcon>
  )
}

export function DuplicateIcon() {
  return (
    <SmallIcon>
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
      <path d="M10.5 3H4.5A1.5 1.5 0 0 0 3 4.5v6" />
    </SmallIcon>
  )
}

export function RenameIcon() {
  return (
    <SmallIcon>
      <path d="m3 13 .6-2.7 7-7a1.3 1.3 0 0 1 1.9 0l.2.2a1.3 1.3 0 0 1 0 1.9l-7 7Z" />
    </SmallIcon>
  )
}

/** A padlock outline, drawn like the sync status icon. */
export function LockIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4.5" y="9" width="11" height="8" rx="1.5" />
      <path d="M7 9V6.5a3 3 0 0 1 6 0V9" />
    </svg>
  )
}

/** A chevron pointing left (collapse) or right (expand), drawn like ChevronIcon. */
export function SideChevronIcon({ direction }: { direction: 'left' | 'right' }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={direction === 'left' ? 'M6 2 3 5l3 3' : 'm4 2 3 3-3 3'} />
    </svg>
  )
}

/** Three ticked and unticked boxes, drawn like BulletListIcon. */
export function TodoListIcon() {
  return (
    <Icon strokeWidth="1.2">
      {[4, 10, 16].map((y, i) => (
        <g key={y}>
          <rect x="2" y={y - 2} width="4" height="4" rx="1" fill={i === 0 ? 'currentColor' : 'none'} />
          <path d={`M8.5 ${y}H17.5`} strokeWidth="1.5" />
        </g>
      ))}
    </Icon>
  )
}

/** Four lines whose shorter ones sit on the left, in the middle or on the right. */
export function AlignIcon({ align }: { align: 'left' | 'center' | 'right' }) {
  const short = (y: number) => (align === 'left' ? `M3 ${y}H12` : align === 'center' ? `M5.5 ${y}H14.5` : `M8 ${y}H17`)
  return (
    <Icon>
      <path d={`M3 4H17M3 12H17${short(8)}${short(16)}`} />
    </Icon>
  )
}

/** "x" with a small 2 below (subscript) or above (superscript) it. */
export function ScriptIcon({ position }: { position: 'sub' | 'super' }) {
  return (
    <Icon>
      <path d="M3 6.5 10 14.5M10 6.5 3 14.5" />
      <path
        d={position === 'sub' ? 'M12.6 13.6a1.5 1.5 0 0 1 2.9.5c0 1.1-2.9 2-2.9 3.4h3' : 'M12.6 3.6a1.5 1.5 0 0 1 2.9.5c0 1.1-2.9 2-2.9 3.4h3'}
        strokeWidth="1.2"
      />
    </Icon>
  )
}

/** A paint brush: the format painter. */
export function FormatPainterIcon() {
  return (
    <Icon>
      <rect x="3" y="2.5" width="12" height="5" rx="1" />
      <path d="M15 5h2v4.5h-7V12" />
      <path d="M8.8 12h2.4v5.5a1.2 1.2 0 0 1-2.4 0Z" fill="currentColor" />
    </Icon>
  )
}

/** Strikethrough: an S struck through, drawn so it lines up with the other menu icons. */
export function StrikeIcon() {
  return (
    <Icon>
      <path d="M13.5 6.2c-.5-1.1-1.8-1.9-3.5-1.9-2.1 0-3.5 1.1-3.5 2.6 0 1.2.8 1.9 2.2 2.4M12.3 11.5c.8.5 1.2 1.1 1.2 1.9 0 1.5-1.5 2.6-3.6 2.6-1.8 0-3.2-.8-3.8-2" />
      <path d="M3.5 10h13" />
    </Icon>
  )
}

/** "</>" drawn, not typed: as text it is as wide as the system font makes it (39 px on Linux, 31 on macOS). */
export function InlineCodeIcon() {
  return (
    <Icon>
      <path d="M6.5 6L2.5 10L6.5 14" />
      <path d="M13.5 6L17.5 10L13.5 14" />
      <path d="M11.5 4.5L8.5 15.5" />
    </Icon>
  )
}

/** "{ }" drawn, not typed, for the same reason as InlineCodeIcon (33 px as text on Linux). */
export function CodeBlockIcon() {
  return (
    <Icon>
      <path d="M7.5 3.5C5.5 3.5 5.5 4.5 5.5 6.5V8.5C5.5 9.5 4.5 10 3.5 10C4.5 10 5.5 10.5 5.5 11.5V13.5C5.5 15.5 5.5 16.5 7.5 16.5" />
      <path d="M12.5 3.5C14.5 3.5 14.5 4.5 14.5 6.5V8.5C14.5 9.5 15.5 10 16.5 10C15.5 10 14.5 10.5 14.5 11.5V13.5C14.5 15.5 14.5 16.5 12.5 16.5" />
    </Icon>
  )
}
