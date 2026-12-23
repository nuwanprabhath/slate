import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fcRuns, fuzzTimeout } from '../../desktop/test/fuzz'
import { linkFieldRuns } from '../src/fieldLinks'

const word = fc.constantFrom('', ' ', 'a', ' more text ', 'HYPERLINK', '"q"', '\\l ')
const FIELD = '\uFDDFHYPERLINK "https://example.com/a"'
/** Text cut into runs anywhere, so that codes straddle them. */
const cut = (text: string, at: number[]) => {
  const ends = [...at.map((n) => n % (text.length + 1)).sort((a, b) => a - b), text.length]
  return ends.map((end, i) => ({ text: text.slice(ends[i - 1] ?? 0, end), linked: false }))
}

describe('linkFieldRuns properties', () => {
  it('T-FLD-01: wherever the runs are cut, only the codes go and no other text is lost', () => {
    fc.assert(
      fc.property(fc.array(word, { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 6 }), (words, at) => {
        // Every code is followed by display text, so none needs the address written in its place.
        const runs = cut(words.map((w) => `${w}${FIELD}shown`).join(''), at)
        const out = linkFieldRuns(runs).map((pieces, i) => pieces?.map((p) => p.text).join('') ?? runs[i]!.text)
        expect(out.join('')).toBe(words.map((w) => `${w}shown`).join(''))
      }),
      fcRuns(2, 500),
    )
  }, fuzzTimeout(10_000))

  it('T-FLD-02: text without a marker is left as it is', () => {
    fc.assert(
      fc.property(fc.array(word, { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 6 }), (words, at) => {
        expect(linkFieldRuns(cut(words.join(''), at)).every((p) => p === null)).toBe(true)
      }),
      fcRuns(2, 500),
    )
  }, fuzzTimeout(10_000))
})
