// Types for release.mjs, so its test imports it under strict TypeScript.
export interface Facts {
  sha: string
  branch: string
  dirty: boolean
  rootVersion: string
  desktopVersion: string
  heading: { version: string; dated: boolean } | null
  tagged: string | null
  fastForward: boolean
  candidates: boolean
  deferSet: boolean
  cadence: string | null
  guards: string | null
}
export interface Run {
  id: number
  status: string
  conclusion: string | null
  html_url: string
}
export interface Job {
  name: string
  status: string
  conclusion: string | null
  steps?: unknown[]
}
export const MAX_REQUEUES: number
export function newestHeading(changelog: string): { version: string; dated: boolean } | null
export function refusals(facts: Facts): string[]
export function runVerdict(run: Pick<Run, 'conclusion'>, jobs: Job[]): { state: 'passed' | 'requeue' | 'failed'; jobs?: string[] }
export function follow(o: { what: string; find: () => Run | null | undefined; jobsOf: (run: Run) => Job[] | null; requeue: (run: Run) => void; wait: () => Promise<void>; log: (line: string) => void; status?: (line: string) => void }): Promise<string | null>
export type MacState = 'passed' | 'failed' | 'dropped' | 'waiting'
export type Here = 'working' | 'passed' | 'failed' | null
export function macNext(github: MacState, here: Here, requeues: number): 'stop' | 'done' | 'sign' | 'ask again' | 'wait' | 'give up'
export function followMac(o: {
  look: () => { state: MacState; run?: Run; jobs?: string[] } | null
  here: { state: Here }
  requeue: (run: Run) => void
  sign: () => Promise<string | null>
  stopHere: () => void
  wait: () => Promise<void>
  log: (line: string) => void
}): Promise<string | null>
export function confirmed(version: string, ask: () => Promise<string>): Promise<boolean>
export function missingAssets(names: string[]): string[]
export function keepAwake(command?: string, args?: string[]): void
