import type { ReactNode } from 'react'

const PATHS: Record<string, ReactNode> = {
  autocorrect: <path d="M2.5 11.5 5.5 4l3 7.5M3.5 9h4M9.5 12.2l1.8 1.8 3-3.8" />,
  appearance: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5v11a5.5 5.5 0 0 0 0-11Z" fill="currentColor" />
    </>
  ),
  sync: <path d="M13 6.5A5.3 5.3 0 0 0 3.6 5M3 9.5A5.3 5.3 0 0 0 12.4 11M3.4 2.4V5H6M12.6 13.6V11H10" />,
  general: (
    <>
      <path d="M2.5 5h6M12 5h1.5M2.5 11H4M7.5 11h6" />
      <circle cx="10.2" cy="5" r="1.7" />
      <circle cx="5.8" cy="11" r="1.7" />
    </>
  ),
  security: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </>
  ),
  privacy: (
    <>
      <path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8Z" />
      <circle cx="8" cy="8" r="1.8" />
    </>
  ),
  updates: <path d="M8 2.5v7.2M5 7l3 3 3-3M3 13.2h10" />,
  diagnostics: <path d="M1.8 8.2h2.7L6.3 3.5l3.2 9 1.8-4.3h2.9" />,
}

/** The picture beside a section's name in the settings list; a section without one keeps the space, so the names line up. */
export function SectionIcon({ id }: { id: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[id]}
    </svg>
  )
}
