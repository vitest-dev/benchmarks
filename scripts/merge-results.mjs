// Merges several bench result files of the same vitest version into one, by
// pooling every cell's samples and taking the median and min of the pool.
// The CI comparison runs each version in interleaved rounds and merges them
// per version, so slow phases of a shared runner hit both versions alike.
//
//   node scripts/merge-results.mjs --label 5.1.0 --out results/a.json results/a-1.json results/a-2.json
//
// --label replaces `meta.vitest`, the column header in render-results.mjs;
// the version the binary reported moves to `meta.vitestVersion`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const args = process.argv.slice(2)
const files = []
let label
let out
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--label')
    label = args[++index]
  else if (args[index] === '--out')
    out = args[++index]
  else
    files.push(args[index])
}
if (!out || files.length === 0) {
  console.error('usage: node scripts/merge-results.mjs [--label name] --out merged.json <results.json> [more.json ...]')
  process.exit(1)
}

const median = (values) => {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted.length ? sorted[sorted.length >> 1] : null
}

const inputs = files.map(file => JSON.parse(readFileSync(file, 'utf8')))
const versions = new Set(inputs.map(input => input.meta.vitest))
if (versions.size > 1) {
  console.error(`refusing to merge different vitest versions: ${[...versions].join(', ')}`)
  process.exit(1)
}

const rows = new Map()
for (const { results } of inputs) {
  for (const row of results) {
    const id = `${row.app}|${row.key}`
    const merged = rows.get(id)
    if (!merged) {
      rows.set(id, { ...row, samples: [...row.samples] })
      continue
    }
    merged.samples.push(...row.samples)
    merged.duration = row.duration ?? merged.duration
    merged.error ??= row.error
  }
}

const results = [...rows.values()].map(row => ({
  ...row,
  median: row.error ? null : median(row.samples),
  min: row.error || row.samples.length === 0 ? null : Math.min(...row.samples),
}))

const meta = {
  ...inputs[0].meta,
  label: label ?? inputs[0].meta.label,
  vitest: label ?? inputs[0].meta.vitest,
  // already set when merging merged files (one per app in CI)
  vitestVersion: inputs[0].meta.vitestVersion ?? inputs[0].meta.vitest,
  rounds: inputs[0].meta.rounds ?? inputs.length,
  date: inputs.at(-1).meta.date,
}

mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify({ meta, results }, null, 2))
console.log(`merged ${inputs.length} files, ${results.length} cells -> ${out}`)
