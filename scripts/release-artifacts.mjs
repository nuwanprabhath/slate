#!/usr/bin/env node
// Ties a release to the one CI run that tested and built it (docs/release/fast-release/README.md).
//
//   find <commit> <version>       print `run-id=<id>`: the CI run that passed on this commit and holds its packages
//   hash <dir> <suffix...>        print `files=<json>`: the SHA-256 of each file in <dir> with one of these suffixes
//   manifest <out>                write the manifest from the FILES_* job outputs (CI's `seal` job)
//   check <dir> <manifest> <commit> <version> <run id>
//                                 refuse a <dir> that is not, byte for byte, what that run's jobs reported
//
// Node's own modules only: release.yml runs `check` in the job that holds the signing keys.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MANIFEST = 'release-manifest'
export const PARTS = ['linux-x64', 'darwin-arm64', 'sbom', 'evidence']
const REQUIRED = {
  'linux-x64': [/\.deb$/, /\.AppImage$/, /^latest-linux\.yml$/],
  'darwin-arm64': [/\.dmg$/, /\.zip$/, /^latest-mac\.yml$/],
  sbom: [/^slate-sbom\.cdx\.json$/],
  evidence: [/^traceability-evidence\.json$/],
}
/** What a part may hold besides: the blockmap of a package it built. */
const OPTIONAL = { 'darwin-arm64': [/\.(?:dmg|zip)\.blockmap$/] }

/** The files a part names that are not its to build: the SBOM and evidence jobs run npm code, and must not add a package. */
const foreign = (part, names) => names.filter((n) => ![...REQUIRED[part], ...(OPTIONAL[part] ?? [])].some((re) => re.test(n)))

/** What is wrong with the names a part's job reported, one line each: a package it lacks, a file it does not build. */
export function partProblems(part, names) {
  const missing = REQUIRED[part].filter((re) => !names.some((n) => re.test(n)))
  const extra = foreign(part, names)
  return [
    ...(missing.length > 0 ? [`the ${part} job reported no ${missing.map(String).join(', ')}`] : []),
    ...(extra.length > 0 ? [`the ${part} job reported ${extra.join(', ')}, which it does not build`] : []),
  ]
}

/**
 * Whether a release of `version` may stand on this run: ci.yml, started by a push of exactly this commit to
 * release/<version> in this repository, finished and green. A pull request's run never counts: anyone can start one.
 * mac-half.mjs asks the same of the runs that make the macOS half.
 */
export function isReleasable(run, { sha, version, repository }, workflow = 'ci.yml', event = 'push') {
  return run.path === `.github/workflows/${workflow}`
    && run.event === event
    && run.head_sha === sha
    && run.head_branch === `release/${version}`
    && run.head_repository?.full_name === repository
    && run.status === 'completed'
    && run.conclusion === 'success'
}

/** The SHA-256 of each file in `dir` whose name ends in one of `suffixes`; every suffix must match one. */
export function hashFiles(dir, suffixes) {
  const names = readdirSync(dir).filter((n) => suffixes.some((s) => n.endsWith(s))).sort()
  const unmatched = suffixes.filter((s) => !names.some((n) => n.endsWith(s)))
  if (unmatched.length > 0) throw new Error(`no file in ${dir} ends in ${unmatched.join(', ')}`)
  return Object.fromEntries(names.map((n) => [n, createHash('sha256').update(readFileSync(join(dir, n))).digest('hex')]))
}

/** The manifest: what each job that made a release file says it made, for which commit and run. */
export function manifest({ repository, commit, runId, parts }) {
  for (const part of PARTS) {
    const found = partProblems(part, Object.keys(parts[part] ?? {}))
    if (found.length > 0) throw new Error(found.join('\n'))
  }
  return { format: 'slate-release-manifest', version: 1, repository, commit, runId, parts }
}

/**
 * What is wrong with the files to be signed (name → SHA-256), one line each; empty when they are exactly the
 * manifest's and the manifest is this release's.
 */
export function problems({ files, feeds, manifest: m, repository, commit, version, runId }) {
  const out = []
  if (m.format !== 'slate-release-manifest' || m.version !== 1) return ['not a release manifest']
  if (m.repository !== repository) out.push(`the manifest is for ${m.repository}, not ${repository}`)
  if (m.commit !== commit) out.push(`the manifest is for commit ${m.commit}, not ${commit}`)
  if (m.runId !== runId) out.push(`the manifest is from run ${m.runId}, not ${runId}`)
  const expected = new Map()
  for (const part of PARTS) {
    const entries = Object.entries(m.parts?.[part] ?? {})
    for (const re of REQUIRED[part]) if (!entries.some(([n]) => re.test(n))) out.push(`${part}: no file matches ${String(re)}`)
    for (const name of foreign(part, entries.map(([n]) => n))) out.push(`${part}: ${name} is not a file that job builds`)
    for (const [name, sha256] of entries) {
      if (expected.has(name)) out.push(`${name} is in two parts of the manifest`)
      expected.set(name, sha256)
    }
  }
  for (const [name, sha256] of expected) {
    const actual = files.get(name)
    if (actual === undefined) out.push(`${name} is missing`)
    else if (!/^[0-9a-f]{64}$/.test(sha256) || actual !== sha256) out.push(`${name} is not the file its job built`)
  }
  for (const name of files.keys()) if (!expected.has(name)) out.push(`${name} is not in the manifest`)
  for (const [name, text] of feeds) {
    const says = /^version: (.+)$/m.exec(text)?.[1]
    if (says !== version) out.push(`${name} is for version ${String(says)}, not ${version}`)
  }
  return out
}

const api = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))

/** The newest run a release of this commit may stand on and whose manifest has not expired, or null. */
export function findRun({ sha, version, repository }, get = api) {
  const { workflow_runs: runs } = get(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&status=success&per_page=50`)
  for (const run of runs) {
    if (!isReleasable(run, { sha, version, repository })) continue
    const { artifacts } = get(`repos/${repository}/actions/runs/${String(run.id)}/artifacts?name=${MANIFEST}&per_page=100`)
    if (artifacts.some((a) => a.name === MANIFEST && !a.expired)) return run.id
  }
  return null
}

function main([command, ...args]) {
  const env = (name) => {
    const value = process.env[name]
    if (!value) throw new Error(`${name} is not set`)
    return value
  }
  if (command === 'find' && args.length === 2) {
    const [sha, version] = args
    const repository = process.env.GITHUB_REPOSITORY || execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8' }).trim()
    const id = findRun({ sha, version, repository })
    if (id === null) throw new Error(`no CI run passed on ${sha.slice(0, 12)} on release/${version}, or its packages have expired. Run node scripts/release.mjs.`)
    console.log(`run-id=${String(id)}`)
  } else if (command === 'hash' && args.length >= 2) {
    console.log(`files=${JSON.stringify(hashFiles(args[0], args.slice(1)))}`)
  } else if (command === 'manifest' && args.length === 1) {
    const parts = Object.fromEntries(PARTS.map((p) => [p, JSON.parse(env(`FILES_${p.toUpperCase().replace(/-/g, '_')}`))]))
    writeFileSync(args[0], `${JSON.stringify(manifest({ repository: env('GITHUB_REPOSITORY'), commit: env('GITHUB_SHA'), runId: env('GITHUB_RUN_ID'), parts }), null, 2)}\n`)
  } else if (command === 'check' && args.length === 5) {
    const [dir, file, commit, version, runId] = args
    const names = readdirSync(dir)
    const files = new Map(names.map((n) => [n, createHash('sha256').update(readFileSync(join(dir, n))).digest('hex')]))
    const feeds = new Map(names.filter((n) => /^latest-.*\.yml$/.test(n)).map((n) => [n, readFileSync(join(dir, n), 'utf8')]))
    const found = problems({ files, feeds, manifest: JSON.parse(readFileSync(file, 'utf8')), repository: env('GITHUB_REPOSITORY'), commit, version, runId })
    if (found.length > 0) throw new Error(found.join('\n'))
    console.log(`${String(files.size)} files are what run ${runId} built for ${version} at ${commit.slice(0, 12)}`)
  } else {
    throw new Error('usage: release-artifacts.mjs find <commit> <version> | hash <dir> <suffix...> | manifest <out> | check <dir> <manifest> <commit> <version> <run id>')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    for (const line of String(error.message).split('\n')) console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : 'release-artifacts: '}${line}`)
    process.exit(1)
  }
}
