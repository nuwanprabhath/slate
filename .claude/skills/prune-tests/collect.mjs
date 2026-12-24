#!/usr/bin/env node
// Puts the parts of a "Measure the tests" run (.github/workflows/measure-tests.yml) together as one run of measure.mjs
// and overlap.mjs would have left them.
//
//   node .claude/skills/prune-tests/collect.mjs <folder with part-*> <out>
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [parts, out] = process.argv.slice(2)
if (!parts || !out) { console.error('usage: collect.mjs <folder with part-*> <out>'); process.exit(2) }
const ci = join(out, 'ci')
mkdirSync(ci, { recursive: true })
let summary = null
const slowest = []
for (const part of readdirSync(parts).sort()) {
  const from = join(parts, part)
  if (existsSync(join(from, 'overlap'))) cpSync(join(from, 'overlap'), join(out, 'overlap'), { recursive: true })
  if (!existsSync(join(from, 'ci'))) continue
  const its = JSON.parse(readFileSync(join(from, 'ci', 'summary.json'), 'utf8'))
  if (Object.keys(its.layers).length === 0) { console.error(`collect: ${part} measured nothing`); process.exitCode = 1 }
  slowest.push(readFileSync(join(from, 'ci', 'slowest.md'), 'utf8'))
  cpSync(join(from, 'ci'), ci, { recursive: true })
  summary = { ...its, layers: { ...summary?.layers, ...its.layers } }
}
if (summary === null) { console.error('collect: no part has a summary'); process.exit(1) }
writeFileSync(join(ci, 'summary.json'), JSON.stringify(summary, null, 1))
writeFileSync(join(ci, 'slowest.md'), slowest.join('\n'))
console.log(`collect: ${Object.keys(summary.layers).join(', ')}${existsSync(join(out, 'overlap')) ? ', overlap' : ''}`)
