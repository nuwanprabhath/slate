#!/usr/bin/env node
// Has GitHub's CI test a branch merged into main, before the merge exists:
//
//   node scripts/test-merge.mjs <branch>
//
// It builds the merge commit without touching any checkout, pushes it to ci/merge-<hash> (public, like any branch), and
// follows the run. merge-wp then finds that run by itself. Running this again picks up a run in progress, and does
// nothing once one passed. A new commit on the branch or on main is another merge, and needs another run.
import { execFileSync, spawnSync } from 'node:child_process'
import { mergedTree, passingTest, testCommit, thisRepository } from './agents/merge-test.mjs'
import { clock, log } from './progress.mjs'
import { follow } from './release.mjs'

const POLL_MS = 20_000
const fail = (message) => {
  console.error(`test-merge: ${message}`)
  process.exit(1)
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const commitOf = (ref) => {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}^{commit}`], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : fail(`no branch ${ref}`)
}
/** Null when `gh api` fails: polling outlasts a dropped connection. */
const api = (path) => {
  const r = spawnSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? JSON.parse(r.stdout) : null
}

const [name, ...rest] = process.argv.slice(2)
if (!name || name.startsWith('-') || rest.length > 0) {
  console.error('usage: node scripts/test-merge.mjs <branch>')
  process.exit(64)
}
const [base, head] = [commitOf('main'), commitOf(name)]
const tree = mergedTree(base, head)
if (tree === null) fail(`${name} conflicts with main; resolve it on the branch (git merge main there) and try again`)
const sha = testCommit({ base, head, tree })
const repository = thisRepository()
const branch = `ci/merge-${sha.slice(0, 12)}`

if (passingTest({ sha, repository }) === null) {
  if (git('ls-remote', '--heads', 'origin', branch) === '') {
    log(`Pushing the merge of ${name} (${head.slice(0, 12)}) into main (${base.slice(0, 12)}) to ${branch}`)
    if (spawnSync('git', ['push', '--quiet', 'origin', `${sha}:refs/heads/${branch}`], { stdio: 'inherit' }).status !== 0) fail(`${branch} was not pushed (see above)`)
  }
  const c = clock('CI')
  const why = await follow({
    what: 'CI',
    find: () => api(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&branch=${encodeURIComponent(branch)}&event=push&per_page=1`)?.workflow_runs[0] ?? null,
    jobsOf: (r) => api(`repos/${repository}/actions/runs/${String(r.id)}/jobs?filter=latest&per_page=100`)?.jobs ?? [],
    requeue: (r) => {
      if (spawnSync('gh', ['run', 'rerun', String(r.id), '--failed', '--repo', repository], { stdio: 'inherit' }).status !== 0) fail('GitHub did not take the request to run again')
    },
    wait: () => new Promise((resolve) => setTimeout(resolve, POLL_MS)),
    log,
    status: c.set,
  })
  log(`CI: ${why === null ? 'passed' : 'stopped'} after ${c.stop()}`)
  if (why !== null) fail(why)
}
log(`CI passed on the merge of ${name}. The maintainer can merge it: scripts/agents/merge-wp.sh ${name}`)
// The run outlives its branch. One another copy of this script already deleted is no error.
if (git('ls-remote', '--heads', 'origin', branch) !== '') spawnSync('git', ['push', '--quiet', 'origin', `:refs/heads/${branch}`], { stdio: 'inherit' })
