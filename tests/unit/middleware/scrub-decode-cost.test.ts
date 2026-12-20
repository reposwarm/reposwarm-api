// AUD-API-20: megabytes of %XX text that does not decode, in one string of an
// answer, stalled the whole process: each bad run cost a thrown and caught
// URIError, several times over. 1 MB took about 3 s (5 MB: 17 s) where plain
// text of the same size takes about 50 ms.
import { describe, it, expect } from 'vitest'
import { scrubAnswer } from '../../../src/middleware/scrub.js'

const MB = 1024 * 1024
const text = (unit: string) => unit.repeat(Math.floor(MB / unit.length))
/** The fastest of `runs` calls, in ms, and that the text came back whole. */
function scrubTime(message: string, runs: number): number {
  let best = Infinity
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    const out = scrubAnswer({ failure: { message } })
    best = Math.min(best, performance.now() - started)
    expect(out.failure.message).toBe(message)
  }
  return best
}

describe('%XX text that does not decode costs about what plain text costs (AUD-API-20)', () => {
  // Measured against plain text in the same run, so a slow machine moves both.
  // main: 40 to 110 times plain; with one-pass decoding: 2 to 5 times.
  it.each([
    ['no UTF-8 at all', '%ffa'],
    ['Latin-1 %-encoding in prose', 'caf%E9 '],
    ['a cut-off UTF-8 sequence', '%E0%A4%A'],
    ['a bad run with an ASCII byte', '%c3%28x'],
  ])('1 MB of %s (%s) is scrubbed in under 15 times the time of 1 MB of plain text', (_label, unit) => {
    const plain = scrubTime(text('plain text '), 3)
    expect(scrubTime(text(unit), 2)).toBeLessThan(15 * plain)
  }, 60_000)
})
