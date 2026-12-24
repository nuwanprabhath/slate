// Types for release-artifacts.mjs, so its test imports it under strict TypeScript.
export interface WorkflowRun {
  id: number
  path: string
  event: string
  head_sha: string
  head_branch: string
  head_repository: { full_name: string } | null
  status: string
  conclusion: string | null
}
export interface Release {
  sha: string
  version: string
  repository: string
}
export type Files = Record<string, string>
export interface Manifest {
  format: string
  version: number
  repository: string
  commit: string
  runId: string
  parts: Record<string, Files>
}
export const MANIFEST: string
export const PARTS: string[]
export function partProblems(part: string, names: string[]): string[]
export function isReleasable(run: WorkflowRun, release: Release, workflow?: string, event?: string): boolean
export function hashFiles(dir: string, suffixes: string[]): Files
export function manifest(m: { repository: string; commit: string; runId: string; parts: Record<string, Files> }): Manifest
export function problems(o: { files: Map<string, string>; feeds: Map<string, string>; manifest: Manifest; repository: string; commit: string; version: string; runId: string }): string[]
export function findRun(release: Release, get?: (path: string) => unknown): number | null
