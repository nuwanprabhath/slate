#!/usr/bin/env node
// The macOS half of a release candidate: which run did it, and that its files are the ones that run sealed.
// Made by GitHub's Macs (mac.yml) or by the maintainer's (scripts/mac-local.mjs, taken in by mac-local.yml).
//
//   seal <out>                       write what the packaging job reported (FILES) as the half's manifest
//   accept <commit> <version>        check the signed RECORD, download the draft's files, write mac-packages/,
//                                    test-reports/ and mac-half.json
//   wait <commit> <version>          print `run-id=<id>` once a run has passed the half; fail when its checks failed
//   check <dir> <manifest> <commit> <run id>
//                                    print `files=<json>`, or refuse files that are not the ones that run sealed
//
// Node's own modules only, as in release-artifacts.mjs: what this accepts gets signed.
import { execFileSync } from 'node:child_process'
import { createPublicKey } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { leadPublicKeys, MAC_BUILD_MESSAGE, MAC_BUILDER_MESSAGE, signedByAll } from '../agents/review-gate.mjs'
import { hashFiles, isReleasable, partProblems } from '../release-artifacts.mjs'
import { runVerdict } from '../release.mjs'

const PART = 'darwin-arm64'
export const GITHUB_MACS = 'mac.yml'
export const LOCAL_MAC = 'mac-local.yml'
/** Where the workflows put the packages. The checkout has a packages/ of its own. */
export const PACKAGES = 'mac-packages'
/** The name of the job that waits, as GitHub shows it: release.mjs starts it again when it gave up. */
export const WAIT_JOB = 'The first Mac to pass'
const PUBLIC_KEY = fileURLToPath(new URL('../../tools/guards/unlock-key.pub', import.meta.url))

/** The draft release the files wait in. It is never published, so its tag is never made. */
export const draftTag = (sha) => `mac-build-${sha}`

/** The record of what the maintainer's Mac made: `files` and `reports` map a name to its SHA-256. */
export const macRecord = ({ repository, commit, version, files, reports }) => JSON.stringify({ format: 'slate-mac-build', repository, commit, version, files, reports })

/** The keys made for one release, which must be of the same types as the lead's. */
function builderKeys(builder, lead) {
  const keys = builder.split('.').map((der) => createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' }))
  if (keys.length !== lead.length || keys.some((k, i) => k.asymmetricKeyType !== lead[i].asymmetricKeyType)) throw new Error('the approved keys are not of the types the lead keys are')
  return keys
}

/**
 * The record, if it is for this release and signed with a key the lead key approved for it; throws otherwise. `approval`
 * is what scripts/agents/sign-mac-build.mjs printed.
 */
export function readRecord({ text, approval, publicKey, repository, commit, version }) {
  let a = {}
  try {
    a = JSON.parse(approval)
  } catch {
    // Not an approval: refused below.
  }
  const lead = leadPublicKeys(publicKey)
  if (!signedByAll(lead, MAC_BUILDER_MESSAGE({ repository, commit, version, builder: a.builder }), a.approval)) throw new Error('the lead key approved no build of this release with this key')
  if (!signedByAll(builderKeys(a.builder, lead), MAC_BUILD_MESSAGE(text), a.signature)) throw new Error('the record is not signed with the approved key')
  const r = JSON.parse(text)
  for (const [name, is, wanted] of [['repository', r.repository, repository], ['commit', r.commit, commit], ['version', r.version, version]]) if (is !== wanted) throw new Error(`the record is for ${name} ${String(is)}, not ${wanted}`)
  const found = partProblems(PART, Object.keys(r.files))
  if (found.length > 0) throw new Error(found.join('\n'))
  const reports = Object.keys(r.reports)
  const odd = [...Object.keys(r.files), ...reports].filter((n) => !/^\w[\w.-]*$/.test(n))
  if (odd.length > 0 || reports.length === 0 || reports.some((n) => !n.endsWith('.json'))) throw new Error('the record names a file that is neither a package nor a test report')
  return r
}

const refuseOthers = (what, actual, wanted) => {
  const names = new Set([...Object.keys(actual), ...Object.keys(wanted)])
  const bad = [...names].filter((n) => actual[n] === undefined || actual[n] !== wanted[n])
  if (bad.length > 0) throw new Error(`${what}: ${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not what was recorded`)
}

const half = ({ repository, commit, runId, files }) => {
  const found = partProblems(PART, Object.keys(files))
  if (found.length > 0) throw new Error(found.join('\n'))
  return { format: 'slate-mac-half', repository, commit, runId, files }
}

/** Refuses `files` (name → SHA-256) unless they are exactly those of `manifest`, and it is that run's for this commit. */
export function checkHalf({ files, manifest, repository, commit, runId }) {
  for (const [name, is, wanted] of [['format', manifest.format, 'slate-mac-half'], ['repository', manifest.repository, repository], ['commit', manifest.commit, commit], ['run', manifest.runId, runId]]) if (is !== wanted) throw new Error(`the macOS manifest has ${name} ${String(is)}, not ${wanted}`)
  refuseOthers('the macOS packages', files, manifest.files)
}

const api = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))

/**
 * Where the macOS half of a candidate is: `failed` when a check failed on GitHub's Mac, whatever the maintainer's found,
 * `passed` with the run to take it from, `dropped` when GitHub found no Mac for it (or its run was cancelled), else `waiting`.
 */
export function macState(release, get = api) {
  const newest = (workflow, event) => {
    const { workflow_runs: runs } = get(`repos/${release.repository}/actions/workflows/${workflow}/runs?head_sha=${release.sha}&branch=${encodeURIComponent(`release/${release.version}`)}&event=${event}&per_page=10`)
    return { passed: runs.find((r) => isReleasable(r, release, workflow, event)), last: runs[0] }
  }
  const github = newest(GITHUB_MACS, 'push')
  if (github.passed !== undefined) return { state: 'passed', run: github.passed }
  const run = github.last
  let state = 'waiting'
  if (run?.status === 'completed') {
    const verdict = run.conclusion === 'cancelled' ? null : runVerdict(run, get(`repos/${release.repository}/actions/runs/${String(run.id)}/jobs?filter=latest&per_page=100`).jobs)
    if (verdict?.state === 'failed') return { state: 'failed', run, jobs: verdict.jobs }
    state = 'dropped'
  }
  const { passed } = newest(LOCAL_MAC, 'workflow_dispatch')
  return passed === undefined ? { state, run } : { state: 'passed', run: passed }
}

const HOURS = 3_600_000
async function wait(release) {
  const until = Date.now() + 5 * HOURS
  let shown = ''
  while (Date.now() < until) {
    // Hours of polling outlast a dropped connection.
    let now = { state: 'GitHub did not answer' }
    try {
      now = macState(release)
    } catch (error) {
      console.error(String(error.message))
    }
    if (now.state === 'passed') return now.run
    if (now.state === 'failed') throw new Error(`the macOS checks failed: ${now.jobs.join(', ')} (${now.run.html_url})`)
    if (now.state !== shown) console.error(`${new Date().toISOString().slice(11, 16)} the macOS half: ${now.state}`)
    shown = now.state
    await new Promise((resolve) => setTimeout(resolve, 45_000))
  }
  throw new Error('no Mac passed the macOS half in five hours. Run node scripts/release.mjs again: it asks once more')
}

/** Every draft of a Mac's build that this token can see. */
export const drafts = (repository) => api(`repos/${repository}/releases?per_page=50`).filter((r) => r.draft && r.tag_name.startsWith(draftTag('')))

function accept({ text, approval, repository, commit, version }) {
  const record = readRecord({ text, approval, publicKey: readFileSync(PUBLIC_KEY, 'utf8'), repository, commit, version })
  const draft = drafts(repository).find((r) => r.tag_name === draftTag(commit))
  if (draft === undefined) throw new Error(`no draft release ${draftTag(commit)}`)
  for (const [dir, wanted] of [[PACKAGES, record.files], ['test-reports', record.reports]]) {
    mkdirSync(dir)
    for (const name of Object.keys(wanted)) {
      const asset = draft.assets.find((a) => a.name === name)
      if (asset === undefined) throw new Error(`the draft has no ${name}`)
      const out = openSync(join(dir, basename(name)), 'wx')
      execFileSync('gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${repository}/releases/assets/${String(asset.id)}`], { stdio: ['ignore', out, 'inherit'] })
      closeSync(out)
    }
    refuseOthers(dir, hashFiles(dir, ['']), wanted)
  }
  return record
}

async function main([command, ...args]) {
  const env = (name) => {
    const value = process.env[name]
    if (!value) throw new Error(`${name} is not set`)
    return value
  }
  const repository = env('GITHUB_REPOSITORY')
  const write = (out, commit, files) => writeFileSync(out, `${JSON.stringify(half({ repository, commit, runId: env('GITHUB_RUN_ID'), files }), null, 2)}\n`)
  if (command === 'seal' && args.length === 1) {
    write(args[0], env('GITHUB_SHA'), JSON.parse(env('FILES')))
  } else if (command === 'accept' && args.length === 2) {
    const [commit, version] = args
    const { files } = accept({ text: env('RECORD'), approval: env('APPROVAL'), repository, commit, version })
    write('mac-half.json', commit, files)
    console.log(`${String(Object.keys(files).length)} files are what the maintainer signed for ${version} at ${commit.slice(0, 12)}`)
  } else if (command === 'wait' && args.length === 2) {
    const [sha, version] = args
    const run = await wait({ sha, version, repository })
    console.error(`the macOS half: ${run.html_url}`)
    console.log(`run-id=${String(run.id)}`)
  } else if (command === 'check' && args.length === 4) {
    const [dir, file, commit, runId] = args
    const files = hashFiles(dir, [''])
    checkHalf({ files, manifest: JSON.parse(readFileSync(file, 'utf8')), repository, commit, runId })
    console.log(`files=${JSON.stringify(files)}`)
  } else {
    throw new Error('usage: mac-half.mjs seal <out> | accept <commit> <version> | wait <commit> <version> | check <dir> <manifest> <commit> <run id>')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    for (const line of String(error.message).split('\n')) console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : 'mac-half: '}${line}`)
    process.exit(1)
  })
}
