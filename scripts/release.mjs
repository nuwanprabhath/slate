#!/usr/bin/env node
// Drives a release (docs/release/fast-release/README.md). The maintainer runs it in the main checkout:
//
//   node scripts/release.mjs [--dry-run | --candidate] [--ci-only]
//
// It asks for the version to be typed and pushes HEAD to release/<version>, where CI runs every check and builds the
// packages; once that is green it pushes main and the tag in one atomic push, and release.yml signs and publishes those
// packages. Running it again on the same commit picks up where it stopped. `--candidate` stops once
// CI has passed; `--dry-run` runs every precondition and pushes nothing.
//
// This Mac does the macOS half as well (scripts/mac-local.mjs), because GitHub can keep a job waiting hours for a Mac. The
// first to pass it is used. `--ci-only` leaves the macOS half to GitHub.
//
// All it asks comes first: the version, which publishes as soon as every check has passed, and the Keychain, which approves
// what this Mac builds of this one commit. After that nobody has to be at the Mac.
//
// Every push goes through the pre-push hook. Nothing here skips a hook, defers the quality cadence, confirms a
// guard change or re-runs a job that failed: only a job GitHub never gave a machine is asked for again.
import { execFileSync, fork, spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clock, log, step } from './progress.mjs'
import { findRun } from './release-artifacts.mjs'

/** GitHub gives a job up after about 15 minutes without a machine, so this is two hours of waiting for a Mac. */
export const MAX_REQUEUES = 8
const POLL_MS = 20_000
/** GitHub lists a run some seconds after the push that starts it. */
const RUN_APPEARS_POLLS = 15

const PACKAGES = [/\.dmg$/, /\.zip$/, /\.AppImage$/, /\.deb$/, /^latest-mac\.yml$/, /^latest-linux\.yml$/, /^slate-sbom\.cdx\.json$/, /^traceability-evidence\.json$/]

/** The Mac stays awake until this process ends. This process must not wait for the helper in turn: neither would end. */
export function keepAwake(command = '/usr/bin/caffeinate', args = ['-i', '-w', String(process.pid)]) {
  const helper = spawn(command, args, { stdio: 'ignore' })
  helper.on('error', () => {})
  helper.unref()
}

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
  let silent = false
  let requeues = 0
  let shown = ''
  for (;;) {
    const run = find()
    // Undefined: GitHub did not answer, which says nothing about the run.
    if (run === undefined) {
      if (!silent) log(`${what}: GitHub does not answer; asking until it does (is this Mac online, and is \`gh auth status\` fine?)`)
      silent = true
      await wait()
      continue
    }
    if (run === null) {
      if (++missing > RUN_APPEARS_POLLS) return `GitHub started no ${what}`
      status(`${what}: waiting for GitHub to start it`)
      await wait()
      continue
    }
    missing = 0
    silent = false
    const jobs = jobsOf(run)
    // No answer is not a run without jobs, which reads as a failure.
    if (jobs === null) {
      await wait()
      continue
    }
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
 * What to do next about the macOS half, from where GitHub's Macs are (mac-half.mjs, macState) and this one: `here` is null
 * when it has no part in it. A check that failed anywhere stops the release.
 */
export function macNext(github, here, requeues) {
  if (here === 'failed' || github === 'failed') return 'stop'
  if (github === 'passed') return 'done'
  if (here === 'passed') return 'sign'
  if (github !== 'dropped') return 'wait'
  if (requeues < MAX_REQUEUES) return 'ask again'
  return here === 'working' ? 'wait' : 'give up'
}

/** Sees the macOS half through, on GitHub's Macs or this one. Resolves null once one of them has passed it, or why not. */
export async function followMac({ look, here, requeue, sign, stopHere, wait, log }) {
  let requeues = 0
  for (;;) {
    const github = look()
    const next = macNext(github?.state ?? 'waiting', here.state, requeues)
    if (next === 'done') {
      if (here.state === 'working') log("GitHub's Mac passed the macOS half first; stopping the work here")
      stopHere()
      return null
    }
    if (next === 'stop') return here.state === 'failed' ? 'the macOS checks failed on this Mac (the log is named above). --ci-only goes on with GitHub alone' : `the macOS checks failed on GitHub: ${github.jobs.join(', ')}\n  ${github.run.html_url}`
    if (next === 'give up') return `no Mac at GitHub after ${String(MAX_REQUEUES)} tries. Run this again later; what passed is kept.`
    if (next === 'ask again') {
      requeues++
      log(`GitHub gave no Mac to the macOS half; asking again (${String(requeues)} of ${String(MAX_REQUEUES)})`)
      requeue(github.run)
      // As in follow: until GitHub has queued it, the run still reads as dropped.
      for (let i = 0; i < RUN_APPEARS_POLLS && look()?.state === 'dropped'; i++) await wait()
    }
    if (next === 'sign') {
      const why = await sign()
      if (why === null) return null
      log(`what this Mac built is not used: ${why}. Waiting for GitHub's Macs`)
      here.state = null
    }
    await wait()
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

/**
 * Has the maintainer approve, in the Keychain dialog, what this Mac will build of this commit. The keys stay in a process
 * of its own that loads only guarded code; `sign` hands it the one record it signs.
 */
async function approveMacBuild({ repository, sha, version }) {
  log(`Allow the Keychain dialog: it approves what this Mac builds of Slate ${version} at ${sha.slice(0, 12)}, and nothing else`)
  const child = spawn(process.execPath, ['--disable-sigusr1', fileURLToPath(new URL('./agents/sign-mac-build.mjs', import.meta.url)), repository, sha, version])
  process.on('exit', () => child.kill())
  let err = ''
  child.stderr.setEncoding('utf8').on('data', (d) => void (err += d))
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  if ((await lines.next()).value !== 'ready') fail(`this Mac's build was not approved: ${err.trim()}. Nothing was pushed. --ci-only leaves the macOS half to GitHub`)
  return {
    sign: async (record) => {
      child.stdin.end(record)
      const { value } = await lines.next()
      return value === undefined ? { why: err.trim() || 'the signing process ended' } : { approval: value }
    },
  }
}

/** Starts the macOS half on this Mac, beside everything else; it ends with this program. */
function startHere(sha) {
  const child = fork(fileURLToPath(new URL('./mac-local.mjs', import.meta.url)), [sha], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const here = { state: 'working', record: null, stop: () => child.kill('SIGTERM') }
  for (const out of [child.stdout, child.stderr]) createInterface({ input: out }).on('line', log)
  child.on('message', (m) => void (here.record = m.record))
  child.on('error', () => void (here.state = 'failed'))
  // 3: this Mac lacks a tool for it, and has said which.
  child.on('exit', (code) => void (here.state = code === 0 && here.record !== null ? 'passed' : code === 3 ? null : 'failed'))
  process.on('exit', here.stop)
  return here
}

async function main(argv) {
  const flags = new Set(argv)
  for (const f of flags) if (!['--dry-run', '--candidate', '--ci-only'].includes(f)) fail(`unknown option ${f}. usage: node scripts/release.mjs [--dry-run | --candidate] [--ci-only]`)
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

  // For as long as this runs, not only while this Mac builds.
  if (process.platform === 'darwin') keepAwake()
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
    console.log('0. ask for the version, and for the Keychain when this Mac builds; nothing after that')
    console.log(id === null ? `1. push it to ${branch}, and wait for CI there${flags.has('--ci-only') ? '' : ', with this Mac doing the macOS half beside it'}` : `1. use CI run ${String(id)}, which passed on ${branch}`)
    console.log(`2. push main and ${tag} together\n3. wait for release.yml to sign and publish, and delete ${branch}\ndry run: nothing was pushed.`)
    return
  }

  const wait = () => new Promise((resolve) => setTimeout(resolve, POLL_MS))
  const jobsOf = (r) => api(`repos/${repository}/actions/runs/${String(r.id)}/jobs?filter=latest&per_page=100`)?.jobs ?? null
  // Nobody may be at the Mac: a request that fails is made again at the next look, not the end of the release.
  const requeue = (r) => {
    const asked = run('gh', ['run', 'rerun', String(r.id), '--failed', '--repo', repository])
    if (!asked.ok) log(`GitHub did not take the request: ${asked.err}`)
  }
  /** Null when there is none, undefined when GitHub did not answer. */
  const newestRun = (workflow, ref, event = 'push') => {
    const answer = api(`repos/${repository}/actions/workflows/${workflow}/runs?head_sha=${sha}&branch=${encodeURIComponent(ref)}&event=${event}&per_page=1`)
    return answer === null ? undefined : (answer.workflow_runs[0] ?? null)
  }
  /** What `ask` returns, asked again for ten minutes while it throws: GitHub or the network was away. */
  const persist = async (what, ask) => {
    for (let i = 1; ; i++) {
      try {
        return ask()
      } catch (error) {
        if (i === 30) throw error
        log(`no answer about ${what}; asking again`)
        await wait()
      }
    }
  }
  const followRun = async (what, workflow, ref, find = () => newestRun(workflow, ref)) => {
    const c = clock(what)
    const why = await follow({
      what,
      find,
      jobsOf,
      requeue,
      wait,
      log,
      status: c.set,
    })
    log(`${what}: ${why === null ? 'passed' : 'stopped'} after ${c.stop()}`)
    return why
  }

  /** CI on the candidate, with the macOS half it waits for done by GitHub's Macs or this one. Resolves null, or why it stopped. */
  const passCandidate = async (approver) => {
    const { draftTag, drafts, LOCAL_MAC, macState, WAIT_JOB } = await import('./ci/mac-half.mjs')
    const { deleteDrafts } = await import('./mac-local.mjs')
    const look = () => {
      try {
        return macState({ sha, version, repository }, (path) => {
          const answer = api(path)
          if (answer === null) throw new Error('GitHub did not answer')
          return answer
        })
      } catch {
        return null
      }
    }
    // An earlier try can have ended with only the wait for a Mac given up.
    const last = newestRun('ci.yml', branch)
    if (last?.conclusion === 'failure' && look()?.state !== 'failed') {
      const { jobs } = runVerdict(last, jobsOf(last) ?? [])
      if (jobs.length > 0 && jobs.every((j) => j.endsWith(WAIT_JOB))) requeue(last)
    }
    const alone = approver === null || look()?.state === 'passed'
    const here = alone ? { state: null, record: null, stop: () => {} } : startHere(sha)
    if (!alone) log('This Mac does the macOS half too. Its last minutes use the clipboard and the keyboard focus: best leave the Mac alone then')

    const sign = async () => {
      const { approval, why: refused } = await approver.sign(here.record)
      if (refused !== undefined) {
        deleteDrafts(repository)
        return refused
      }
      let before
      while ((before = newestRun(LOCAL_MAC, branch, 'workflow_dispatch')) === undefined) await wait()
      const sent = run('gh', ['workflow', 'run', LOCAL_MAC, '--repo', repository, '--ref', branch, '--json'], { input: JSON.stringify({ record: here.record, approval }) })
      if (!sent.ok) return sent.err
      const why = await follow({
        what: 'Taking in what this Mac built',
        find: () => {
          const r = newestRun(LOCAL_MAC, branch, 'workflow_dispatch')
          return r !== undefined && r?.id === before?.id ? null : r
        },
        jobsOf,
        requeue,
        wait,
        log,
      })
      if (why !== null) return why
      const github = newestRun('mac.yml', branch)
      if (github && github.status !== 'completed') run('gh', ['run', 'cancel', String(github.id), '--repo', repository])
      return null
    }
    const mac = followMac({ look, here, requeue, sign, stopHere: here.stop, wait, log })
    const ci = followRun('CI', 'ci.yml', branch)
    const why = await Promise.race([ci, mac.then((failed) => failed ?? ci)])
    // The draft has served once its files are in a run. One left behind is deleted by the next release.
    try {
      if (why === null && drafts(repository).some((d) => d.tag_name === draftTag(sha))) deleteDrafts(repository)
    } catch (error) {
      log(`the draft with this Mac's build was not deleted: ${error.message.split('\n')[0]}`)
    }
    return why
  }

  const pushRelease = async () => {
    const publish = !flags.has('--candidate')
    if (publish) {
      await dropTypedAhead(process.stdin)
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const yes = await confirmed(version, () => rl.question(`Publish Slate ${version}? Once every check has passed this pushes main and ${tag}, without asking again, and that cannot be taken back. Type ${version} to go ahead: `))
      rl.close()
      if (!yes) fail('not published, and nothing was pushed.')
    }
    if (passedRun() === null) {
      const approver = flags.has('--ci-only') || process.platform !== 'darwin' ? null : await approveMacBuild({ repository, sha, version })
      log(`${approver === null ? '' : 'Approved. '}Nothing more will be asked. Keep this Mac plugged in, with its lid open and this window open`)
      log(`pushing ${sha.slice(0, 12)} to ${branch}`)
      if (!push(`${sha}:refs/heads/${branch}`)) fail(`${branch} was not pushed (see above). If it holds an older attempt that is not an ancestor, delete it first: git push origin :${branch}`)
      const why = await passCandidate(approver)
      if (why !== null) fail(`${why}\nmain and ${tag} are untouched. Fix it, commit, and run this again: the version is still free.`)
    }
    const id = await persist('the passed CI run', passedRun)
    if (id === null) fail(`CI passed on ${branch}, but its run holds no release manifest`)
    log(`CI run ${String(id)} passed every check and built the packages for ${sha.slice(0, 12)}`)
    if (!publish) return false

    // CI took a while: main may have moved since the first look. The hook asks again about the nightlies and the guards.
    log('Looking at main once more, then pushing it with the tag. The pre-push checks run first')
    await persist('where main is', () => execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { stdio: 'pipe' }))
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
