// scrubPairs finds pairs from each `:`/`=` instead of the earlier regex scan, which
// tried a 64-char name at every start position (slow on long word runs). This
// checks it against that regex scan (kept here as the reference) on random text.
import { describe, it, expect } from 'vitest'
import { scrubPairs, scrub } from '../../../src/middleware/scrub.js'

const PAIR = /([\w-]{1,64})(\\{0,8}["']?[ \t]{0,8}[:=][ \t]{0,8}\\{0,8}["']?)[^\s"'\\,;&}]{4}/g
const RUN_END = /[\s"'\\,;&}]/
const SECRET_WORD = /key|token|secret|password|passwd|pat|credential/i
// The reference: the scan main had, with the name test passed in (the real one is private).
function reference(text: string, secretName: (n: string) => boolean): string {
  let out = '', last = 0
  PAIR.lastIndex = 0
  for (let m = PAIR.exec(text); m; m = PAIR.exec(text)) {
    const [, name, sep] = m
    if (secretName(name)) {
      let end = m.index + name.length + sep.length
      while (end < text.length && !RUN_END.test(text[end])) end++
      out += text.slice(last, m.index) + name + sep + '[redacted]'
      last = end
      PAIR.lastIndex = end
    } else {
      PAIR.lastIndex = m.index + name.length + sep.length
    }
  }
  return out + text.slice(last)
}

// The real name test, read back through scrubPairs itself on a plain `name=abcd` pair.
const isSecretName = (n: string) => scrubPairs(`${n}=abcd`) !== `${n}=abcd`

let seed = 17
const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
const PIECES = ['a', 'b', 'Z', '9', '_', '-', 'token', 'key', 'pat', 'path', 'monkey', 'max_tokens', ':', '=', ' ', '\t', '"', "'", '\\', ',', ';', '&', '}', '@', '/', '.', 'x'.repeat(70), 'secret', '\n', '\u00a0', '\u2028', '\x01', '\x7f', 'é', 'K', '\r']

describe('scrubPairs matches the earlier regex scan', () => {
  it('on 50000 random texts', () => {
    expect(SECRET_WORD.test('token')).toBe(true)
    let diffs = 0
    for (let i = 0; i < 50_000; i++) {
      let t = ''
      const len = 1 + rand(40)
      for (let j = 0; j < len; j++) t += PIECES[rand(PIECES.length)]
      const want = reference(t, isSecretName)
      const got = scrubPairs(t)
      if (got !== want) { diffs++; if (diffs < 5) expect({ t, got }).toEqual({ t, got: want }) }
    }
    expect(diffs).toBe(0)
  })

  it.each([
    ['name of 64 chars before', 'a'.repeat(100) + 'token=abcd1234'],
    ['8 blanks each side', 'token' + ' '.repeat(8) + ':' + ' '.repeat(8) + 'abcd'],
    ['9 blanks', 'token' + ' '.repeat(9) + ':abcd'],
    ['8 backslashes and quotes', 'token' + '\\'.repeat(8) + '":' + '\\'.repeat(8) + '"abcd'],
    ['9 backslashes', 'token' + '\\'.repeat(9) + '":abcd'],
    ['value of 3', 'token=abc'],
    ['pair in a value', 'message=token=abcd1234'],
    ['two pairs', 'api_key=abcd1234 password: "efgh5678"'],
    ['a secret word just past the 64-char name', 'token' + 'x'.repeat(70) + '=abcd'],
    ['a single quote inside the first 4 value chars', "token=ab'cd"],
    ['a double quote inside the first 4 value chars', 'token=ab"cd'],
  ])('%s', (_name, t) => {
    expect(scrubPairs(t)).toBe(reference(t, isSecretName))
  })

  it('a long word run with a separator now and then is fast', () => {
    const t = ('a'.repeat(8000) + ' :bbbb token ').repeat(500)
    const start = performance.now()
    scrub(t)
    for (let i = 0; i < t.length; i += 8192) scrubPairs(t.slice(i, i + 8192))
    expect(performance.now() - start).toBeLessThan(2000)
  })
})
