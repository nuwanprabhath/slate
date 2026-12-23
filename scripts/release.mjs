#!/usr/bin/env node
// Drives a release (docs/release/fast-release/README.md). The maintainer runs it in the main checkout:
//
//   node scripts/release.mjs [--dry-run | --candidate]
//
// It pushes HEAD to release/<version>, where CI runs every check and builds the packages; once that is green it
// asks for the version to be typed, then pushes main and the tag in one atomic push, and release.yml signs and
// publishes those packages. Running it again on the same commit picks up where it stopped. `--candidate` stops once
// CI has passed; `--dry-run` runs every precondition and pushes nothing.
//
// Every push goes through the pre-push hook. Nothing here skips a hook, defers the quality cadence, confirms a
// guard change or re-runs a job that failed: only a job GitHub never gave a machine is asked for again.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { findRun } from './release-artifacts.mjs'

/** GitHub gives a job up after about 15 minutes without a machine, so this is two hours of waiting for a Mac. */
export const MAX_REQUEUES = 8
const POLL_MS = 20_000
/** GitHub lists a run some seconds after the push that starts it. */
const RUN_APPEARS_POLLS = 15

const PACKAGES = [/\.dmg$/, /\.zip$/, /\.AppImage$/, /\.deb$/, /^latest-mac\.yml$/, /^latest-linux\.yml$/, /^slate-sbom\.cdx\.json$/, /^traceability-evidence\.json$/]

/** The newest released heading of the changelog (`## [1.2.3] - 2026-01-31`), or null. */
export function newestHeading(changelog) {
  const m = /^## \[(\d+\.\d+\.\d+)\](?: - (\d{4}-\d{2}-\d{2}))?/m.exec(changelog)
  return m ? { version: m[1], dated: m[2] !== undefined } : null
}

/** Why this commit cannot be released, every reason at once, from facts already gathered; empty when it can. */
export function refusals(f) {
  const out = []
  if (f.branch !== 'main') out.push(`on ${f.branch}, not main`)
  if (f.dirty) out.push('the working tree is not clean')
  if (f.rootVersion !== f.desktopVersion) out.push(`package.json is ${f.rootVersion} but packages/desktop/package.json is ${f.desktopVersion}`)
  if (f.heading?.version !== f.rootVersion) out.push(`the newest changelog section is ${f.heading?.version ?? 'missing'}, not ${f.rootVersion}`)
  else if (!f.heading.dated) out.push(`the changelog section ${f.rootVersion} has no date`)
  if (f.tagged !== null && f.tagged !== f.sha) out.push(`v${f.rootVersion} is already on GitHub at ${f.tagged.slice(0, 12)}, and a release tag cannot be moved: bump the version`)
  if (!f.fastForward) out.push('origin/main is not an ancestor of HEAD: merge it first')
  if (!f.candidates) out.push('ci.yml does not run on release/**: adopt docs/release/fast-release first')
  if (f.deferSet) out.push('SLATE_CADENCE_DEFER is set: this script never defers the quality cadence')
  if (f.cadence !== null) out.push(`quality cadence: ${f.cadence}`)
  if (f.guards !== null) out.push(`guard changes: ${f.guards}`)
  return out
}

const PASSED = new Set(['success', 'skipped', 'neutral'])

/** What to do about a finished run: `passed`, `requeue` when all that stopped it is jobs that never got a machine, else `failed`. */
export function runVerdict(run, jobs) {
  if (run.conclusion === 'success') return { state: 'passed' }
  const stopped = jobs.filter((j) => !PASSED.has(j.conclusion))
  // A run someone cancelled ends "cancelled"; one GitHub found no machine for ends "failure", with those jobs "cancelled".
  const noMachine = run.conclusion === 'failure' && stopped.length > 0 && stopped.every((j) => (j.steps ?? []).length === 0)
  return { state: noMachine ? 'requeue' : 'failed', jobs: stopped.map((j) => j.name) }
}

/** Follows the run `find` returns to its end, asking again for machines that never came. Resolves null, or why it stopped. */
export async function follow({ what, find, jobsOf, requeue, wait, log, status = () => {} }) {
  let missing = 0
  let requeues = 0
  let shown = ''
  for (;;) {
    const run = find()
    if (run === null) {
      if (++missing > RUN_APPEARS_POLLS) return `GitHub started no ${what}`
      status(`${what}: waiting for GitHub to start it`)
      await wait()
      continue
    }
    const jobs = jobsOf(run)
    if (run.status !== 'completed') {
      const waiting = jobs.filter((j) => j.status === 'queued').map((j) => j.name)
      const line = `${what}: ${String(jobs.filter((j) => j.status === 'completed').length)} of ${String(jobs.length)} jobs done${waiting.length > 0 ? `; waiting for a machine: ${waiting.join(', ')}` : ''}`
      if (line !== shown) log(line)
      shown = line
      status(`${what}: running`)
      await wait()
      continue
    }
    const verdict = runVerdict(run, jobs)
    if (verdict.state === 'passed') return null
    if (verdict.state === 'failed') return `${what} ended "${String(run.conclusion)}": ${verdict.jobs.join(', ') || 'no job says why'}\n  ${run.html_url}`
    if (requeues >= MAX_REQUEUES) return `${what}: no machine for ${verdict.jobs.join(', ')} after ${String(MAX_REQUEUES)} tries. Run this again later; what passed is kept.`
    requeues++
    log(`${what}: GitHub gave no machine to ${verdict.jobs.join(', ')}; asking again (${String(requeues)} of ${String(MAX_REQUEUES)})`)
    requeue(run)
    // Until GitHub has queued the new attempt the run still reads as finished, which would spend the next try too.
    for (let i = 0; i < RUN_APPEARS_POLLS && find()?.status === 'completed'; i++) await wait()
  }
}

/**
 * Whether the maintainer typed the version. An empty line is asked again, not taken for a no: Enter pressed while the
 * checks ran silently once answered this question before it was on screen.
 */
export async function confirmed(version, ask) {
  for (;;) {
    const answer = (await ask()).trim()
    if (answer !== '') return answer === version
  }
}

/** The files a published release lacks: a package, or one of a file's three signatures. */
export function missingAssets(names) {
  const plain = names.filter((n) => !n.endsWith('.sig'))
  return [
    ...PACKAGES.filter((re) => !plain.some((n) => re.test(n))).map(String),
    ...plain.flatMap((n) => ['.sig', '.pq.sig', '.pq3.sig'].map((s) => n + s).filter((n2) => !names.includes(n2))),
  ]
}

function fail(message) {
  console.error(`release: ${message}`)
  process.exit(1)
}

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || (r.error?.message ?? '') }
}

function must(cmd, ...args) {
  const r = run(cmd, args)
  if (!r.ok) fail(`${cmd} ${args.join(' ')}: ${r.err}`)
  return r.out
}

const git = (...args) => must('git', ...args)

/** `run`, without stopping the clock on screen. */
const runAsync = (cmd, args, input = '') =>
  new Promise((resolve) => {
    const child = spawn(cmd, args)
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (d) => void (out += d))
    child.stderr.setEncoding('utf8').on('data', (d) => void (err += d))
    child.on('error', (error) => resolve({ ok: false, out: '', err: error.message }))
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim(), err: err.trim() }))
    // A child that ends without reading its input closes the pipe; its exit code says what happened.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })

const elapsed = (since) => {
  const s = Math.round((Date.now() - since) / 1000)
  return s < 60 ? `${String(s)} s` : `${String(Math.floor(s / 60))} min ${String(s % 60)} s`
}
const live = process.stdout.isTTY === true
const clearLine = live ? '\r\x1b[K' : ''
const log = (line) => console.log(`${clearLine}${new Date().toTimeString().slice(0, 5)} ${line}`)

/** Keeps the last line of the terminal saying what is awaited and for how long. Returns what replaces and what ends it. */
function clock(first) {
  const since = Date.now()
  let text = first
  const draw = () => process.stdout.write(`${clearLine}      ${text}, ${elapsed(since)} so far`)
  const timer = live ? setInterval(draw, 1000) : undefined
  if (live) draw()
  return {
    set: (next) => void (text = next),
    stop: () => {
      clearInterval(timer)
      process.stdout.write(clearLine)
      return elapsed(since)
    },
  }
}

/** Awaits `work` with its name and a running clock on screen. */
async function step(name, work) {
  if (!live) log(`${name}...`)
  const c = clock(name)
  const result = await work
  log(`${name}: ${c.stop()}`)
  return result
}

/** Throws away what was typed before the question was asked. */
async function dropTypedAhead(input) {
  const onData = (d) => {
    // Raw mode hands Ctrl-C over as a byte.
    if (d.includes(3)) process.exit(130)
  }
  input.setRawMode(true)
  input.on('data', onData)
  await new Promise((resolve) => setTimeout(resolve, 200))
  input.off('data', onData)
  input.pause()
  input.setRawMode(false)
}
/** Null when `gh api` fails: polling outlasts a dropped connection. */
function api(path) {
  const r = run('gh', ['api', path])
  return r.ok ? JSON.parse(r.out) : null
}

/** Pushes all of `refs` or none, with the pre-push hook's own output on screen. */
const push = (...refs) => spawnSync('git', ['push', '--atomic', 'origin', ...refs], { stdio: 'inherit' }).status === 0

/** The commit a tag names on GitHub, or null. An annotated tag's own line comes first, its commit's (`^{}`) last. */
const remoteTag = (tag) => git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`).split('\n').at(-1).split('\t')[0] || null

/** The two slow checks are left out (null) when `slow` is false: the pre-push hook runs both itself. */
async function facts(sha, slow) {
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
  const rootVersion = json('package.json').version
  const remoteMain = git('rev-parse', 'origin/main')
  // The pre-push hook's own checks, asked before anything leaves the machine.
  const [cadence, guards] = slow
    ? await step(
        'Checking the quality cadence, signatures and guard changes',
        Promise.all([
          runAsync(process.execPath, ['tools/guards/quality-cadence.mjs', 'check', sha]),
          runAsync(process.execPath, ['scripts/agents/check-push.mjs'], `refs/heads/main ${sha} refs/heads/main ${remoteMain}\n`),
        ]),
      )
    : [{ ok: true }, { ok: true }]
  return {
    sha,
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    dirty: git('status', '--porcelain') !== '',
    rootVersion,
    desktopVersion: json('packages/desktop/package.json').version,
    heading: newestHeading(readFileSync('CHANGELOG.md', 'utf8')),
    tagged: remoteTag(`v${rootVersion}`),
    fastForward: run('git', ['merge-base', '--is-ancestor', remoteMain, sha]).ok,
    candidates: readFileSync('.github/workflows/ci.yml', 'utf8').includes("'release/**'"),
    deferSet: Boolean(process.env.SLATE_CADENCE_DEFER),
    cadence: cadence.ok ? null : cadence.err || cadence.out,
    guards: guards.ok ? null : guards.err,
  }
}

async function main(argv) {
  const flags = new Set(argv)
  for (const f of flags) if (!['--dry-run', '--candidate'].includes(f)) fail(`unknown option ${f}. usage: node scripts/release.mjs [--dry-run | --candidate]`)
  const dryRun = flags.has('--dry-run')
  if (!dryRun) {
    if (!process.stdin.isTTY) fail('needs a terminal: the maintainer confirms the release by typing its version')
    // merge-wp's rule: the maintainer runs this from the main checkout, never an agent.
    const { agentRefusal } = await import('./agents/merge-wp.mjs')
    const here = git('rev-parse', '--show-toplevel')
    const mainCheckout = git('rev-parse', '--path-format=absolute', '--git-common-dir').replace(/\/\.git$/, '')
    const refused = agentRefusal({ cwd: process.cwd(), here, mainCheckout, env: process.env })
    if (refused !== null) fail(refused.replaceAll('merge-wp is', 'a release is'))
  }

  log('Asking GitHub where main is')
  git('fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main')
  const sha = git('rev-parse', 'HEAD')
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  const [tag, branch] = [`v${version}`, `release/${version}`]
  const refuse = async (slow) => {
    const found = refusals(await facts(sha, slow))
    if (found.length > 0) fail(`${tag} at ${sha.slice(0, 12)} is not ready:\n${found.map((l) => `- ${l}`).join('\n')}`)
  }
  // A release already tagged at this commit only has its run left to follow.
  const tagged = remoteTag(tag) === sha
  if (!tagged) await refuse(true)
  const repository = must('gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner')
  const passedRun = () => findRun({ sha, version, repository })

  if (dryRun && tagged) {
    console.log(`release: ${tag} is already pushed at ${sha.slice(0, 12)}. This would follow its release run.\ndry run: nothing was pushed.`)
    return
  }
  if (dryRun) {
    const id = passedRun()
    console.log(`release: ${tag} at ${sha.slice(0, 12)} is ready. This would:`)
    console.log(id === null ? `1. push it to ${branch}, and wait for CI there` : `1. use CI run ${String(id)}, which passed on ${branch}`)
    console.log(`2. ask for the version, then push main and ${tag} together\n3. wait for release.yml to sign and publish, and delete ${branch}\ndry run: nothing was pushed.`)
    return
  }

  const wait = () => new Promise((resolve) => setTimeout(resolve, POLL_MS))
  const followRun = async (what, workflow, ref) => {
    const c = clock(what)
    const why = await follow({
      what,
      find: () => api(`repos/${repository}/actions/workflows/${workflow}/runs?head_sha=${sha}&branch=${encodeURIComponent(ref)}&event=push&per_page=1`)?.workflow_runs[0] ?? null,
      jobsOf: (r) => api(`repos/${repository}/actions/runs/${String(r.id)}/jobs?filter=latest&per_page=100`)?.jobs ?? [],
      requeue: (r) => must('gh', 'run', 'rerun', String(r.id), '--failed', '--repo', repository),
      wait,
      log,
      status: c.set,
    })
    log(`${what}: ${why === null ? 'passed' : 'stopped'} after ${c.stop()}`)
    return why
  }

  const pushRelease = async () => {
    if (passedRun() === null) {
      log(`pushing ${sha.slice(0, 12)} to ${branch}`)
      if (!push(`${sha}:refs/heads/${branch}`)) fail(`${branch} was not pushed (see above). If it holds an older attempt that is not an ancestor, delete it first: git push origin :${branch}`)
      const why = await followRun('CI', 'ci.yml', branch)
      if (why !== null) fail(`${why}\nmain and ${tag} are untouched. Fix it, commit, and run this again: the version is still free.`)
    }
    const id = passedRun()
    if (id === null) fail(`CI passed on ${branch}, but its run holds no release manifest`)
    log(`CI run ${String(id)} passed every check and built the packages for ${sha.slice(0, 12)}`)
    if (flags.has('--candidate')) return false

    await dropTypedAhead(process.stdin)
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const yes = await confirmed(version, () => rl.question(`Publish Slate ${version}? This pushes main and ${tag}, which cannot be taken back. Type ${version} to go ahead: `))
    rl.close()
    if (!yes) fail(`not published. ${branch} keeps its passing run; run this again to publish it.`)
    // CI took a while: main may have moved since the first look. The hook asks again about the nightlies and the guards.
    log('Looking at main once more, then pushing it with the tag. The pre-push checks run first')
    git('fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main')
    if (git('rev-parse', 'HEAD') !== sha) fail('HEAD moved while CI ran. Run this again.')
    await refuse(false)

    if (run('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]).ok) {
      if (git('rev-parse', `${tag}^{commit}`) !== sha) fail(`a local ${tag} names another commit; delete it first: git tag -d ${tag}`)
    } else git('tag', '-a', tag, '-m', `Slate ${version}`, sha)
    if (!push(`${sha}:refs/heads/main`, `refs/tags/${tag}`)) {
      git('tag', '-d', tag)
      fail('neither main nor the tag was pushed (see above).')
    }
    return true
  }

  if (!tagged && !(await pushRelease())) return

  const why = await followRun('Release', 'release.yml', tag)
  if (why !== null) fail(why)
  const missing = missingAssets(JSON.parse(must('gh', 'release', 'view', tag, '--repo', repository, '--json', 'assets')).assets.map((a) => a.name))
  if (missing.length > 0) fail(`${tag} is published without ${missing.join(', ')}`)
  log(`${tag} is published`)
  if (!push(`:refs/heads/${branch}`)) console.error(`release: ${branch} was not deleted; delete it by hand`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => fail(error instanceof Error ? error.message : String(error)))
}
