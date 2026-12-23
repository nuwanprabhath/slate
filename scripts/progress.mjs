// What the maintainer's scripts show while they wait: named steps and a running clock.
const elapsed = (since) => {
  const s = Math.round((Date.now() - since) / 1000)
  return s < 60 ? `${String(s)} s` : `${String(Math.floor(s / 60))} min ${String(s % 60)} s`
}
const live = process.stdout.isTTY === true
const clearLine = live ? '\r\x1b[K' : ''
export const log = (line) => console.log(`${clearLine}${new Date().toTimeString().slice(0, 5)} ${line}`)

/** Keeps the last line of the terminal saying what is awaited and for how long. Returns what replaces and what ends it. */
export function clock(first) {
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
export async function step(name, work) {
  if (!live) log(`${name}...`)
  const c = clock(name)
  const result = await work
  log(`${name}: ${c.stop()}`)
  return result
}
