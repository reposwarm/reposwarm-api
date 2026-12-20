// AUD-API-20: megabytes of %XX text that does not decode, in one string of an
// answer, stalled the whole process: each bad run cost a thrown and caught
// URIError, several times over. 1 MB took about 3 s (5 MB: 17 s) where plain
// text of the same size takes about 50 ms.
import { describe, it, expect } from 'vitest'
import { scrubAnswer, decodeRuns } from '../../../src/middleware/scrub.js'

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

// The decoding itself must not change: this is what main did, with a throw per bad run.
const asciiOnly = (run: string) => run.replace(/%([0-7][0-9a-f])/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
const decodedBefore = (s: string) => s.replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run) } catch { return asciiOnly(run) } })

describe('decodeRuns gives, for every text, what decodeURIComponent per %XX run gave before', () => {
  it.each([
    // Runs that are UTF-8: decoded whole.
    ['ASCII', 'a%41%7a%20b', 'aAz b'],
    ['2, 3 and 4 bytes', '%C3%A9 %E2%82%AC %F0%9F%98%80', 'é € 😀'],
    ['lower-case hex', '%c3%a9%e2%82%ac', 'é€'],
    ['the first and last code point of each length', '%00%7F%C2%80%DF%BF%E0%A0%80%EF%BF%BF%F0%90%80%80%F4%8F%BF%BF', '\u0000\u007f\u0080\u07ff\u0800\uffff\u{10000}\u{10ffff}'],
    ['around the surrogates', '%ED%9F%BF%EE%80%80', '\ud7ff\ue000'],
    ['a byte order mark', '%EF%BB%BFx', '\ufeffx'],
    ['an encoded %: one level per call', '%2541 %252541', '%41 %2541'],
    // Runs that are not UTF-8: only their ASCII bytes are decoded.
    ['a byte that starts nothing', '%ff %80 %BF %C0 %C1 %F5 %FE', '%ff %80 %BF %C0 %C1 %F5 %FE'],
    ['a sequence cut off by the end of the run', '%C3 %E2%82 %F0%9F%98 %c3x', '%C3 %E2%82 %F0%9F%98 %c3x'],
    ['a wrong second byte', '%C3%28 %E2%28%AC %F0%28%98%80', '%C3( %E2(%AC %F0(%98%80'],
    ['overlong forms', '%C0%80 %C1%BF %E0%80%80 %E0%9F%BF %F0%80%80%80 %F0%8F%BF%BF', '%C0%80 %C1%BF %E0%80%80 %E0%9F%BF %F0%80%80%80 %F0%8F%BF%BF'],
    ['surrogates', '%ED%A0%80 %ED%BF%BF %ED%A0%BD%ED%B8%80', '%ED%A0%80 %ED%BF%BF %ED%A0%BD%ED%B8%80'],
    ['past U+10FFFF', '%F4%90%80%80 %F7%BF%BF%BF', '%F4%90%80%80 %F7%BF%BF%BF'],
    ['good UTF-8 in a run with one bad byte stays encoded', '%C3%A9%ff%41%e2%82%ac%40', '%C3%A9%ffA%e2%82%ac@'],
    ['Latin-1 in prose', 'caf%E9 au lait', 'caf%E9 au lait'],
    // Text that is no %XX.
    ['broken escapes', '% %% %4 %zz %g1 %1g 100% %', '% %% %4 %zz %g1 %1g 100% %'],
    ['a run after a lone %', '%%41 %4%41 %zz%41', '%A %4A %zzA'],
    ['signs that only look like hex digits', '%４１ %4\u0661 %\u0131f', '%４１ %4\u0661 %\u0131f'],
    ['no % at all', 'plain text', 'plain text'],
    ['empty', '', ''],
  ])('%s', (_label, text, decoded) => {
    expect(decodeRuns(text)).toBe(decoded)
    expect(decodedBefore(text)).toBe(decoded)
  })

  it('20,000 random texts of %XX runs, broken escapes and other signs decode as before', () => {
    let seed = 20261220
    const random = (below: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % below }
    const hex = (byte: number) => `%${byte.toString(16).padStart(2, '0')}`
    const edges = [0x00, 0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc2, 0xdf, 0xe0, 0xed, 0xef, 0xf0, 0xf4, 0xf5, 0xff]
    const others = ['%', '%4', '%zz', 'a', 'F', ' ', 'é', '😀']
    for (let i = 0; i < 20_000; i++) {
      let text = ''
      for (let parts = 1 + random(10); parts > 0; parts--) {
        const kind = random(10)
        text += kind < 5 ? hex(edges[random(edges.length)]) : kind < 8 ? hex(random(256)).toUpperCase() : others[random(others.length)]
      }
      expect(decodeRuns(text)).toBe(decodedBefore(text))
    }
  })
})
