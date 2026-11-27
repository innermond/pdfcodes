// What `inspectFont` lets through: the real bundled Montserrat, and edits of its bytes
// standing in for the files a visitor might bring that the engine cannot embed.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { inspectFont, MAX_CUSTOM_FONT_BYTES } from './fontInspect'

const montserrat = new Uint8Array(readFileSync(new URL('../../../src/assets/fonts/Montserrat-Bold.ttf', import.meta.url)))

const cff = new Uint8Array(readFileSync(new URL('../../../src/assets/fonts/test/NimbusSans-Regular.otf', import.meta.url)))

function withTag(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const copy = bytes.slice()
  const view = new DataView(copy.buffer)
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16
    if (String.fromCharCode(copy[at], copy[at + 1], copy[at + 2], copy[at + 3]) === from) {
      for (let c = 0; c < 4; c++) copy[at + c] = to.charCodeAt(c)
    }
  }
  return copy
}

describe('inspectFont', () => {
  it('accepts a static TrueType font and reports its diacritics', () => {
    const verdict = inspectFont(montserrat)
    expect(verdict.ok).toBe(true)
    expect(verdict.hasDiacritics).toBe(true)
  })

  it('accepts a CFF OpenType font and reads its diacritics', () => {
    const verdict = inspectFont(cff)
    expect(verdict.ok).toBe(true)
    expect(verdict.hasDiacritics).toBe(true)
  })

  it('refuses what is not sfnt at all', () => {
    expect(inspectFont(new TextEncoder().encode('wOF2 not really a font at all')).reason).toBe('not-truetype')
  })

  it('refuses a font with no outlines, a variable one and a truncated one', () => {
    expect(inspectFont(withTag(montserrat, 'glyf', 'xxxx')).reason).toBe('unparseable')
    expect(inspectFont(withTag(cff, 'CFF ', 'CFF2')).reason).toBe('variable')
    expect(inspectFont(withTag(montserrat, 'name', 'fvar')).reason).toBe('variable')
    expect(inspectFont(montserrat.slice(0, 200)).reason).toBe('unparseable')
  })

  it('refuses a font above the size cap', () => {
    const big = new Uint8Array(MAX_CUSTOM_FONT_BYTES + 1)
    big.set(montserrat.slice(0, 12))
    expect(inspectFont(big).reason).toBe('too-large')
  })

  it('refuses a font whose licence forbids embedding (fsType bit 1)', () => {
    const copy = montserrat.slice()
    const view = new DataView(copy.buffer)
    for (let i = 0; i < view.getUint16(4); i++) {
      const at = 12 + i * 16
      if (String.fromCharCode(copy[at], copy[at + 1], copy[at + 2], copy[at + 3]) === 'OS/2') {
        view.setUint16(view.getUint32(at + 8) + 8, 0x0002)
      }
    }
    expect(inspectFont(copy).reason).toBe('restricted')
  })
})
