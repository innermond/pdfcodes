import { useEffect, useId, useState } from 'react'
import { FontSearchBox } from '@shared/FontSearchBox'
import { SelectField } from './fields'
import {
  fetchGoogleFont,
  familySupportsLatinExt,
  PREVIEW_SAMPLE,
  searchGoogleFonts,
  stylesForFamily,
  GOOGLE_FONT_STYLES,
  type GoogleFontStyle,
} from '../lib/googleFonts'
import type { LoadedFont } from '../lib/fonts'
import { m } from '../paraglide/messages'

export interface GoogleFontSelection {
  family: string
  style: GoogleFontStyle
}

// Searchable picker for the Google Fonts catalog (see
// src/lib/googleFonts.ts). On selection, fetches the chosen family/style's
// .ttf bytes and reports both the selection (for re-rendering this picker
// when switching between words) and the resulting LoadedFont (for use in the
// generator, the same way an uploaded .ttf/.otf is used).
export function GoogleFontPicker({
  value,
  onChange,
}: {
  value: GoogleFontSelection | null
  onChange: (selection: GoogleFontSelection | null, font: LoadedFont | null) => void
}) {
  const [styles, setStyles] = useState<GoogleFontStyle[]>([])
  const [loading, setLoading] = useState(false)
  const inputId = useId()
  const [error, setError] = useState<string | null>(null)
  // False when the selected family can't render Romanian diacritics (no
  // latin-ext subset). Defaults true so unknown fonts don't warn.
  const [latinExtOk, setLatinExtOk] = useState(true)
  // Load the styles available for the currently selected family.
  useEffect(() => {
    if (!value?.family) return
    let cancelled = false
    stylesForFamily(value.family).then((s) => {
      if (!cancelled) setStyles(s)
    })
    return () => {
      cancelled = true
    }
  }, [value?.family])

  // Check whether the selected family covers Romanian diacritics (latin-ext).
  // No reset when the family is empty: the warning JSX is gated on
  // `value?.family`, so a stale value can't surface without a selection.
  useEffect(() => {
    if (!value?.family) return
    let cancelled = false
    familySupportsLatinExt(value.family).then((ok) => {
      if (!cancelled) setLatinExtOk(ok)
    })
    return () => {
      cancelled = true
    }
  }, [value?.family])

  async function apply(family: string, style: GoogleFontStyle) {
    setLoading(true)
    setError(null)
    try {
      const available = await stylesForFamily(family)
      if (available.length === 0) {
        throw new Error(m.fonts_not_found({ family }))
      }
      const resolvedStyle = available.includes(style) ? style : available[0]
      const font = await fetchGoogleFont(family, resolvedStyle)
      onChange({ family, style: resolvedStyle }, font)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      onChange(null, null)
    } finally {
      setLoading(false)
    }
  }

  function selectStyle(style: GoogleFontStyle) {
    if (!value?.family) return
    void apply(value.family, style)
  }

  function clear() {
    setStyles([])
    setError(null)
    onChange(null, null)
  }

  return (
    <div className="flex flex-col gap-inner">
      <div className="flex min-w-0 flex-col gap-tight text-label text-gray-700 dark:text-gray-300">
        <label htmlFor={inputId}>{m.fonts_google_font_label()}</label>
        <FontSearchBox
          inputId={inputId}
          search={searchGoogleFonts}
          onSelect={(family) => void apply(family, value?.style ?? 'regular')}
          selectedFamily={value?.family}
          placeholder={value?.family ?? m.fonts_search_placeholder()}
          labels={{
            all: m.fonts_category_all(),
            categories: {
              'sans-serif': m.fonts_category_sans_serif(),
              serif: m.fonts_category_serif(),
              handwriting: m.fonts_category_handwriting(),
              display: m.fonts_category_display(),
              monospace: m.fonts_category_monospace(),
            },
          }}
        />
      </div>

      {value?.family && (
        <span className="text-page leading-tight text-gray-900 dark:text-gray-100" style={{ fontFamily: `"${value.family}", sans-serif` }}>
          {PREVIEW_SAMPLE}
        </span>
      )}

      {value?.family && !latinExtOk && (
        <p className="text-label text-amber-600 dark:text-amber-400">
          {m.fonts_no_latin_ext()}
        </p>
      )}

      {value?.family && styles.length > 0 && (
        <div className="flex items-end gap-inner">
          <SelectField
            label={m.fonts_style_label()}
            value={value.style}
            onChange={selectStyle}
            options={GOOGLE_FONT_STYLES.filter((s) => styles.includes(s.value))}
          />
          <button
            type="button"
            onClick={clear}
            className="rounded-lg border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {m.common_delete()}
          </button>
        </div>
      )}

      {loading && <p className="text-label text-gray-500 dark:text-gray-400">{m.fonts_loading()}</p>}
      {error && <p className="text-label text-red-600 dark:text-red-400">{error}</p>}
    </div>
  )
}
