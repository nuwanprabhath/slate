#!/usr/bin/env node
// Asks again for the machines GitHub never gave a CI run on main (requeue.yml starts this when such a run ends). GitHub
// drops a job after about 15 minutes without a Mac, which turned main red with nothing wrong. A run in which any job
// really ran and failed is left red.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MAX_REQUEUES, runVerdict } from '../release.mjs'

/** Null when the run is to be asked again, else why not. `mainSha` is where main is now. */
export function whyNot({ run, jobs, mainSha }) {
  if (run.path !== '.github/workflows/ci.yml' || run.event !== 'push' || run.head_branch !== 'main') return 'not a CI run of a push to main'
  if (run.status !== 'completed') return 'it is running'
  // CI keeps one run per branch, so asking for an old commit again would cancel the run of the newer one.
  if (run.head_sha !== mainSha) return 'main has moved on'
  const verdict = runVerdict(run, jobs)
  if (verdict.state !== 'requeue') return verdict.state === 'passed' ? 'it passed' : `a job failed or was stopped: ${verdict.jobs.join(', ')}`
  if (run.run_attempt > MAX_REQUEUES) return `no machine after ${String(run.run_attempt)} tries`
  return null
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { GITHUB_REPOSITORY: repository, RUN_ID: id } = process.env
  const gh = (...args) => {
    const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (r.status !== 0) throw new Error(`gh ${args.join(' ')}: ${r.stderr}`)
    return r.stdout
  }
  const api = (path) => JSON.parse(gh('api', `repos/${repository}/${path}`))
  if (!/^\d+$/.test(id ?? '')) throw new Error('RUN_ID is not a run')
  const reason = whyNot({ run: api(`actions/runs/${id}`), jobs: api(`actions/runs/${id}/jobs?filter=latest&per_page=100`).jobs, mainSha: api('git/ref/heads/main').object.sha })
  if (reason === null) gh('run', 'rerun', id, '--failed', '--repo', repository)
  console.log(reason === null ? 'GitHub gave no machine to some jobs; asked again.' : `Left as it is: ${reason}.`)
}
