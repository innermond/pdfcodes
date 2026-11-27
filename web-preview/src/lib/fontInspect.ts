// Checks an uploaded font file before it reaches the PDF generator.
//
// Ported from bizcard's lib/customFonts.ts (`inspectFont`); keep the two in step.
// The generator embeds TrueType (`glyf`) and CFF OpenType (`CFF `, `OTTO`) outlines
// and nothing else, and `Face::parse(..)?` fails the whole run on bad bytes — so
// reject here, with a message, instead.

/** Largest font file accepted (matches bizcard). */
export const MAX_CUSTOM_FONT_BYTES = 4 * 1024 * 1024

/** The characters the Romanian text on a card needs. */
const ROMANIAN_DIACRITICS = 'ăâîșțĂÂÎȘȚ'

/** `0x00010000`, `true` (TrueType outlines) or `OTTO` (CFF) same signatures as the Rust side. */
function isSfntFont(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false
  const head = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]
  return head === 0x00010000 || head === 0x74727565 || head === 0x4f54544f
}

export type FontRejection =
  | 'too-large'
  | 'not-truetype'
  | 'variable'
  | 'unparseable'
  | 'restricted'

export const REJECTION_MESSAGES: Record<FontRejection, string> = {
  'too-large': 'Fontul depășește 4 MB.',
  'not-truetype':
    'Acceptăm fonturi .ttf și .otf. Fișierele .woff, .woff2, .ttc și cele fără contururi nu pot fi încorporate în PDF.',
  variable: 'Fonturile variabile nu sunt acceptate. Folosește o variantă statică (Regular, Bold…).',
  unparseable: 'Fișierul nu pare un font valid.',
  restricted:
    'Licența acestui font interzice încorporarea lui în documente (restricted license). Folosește un font cu licență permisivă.',
}

export interface FontInspection {
  ok: boolean
  reason?: FontRejection
  /** Whether the font draws ă â î ș ț — only meaningful when `ok`. */
  hasDiacritics: boolean
}

interface Table {
  offset: number
  length: number
}

function readTables(view: DataView): Map<string, Table> | null {
  if (view.byteLength < 12) return null
  const count = view.getUint16(4)
  if (count === 0 || 12 + count * 16 > view.byteLength) return null
  const tables = new Map<string, Table>()
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16
    const tag = String.fromCharCode(
      view.getUint8(at),
      view.getUint8(at + 1),
      view.getUint8(at + 2),
      view.getUint8(at + 3),
    )
    const offset = view.getUint32(at + 8)
    const length = view.getUint32(at + 12)
    if (offset > view.byteLength || length > view.byteLength - offset) return null
    tables.set(tag, { offset, length })
  }
  return tables
}

/** Whether the cmap maps every code point in `wanted`. Formats 4 and 12 — what real fonts use. */
function cmapCovers(view: DataView, cmap: Table, wanted: number[]): boolean {
  const base = cmap.offset
  if (cmap.length < 4) return false
  const n = view.getUint16(base + 2)
  const subtables: { platform: number; encoding: number; offset: number }[] = []
  for (let i = 0; i < n; i++) {
    const at = base + 4 + i * 8
    if (at + 8 > base + cmap.length) break
    subtables.push({
      platform: view.getUint16(at),
      encoding: view.getUint16(at + 2),
      offset: view.getUint32(at + 4),
    })
  }
  const unicode = subtables.filter(
    (s) => s.platform === 0 || (s.platform === 3 && (s.encoding === 1 || s.encoding === 10)),
  )
  for (const sub of unicode) {
    const at = base + sub.offset
    if (at + 4 > view.byteLength) continue
    const format = view.getUint16(at)
    const has = (cp: number): boolean => {
      if (format === 4) {
        if (cp > 0xffff) return false
        const segX2 = view.getUint16(at + 6)
        const ends = at + 14
        const starts = ends + segX2 + 2
        const deltas = starts + segX2
        const ranges = deltas + segX2
        for (let s = 0; s < segX2; s += 2) {
          if (ranges + s + 2 > view.byteLength) return false
          const end = view.getUint16(ends + s)
          if (cp > end) continue
          const start = view.getUint16(starts + s)
          if (cp < start) return false
          const rangeOffset = view.getUint16(ranges + s)
          if (rangeOffset === 0) return ((cp + view.getInt16(deltas + s)) & 0xffff) !== 0
          const glyphAt = ranges + s + rangeOffset + (cp - start) * 2
          if (glyphAt + 2 > view.byteLength) return false
          return view.getUint16(glyphAt) !== 0
        }
        return false
      }
      if (format === 12) {
        const groups = view.getUint32(at + 12)
        for (let g = 0; g < groups; g++) {
          const gAt = at + 16 + g * 12
          if (gAt + 12 > view.byteLength) return false
          if (cp >= view.getUint32(gAt) && cp <= view.getUint32(gAt + 4)) return true
        }
        return false
      }
      return false
    }
    if (wanted.every(has)) return true
  }
  return false
}

/**
 * Decide whether `bytes` may become a custom font.
 *
 * Everything the engine would otherwise trip over is refused here: `fonts.rs` writes
 * `FontFile2` (TrueType outlines only) and `Face::parse(..)?` errors on anything else,
 * which would fail the whole render rather than fall back. `OS/2` `fsType` bit 1 is the
 * foundry saying "do not embed"; the PDF and the order's model.zip both embed the font.
 */
export function inspectFont(bytes: Uint8Array): FontInspection {
  const fail = (reason: FontRejection): FontInspection => ({ ok: false, reason, hasDiacritics: false })
  if (bytes.length > MAX_CUSTOM_FONT_BYTES) return fail('too-large')
  if (!isSfntFont(bytes)) return fail('not-truetype')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let tables: Map<string, Table> | null
  try {
    tables = readTables(view)
  } catch {
    tables = null
  }
  if (!tables) return fail('unparseable')
  // Outlines are either TrueType (`glyf`+`loca`) or PostScript (`CFF `); the engine embeds both.
  // CFF2 (variable OpenType) has neither table and falls to 'variable' below.
  const outlines = tables.has('CFF ') ? ['CFF '] : ['glyf', 'loca']
  for (const required of [...outlines, 'head', 'hhea', 'hmtx', 'maxp', 'cmap']) {
    if (!tables.has(required)) return fail(tables.has('CFF2') ? 'variable' : 'unparseable')
  }
  if (tables.has('fvar') || tables.has('CFF2')) return fail('variable')
  const os2 = tables.get('OS/2')
  if (os2 && os2.length >= 10) {
    const fsType = view.getUint16(os2.offset + 8)
    if (fsType & 0x0002) return fail('restricted')
  }
  let hasDiacritics = false
  try {
    hasDiacritics = cmapCovers(
      view,
      tables.get('cmap')!,
      [...ROMANIAN_DIACRITICS].map((c) => c.codePointAt(0)!),
    )
  } catch {
    hasDiacritics = false
  }
  return { ok: true, hasDiacritics }
}
