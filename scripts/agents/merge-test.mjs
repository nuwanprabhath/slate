#!/usr/bin/env node
// Whether GitHub's CI passed on a merge before main holds it. merge-wp and the pre-push hook ask here instead of running
// the tests on this Mac; scripts/test-merge.mjs is what has them run.
//
//   merge-test.mjs passed <commit>    exit 0 when CI passed on this commit, or on a merge of the same parents and tree
//
// The tested commit is a function of the merge's parents and tree alone, so whoever asks works out its hash and trusts
// nobody's word for it: a green run on that hash is a green run on those exact files.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WHO = { NAME: 'Slate merge test', EMAIL: 'merge-test@slate.invalid' }
const runGit = (args, env = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim()

/** Writes the commit CI tests for a merge of `head` into `base` with this `tree`, and returns its hash: always the same one. */
export function testCommit({ base, head, tree }, git = runGit) {
  const date = `${git(['show', '-s', '--format=%ct', head])} +0000`
  const env = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((r) => [...Object.entries(WHO).map(([k, v]) => [`GIT_${r}_${k}`, v]), [`GIT_${r}_DATE`, date]]))
  return git(['-c', 'i18n.commitEncoding=UTF-8', 'commit-tree', tree, '-p', base, '-p', head, '-m', `ci: test the merge of ${head.slice(0, 12)} into ${base.slice(0, 12)}`], env)
}

/** The tree `git merge` makes of the two commits, without touching any checkout; null when they conflict. */
export function mergedTree(base, head, git = runGit) {
  try {
    return git(['merge-tree', '--write-tree', base, head]).split('\n')[0]
  } catch (error) {
    if (error.status === 1) return null
    throw error
  }
}

/**
 * Whether this run is the whole gate, finished and green, on a push of exactly `sha` to ci/** or release/** in this
 * repository. A pull request's run never counts: it carries the commit's hash but tests GitHub's merge into a base the
 * pull request chose, with that merge's workflow.
 */
export function isPassingTest(run, { sha, repository }) {
  return run.path === '.github/workflows/ci.yml'
    && run.event === 'push'
    && run.head_sha === sha
    && /^(?:ci|release)\//.test(run.head_branch ?? '')
    && run.head_repository?.full_name === repository
    && run.status === 'completed'
    && run.conclusion === 'success'
}

/** `owner/name` of a GitHub remote's URL, or null. */
export const repositoryOf = (url) => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null
/** From the root package.json, a guard file: `.git/config` can be pointed at a repository whose CI passes anything. */
export const thisRepository = () => {
  const repository = repositoryOf(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).repository.url)
  if (repository === null) throw new Error('package.json names no GitHub repository')
  return repository
}

const api = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }))

/** The web address of the CI run that passed on `sha`, or null. Throws when GitHub cannot be asked. */
export function passingTest({ sha, repository }, get = api) {
  const { workflow_runs: runs } = get(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&status=success&per_page=20`)
  return runs.find((r) => isPassingTest(r, { sha, repository }))?.html_url ?? null
}

// realpath: started through a symlink, a plain comparison would skip the check and exit 0.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [command, commit] = process.argv.slice(2)
  if (command !== 'passed' || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
    console.error('usage: merge-test.mjs passed <commit, in full>')
    process.exit(2)
  }
  try {
    const repository = thisRepository()
    const [tree, ...parents] = runGit(['--no-replace-objects', 'show', '-s', '--format=%T %P', commit]).split(' ').filter(Boolean)
    const url = passingTest({ sha: commit, repository })
      ?? (parents.length === 2 ? passingTest({ sha: testCommit({ base: parents[0], head: parents[1], tree }), repository }) : null)
    if (url === null) throw new Error(`CI has not passed on ${commit.slice(0, 12)}`)
    console.log(`CI passed on these files: ${url}`)
  } catch (error) {
    console.error(`merge-test: ${String(error.message).split('\n')[0]}`)
    process.exit(1)
  }
}
