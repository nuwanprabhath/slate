#!/usr/bin/env node
// pre-push (.githooks/pre-push): main leaves this machine only when the maintainer has confirmed every
// guard-file change it carries since the remote's main, with `scripts/agents/merge-wp.sh
// --confirm-guard-changes` (batch mode: one Keychain-confirmed signature over the whole guard diff).
// Agents never push; this is the maintainer's last look before a push or release.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { confirmations, CONFIRMATIONS_FILE, guardDiffWith, leadKeyProblem, pushConfirmed, unacceptedCommits } from './review-gate.mjs'

const ZERO = /^0+$/

/** The pushes to the remote's main in pre-push's stdin (`<local ref> <local sha> <remote ref> <remote sha>`); remote null for a new main. */
export function mainPushes(stdin) {
  return stdin
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 4 && p[2] === 'refs/heads/main' && !ZERO.test(p[1]))
    .map(([, local, , remote]) => ({ remote: ZERO.test(remote) ? null : remote, local }))
}

/** The commits in `git log -z --format=%H%n%P%n%T%n%B`: a message cannot hold a NUL. */
export const firstParentCommits = (log) =>
  log.split('\0').filter(Boolean).map((entry) => {
    const [sha, parents, tree, ...body] = entry.split('\n')
    return { sha, parents: parents.split(' ').filter(Boolean), tree, body: body.join('\n') }
  })

/**
 * The guard diff, or a text no confirmation can match when git cannot read a side (a commit pruned since): read as ''
 * it would mean "no guard file changed".
 */
export const readableDiff = (gitRun) => (from, to) => {
  let failed = false
  const diff = guardDiffWith((...args) => {
    const r = gitRun(...args)
    if (r.status !== 0) failed = true
    return r.stdout ?? ''
  })(from, to)
  return failed ? `unreadable: ${from}..${to}` : diff
}

function main() {
  const here = resolve(fileURLToPath(new URL('../..', import.meta.url)))
  const gitRun = (...args) => spawnSync('git', args, { cwd: here, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' } })
  const git = (...args) => gitRun(...args).stdout ?? ''
  const commonDir = resolve(here, git('rev-parse', '--git-common-dir').trim())
  const pubFile = join(dirname(commonDir), 'tools/guards/unlock-key.pub')
  const confirmationsFile = join(commonDir, CONFIRMATIONS_FILE)
  const fail = (msg) => {
    process.stderr.write(`pre-push: ${msg}\n`)
    process.exit(1)
  }
  const publicKey = existsSync(pubFile) ? readFileSync(pubFile, 'utf8') : null
  const keyProblem = leadKeyProblem(publicKey)
  if (keyProblem) fail(keyProblem)
  for (const { remote, local } of mainPushes(readFileSync(0, 'utf8'))) {
    if (remote === null) fail('pushing a new main: there is no remote main to compare guard files against. Push it by hand once, deliberately.')
    if (spawnSync('git', ['cat-file', '-e', `${remote}^{commit}`], { cwd: here }).status !== 0) fail(`the remote main ${remote.slice(0, 12)} is not here; git fetch first.`)
    const ok = pushConfirmed({
      guardDiff: readableDiff(gitRun),
      confirmations: existsSync(confirmationsFile) ? readFileSync(confirmationsFile, 'utf8') : '',
      publicKey,
      remote,
      local,
    })
    if (!ok) fail(`main carries guard-file changes since ${remote.slice(0, 12)} that are not confirmed. Read and confirm them: scripts/agents/merge-wp.sh --confirm-guard-changes ${remote.slice(0, 12)}..${local.slice(0, 12)}`)
    // Every commit new on main's first-parent line is a merge merge-wp made and signed, or lies in a
    // range the maintainer confirmed (red team final F-3: a plain `git merge` skips review and checks).
    const log = gitRun('log', '-z', '--first-parent', '--format=%H%n%P%n%T%n%B', `${remote}..${local}`)
    // A list cut short would leave commits unchecked.
    if (log.status !== 0) fail(`git could not list the commits in ${remote.slice(0, 12)}..${local.slice(0, 12)}: ${log.error?.message ?? log.stderr}`)
    const commits = firstParentCommits(log.stdout)
    const ranges = confirmations(existsSync(confirmationsFile) ? readFileSync(confirmationsFile, 'utf8') : '', publicKey).map((c) => /^(\S+)\.\.(\S+)$/.exec(c.subject)).filter((m) => m !== null)
    // Asked only about a commit merge-wp did not sign, newest range first: each range is a git run.
    const inRange = ranges.reverse().map((m) => {
      let shas
      return (sha) => (shas ??= new Set(git('rev-list', '--first-parent', `${m[1]}..${m[2]}`).split('\n'))).has(sha)
    })
    const bad = unacceptedCommits({ commits, covered: (sha) => inRange.some((has) => has(sha)), publicKey })
    if (bad.length > 0) {
      fail(`main has commits that merge-wp neither merged nor signed, and no confirmation covers (${bad.slice(0, 5).map((c) => c.sha.slice(0, 12)).join(', ')}). Merge branches with scripts/agents/merge-wp.sh, or read and confirm the range: scripts/agents/merge-wp.sh --confirm-guard-changes ${remote.slice(0, 12)}..${local.slice(0, 12)}`)
    }
  }
}

// realpath: started through a symlink, a plain comparison would skip the check and exit 0.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main()
