import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { CardCanvas, type ContourCutShape } from './components/CardCanvas'
import { WizardFooter, WizardNav } from './components/WizardNav'
import { canJoinPrevious, continuesPrevious } from './lib/wordUnits'
import { CheckboxField, ColorField, FileField, LinkedDimensions, NumberField, RadioGroupField, Section, SelectField, TextField } from './components/fields'
import { type GenerateResult } from './lib/generate'
import { generateBatched, type BatchProgress, type PrintArtifact } from './lib/generateBatched'
import type { GoogleFontSelection } from './components/GoogleFontPicker'
import { assetPoolChunk, cameraChunk, codeSourceChunk, fontPickerChunk, preloadStep, resultChunk } from './lib/chunks'
import { downloadBlob as sharedDownloadBlob } from '@shared/download'
import { downloadPoolAsset, type AssetPoolEndpoints, type PoolAsset } from '@shared/assetPool'
import { isCameraAvailable } from '@shared/camera'
import { fetchGoogleFont } from './lib/googleFonts'
import { DEFAULT_FONT_FAMILY, ensureDefaultFont, fontFamilyForWord, getDefaultFontBytes, loadFontFile, syncDocumentFonts, type LoadedFont } from './lib/fonts'
import { buildFontFaceCss, copyBlobToClipboard, downloadBlob, rasterizePreview } from './lib/screenshot'
import { blobToPngFile, imageBlobFromDataTransfer, readImageBlobFromClipboard, SUPPORTED_IMAGE_TYPES } from '@shared/clipboardImage'
import { readVectorFileFromClipboard, vectorFileFromDataTransfer } from './lib/clipboardImage'
import { ensureWasmInit, generate_with_options, generate_shape_pdf, generate_polygon_pdf, generate_simple_background_pdf, generate_image_background_pdf } from './lib/wasm'
import { svgToPdf } from './lib/svgWasm'
import { useUndoHistory } from './lib/undoHistory'
import { describePdfCodes } from './lib/agentState'
import { inspectSvg, isSvgFile, looksLikeSvg, prepareSvgForBackground } from './lib/svgBackground'
import type { PresetResources } from './lib/presetBundle'
import { fetchHostPreset, readHostPreset, type HostPreset } from './lib/hostPreset'
import { buildJsOptions, BLEND_MODES, defaultPageOptions, MM, defaultWordStyle, splitWords, horizontalAlignXMm, verticalAlignYMm, baseAlign, isSymbolKind, migrateWord, symbolSizeMm, MIN_NARROW_BAR_MM, QR_CODE_PLACEHOLDER, QR_ECC_LEVELS, QR_MIN_MODULE_MM, SYMBOLOGIES, type Align, type BlendMode, type CodeKind, type ContourAlignRect, type PageOptions, type QrEcc, type Symbology, type VAlign, type WordStyle } from './lib/options'
import { encodeSymbol, moduleWidthMm } from './lib/symbolBits'
import { symbologyFitsColumn } from './lib/symbologyFit'
import { computeContourKeepRegion, contourLocalPolygons, type Pt } from './lib/contourKeepRegion'
import { contourDisplayFootprintMm } from './lib/contourFootprint'
import { axisClearance, backgroundCoversCut } from './lib/cutClearance'
import { polygonsAreAxisAlignedRect, polygonsBBox, polygonsToPathD } from './lib/contourOffset'
import { polygonAspectExtent, starInnerRatio } from './lib/contourMask'
import { CSV_PREVIEW_ROW_COUNT, defaultCodeColumn, generateCsvPreview, generateSampleRow, leaderColumn, maxGroupRowCount, mergeFields, normalizeColumns, oldFieldsPerField, randomCodeSpace, streamCodesCsv, totalRowCount, type CodeColumnConfig } from './lib/codeSource'
import { serializeRows, describeDelimiter, isRaggedRowsWarning, keptRows, rowsToLeaderValues, skippedRows } from './lib/csvSerialize'
import { solidColorBackground } from './lib/solidColorBackground'
import type { PdfBackground } from './lib/pdfBackground'
import { computeContourInteriorMaskPath } from './lib/contourInteriorMask'
import { needsPngConversion, sniffBrowserRaster } from './lib/imageSniff'
import { ColorSampleContext, imageUrlToCanvas, previewPointToBackgroundFrac, sampleCanvasColorAt } from './lib/colorSample'
import { cmykToRgb, colorToCss, contrastColor, parseCmyk } from './lib/cmyk'
import { randomWordFittingWidth } from './lib/randomWords'
import { useTheme } from './lib/theme'
import { m } from './paraglide/messages'
import { formatNumber } from './lib/formatNumber'

// --- Lazily-loaded heavy dependencies (per-step code splitting) ---------------
// Each of these modules pulls in a large library that only a specific step
// needs: pdfjs-dist (~600 KB) for the background/contour previews (Steps 1 & 2),
// PapaParse for CSV upload (Step 3), and fflate for preset .zip bundles (Step 5
// + presets). Importing them statically would bake the whole payload into the
// initial bundle. Instead each wrapper below `import()`s its module on first use
// and caches the module promise, so the library is fetched only when the user
// actually reaches that step. The wrappers keep the exact signature and
// (promise) return type of the originals, so every existing call site — which
// already `.then()`/`await`s them — is unchanged.

let pdfBackgroundMod: Promise<typeof import('./lib/pdfBackground')> | null = null
function renderPdfBackground(
  ...args: Parameters<typeof import('./lib/pdfBackground').renderPdfBackground>
): ReturnType<typeof import('./lib/pdfBackground').renderPdfBackground> {
  pdfBackgroundMod ??= import('./lib/pdfBackground')
  return pdfBackgroundMod.then((m) => m.renderPdfBackground(...args))
}

let contourFromCardMod: Promise<typeof import('./lib/contourFromCard')> | null = null
function deriveCardOutline(
  ...args: Parameters<typeof import('./lib/contourFromCard').deriveCardOutline>
): ReturnType<typeof import('./lib/contourFromCard').deriveCardOutline> {
  contourFromCardMod ??= import('./lib/contourFromCard')
  return contourFromCardMod.then((m) => m.deriveCardOutline(...args))
}

// Clipper-backed cut-path cleanup; kept out of the main chunk with the other geometry libs.
let cutPolygonsMod: Promise<typeof import('./lib/cutPolygons')> | null = null
function loadCutPolygons(): Promise<typeof import('./lib/cutPolygons')> {
  cutPolygonsMod ??= import('./lib/cutPolygons')
  return cutPolygonsMod
}

let contourVectorMaskMod: Promise<typeof import('./lib/contourVectorMask')> | null = null
function computeContourVectorMaskPath(
  ...args: Parameters<typeof import('./lib/contourVectorMask').computeContourVectorMaskPath>
): ReturnType<typeof import('./lib/contourVectorMask').computeContourVectorMaskPath> {
  contourVectorMaskMod ??= import('./lib/contourVectorMask')
  return contourVectorMaskMod.then((m) => m.computeContourVectorMaskPath(...args))
}

let contourVectorImageMod: Promise<typeof import('./lib/contourVectorImage')> | null = null
function renderContourVectorImage(
  ...args: Parameters<typeof import('./lib/contourVectorImage').renderContourVectorImage>
): ReturnType<typeof import('./lib/contourVectorImage').renderContourVectorImage> {
  contourVectorImageMod ??= import('./lib/contourVectorImage')
  return contourVectorImageMod.then((m) => m.renderContourVectorImage(...args))
}

// A raster image the contour step can trace (PNG/JPEG/…). SVG is excluded — it goes
// through the vector convert-to-PDF path instead. Falls back to the extension when the
// browser reports an empty MIME type (e.g. some drops).
function isRasterImageFile(file: File): boolean {
  if (SUPPORTED_IMAGE_TYPES.includes(file.type)) return true
  return !file.type && /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)
}

// Whether a decoded image carries any real transparency (some pixel below full alpha).
// A JPEG (or opaque PNG) is all-opaque, so a trace would just be its rectangle — we
// surface a soft warning in that case.
async function imageHasTransparency(file: File): Promise<boolean> {
  const bmp = await createImageBitmap(file)
  const w = Math.min(bmp.width, 256)
  const h = Math.min(bmp.height, 256)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  try {
    if (!ctx) return false
    ctx.drawImage(bmp, 0, 0, w, h)
  } finally {
    bmp.close()
  }
  const data = ctx.getImageData(0, 0, w, h).data
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true
  return false
}

let csvImportMod: Promise<typeof import('./lib/csvImport')> | null = null
function parseUploadedCsv(
  ...args: Parameters<typeof import('./lib/csvImport').parseUploadedCsv>
): ReturnType<typeof import('./lib/csvImport').parseUploadedCsv> {
  csvImportMod ??= import('./lib/csvImport')
  return csvImportMod.then((m) => m.parseUploadedCsv(...args))
}

let presetBundleMod: Promise<typeof import('./lib/presetBundle')> | null = null
function downloadPresetBundle(
  ...args: Parameters<typeof import('./lib/presetBundle').downloadPresetBundle>
): ReturnType<typeof import('./lib/presetBundle').downloadPresetBundle> {
  presetBundleMod ??= import('./lib/presetBundle')
  return presetBundleMod.then((m) => m.downloadPresetBundle(...args))
}
function loadPresetBundle(
  ...args: Parameters<typeof import('./lib/presetBundle').loadPresetBundle>
): ReturnType<typeof import('./lib/presetBundle').loadPresetBundle> {
  presetBundleMod ??= import('./lib/presetBundle')
  return presetBundleMod.then((m) => m.loadPresetBundle(...args))
}

// Components only a later step shows — see lib/chunks.ts.
const AssetPoolOverlay = lazy(() => assetPoolChunk.load().then((mod) => ({ default: mod.AssetPoolOverlay })))
const CameraOverlay = lazy(() => cameraChunk.load().then((mod) => ({ default: mod.CameraOverlay })))
const CodeSourceSection = lazy(() => codeSourceChunk.load().then((mod) => ({ default: mod.CodeSourceSection })))
const GoogleFontPicker = lazy(() => fontPickerChunk.load().then((mod) => ({ default: mod.GoogleFontPicker })))
const ResultPanel = lazy(() => resultChunk.load().then((mod) => ({ default: mod.ResultPanel })))
const FileDownload = lazy(() => resultChunk.load().then((mod) => ({ default: mod.FileDownload })))
const DownloadBothButton = lazy(() => resultChunk.load().then((mod) => ({ default: mod.DownloadBothButton })))
// -----------------------------------------------------------------------------

type Mode = 'print' | 'contour' | 'both'

// User-configurable choices, saved to/loaded from a JSON file. Deliberately
// excludes binary uploads (background PDFs, CSV data, and custom font files),
// which aren't representable as JSON and are provided separately per session.
// Per-word Google Font selections *are* representable (just family + style
// strings) and are re-fetched on load.
type CodeDataMode = 'generate' | 'upload'

interface Preset {
  version: 1
  sampleText: string
  codeSeparator: string
  codeDataMode: CodeDataMode
  codeRowCount: number
  codeColumns: CodeColumnConfig[]
  codeFieldMerges: number[]
  codeSingleField: boolean
  codeSkipFirst?: number
  codeSkipLast?: number
  words: WordStyle[]
  safeMarginMm: number
  correctOverflow?: boolean
  minFontSizePt?: number
  overflowCorrectionMode?: 'per-code' | 'column'
  contourInsetMm?: number
  minCutDistanceMm?: number
  bleedMm?: number
  backgroundPaddingMm: number
  contourOpacity: number
  contourBlendMode: BlendMode
  contourOffsetXMm: number
  contourOffsetYMm: number
  mode: Mode
  pageOptions: PageOptions
  backgroundSource: BackgroundSource
  backgroundPageNumber: number
  backgroundPageMode?: 'single' | 'joined' | 'sequential'
  // Legacy field from presets saved before `backgroundPageMode` existed;
  // `true` maps to `backgroundPageMode: 'joined'` on load.
  backgroundUseAllPages?: boolean
  simpleBgWidthMm: number
  simpleBgHeightMm: number
  simpleBgColor: string | null
  fontSources: FontSource[]
  googleFontSelections: (GoogleFontSelection | null)[]
  contourSource: ContourSource
  contourPageNumber: number
  contourTrimToPath?: boolean
  contourNoSelfIntersect?: boolean
  // Present when the uploaded contour was traced from a raster image (bundled as the
  // `contour` resource): the alpha / smoothing settings to re-trace it on load.
  contourTraceAlpha?: number
  contourTraceSmooth?: number
  contourSmoothPath?: boolean
  contourSimplifyPath?: boolean
  shapeKind: ShapeKind
  shapeCornerRadiusMm: number
  shapeCornerOrientation: CornerOrientation
  polygonSides?: number
  polygonStar?: boolean
  polygonStarInnerRatio?: number
  polygonStarTipsOnly?: boolean
  polygonStarRefWMm?: number
  polygonStarRefHMm?: number
  rectangleContour: boolean
}

// UI-only gate for the "Generare" section. Not a security boundary — the
// password (and the generation logic itself) is fully visible/runnable from
// the client. Set VITE_GENERATE_PASSWORD to enable the gate; if unset, the
// section is always shown.
const GENERATE_PASSWORD = import.meta.env.VITE_GENERATE_PASSWORD as string | undefined
// Base URL of a server-side proxy used to fetch remote background images,
// sidestepping the browser's CORS restrictions. The target image URL is
// URL-encoded and appended, so the value must end with the query/path that
// receives it, e.g. `/image-proxy?url=` (Laravel) or `http://localhost:8000/proxy.php?url=`
// (local PHP during dev). If unset, remote-URL background fetching is disabled.
const ENV_IMAGE_PROXY = import.meta.env.VITE_IMAGE_PROXY as string | undefined
// Set from the `imageProxy` prop (the Laravel host), else the build-time env; read by `fetchProxiedFile`.
let IMAGE_PROXY: string | undefined = ENV_IMAGE_PROXY
// Assumed print density used to deduce a physical target size for raster
// backgrounds (PNG/JPEG carry no reliable physical size). 150 dpi is the
// minimum for a decent print (300 is ideal); override at build time with
// VITE_RASTER_DPI, e.g. `VITE_RASTER_DPI=300 npm run build`.
const parsedRasterDpi = Number(import.meta.env.VITE_RASTER_DPI ?? NaN)
const RASTER_DPI = Number.isFinite(parsedRasterDpi) && parsedRasterDpi > 0 ? parsedRasterDpi : 150
// Initial theme when the user hasn't picked one yet (localStorage always wins).
// The `lightMode` prop takes precedence over VITE_LIGHT_MODE; if neither is
// set, the host system's prefers-color-scheme decides. The same env var drives
// the pre-React FOUC script in index.html, which the prop cannot reach.
const envLightMode = import.meta.env.VITE_LIGHT_MODE as string | undefined
const ENV_LIGHT_MODE = envLightMode === undefined ? undefined : envLightMode !== 'false' && envLightMode !== '0'
const GENERATE_UNLOCKED_KEY = 'pdfcodes-preview-generate-unlocked'

// Fetch a remote file through the server-side IMAGE_PROXY (sidestepping CORS)
// and wrap it in a File. The payload is identified by `sniff` from its first
// bytes (never the server's content-type); a null sniff rejects the download
// with `rejectMessage`. All failure modes throw Errors carrying the final
// user-facing Romanian message. Shared by the Step-1 image URL source and the
// Step-2 contour PDF/SVG URL source, which differ only in sniff + messages.
async function fetchProxiedFile(opts: {
  url: string
  sniff: (head: Uint8Array) => { type: string; fallbackName: string } | null
  rejectMessage: string
  httpMessage: (status: number) => string
}): Promise<File> {
  if (!IMAGE_PROXY) {
    throw new Error(m.errors_url_download_not_configured())
  }
  let blob: Blob
  try {
    const resp = await fetch(IMAGE_PROXY + encodeURIComponent(opts.url))
    if (!resp.ok) throw new Error(opts.httpMessage(resp.status))
    blob = await resp.blob()
  } catch (err) {
    // Network failures (proxy down/unreachable) surface as a TypeError.
    if (err instanceof TypeError) {
      throw new Error(m.errors_proxy_unreachable(), { cause: err })
    }
    throw err
  }
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer())
  const sniffed = opts.sniff(head)
  if (!sniffed) throw new Error(opts.rejectMessage)
  const name = opts.url.split('/').pop()?.split('?')[0] || sniffed.fallbackName
  return new File([blob], name, { type: sniffed.type })
}

// True if any pixel of the bitmap is non-opaque (alpha < 255). The bitmap is
// drawn into a size-capped canvas first: downscaling never turns a fully-opaque
// image translucent (averaging 255s stays 255), so this is cheap and free of
// false positives. Mirrors the generator's own alpha check that decides whether
// to embed an /SMask (src/generate/image_bg.rs).
function bitmapHasTransparency(bmp: ImageBitmap): boolean {
  const cap = 256
  const scale = Math.min(1, cap / Math.max(bmp.width, bmp.height))
  const w = Math.max(1, Math.round(bmp.width * scale))
  const h = Math.max(1, Math.round(bmp.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return false
  ctx.drawImage(bmp, 0, 0, w, h)
  const { data } = ctx.getImageData(0, 0, w, h)
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true
  }
  return false
}
const SEPARATOR_DEFAULT = ','

// Internal field separator used for *uploaded* CSVs. PapaParse splits the file
// into clean fields (honouring quoting), and we re-join them with this ASCII
// Unit Separator — a control character that never appears in real CSV text — so
// the downstream renderer can split rows safely even when a field legitimately
// contains the file's original delimiter (e.g. a quoted "a,b"). The friendly
// detected delimiter is still what the user sees; this is plumbing only.
const UPLOAD_SEPARATOR = '\u001F'

// How many skipped rows the preview renders at each end before summarising the
// rest. Enough to recognise a header (or a totals block) without letting a long
// preamble flood the panel.
const SKIPPED_PREVIEW_ROWS = 3

// Per-file upload choices carried across a re-parse. Each is independently
// optional because the two callers preserve different things: a preset restore
// reloads the very same file and keeps all of them, while a manual delimiter
// correction re-splits the same rows — so the merges must be dropped (the field
// boundaries just moved) but the skips must survive (row 1 is still the header).
// Anything omitted falls back to the fresh-upload default.
interface UploadRestore {
  merges?: number[]
  singleField?: boolean
  skipFirst?: number
  skipLast?: number
}

// Heuristic for "the user picked the same file in two pickers": the browser
// gives a distinct File object per <input>, but the same on-disk file has the
// same name, size and last-modified time. Used to default the contour to a
// different page when it reuses the background PDF.
// Loops enclosing less than this (mm²) are noise, not something worth cutting.
const CUT_SPECK_MM2 = 0.25

function isSameFile(a: File, b: File): boolean {
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified
}

// Turn a file name into a safe download-name stem: drop the extension, replace
// any run of characters that aren't letters/digits/`.`/`_`/`-` with a single
// dash, trim stray separators, and cap the length. Returns '' when nothing
// usable remains, so callers can fall back to a default name.
function sanitizeFileStem(name: string): string {
  return name
    .replace(/\.[^./\\]+$/, '')
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 80)
    .replace(/[-._]+$/g, '')
}

const WIZARD_STEPS = [
  { id: 'fundal', label: m.wizard_step_background() },
  { id: 'contur', label: m.wizard_step_contour() },
  { id: 'date', label: m.wizard_step_data() },
  { id: 'aspect', label: m.wizard_step_codes() },
  { id: 'generare', label: m.wizard_step_pdf() },
] as const

// Pages per generation batch. Each batch is built as its own PDF and freed
// before the next, bounding peak memory to roughly one batch.
const PAGES_PER_BATCH = 50
type WizardStepId = (typeof WIZARD_STEPS)[number]['id']

function resizeWords(words: WordStyle[], texts: string[]): WordStyle[] {
  const result: WordStyle[] = []
  texts.forEach((text, index) => {
    const existing = words[index]
    if (existing) {
      result.push({ ...existing, text })
      return
    }
    // A code added beyond the current list stacks directly under the previous
    // one. `yMm` is the baseline measured up from the card bottom, so "under"
    // means a smaller y; offset by a line height of the larger of the two fonts.
    const base = defaultWordStyle(index)
    const prev = result[index - 1]
    if (prev) {
      const spacingMm = (Math.max(prev.fontSizePt, base.fontSizePt) * 1.2) / MM
      result.push({ ...base, valign: 'custom', yMm: Math.max(0, prev.yMm - spacingMm), text })
    } else {
      result.push({ ...base, text })
    }
  })
  return result
}

// Layout fields stay with the first piece of a joined field: they say where the
// code sits, not how it looks, and the later pieces' spots are simply freed.
const WORD_LAYOUT_KEYS: ReadonlySet<keyof WordStyle> = new Set(['text', 'align', 'valign', 'xMm', 'yMm', 'joinPrev'])

// How much a code was customised: the number of look-defining style fields that
// differ from a fresh code, plus one when it has its own font. Used to decide
// which piece's look a joined field keeps.
function wordCustomisation(word: WordStyle, hasOwnFont: boolean): number {
  const base = defaultWordStyle(0)
  const changed = (Object.keys(base) as (keyof WordStyle)[]).filter(
    (key) => !WORD_LAYOUT_KEYS.has(key) && word[key] !== base[key],
  ).length
  return changed + (hasOwnFont ? 1 : 0)
}

// Carry per-code styles across a change of the merged fields. `groups[i]` lists
// the old indices new field `i` was built from (see `oldFieldsPerField`). A joined
// field takes the look of its most customised piece (the first on a tie, so
// untouched codes behave as "first wins") but the position of its first piece.
// When a split makes consecutive fields share an old index, the later one keeps
// the style but stacks under the previous, as a newly added code does in
// `resizeWords`, so the halves don't print on top of each other.
function remapWordsByFields(words: WordStyle[], looks: number[], groups: number[][]): WordStyle[] {
  const result: WordStyle[] = []
  looks.forEach((look, index) => {
    const first = groups[index][0]
    const lookWord = words[look] ?? defaultWordStyle(index)
    const place = words[first] ?? lookWord
    const merged: WordStyle = { ...lookWord, align: place.align, valign: place.valign, xMm: place.xMm, yMm: place.yMm, joinPrev: place.joinPrev }
    const prev = result[index - 1]
    if (prev && groups[index - 1][0] === first && groups[index].length === 1 && groups[index - 1].length === 1) {
      const spacingMm = (Math.max(prev.fontSizePt, merged.fontSizePt) * 1.2) / MM
      result.push({ ...merged, valign: 'custom', yMm: Math.max(0, prev.yMm - spacingMm) })
    } else {
      result.push(merged)
    }
  })
  return result
}

// Human-readable rendering of a separator for warning text. An empty string
// means "space" (the default used by both splitWords and the CSV generator).
function describeSeparator(sep: string): string {
  return sep === '' || sep === ' ' ? m.csv_delimiter_space() : m.csv_delimiter_other({ delimiter: sep })
}

type FontSource = 'google' | 'custom'

type BackgroundSource = 'upload' | 'simple' | 'generate'
// Where the "Fundal imagine" (generate) source gets its raster image from.
type GenBgImageSource = 'file' | 'url' | 'clipboard' | 'library' | 'camera'
type ContourSource = 'upload' | 'shape' | 'card'
type ShapeKind = 'circle' | 'ellipse' | 'rectangle' | 'rounded-rectangle' | 'beveled-rectangle' | 'heart' | 'polygon'

// Grouped user-input config for the "Fundal" (background) step, folded into one
// useState (see `setBgField`) instead of a dozen separate ones — following the
// `pageOptions` precedent. Holds only *scalar user choices*; the rendered
// artifacts (`background`, `backgroundFile`, `backgroundPageCount`) and the
// transient `backgroundError`/`genBgLoading`/`genBgImageFile` boundary stay as
// their own state, since they're derived/async rather than user-set config.
interface BgConfig {
  backgroundSource: BackgroundSource
  // Multi-page PDF page selection (1-based); sent to the generator so the print
  // output uses the same page as the preview.
  backgroundPageNumber: number
  // Multi-page background handling: "joined" runs the whole job once per
  // background page and joins every run's output pages into one PDF (each
  // page gets its own dedicated sheets). "sequential" shares one grid and
  // cycles each card to the next background page in row order (wrapping),
  // continuing across sheets rather than resetting at each one. "single"
  // (default) uses only `backgroundPageNumber`'s page. "joined"/"sequential"
  // are ignored (and hidden in the UI) when the background has only 1 page.
  backgroundPageMode: 'single' | 'joined' | 'sequential'
  // Simple solid-color background dimensions + color ("c:m:y:k" or null).
  simpleBgWidthMm: number
  simpleBgHeightMm: number
  simpleBgColor: string | null
  // "Fundal imagine" (generate-from-raster) target card size + image source.
  genBgWidthMm: number
  genBgHeightMm: number
  genBgImageSource: GenBgImageSource
  genBgImageUrl: string
  // User-editable target card dimensions for an uploaded background PDF.
  // NaN = no override; pre-filled with the detected MediaBox on file load.
  bgTargetWidthMm: number
  bgTargetHeightMm: number
  // User-applied rotation of the uploaded/generated background (0/90/180/270,
  // clockwise), baked into both the preview and the generated output.
  bgRotation: number
  // Mirror the generated image background horizontally / vertically. Only applies
  // to the "Fundal imagine" source (file / URL / clipboard); baked into the image
  // PDF so preview and output match.
  bgFlipX: boolean
  bgFlipY: boolean
  // Pan the background within its card rectangle (mm; X right, Y up, PDF convention).
  // Shared by every source: content shifted past the card edge is clipped and the
  // vacated area stays transparent. Baked into the generated output and mirrored in
  // the preview (see CardCanvas / BackgroundPanOverlay).
  bgOffsetXMm: number
  bgOffsetYMm: number
  // Free-angle "spin" (degrees) of the background about the card center, on top of the
  // 90° `bgRotation` reorient. Corners it vacates are transparent (backdrop/checker).
  bgSpinDeg: number
  // Solid color ("c:m:y:k" or null) painted behind the background to fill the zones a
  // pan vacates (and any transparent pixels); null keeps them transparent.
  bgBackdropColor: string | null
}

const defaultBgConfig: BgConfig = {
  backgroundSource: 'upload',
  backgroundPageNumber: 1,
  backgroundPageMode: 'single',
  simpleBgWidthMm: 86,
  simpleBgHeightMm: 54,
  simpleBgColor: null,
  genBgWidthMm: 86,
  genBgHeightMm: 54,
  genBgImageSource: 'file',
  genBgImageUrl: '',
  bgTargetWidthMm: NaN,
  bgTargetHeightMm: NaN,
  bgRotation: 0,
  bgFlipX: false,
  bgFlipY: false,
  bgOffsetXMm: 0,
  bgOffsetYMm: 0,
  bgSpinDeg: 0,
  bgBackdropColor: null,
}

const SHAPE_OPTIONS: { value: ShapeKind; label: string }[] = [
  { value: 'circle', label: m.shapes_circle() },
  { value: 'ellipse', label: m.shapes_ellipse() },
  { value: 'rectangle', label: m.shapes_rectangle() },
  { value: 'rounded-rectangle', label: m.shapes_rounded_rectangle() },
  { value: 'beveled-rectangle', label: m.shapes_beveled_rectangle() },
  { value: 'heart', label: m.shapes_heart() },
  { value: 'polygon', label: m.shapes_polygon() },
]

// Tight bounding box (in card-mm coords, measured from the card's bottom-left)
// of a preset contour shape, mirroring how `build_shape_pdf` in
// src/generate/shapes.rs draws each shape filling the card. A circle uses
// `min(w, h)` and stays centered (so it doesn't grow along the longer axis);
// every other shape fills the full card. Used to re-position codes relative to
// the cut shape when the card is resized.
function contourBoxMm(shape: ShapeKind, cardWMm: number, cardHMm: number) {
  // Only the circle is inscribed in the min(w,h) circle (its tight box is that
  // centered square). Every other shape — including the polygon, which fills its
  // box like the ellipse so a non-square resize stretches it — fills the card.
  if (shape === 'circle') {
    const d = Math.min(cardWMm, cardHMm)
    return { x: (cardWMm - d) / 2, y: (cardHMm - d) / 2, w: d, h: d }
  }
  return { x: 0, y: 0, w: cardWMm, h: cardHMm }
}

// Default box for a preset polygon/star: its natural (regular) bounding box,
// inscribed in the min(w,h) circle of the available space. Sizing the box to the
// shape's own aspect makes it start out regular; the user can then resize it
// (unlocking the aspect stretches the polygon, since it fills its box).
function polygonNaturalBoxMm(sides: number, star: boolean, availWMm: number, availHMm: number) {
  const { spanX, spanY } = polygonAspectExtent(sides, star)
  const r = Math.min(availWMm, availHMm) / 2
  return { w: spanX * r, h: spanY * r }
}

// Pick a page distinct from `chosenPage` within a `pageCount`-page PDF: prefer
// the next page, fall back to the previous one when `chosenPage` is the last
// page, and settle on `chosenPage` itself when there's no other page (a
// single-page PDF). Used to default the contour to a different page than the
// print background when both reuse the same uploaded PDF.
function pickDistinctPage(chosenPage: number, pageCount: number): number {
  const total = Math.max(1, Math.round(pageCount))
  const c = Math.min(Math.max(1, Math.round(chosenPage)), total)
  if (c + 1 <= total) return c + 1
  if (c - 1 >= 1) return c - 1
  return c
}

// Preview zoom bounds and per-click multiplier (display-only magnification).
const PREVIEW_ZOOM_MIN = 0.5
const PREVIEW_ZOOM_MAX = 4
const PREVIEW_ZOOM_STEP = 1.25

// Orientation of a rounded rectangle's corner arcs: "out" bulges outward (the
// usual rounded corner), "in" curves them toward the interior (scalloped).
type CornerOrientation = 'out' | 'in'

// Contour-step user config, grouped into one object (mirrors BgConfig). Holds
// only scalar, user-editable settings; async artifacts (the rendered
// PdfBackground, its File, page count, errors) and transient UI selection stay
// as their own useState. `contourLockAspect` and `contourInsetMm` are kept out
// on purpose — the former mirrors BgConfig's separate `lockAspect`, the latter
// groups with the overflow-correction controls in the Coduri step.
interface ContourConfig {
  contourSource: ContourSource
  // Where the 'upload' source gets its PDF/SVG from (mirrors genBgImageSource).
  contourUploadSource: GenBgImageSource
  contourUploadUrl: string
  contourPageNumber: number
  contourOpacity: number
  contourBlendMode: BlendMode
  // Preview-only: dim everything outside the cut region. Doesn't affect output.
  dimContourExterior: boolean
  // Preview-only: pulse a highlight outline around the cut-line so it's easy to
  // spot on a busy background. Doesn't affect output (stripped from captures).
  pulseContour: boolean
  shapeKind: ShapeKind
  shapeCornerRadiusMm: number
  shapeCornerOrientation: CornerOrientation
  // Vertex count for the 'polygon' shape (min 3; ignored by the other shapes).
  polygonSides: number
  // Turn the 'polygon' shape into an N-pointed star (ignored by the other shapes).
  polygonStar: boolean
  // Star spike depth: inner-ring radius as a fraction of the outer (0.05–0.95);
  // `0` = automatic (`starInnerRatio(sides)`). Only used for a polygon star.
  polygonStarInnerRatio: number
  // "Redimensionează doar vârfurile": while on, resizing moves only the outer tips;
  // the inner ring keeps the absolute size it had when the mode was enabled — held
  // per axis via the reference box below (`0` = inactive).
  polygonStarTipsOnly: boolean
  polygonStarRefWMm: number
  polygonStarRefHMm: number
  // Draw a rectangle contour as plain tiled rectangles vs. the optimized grid.
  rectangleContour: boolean
  // Nudge the contour within the background (right/up positive, mm), clamped.
  contourOffsetXMm: number
  contourOffsetYMm: number
  // Size an uploaded contour by its drawn path's bbox instead of the page box.
  contourTrimToPath: boolean
  // User target size (NaN = detected default) and rotation (0/90/180/270 cw).
  contourTargetWidthMm: number
  contourTargetHeightMm: number
  contourRotation: number
  // Free-angle "spin" (degrees) of the contour about its own center, on top of the 90°
  // `contourRotation` reorient. Rotates the cut outline + keep-region without changing size.
  contourSpinDeg: number
  // "Redesenează": equidistant offset of the cut outline (mm, signed). Positive
  // grows it outward (bleed), negative shrinks it inward (safety margin), the
  // same amount everywhere along the outline — applied to both contour sources.
  contourRedrawMm: number
  // Remove self-intersections from the generated cut path (traced outline + Redesenează
  // offset) so a cutter can physically follow it. Opt-in; off by default.
  contourNoSelfIntersect: boolean
  // PNG-trace source (a raster image dropped into the 'upload' picker): the alpha
  // level (0..255) above which a pixel counts as solid, and the trace smoothing
  // tolerance (px). Feed `computeContourInteriorMaskPath`'s `alphaWall`/`eps`.
  contourTraceAlpha: number
  contourTraceSmooth: number
  // Opt-in refinements of the traced outline (PNG trace / Din card): corner-preserving
  // smoothing of the pixel staircase, and a stronger point reduction. Off by default.
  contourSmoothPath: boolean
  contourSimplifyPath: boolean
}
const defaultContourConfig: ContourConfig = {
  contourSource: 'upload',
  contourUploadSource: 'file',
  contourUploadUrl: '',
  contourPageNumber: 1,
  contourOpacity: 1.0,
  contourBlendMode: 'normal',
  dimContourExterior: true,
  pulseContour: true,
  shapeKind: 'circle',
  shapeCornerRadiusMm: 3,
  shapeCornerOrientation: 'out',
  polygonSides: 6,
  polygonStar: false,
  polygonStarInnerRatio: 0,
  polygonStarTipsOnly: false,
  polygonStarRefWMm: 0,
  polygonStarRefHMm: 0,
  rectangleContour: false,
  contourOffsetXMm: 0,
  contourOffsetYMm: 0,
  contourTrimToPath: false,
  contourTargetWidthMm: NaN,
  contourTargetHeightMm: NaN,
  contourRotation: 0,
  contourSpinDeg: 0,
  contourRedrawMm: 0,
  contourNoSelfIntersect: false,
  contourTraceAlpha: 16,
  contourTraceSmooth: 1.0,
  contourSmoothPath: false,
  contourSimplifyPath: false,
}

// Data-step user config, grouped into one object (mirrors BgConfig/ContourConfig).
// Holds the scalar/array settings that describe the codes themselves and how a
// CSV is interpreted. Everything derived from parsing an uploaded file (preview
// text, row/warning info, the parsed rows, the raw File, the generated CSV URL
// and its progress/stale/duplicate status) stays as its own useState — those are
// artifacts, not user config. Every field here round-trips through `Preset`.
interface DataConfig {
  sampleText: string
  codeDataMode: CodeDataMode
  codeRowCount: number
  codeSeparator: string
  codeColumns: CodeColumnConfig[]
  // Gap indices the user merged back into one field after a wrong auto-split.
  codeFieldMerges: number[]
  // Treat each uploaded row as a single code (re-join all its fields).
  codeSingleField: boolean
  // Uploaded rows discarded off the front/back of the file — how a header line
  // (or a trailing totals row) is kept from becoming a card.
  codeSkipFirst: number
  codeSkipLast: number
}
const defaultDataConfig: DataConfig = {
  sampleText: '',
  codeDataMode: 'generate',
  codeRowCount: 10,
  codeSeparator: SEPARATOR_DEFAULT,
  codeColumns: [defaultCodeColumn()],
  codeFieldMerges: [],
  codeSingleField: false,
  codeSkipFirst: 0,
  codeSkipLast: 0,
}

// Coduri-step (text/layout) user config, grouped into one object (mirrors the
// other *Config clusters). Scalars only: the per-word style collections
// (`words`, `fonts`, `fontSources`, `googleFontSelections`) are heavily mutated
// index-wise and `words` round-trips through Preset on its own, so they stay as
// their own useState. Transient UI (`selectedIndex`) stays separate too.
interface StyleConfig {
  safeMarginMm: number
  backgroundPaddingMm: number
  // Safety inset (mm) from the cut: codes are checked against the contour eroded
  // by this much, so the fit/correction never parks a code on the cut line.
  contourInsetMm: number
  // Cutting tolerances. Both live here rather than in `pageOptions` so they ride the
  // preset like every other production setting; neither reaches the generator, since
  // both only drive warnings.
  //
  // Smallest acceptable distance between the cut lines of two *neighbouring* cards on
  // the imposed sheet. Zero stays legal when the outlines genuinely coincide (a plain
  // rectangle sharing one straight cut); it is the near-misses in between that tear
  // the stock. See lib/cutClearance.ts.
  minCutDistanceMm: number
  // How far the printed background must reach *past* the cut line, so the cutter's
  // registration error never exposes bare stock.
  bleedMm: number
  // "Corectare depășire": auto-shrink overflowing codes to fit, down to
  // `minFontSizePt`. `overflowCorrectionMode` picks per-card vs. per-column shrink.
  correctOverflow: boolean
  minFontSizePt: number
  overflowCorrectionMode: 'per-code' | 'column'
  // While true, code/text colors auto-track a contrasting color over a simple
  // colored background; turns off once the user picks a text color / loads a preset.
  autoTextColor: boolean
}
const defaultStyleConfig: StyleConfig = {
  safeMarginMm: 0,
  backgroundPaddingMm: 0,
  contourInsetMm: 0,
  // 1 mm each: the threshold the gutter warning used to hardcode, so the defaults
  // reproduce the behaviour this replaced.
  minCutDistanceMm: 1,
  bleedMm: 1,
  correctOverflow: false,
  minFontSizePt: 6,
  overflowCorrectionMode: 'per-code',
  autoTextColor: true,
}

const CORNER_ORIENTATION_OPTIONS: { value: CornerOrientation; label: string }[] = [
  { value: 'out', label: m.contour_corner_out() },
  { value: 'in', label: m.contour_corner_in() },
]

function resizeFonts(fonts: (LoadedFont | null)[], length: number): (LoadedFont | null)[] {
  return Array.from({ length }, (_, index) => fonts[index] ?? null)
}

function resizeFontSources(sources: FontSource[], length: number): FontSource[] {
  return Array.from({ length }, (_, index) => sources[index] ?? 'google')
}

function resizeGoogleFontSelections(selections: (GoogleFontSelection | null)[], length: number): (GoogleFontSelection | null)[] {
  return Array.from({ length }, (_, index) => selections[index] ?? null)
}

// Pick the font files to send as `--fonts`: a single shared font (mirroring
// the font_idx broadcast in src/generate/cards.rs), one per word, or none.
function resolveFontFiles(fonts: (LoadedFont | null)[]): { files: File[] } | { error: string } {
  const set = fonts.filter((f): f is LoadedFont => f !== null)
  if (set.length === 0) return { files: [] }
  if (set.length === 1) return { files: [set[0].file] }
  if (set.length === fonts.length) return { files: fonts.map((f) => f!.file) }
  return { error: m.errors_font_per_word() }
}

// Offer the whole rows whose codes fall outside the cut/card as a one-column CSV \u2014
// the entire row (not the offending field) so it's locatable in the source data even
// when fields were merged/unmerged. A UTF-8 BOM keeps Excel happy with Romanian
// diacritics; values with commas/quotes/newlines are quoted per RFC 4180.
function downloadOverflowCsv(rows: string[]) {
  const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  const csv = '\ufeff' + [m.words_overflow_csv_header(), ...rows.map(esc)].join('\r\n') + '\r\n'
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'depasiri.csv'
  a.click()
  URL.revokeObjectURL(url)
}

// The rows whose symbol couldn't be encoded, as a two-column CSV: the row as it
// appears in the source data, and why the symbology refused it. The worker hands
// them over tab-separated (a code may contain anything else).
function downloadSymbolFailureCsv(rows: string[]) {
  const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  const body = rows.map((r) => {
    const tab = r.indexOf('\t')
    const [row, reason] = tab === -1 ? [r, ''] : [r.slice(0, tab), r.slice(tab + 1)]
    return `${esc(row)},${esc(reason)}`
  })
  const csv = '\ufeff' + [m.result_symbol_failure_csv_header(), ...body].join('\r\n') + '\r\n'
  sharedDownloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'coduri-necodificabile.csv')
}

export default function App({ lightMode, preset, cutModel, assetPool, imageProxy }: { lightMode?: boolean; preset?: HostPreset; cutModel?: HostPreset; assetPool?: AssetPoolEndpoints; imageProxy?: string } = {}) {
  // The host's proxy wins over the build-time one; `fetchProxiedFile` is module-level, so it reads this variable.
  IMAGE_PROXY = imageProxy ?? ENV_IMAGE_PROXY
  const [theme, toggleTheme] = useTheme(lightMode ?? ENV_LIGHT_MODE)
  const [step, setStep] = useState<WizardStepId>('fundal')
  const stepIndex = WIZARD_STEPS.findIndex((s) => s.id === step)
  // The wizard runs one way, so warm the next step's chunks while this one is
  // worked on — see lib/chunks.ts.
  const nextStepId = WIZARD_STEPS[stepIndex + 1]?.id
  useEffect(() => {
    if (nextStepId) preloadStep(nextStepId)
  }, [nextStepId])

  useEffect(() => {
    // Prefetch the default font off the critical first-paint path: every place
    // that shows preview text already awaits ensureDefaultFont(), so this idle
    // kickoff only warms the cache instead of competing with the initial load.
    // (Optional chaining: Safari lacks requestIdleCallback.)
    const idleId = window.requestIdleCallback?.(() => void ensureDefaultFont())
    if (idleId !== undefined) return () => window.cancelIdleCallback(idleId)
    const id = setTimeout(() => void ensureDefaultFont(), 2000)
    return () => clearTimeout(id)
  }, [])

  const [background, setBackground] = useState<PdfBackground | null>(null)
  const [backgroundError, setBackgroundError] = useState<string | null>(null)
  // Background-step user config, grouped into one object (see BgConfig) with a
  // generic field setter — mirrors the `pageOptions` precedent. Destructured
  // immediately so every read/effect-dep site stays a plain identifier.
  const [bgConfig, setBgConfig] = useState<BgConfig>(defaultBgConfig)
  const {
    backgroundSource, backgroundPageNumber, backgroundPageMode,
    simpleBgWidthMm, simpleBgHeightMm, simpleBgColor,
    genBgWidthMm, genBgHeightMm, genBgImageSource, genBgImageUrl,
    bgTargetWidthMm, bgTargetHeightMm, bgRotation, bgFlipX, bgFlipY,
    bgOffsetXMm, bgOffsetYMm, bgSpinDeg, bgBackdropColor,
  } = bgConfig
  function setBgField<K extends keyof BgConfig>(key: K, value: BgConfig[K]) {
    setBgConfig((prev) => ({ ...prev, [key]: value }))
  }
  // "Crează fundal": build the print background from a raster image (PNG/JPEG)
  // or an SVG at the chosen card size. `genBgImageFile` is the source-image
  // boundary — any future image source (e.g. AI generation) just feeds a File in
  // here. It's a binary/async boundary, not scalar config, so it stays outside BgConfig.
  const [genBgImageFile, setGenBgImageFile] = useState<File | null>(null)
  const [genBgLoading, setGenBgLoading] = useState(false)
  // Which picture-taking overlay is open over the wizard: the host's image library
  // ("Galerie") or the device camera ("Fă poză"). Both end in handleGenBgImageChange.
  const [bgOverlay, setBgOverlay] = useState<'library' | 'camera' | null>(null)
  const cameraAvailable = useMemo(isCameraAvailable, [])
  // A file is being dragged over the Step-1 clipboard/drop zone (highlight only).
  const [bgPasteZoneDragOver, setBgPasteZoneDragOver] = useState(false)
  // A loaded SVG contains <text> elements, which the size-trimmed svg-wasm build
  // drops (no `text` feature) — shown as a warning, not an error, since the rest
  // of the SVG converts fine.
  const [genBgSvgTextWarning, setGenBgSvgTextWarning] = useState(false)
  // Whether the loaded source image carries transparency (any non-opaque pixel).
  // Drives the preview's checkerboard backdrop so transparent regions read as
  // transparent, matching the /SMask the generator now embeds (src/generate/image_bg.rs).
  const [genBgTransparent, setGenBgTransparent] = useState(false)
  // Backdrop for a transparent image: `null` = the gray checkerboard (a preview-only
  // transparency indicator; the exported PDF keeps its alpha via /SMask); a CMYK
  // color string fills the transparent regions with that color, baked into both the
  // preview and the exported PDF (see the backdrop arg to generate_image_background_pdf).
  const [genBgBackdropColor, setGenBgBackdropColor] = useState<string | null>(null)
  // "Mută fundalul": while on, the preview shows a drag surface to pan the background
  // (BackgroundPanOverlay) and word/contour editing is suspended so a drag never
  // steals a word click. The numeric offset fields stay active regardless.
  const [bgNudgeMode, setBgNudgeMode] = useState(false)

  const [contourBackground, setContourBackground] = useState<PdfBackground | null>(null)
  const [contourBackgroundError, setContourBackgroundError] = useState<string | null>(null)
  // Contour-step user config, grouped into one object (see ContourConfig) with a
  // `setContourField` helper — the same pattern as bgConfig/setBgField. Reads
  // stay via the destructured names below; only write sites go through the helper.
  const [contourConfig, setContourConfig] = useState<ContourConfig>(defaultContourConfig)
  const {
    contourSource, contourUploadSource, contourUploadUrl,
    contourPageNumber, contourOpacity, contourBlendMode, dimContourExterior, pulseContour,
    shapeKind, shapeCornerRadiusMm, shapeCornerOrientation, polygonSides, polygonStar,
    polygonStarInnerRatio, polygonStarTipsOnly, polygonStarRefWMm, polygonStarRefHMm, rectangleContour,
    contourOffsetXMm, contourOffsetYMm, contourTrimToPath,
    contourTargetWidthMm, contourTargetHeightMm, contourRotation, contourSpinDeg, contourRedrawMm,
    contourNoSelfIntersect, contourTraceAlpha, contourTraceSmooth, contourSmoothPath, contourSimplifyPath
  } = contourConfig
  // Accepts a plain value or an updater fn (like a raw setState). None of the
  // config fields are functions, so the typeof check safely tells them apart —
  // this is what lets the async shape effect read the latest target size.
  function setContourField<K extends keyof ContourConfig>(
    key: K,
    value: ContourConfig[K] | ((prev: ContourConfig[K]) => ContourConfig[K]),
  ) {
    setContourConfig((prev) => ({
      ...prev,
      [key]:
        typeof value === 'function'
          ? (value as (p: ContourConfig[K]) => ContourConfig[K])(prev[key])
          : value,
    }))
  }
  // Traced vector "keep" path for the dim-exterior preview of an uploaded contour
  // (preset shapes use the precise `contourCutShape` instead). Recomputed from
  // the rendered outline below; null falls back to the bounding box.
  const [contourInteriorMaskPath, setContourInteriorMaskPath] = useState<string | null>(null)
  // The derived/traced cut still has overlapping or self-crossing loops (clean-up is off).
  const [contourCutDefects, setContourCutDefects] = useState(false)
  // "Redesenează" (equidistant offset) products. When `contourRedrawMm` is non-zero
  // the base contour outline is offset and re-emitted as a fresh cut PDF
  // (`redrawnContourFile` + its rendered `redrawnContour`), a normalized preview mask
  // (`redrawnMaskPath`, 0..1 y-down), and the offset footprint size (`redrawnFootprint`).
  // All null when the offset is 0 (base contour unchanged).
  const [redrawnContourFile, setRedrawnContourFile] = useState<File | null>(null)
  const [redrawnContour, setRedrawnContour] = useState<PdfBackground | null>(null)
  const [redrawnMaskPath, setRedrawnMaskPath] = useState<string | null>(null)
  const [redrawnFootprint, setRedrawnFootprint] = useState<
    // `isRect`: the offset outline is still a single axis-aligned rectangle, so the cut
    // can keep the spanning-grid optimization (see `contourIsGrid`). A shrink keeps a
    // rectangle rectangular (mitered corners); a grow rounds them.
    { widthMm: number; heightMm: number; isRect: boolean } | null
  >(null)
  const [shapeError, setShapeError] = useState<string | null>(null)
  // Whether the contour is selected for direct manipulation (drag / arrow-key nudge in
  // the preview). Mutually exclusive with word selection (a word is always selectedIndex,
  // so we gate on this flag rather than nulling the index).
  const [contourSelected, setContourSelected] = useState(false)
  // Last contour offset bounds, used to preserve the offset's *relative* position
  // (its fraction of the available slack) when the card or contour is resized —
  // so a centered contour stays centered and a nudged one stays proportional,
  // instead of keeping a stale absolute mm that drifts off as dimensions change.
  const prevContourBoundsRef = useRef<{ minX: number; maxX: number; minY: number; maxY: number } | null>(null)
  // Last card dims for the word-position remap on resize (effect further down);
  // hoisted here so the undo snapshot can capture/re-baseline it.
  const prevCardDimsRef = useRef<{ w: number; h: number } | null>(null)
  // Whether a preset shape still fills the available space (auto-tracks the card
  // as the background is resized) vs. an explicit/frozen size (then preserved).
  // Hoisted next to its sibling guard refs for the same undo re-baselining.
  const contourShapeTargetAutoRef = useRef(true)
  // True while the next trace of `contourTraceImage` is the first for a freshly picked
  // image (so it prefills size); a slider re-trace clears it to preserve the user's size.
  const contourTraceFirstRef = useRef(true)
  // True once the user has set the star spike depth explicitly, so the "auto-follow"
  // effect stops resetting it to the classic ratio when the side count changes.
  const starInnerRatioTouchedRef = useRef(false)
  // True once the host page's preset (if any) has been picked up, so StrictMode's
  // second effect run doesn't download and re-apply it. Deliberately not reset by
  // `handleReset`: a reset means "start clean", not "reload the gallery preset".
  const hostPresetLoadedRef = useRef(false)

  // Data-step user config, grouped into one object (see DataConfig) with a
  // `setDataField` helper — same pattern as bgConfig/contourConfig. Reads stay
  // via the destructured names; the helper takes a value or an updater fn (none
  // of the fields are functions, so the typeof check safely tells them apart).
  const [dataConfig, setDataConfig] = useState<DataConfig>(defaultDataConfig)
  const {
    sampleText, codeDataMode, codeRowCount, codeSeparator,
    codeColumns, codeFieldMerges, codeSingleField,
    codeSkipFirst, codeSkipLast,
  } = dataConfig
  function setDataField<K extends keyof DataConfig>(
    key: K,
    value: DataConfig[K] | ((prev: DataConfig[K]) => DataConfig[K]),
  ) {
    setDataConfig((prev) => ({
      ...prev,
      [key]:
        typeof value === 'function'
          ? (value as (p: DataConfig[K]) => DataConfig[K])(prev[key])
          : value,
    }))
  }
  const [words, setWords] = useState<WordStyle[]>(() => resizeWords([], splitWords('', '')))
  const [fonts, setFonts] = useState<(LoadedFont | null)[]>(() => resizeFonts([], words.length))
  // Drop document font faces no word uses any more (see syncDocumentFonts).
  useEffect(() => {
    syncDocumentFonts(fonts.filter((f): f is LoadedFont => f !== null))
  }, [fonts])
  const [fontSources, setFontSources] = useState<FontSource[]>(() => resizeFontSources([], words.length))
  const [googleFontSelections, setGoogleFontSelections] = useState<(GoogleFontSelection | null)[]>(() =>
    resizeGoogleFontSelections([], words.length),
  )
  const [fontsError, setFontsError] = useState<string | null>(null)
  const [fontsNotice, setFontsNotice] = useState<string | null>(null)
  // Coduri-step (text/layout) scalar config, grouped into one object (see
  // StyleConfig) with a `setStyleField` helper — same pattern as the other
  // clusters. The per-word arrays (words/fonts/…) stay as separate useState.
  const [styleConfig, setStyleConfig] = useState<StyleConfig>(defaultStyleConfig)
  const {
    safeMarginMm, backgroundPaddingMm, contourInsetMm, minCutDistanceMm, bleedMm,
    correctOverflow, minFontSizePt, overflowCorrectionMode, autoTextColor,
  } = styleConfig
  function setStyleField<K extends keyof StyleConfig>(
    key: K,
    value: StyleConfig[K] | ((prev: StyleConfig[K]) => StyleConfig[K]),
  ) {
    setStyleConfig((prev) => ({
      ...prev,
      [key]:
        typeof value === 'function'
          ? (value as (p: StyleConfig[K]) => StyleConfig[K])(prev[key])
          : value,
    }))
  }
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)

  const [backgroundFile, setBackgroundFile] = useState<File | null>(null)
  // When locked, the target width/height inputs keep the uploaded PDF's original
  // aspect ratio; editing one derives the other. Unlocked lets them move freely.
  // (The target dims themselves — `bgTargetWidthMm/HeightMm` — live in BgConfig.)
  const [lockAspect, setLockAspect] = useState(true)
  // Page count of the loaded multi-page PDF (drives whether the page stepper is
  // shown). Derived from the rendered PDF, so it stays out of BgConfig; the
  // user-picked `backgroundPageNumber` lives in BgConfig.
  const [backgroundPageCount, setBackgroundPageCount] = useState(1)
  const [contourBackgroundFile, setContourBackgroundFile] = useState<File | null>(null)
  // A raster image (PNG/JPEG) dropped into the contour 'upload' picker: kept as the
  // original image so the trace can re-run when the alpha/smoothing sliders move. Its
  // alpha border is traced into a polygon cut PDF that becomes `contourBackgroundFile`;
  // non-null marks the current uploaded contour as "traced from an image".
  const [contourTraceImage, setContourTraceImage] = useState<File | null>(null)
  // Soft warning when a traced image has no meaningful transparency (the trace then
  // degenerates to the image's rectangle) — informational, not an error.
  const [contourTraceNoAlpha, setContourTraceNoAlpha] = useState(false)
  // The picked contour SVG contains <text> elements, dropped by the size-trimmed
  // svg-wasm build (no `text` feature) — warning, not error, like the background's.
  const [contourSvgTextWarning, setContourSvgTextWarning] = useState(false)
  // Fetching the contour PDF/SVG from a URL (mirrors genBgLoading for Step 1).
  const [contourUrlLoading, setContourUrlLoading] = useState(false)
  // A file is being dragged over the Step-2 clipboard/drop zone (highlight only).
  const [contourPasteZoneDragOver, setContourPasteZoneDragOver] = useState(false)
  const [contourPageCount, setContourPageCount] = useState(1)
  // True when the app auto-selected the contour page (a page distinct from the
  // background's) on load, rather than the user picking it. Drives an
  // informational note and is cleared once the user changes the page manually.
  const [contourPageAutoPicked, setContourPageAutoPicked] = useState(false)
  // Lock that keeps an uploaded/preset contour's aspect ratio while resizing —
  // mirrors BgConfig's separate `lockAspect`. The target dims, trim flag, and
  // rotation it acts on all live in ContourConfig (same resize/switch/rotate
  // machinery as the background upload: contour-only cut applies them through the
  // background pipeline (scale + /Rotate); the combine overlay in build_overlay).
  const [contourLockAspect, setContourLockAspect] = useState(true)
  const [mode, setMode] = useState<Mode>('print')
  const [pageOptions, setPageOptions] = useState<PageOptions>(defaultPageOptions)
  const [printArtifact, setPrintArtifact] = useState<PrintArtifact | null>(null)
  const [contourResult, setContourResult] = useState<GenerateResult | null>(null)
  const [genProgress, setGenProgress] = useState<BatchProgress | null>(null)
  const cancelGenRef = useRef<(() => void) | null>(null)
  const cancelColorSampleRef = useRef<(() => void) | null>(null)
  const codeCsvUrlRef = useRef<string | null>(null)
  // Unmount: stop a running generation worker, an armed eyedropper and free the CSV URL.
  useEffect(
    () => () => {
      cancelGenRef.current?.()
      cancelColorSampleRef.current?.()
      if (codeCsvUrlRef.current) URL.revokeObjectURL(codeCsvUrlRef.current)
    },
    [],
  )
  const [genError, setGenError] = useState<string | null>(null)
  const [genLoading, setGenLoading] = useState(false)
  // A one-card proof ("Mostră"): a single rendered card with the contour over it,
  // generated on the main thread independent of the full batch.
  const [sampleArtifact, setSampleArtifact] = useState<{ blob: Blob } | null>(null)
  const [sampleLoading, setSampleLoading] = useState(false)
  const [csvDataFile, setCsvDataFile] = useState<File | null>(null)
  const [uploadedCsvPreview, setUploadedCsvPreview] = useState('')
  const [uploadedCsvRowCount, setUploadedCsvRowCount] = useState(0)
  const [uploadedCsvInfo, setUploadedCsvInfo] = useState<string | null>(null)
  const [uploadedCsvWarnings, setUploadedCsvWarnings] = useState<string[]>([])
  // The raw file the user uploaded, kept so a manual separator correction can
  // re-parse it with the forced delimiter.
  const [uploadedRawFile, setUploadedRawFile] = useState<File | null>(null)
  const [presetError, setPresetError] = useState<string | null>(null)
  // Banner for a preset the host page handed over (see `lib/hostPreset.ts`).
  // The settings arrive without the user picking a file, so both outcomes need
  // saying out loud: which preset loaded, or why none did. It sits outside the
  // "Presetări" section because that starts collapsed — `presetError` alone
  // would leave a broken gallery link looking like an empty app. Dismissible,
  // and cleared by any later load or reset.
  const [presetNotice, setPresetNotice] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)

  // For an uploaded CSV whose delimiter was auto-detected wrongly: the raw parsed
  // rows (the merges the user applied to them live in DataConfig.codeFieldMerges,
  // e.g. so a value like "1A 1" mis-split into ["1A","1"] becomes one field again).
  //
  // This holds EVERY parsed row, including the ones `codeSkipFirst`/`codeSkipLast`
  // discard: it's the re-derivation source, so lowering a skip count must be able
  // to bring rows back without re-reading the file.
  const [uploadedRows, setUploadedRows] = useState<string[][]>([])
  // The skipped rows shown around the preview so the user can confirm they
  // dropped the right lines. Sentinel-joined like `uploadedCsvPreview`, and
  // capped — a 200-row preamble must not be rendered in full.
  const [uploadedSkippedPreview, setUploadedSkippedPreview] = useState<{ before: string[]; after: string[] }>(
    { before: [], after: [] },
  )

  // ---- Leader-list import (generate mode, Cod 1 = "Listă de valori") ----
  // The rows parsed from the file loaded into the leader editor, kept so a skip
  // change re-derives the list without re-reading the file. These are artifacts,
  // not user config: the derived values live in `codeColumns[0].values`, and that
  // is what round-trips through `Preset` and undo. The file itself is not
  // persisted, so after a preset reload the values remain and these controls
  // simply don't appear — better than fields pointing at a file that is gone.
  const [leaderRows, setLeaderRows] = useState<string[][]>([])
  const [leaderFileName, setLeaderFileName] = useState<string | null>(null)
  const [leaderSkipFirst, setLeaderSkipFirst] = useState(0)
  const [leaderSkipLast, setLeaderSkipLast] = useState(0)
  /** Rows whose second column held something that wasn't a number. */
  const [leaderBadCounts, setLeaderBadCounts] = useState(0)
  const [leaderImportError, setLeaderImportError] = useState<string | null>(null)
  // The widest merged row in the uploaded file (sentinel-joined), used to size
  // the per-word styles. Sizing from the *widest* row — not just the first —
  // ensures every row fits the configured word count, so the generator (which
  // checks each row against the style count) never rejects a longer row.
  const [uploadedMaxRow, setUploadedMaxRow] = useState('')
  const [codeCsvUrl, setCodeCsvUrl] = useState<string | null>(null)
  useEffect(() => {
    codeCsvUrlRef.current = codeCsvUrl
  }, [codeCsvUrl])
  const [codeCsvProgress, setCodeCsvProgress] = useState<number | null>(null)
  const [codeCsvStale, setCodeCsvStale] = useState(false)
  // Row count edited since the last CSV generation: pulses the Generate CSV button.
  const [codeRowCountDirty, setCodeRowCountDirty] = useState(false)
  // Forced-duplicate count from the last generation (null until generated): the
  // post-generation uniqueness check shown next to the download link.
  const [codeCsvDuplicates, setCodeCsvDuplicates] = useState<number | null>(null)

  // ---- Undo/redo (Ctrl+Z / Ctrl+Shift+Z, see lib/undoHistory.ts) ----
  // Flat snapshot of the user-intent state, rebuilt every render from by-
  // reference atoms (all tracked write sites are immutable, so this is ~30
  // property reads). ACTIVE atoms create history entries; the PASSIVE tail is
  // captured and restored alongside but never triggers one: the wizard step and
  // selection (undo navigates back to where the edit happened), the rendered
  // backgrounds (held by reference so undoing across an upload restores the
  // preview instantly — the upload sources render imperatively, not reactively)
  // and the guard-ref baselines that keep the word-remap / offset-rescale
  // effects from double-applying on restore. Derived/loading/error state and
  // generated artifacts are deliberately absent: effects re-derive them.
  // (`codeCsvUrl` especially must stay out — it's a revocable object URL.)
  const undoSnapshot = {
    // ACTIVE
    bgConfig, contourConfig, dataConfig, styleConfig, pageOptions,
    words, fonts, fontSources, googleFontSelections,
    mode, lockAspect, contourLockAspect,
    bgNudgeMode, genBgTransparent, genBgBackdropColor,
    backgroundFile, genBgImageFile, contourBackgroundFile, contourTraceImage,
    csvDataFile, uploadedRawFile,
    // PASSIVE
    step, selectedIndex, contourSelected,
    background, contourBackground, backgroundPageCount, contourPageCount,
    refCardDims: prevCardDimsRef.current,
    refContourBounds: prevContourBoundsRef.current,
    refShapeAuto: contourShapeTargetAutoRef.current,
  }
  type UndoSnapshot = typeof undoSnapshot

  function applyUndoSnapshot(s: UndoSnapshot) {
    // Guard refs first (synchronous): the remap/rescale effects then see the
    // restored dims/offsets as the established baseline and do nothing.
    prevCardDimsRef.current = s.refCardDims
    prevContourBoundsRef.current = s.refContourBounds
    contourShapeTargetAutoRef.current = s.refShapeAuto
    // Every tracked setter in one synchronous block — React batches it into a
    // single commit, so ordering is irrelevant (unlike the field-by-field
    // preset loader, which interleaves with async re-derivation).
    setBgConfig(s.bgConfig)
    setContourConfig(s.contourConfig)
    setDataConfig(s.dataConfig)
    setStyleConfig(s.styleConfig)
    setPageOptions(s.pageOptions)
    setWords(s.words)
    setFonts(s.fonts)
    setFontSources(s.fontSources)
    setGoogleFontSelections(s.googleFontSelections)
    setMode(s.mode)
    setLockAspect(s.lockAspect)
    setContourLockAspect(s.contourLockAspect)
    setBgNudgeMode(s.bgNudgeMode)
    setGenBgTransparent(s.genBgTransparent)
    setGenBgBackdropColor(s.genBgBackdropColor)
    setBackgroundFile(s.backgroundFile)
    setGenBgImageFile(s.genBgImageFile)
    setContourBackgroundFile(s.contourBackgroundFile)
    setContourTraceImage(s.contourTraceImage)
    setCsvDataFile(s.csvDataFile)
    setUploadedRawFile(s.uploadedRawFile)
    setStep(s.step)
    setSelectedIndex(s.selectedIndex)
    setContourSelected(s.contourSelected)
    setBackground(s.background)
    setContourBackground(s.contourBackground)
    setBackgroundPageCount(s.backgroundPageCount)
    setContourPageCount(s.contourPageCount)
  }

  const { undo, redo, canUndo, canRedo } = useUndoHistory({
    snapshot: undoSnapshot,
    activeKeys: [
      'bgConfig', 'contourConfig', 'dataConfig', 'styleConfig', 'pageOptions',
      'words', 'fonts', 'fontSources', 'googleFontSelections',
      'mode', 'lockAspect', 'contourLockAspect',
      'bgNudgeMode', 'genBgTransparent', 'genBgBackdropColor',
      'backgroundFile', 'genBgImageFile', 'contourBackgroundFile', 'contourTraceImage',
      'csvDataFile', 'uploadedRawFile',
    ],
    // The config clusters are compared per-key: their setters allocate fresh
    // objects even for no-op writes (and async clamps re-write equal values).
    shallowKeys: ['bgConfig', 'contourConfig', 'dataConfig', 'styleConfig', 'pageOptions'],
    restore: applyUndoSnapshot,
    // Snapshots pin whole Files and preview data URLs (backgrounds, generated
    // CSV), so keep the ring short to bound retained memory.
    limit: 20,
  })

  // Rows the generated CSV will actually contain, and the largest block a single
  // code has to cover. They differ only when code 1 is a leader: each of its
  // values spans its own block of rows, and the follower codes restart inside
  // every block — so uniqueness only has to hold per block, not over the total.
  const codeTotalRows = useMemo(() => totalRowCount(codeColumns, codeRowCount), [codeColumns, codeRowCount])
  const codeMaxGroupRows = useMemo(() => maxGroupRowCount(codeColumns, codeRowCount), [codeColumns, codeRowCount])
  const codeHasLeader = useMemo(() => leaderColumn(codeColumns) !== null, [codeColumns])

  const codeCsvPreview = useMemo(
    () =>
      generateCsvPreview(codeRowCount, codeColumns, codeSeparator, {
        skippedRows: (count) => m.codes_preview_skipped({ count, countFormatted: formatNumber(count) }),
        moreGroups: (count) => m.codes_preview_more_groups({ count, countFormatted: formatNumber(count) }),
      }),
    [codeRowCount, codeColumns, codeSeparator],
  )

  // The first row the config emits. Taken straight from the generator rather
  // than off the preview, whose leader markers are cosmetic lines that must
  // never reach the sample text or the sample card.
  const codeSampleRow = useMemo(
    () => generateSampleRow(codeRowCount, codeColumns, codeSeparator),
    [codeRowCount, codeColumns, codeSeparator],
  )

  // True when at least one random column is asked for more rows than its code
  // space can yield — unique codes are impossible, so generation is blocked
  // until the user fixes the config (longer code, different charset, range).
  const codeUniquenessImpossible =
    codeDataMode === 'generate' &&
    codeColumns.some((c) => c.mode === 'random' && codeMaxGroupRows > randomCodeSpace(c.charset, c.length))

  // The separator the renderer actually splits rows by. Generated CSVs use the
  // user's chosen separator; uploaded CSVs are re-joined with the collision-safe
  // `UPLOAD_SEPARATOR`, so that's what they must be split by downstream.
  const effectiveSeparator = codeDataMode === 'upload' ? UPLOAD_SEPARATOR : codeSeparator

  // The raw uploaded row with the most fields (== the most separation chars).
  // The "Câmpuri pe rând" editor shows this row so every mergeable gap is
  // available — a shorter first row would hide gaps that exist only in longer
  // rows, which is why merges defined on the first row didn't cover every row.
  // Skipped rows are excluded: a header line is often the widest row in a file,
  // and it must not define the gaps for rows that will never include it.
  const widestUploadedRow = useMemo(() => {
    const kept = keptRows(uploadedRows, codeSkipFirst, codeSkipLast)
    return kept.reduce<string[]>((max, r) => (r.length > max.length ? r : max), kept[0] ?? [])
  }, [uploadedRows, codeSkipFirst, codeSkipLast])

  // Active preview shown in the data-source step: the uploaded file's rows
  // when in upload mode, the generated preview otherwise. In upload mode the
  // rows are joined with `UPLOAD_SEPARATOR` (so the card sample splits into the
  // exact parsed fields); the visible separator is restored only for display.
  const activePreview = codeDataMode === 'upload' ? uploadedCsvPreview : codeCsvPreview.text
  const displayPreview =
    codeDataMode === 'upload'
      ? activePreview.split(UPLOAD_SEPARATOR).join(codeSeparator || ' ')
      : activePreview
  // The skipped rows shown around the preview need the same sentinel → friendly
  // separator swap as the preview itself.
  const displaySkippedPreview = useMemo(() => {
    const toDisplay = (line: string) => line.split(UPLOAD_SEPARATOR).join(codeSeparator || ' ')
    return {
      before: uploadedSkippedPreview.before.map(toDisplay),
      after: uploadedSkippedPreview.after.map(toDisplay),
    }
  }, [uploadedSkippedPreview, codeSeparator])
  // The sample-row field is user-editable, so it always shows/edits with the
  // friendly separator even though uploaded samples are stored sentinel-joined.
  const sampleTextDisplay =
    codeDataMode === 'upload' ? sampleText.split(UPLOAD_SEPARATOR).join(codeSeparator || ' ') : sampleText

  // Mirror a representative CSV row into the card preview and per-word styles.
  // In upload mode this is the *widest* row in the whole file (not the first
  // preview row), applied on both the data step and the styling step so the
  // styles cover every row's field count — otherwise a later, longer row would
  // have more words than configured and the generator rejects it ("has N
  // word(s), but only M ... configured"). In generate mode it tracks the first
  // generated row while editing the data source.
  useEffect(() => {
    if (codeDataMode === 'upload') {
      // Use the widest uploaded row (most separators, counted exactly as the
      // generator splits — every UPLOAD_SEPARATOR, empty fields included) as the
      // example. This drives both the data step's live preview and the styling
      // step (aspect), so the per-word styles configured there cover the file's
      // worst-case row and the generator never sees a row with extra words.
      if (step !== 'date' && step !== 'aspect') return
      const fields = uploadedMaxRow === '' ? [] : uploadedMaxRow.split(UPLOAD_SEPARATOR)
      handleSampleTextChange(uploadedMaxRow, effectiveSeparator, fields)
    } else {
      if (step !== 'date') return
      // A row count of 0 has no representative row to mirror — skip so this
      // momentary state doesn't blank the sample text and wipe the per-word
      // styles (font, color, size…) already configured once rows resume.
      if (codeTotalRows === 0) return
      handleSampleTextChange(codeSampleRow)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, activePreview, codeSampleRow, effectiveSeparator, codeDataMode, uploadedMaxRow])

  // On the "Aspect & Cuvinte" step, default the selection to the first word so
  // its editing controls are shown right away. Also recovers from a stale
  // selection index that points past the current word list.
  useEffect(() => {
    if (step !== 'aspect' || words.length === 0) return
    if (selectedIndex === null || selectedIndex >= words.length) {
      setSelectedIndex(0)
    }
  }, [step, selectedIndex, words.length])

  // Effective card dimensions: use user overrides when set (upload mode only),
  // otherwise fall back to what the PDF or simple-background source reports.
  // Declared here (above the effects that depend on it) so a change to the
  // target size re-snaps and re-scales word positions just like a new PDF would.
  // Both "upload" and "create" build a background PDF that's scaled to a target
  // card size: upload's target is `bgTarget*`, create's is `genBg*`. The simple
  // source has no separate target — its card is the rendered background itself.
  const cardTargetWidthMm = backgroundSource === 'upload' ? bgTargetWidthMm : backgroundSource === 'generate' ? genBgWidthMm : NaN
  const cardTargetHeightMm = backgroundSource === 'upload' ? bgTargetHeightMm : backgroundSource === 'generate' ? genBgHeightMm : NaN
  const effectiveCardWidthMm = background && isFinite(cardTargetWidthMm) && cardTargetWidthMm > 0
    ? cardTargetWidthMm
    : (background ? background.widthPt / MM : 0)
  const effectiveCardHeightMm = background && isFinite(cardTargetHeightMm) && cardTargetHeightMm > 0
    ? cardTargetHeightMm
    : (background ? background.heightPt / MM : 0)

  // Nudge the background within its card rectangle, clamped to ±the card dimension
  // (so it can be pushed fully out, leaving all-transparent). Shared by the numeric
  // fields and the preview drag (BackgroundPanOverlay).
  function handleBackgroundOffsetChange(xMm: number, yMm: number) {
    const cx = effectiveCardWidthMm || 0
    const cy = effectiveCardHeightMm || 0
    setBgField('bgOffsetXMm', Math.min(Math.max(-cx, xMm), cx))
    setBgField('bgOffsetYMm', Math.min(Math.max(-cy, yMm), cy))
  }

  // Available space for a preset shape = the full card (no interior margin).
  const contourAvailWidthMm = effectiveCardWidthMm
  const contourAvailHeightMm = effectiveCardHeightMm
  // Requested contour frame = the user's target (default = fill available),
  // clamped to the available space so it only shrinks when it no longer fits.
  // A 90°/270° reorient swaps which card axis each design dimension lands on, so a preset
  // shape's design request is clamped against the axis it occupies *after* the reorient.
  const contourRotQuarter = (((contourRotation % 180) + 180) % 180) === 90
  const designAvailWidthMm = contourRotQuarter ? contourAvailHeightMm : contourAvailWidthMm
  const designAvailHeightMm = contourRotQuarter ? contourAvailWidthMm : contourAvailHeightMm
  const contourReqWidthMm = isFinite(contourTargetWidthMm) && contourTargetWidthMm > 0
    ? Math.min(contourTargetWidthMm, designAvailWidthMm) : designAvailWidthMm
  const contourReqHeightMm = isFinite(contourTargetHeightMm) && contourTargetHeightMm > 0
    ? Math.min(contourTargetHeightMm, designAvailHeightMm) : designAvailHeightMm
  // The shape's tight box in its own (unrotated, design) frame — a circle stays a square of
  // min(side), a polygon its natural box, etc. Gated on `background` (the card), not
  // `contourBackground`, so the size is known before the shape PDF is generated.
  const contourShapeTightBox = contourSource === 'shape' && background
    ? contourBoxMm(shapeKind, contourReqWidthMm, contourReqHeightMm)
    : null
  // Uploaded contour's host-frame size: its `contourBackground` render already bakes the
  // reorient, so its native dims are host-frame (a target override is host-frame too).
  const rawUploadWidthMm = contourBackground
    ? (isFinite(contourTargetWidthMm) && contourTargetWidthMm > 0 ? contourTargetWidthMm : contourBackground.widthPt / MM)
    : 0
  const rawUploadHeightMm = contourBackground
    ? (isFinite(contourTargetHeightMm) && contourTargetHeightMm > 0 ? contourTargetHeightMm : contourBackground.heightPt / MM)
    : 0
  // Host-frame contour box: a 90°/270° reorient swaps a preset shape's design-box sides (so a
  // rotated 40×20 shape occupies 20×40 on the card); an uploaded contour's render is already
  // host-frame. Every downstream consumer — preview rect, cut size, keep-region, footprint,
  // Minimal crop, offset bounds — reads these, so the reorient stays consistent end-to-end.
  const effectiveContourWidthMm = contourShapeTightBox
    ? (contourRotQuarter ? contourShapeTightBox.h : contourShapeTightBox.w)
    : Math.min(contourAvailWidthMm, rawUploadWidthMm)
  const effectiveContourHeightMm = contourShapeTightBox
    ? (contourRotQuarter ? contourShapeTightBox.w : contourShapeTightBox.h)
    : Math.min(contourAvailHeightMm, rawUploadHeightMm)
  // The contour must fit inside the background: an uploaded contour larger than the card is
  // clamped above (shapes are already clamped via `contourReq*`); flag it so the UI warns.
  const uploadExceedsCard =
    contourSource === 'upload' && contourBackground != null &&
    (rawUploadWidthMm > contourAvailWidthMm + 1e-6 || rawUploadHeightMm > contourAvailHeightMm + 1e-6)

  // Cut region for the preview's "dim exterior" overlay. The preset shape now
  // fills its own (effective-size) frame, so the cut fills the contour rect: the
  // mask path is the shape spanning the whole rect (frac = full). `rotation` lets
  // CardCanvas rotate the mask to match the rendered contour image. An uploaded
  // contour has no fillable region → null (CardCanvas dims outside its bbox).
  // Effective per-axis star inner-ring radius (fraction of the outer radius), shared by
  // the preview cut-shape and the generated cut. `baseR` is the spike-depth (the slider,
  // or the automatic ratio). With "resize only the tips" on, the inner ring is held at
  // its absolute size (captured as `polygonStarRef{W,H}Mm`), so the effective ratio =
  // baseR * refSize / currentSize per axis — as the box grows the ratio shrinks and only
  // the outer tips move. `[0, 0]` (auto) when it's not a star.
  const starInnerRatioXY = useMemo<[number, number]>(() => {
    if (!(shapeKind === 'polygon' && polygonStar)) return [0, 0]
    const autoR = starInnerRatio(Math.max(3, Math.round(polygonSides)))
    const clamp = (v: number) => Math.min(0.95, Math.max(0.05, v))
    const baseR = polygonStarInnerRatio > 0 ? clamp(polygonStarInnerRatio) : autoR
    // Work in the shape's own (unrotated) "design" frame — the frame both the cut
    // (`generate_shape_pdf` at genW/genH) and the preview (CardCanvas boxW/boxH) draw
    // in — so rx always means the design X axis. `[rx, ry]` map to genW/genH directly.
    const rot = (((contourRotation % 360) + 360) % 360)
    const swapped = rot === 90 || rot === 270
    const designW = swapped ? effectiveContourHeightMm : effectiveContourWidthMm
    const designH = swapped ? effectiveContourWidthMm : effectiveContourHeightMm
    if (!polygonStarTipsOnly || !(polygonStarRefWMm > 0) || !(polygonStarRefHMm > 0) ||
        !(designW > 0) || !(designH > 0)) {
      return [baseR, baseR]
    }
    return [
      clamp((baseR * polygonStarRefWMm) / designW),
      clamp((baseR * polygonStarRefHMm) / designH),
    ]
  }, [
    shapeKind, polygonStar, polygonSides, polygonStarInnerRatio, polygonStarTipsOnly,
    polygonStarRefWMm, polygonStarRefHMm, effectiveContourWidthMm, effectiveContourHeightMm, contourRotation,
  ])

  // Toggle "resize only the tips". Turning it on captures the current design-frame size
  // as the reference so the inner ring's absolute size is held from here on (no jump);
  // turning it off reverts to uniform scaling.
  function setPolygonStarTipsOnly(on: boolean) {
    if (on) {
      const rot = (((contourRotation % 360) + 360) % 360)
      const swapped = rot === 90 || rot === 270
      const designW = swapped ? effectiveContourHeightMm : effectiveContourWidthMm
      const designH = swapped ? effectiveContourWidthMm : effectiveContourHeightMm
      setContourField('polygonStarRefWMm', designW > 0 ? designW : 0)
      setContourField('polygonStarRefHMm', designH > 0 ? designH : 0)
    }
    setContourField('polygonStarTipsOnly', on)
  }

  const contourCutShape: ContourCutShape | null = useMemo(
    () =>
      contourSource === 'shape' && contourBackground && effectiveContourWidthMm > 0 && effectiveContourHeightMm > 0
        ? {
            kind: shapeKind,
            orientation: shapeCornerOrientation,
            rotation: contourRotation,
            frac: { x: 0, y: 0, w: 1, h: 1 },
            rxFrac: shapeCornerRadiusMm / effectiveContourWidthMm,
            ryFrac: shapeCornerRadiusMm / effectiveContourHeightMm,
            sides: polygonSides,
            star: polygonStar,
            starInnerRx: starInnerRatioXY[0],
            starInnerRy: starInnerRatioXY[1],
          }
        : null,
    [
      contourSource, contourBackground, effectiveContourWidthMm, effectiveContourHeightMm,
      shapeKind, shapeCornerOrientation, contourRotation, shapeCornerRadiusMm, polygonSides, polygonStar, starInnerRatioXY,
    ],
  )

  // Whether the "Redesenează" offset is active and its products (set by the effect
  // below) are ready. Until then the base contour is shown/used, so a mid-computation
  // nudge never renders or cuts with stale geometry.
  const contourRedrawActive = contourRedrawMm !== 0 && redrawnContour != null && redrawnFootprint != null

  // Active contour = the redrawn (offset) contour when the redraw is live, else the
  // base contour. Every downstream consumer (preview, keep-region, generation) reads
  // the `active*` values so the offset reaches the real cut, not just the preview.
  const activeContourFile = contourRedrawActive ? redrawnContourFile : contourBackgroundFile
  const activeContourBackground = contourRedrawActive ? redrawnContour : contourBackground
  const activeContourWidthMm = contourRedrawActive ? redrawnFootprint!.widthMm : effectiveContourWidthMm
  const activeContourHeightMm = contourRedrawActive ? redrawnFootprint!.heightMm : effectiveContourHeightMm
  // The redrawn contour renders through the interior-mask path (with rotation baked),
  // so its cut-shape is null and its rotation is 0 regardless of the original source.
  const activeContourCutShape = contourRedrawActive ? null : contourCutShape
  const activeInteriorMaskPath = contourRedrawActive ? redrawnMaskPath : contourInteriorMaskPath
  const activeContourRotation = contourRedrawActive ? 0 : contourRotation
  // The contour's display footprint at a given spin (about the box center), offset 0.
  // Unlike the 90° reorient (baked into the outline), the free spin is *not* baked by the
  // redraw, so it always applies as a transform on top — otherwise redraw drops the spin.
  const footprintAtSpin = (spin: number) =>
    contourDisplayFootprintMm({
      boxWidthMm: activeContourWidthMm,
      boxHeightMm: activeContourHeightMm,
      offsetXMm: 0,
      offsetYMm: 0,
      cutShape: activeContourCutShape,
      interiorMaskPath: activeInteriorMaskPath,
      spinDeg: spin,
    })
  const spinFits = (spin: number) => {
    const f = footprintAtSpin(spin)
    return !f || (f.widthMm <= effectiveCardWidthMm + 1e-6 && f.heightMm <= effectiveCardHeightMm + 1e-6)
  }
  // The contour must stay inside the background: a spin grows the footprint, so cap |spin|
  // to the largest value (≤ the requested one) whose footprint still fits the card. The
  // box already fits at 0°, so the fitting range is an interval around 0 — a binary search
  // on the magnitude finds its edge. 0 when even an unspun (oversized) contour overflows.
  const cappedContourSpinDeg = (() => {
    if (!contourBackground || spinFits(contourSpinDeg)) return contourSpinDeg
    const sign = Math.sign(contourSpinDeg) || 1
    let lo = 0
    let hi = Math.abs(contourSpinDeg)
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2
      if (spinFits(sign * mid)) lo = mid
      else hi = mid
    }
    return sign * lo
  })()
  const activeContourSpinDeg = cappedContourSpinDeg
  // A rectangle contour normally draws as optimized spanning grid lines: one cut line
  // across the whole sheet per distinct card edge, so two neighbouring cards share it
  // instead of each stroking their common edge (see `Options::contour_as_grid` and
  // `grid_segments` in src/generate/contour.rs). Everything that makes the outline
  // something other than a plain axis-aligned rectangle forces real tiled rectangles
  // back: "Contur Dreptunghi" asks for them outright, a free spin tilts the edges, and
  // a "Redesenează" offset only keeps the rectangle when it shrank it — grown, its
  // corners are arcs that spanning lines would square off. Declared here rather than in
  // `handleGenerate` because the cut-clearance warning needs the same answer: zero
  // distance between neighbouring cuts is legal exactly when this is what gets drawn.
  const contourIsGrid =
    contourSource === 'shape' && shapeKind === 'rectangle' && !rectangleContour &&
    activeContourSpinDeg === 0 && (!contourRedrawActive || redrawnFootprint!.isRect)
  const activeContourTrimToPath = contourRedrawActive ? false : contourTrimToPath
  // The redrawn cut PDF is single-page, so its page pick is always 1.
  const activeContourPageNumber = contourRedrawActive ? 1 : contourPageNumber

  // Display footprint (spin folded in) at offset 0, so the offset bounds and the Minimal
  // crop use the real spun extent, not the un-spun box. `left0/bottom0` is where the
  // footprint sits relative to the box origin — negative when the spin reaches past it.
  // Only engaged for a nonzero spin: at 0° the box IS the footprint (keeps the un-spun
  // behavior byte-identical, including untrimmed uploads whose outline sits inside it).
  const contourFootprint0 = cappedContourSpinDeg !== 0 ? footprintAtSpin(cappedContourSpinDeg) : null
  const footprintWidthMm = contourFootprint0?.widthMm ?? activeContourWidthMm
  const footprintHeightMm = contourFootprint0?.heightMm ?? activeContourHeightMm
  const footprintLeft0Mm = contourFootprint0?.leftMm ?? 0
  const footprintBottom0Mm = contourFootprint0?.bottomMm ?? 0

  // Offset bounds keep the whole footprint inside the card (corner-anchored). The box
  // origin never goes negative (the standalone cut positions by it); when a spin makes the
  // footprint reach past the box's left/bottom, `min` rises so the footprint's own edge —
  // not the box's — lands on the card edge.
  const contourOffsetMinXMm = Math.max(0, -footprintLeft0Mm)
  const contourOffsetMaxXMm = Math.max(contourOffsetMinXMm, effectiveCardWidthMm - footprintWidthMm - footprintLeft0Mm)
  const contourOffsetMinYMm = Math.max(0, -footprintBottom0Mm)
  const contourOffsetMaxYMm = Math.max(contourOffsetMinYMm, effectiveCardHeightMm - footprintHeightMm - footprintBottom0Mm)
  // Re-clamp at point-of-use so a later contour/size/spin change can't leave a stale
  // out-of-range value reaching the preview or the generator.
  const clampedContourOffsetXMm = Math.min(Math.max(contourOffsetMinXMm, contourOffsetXMm), contourOffsetMaxXMm)
  const clampedContourOffsetYMm = Math.min(Math.max(contourOffsetMinYMm, contourOffsetYMm), contourOffsetMaxYMm)

  // Placement: `contourOffsetMinXMm`/`MaxXMm` already reflect the redrawn footprint's own
  // size (see `activeContourWidthMm`/`HeightMm` above), so the clamped offset already IS
  // the footprint's placement — no further shift needed.
  const activeContourOffsetXMm = clampedContourOffsetXMm
  const activeContourOffsetYMm = clampedContourOffsetYMm

  // The footprint at its actual placement (card mm, y-up), used as the Minimal crop window
  // so the crop envelops the spun contour instead of the un-spun box.
  const contourFootprintLeftMm = activeContourOffsetXMm + footprintLeft0Mm
  const contourFootprintBottomMm = activeContourOffsetYMm + footprintBottom0Mm

  // Drag / arrow-key nudge from the preview: clamp the raw offset into the in-card range.
  function handleContourOffsetChange(xMm: number, yMm: number) {
    setContourField('contourOffsetXMm', Math.min(Math.max(contourOffsetMinXMm, xMm), contourOffsetMaxXMm))
    setContourField('contourOffsetYMm', Math.min(Math.max(contourOffsetMinYMm, yMm), contourOffsetMaxYMm))
  }

  // The contour was reduced to keep it inside the background — spin capped and/or an
  // oversized uploaded contour clamped to the card — so the UI can warn the user.
  const contourCappedToFit =
    contourBackground != null &&
    (Math.abs(cappedContourSpinDeg - contourSpinDeg) > 1e-3 || uploadExceedsCard)

  // Preserve the contour offset's relative position across any resize of the card or the
  // contour. We remember the previous bounds and re-express the offset at the same fraction
  // of the new bounds, so a centered contour stays centered and a nudged one keeps its
  // proportional spot. Only for preset shapes; uploaded contours keep their absolute
  // placement. The offset itself is in the deps so its closure is never stale.
  useEffect(() => {
    if (contourSource !== 'shape' || !contourBackground) { prevContourBoundsRef.current = null; return }
    const cur = { minX: contourOffsetMinXMm, maxX: contourOffsetMaxXMm, minY: contourOffsetMinYMm, maxY: contourOffsetMaxYMm }
    const prev = prevContourBoundsRef.current
    prevContourBoundsRef.current = cur
    if (!prev) {
      // First appearance of this contour: center it (offsets are corner-anchored).
      setContourField('contourOffsetXMm', (cur.minX + cur.maxX) / 2)
      setContourField('contourOffsetYMm', (cur.minY + cur.maxY) / 2)
      return
    }
    const fx = prev.maxX > prev.minX ? (contourOffsetXMm - prev.minX) / (prev.maxX - prev.minX) : 0.5
    const fy = prev.maxY > prev.minY ? (contourOffsetYMm - prev.minY) / (prev.maxY - prev.minY) : 0.5
    const nx = cur.minX + fx * (cur.maxX - cur.minX)
    const ny = cur.minY + fy * (cur.maxY - cur.minY)
    if (Math.abs(nx - contourOffsetXMm) > 1e-6) setContourField('contourOffsetXMm', nx)
    if (Math.abs(ny - contourOffsetYMm) > 1e-6) setContourField('contourOffsetYMm', ny)
  }, [contourSource, contourBackground, contourOffsetXMm, contourOffsetYMm, contourOffsetMinXMm, contourOffsetMaxXMm, contourOffsetMinYMm, contourOffsetMaxYMm])

  // The contour's bounding rectangle in card mm (y-up from the card bottom), fed to the
  // align helpers so the `contour-*` alignment options frame a code against the contour
  // instead of the card. `null` when no contour is loaded → those options fall back to
  // the card frame. Recomputed as the contour moves/resizes so alignments re-snap.
  const contourAlignRect: ContourAlignRect | null = useMemo(
    () =>
      activeContourBackground && activeContourWidthMm > 0 && activeContourHeightMm > 0
        ? { leftMm: activeContourOffsetXMm, bottomMm: activeContourOffsetYMm, widthMm: activeContourWidthMm, heightMm: activeContourHeightMm }
        : null,
    [activeContourBackground, activeContourWidthMm, activeContourHeightMm, activeContourOffsetXMm, activeContourOffsetYMm],
  )

  // The cut's "keep" region in card coordinates (PDF points, y-up), handed to the
  // generator so Step 5's overflow warning flags codes the cut would slice instead
  // of testing against the page. Present whenever a contour is loaded; null (no
  // contour) leaves the legacy card/safe-margin check in force. Mirrors the placement
  // of `contourCutShape` / `contourInteriorMaskPath` in CardCanvas.
  const contourKeepRegion = useMemo(
    () =>
      contourBackground
        ? computeContourKeepRegion({
            cardWidthMm: effectiveCardWidthMm,
            cardHeightMm: effectiveCardHeightMm,
            contourWidthMm: activeContourWidthMm,
            contourHeightMm: activeContourHeightMm,
            offsetXMm: activeContourOffsetXMm,
            offsetYMm: activeContourOffsetYMm,
            cutShape: activeContourCutShape,
            interiorMaskPath: activeInteriorMaskPath,
            spinDeg: activeContourSpinDeg,
          })
        : null,
    [
      contourBackground, effectiveCardWidthMm, effectiveCardHeightMm,
      activeContourWidthMm, activeContourHeightMm,
      activeContourOffsetXMm, activeContourOffsetYMm, activeContourSpinDeg,
      activeContourCutShape, activeInteriorMaskPath,
    ],
  )

  // Derive the dim-exterior "keep" path for an uploaded contour (preset shapes use
  // `contourCutShape`). The result is a vector path, so it stays crisp at any preview
  // zoom. Recomputes when the contour changes (upload, page pick, rotation); a null
  // result leaves CardCanvas to dim the bounding box instead.
  //
  // Primary path: translate the PDF's own drawing operators to SVG via PDF.js
  // (`computeContourVectorMaskPath`) — true Béziers, exact corners, no rasterization.
  // Fallback: if the operator walk finds no usable closed geometry (open outline,
  // clip-only or image-based contour), trace the rasterized outline instead. The trace
  // source is rendered well above the on-screen scale-2 so curved outlines are finely
  // sampled; small contours get the full scale, large ones are capped (~2400 px/side)
  // to bound the flood-fill cost.
  useEffect(() => {
    // A traced-image contour already has its exact interior path set by the trace
    // effect (from the original pixels, honoring the sliders); re-tracing the
    // generated stroked PDF here would be lossy and ignore the sliders. Bail before
    // the null-reset below, too: the trace re-runs handleContourBackgroundFileChange
    // (which momentarily sets contourBackground to null), and this effect must not
    // wipe the freshly-traced path during that transient.
    if (contourTraceImage) return
    // 'card' sets its own interior mask in the derive-from-card effect.
    if (contourSource === 'card') return
    if (contourSource !== 'upload' || !contourBackgroundFile || !contourBackground) {
      setContourInteriorMaskPath(null)
      return
    }
    let cancelled = false
    const traceFallback = () => {
      const maxSidePt = Math.max(contourBackground.widthPt, contourBackground.heightPt)
      const traceScale = maxSidePt > 0 ? Math.max(2, Math.min(8, 2400 / maxSidePt)) : 4
      return renderPdfBackground(contourBackgroundFile, contourPageNumber, contourRotation, traceScale)
        .then((hires) => computeContourInteriorMaskPath(hires.imageUrl))
    }
    computeContourVectorMaskPath(contourBackgroundFile, contourPageNumber, contourRotation, contourTrimToPath)
      .then((d) => d ?? traceFallback())
      .then((d) => { if (!cancelled) setContourInteriorMaskPath(d) })
      .catch(() => { if (!cancelled) setContourInteriorMaskPath(null) })
    return () => { cancelled = true }
  }, [contourSource, contourBackgroundFile, contourBackground, contourPageNumber, contourRotation, contourTrimToPath, contourTraceImage])

  // Trace a raster contour image (PNG/JPEG dropped into the 'upload' picker) into a
  // cut PDF: flood-fill the transparent exterior and trace the alpha border into a
  // normalized outline (`computeContourInteriorMaskPath`, honoring the alpha /
  // smoothing sliders), then emit it as a polygon cut PDF the exact same way the
  // "Redesenează" offset does. Re-runs when the image or a slider changes; moving a
  // slider re-traces in place (via `contourTraceFirstRef`) so the user's target
  // size / rotation survive. The traced `d` is also set directly as the interior
  // mask (the derive-from-PDF effect above bails for traced images).
  useEffect(() => {
    if (!contourTraceImage) return
    let cancelled = false
    const url = URL.createObjectURL(contourTraceImage)
    ;(async () => {
      try {
        const img = await createImageBitmap(contourTraceImage)
        const pw = img.width
        const ph = img.height
        img.close() // plain reads above cannot throw
        if (cancelled || pw <= 0 || ph <= 0) return
        const d = await computeContourInteriorMaskPath(url, {
          alphaWall: contourTraceAlpha,
          eps: contourTraceSmooth,
          smooth: contourSmoothPath,
          simplify: contourSimplifyPath,
        })
        if (cancelled) return
        if (!d) {
          setContourBackgroundError(m.errors_trace_failed())
          return
        }
        // Contour box from the pixel dims at 96 dpi (same convention as the SVG→PDF
        // converter), so the traced outline keeps the image's aspect. mm for the cut
        // PDF; the user resizes afterwards via the target width/height fields.
        const Wmm = (pw * 72) / 96 / MM
        const Hmm = (ph * 72) / 96 / MM
        let polys = contourLocalPolygons({ width: Wmm, height: Hmm, cutShape: null, interiorMaskPath: d })
        // "Fără autointersectare": drop the nodes that make the traced outline cross
        // itself, and re-derive the interior mask from the cleaned polys so the preview,
        // text-fit keep-region and the redraw base all use the simple outline.
        let maskD = d
        // Always drop noise specks; the full overlap/self-crossing repair stays opt-in
        // ("Fără autointersectare"), but flag remaining defects so the user can enable it.
        const { dropSpecks, findCutDefects, simplifyEvenOdd } = await loadCutPolygons()
        if (cancelled) return
        const defects = findCutDefects(polys, CUT_SPECK_MM2)
        if (contourNoSelfIntersect || defects.specks > 0) {
          polys = dropSpecks(contourNoSelfIntersect ? simplifyEvenOdd(polys) : polys, CUT_SPECK_MM2)
          maskD = polygonsToPathD(polys.map((sp) => sp.map(([x, y]): Pt => [x / Wmm, y / Hmm]))) || d
        }
        setContourCutDefects(!contourNoSelfIntersect && defects.overlapping)
        const coords: number[] = []
        const lens: number[] = []
        for (const sp of polys) {
          if (sp.length < 3) continue
          for (const [x, y] of sp) coords.push(x * MM, (Hmm - y) * MM) // flip to PDF y-up
          lens.push(sp.length)
        }
        if (coords.length === 0) {
          setContourBackgroundError(m.errors_trace_failed())
          return
        }
        await ensureWasmInit()
        if (cancelled) return
        const bytes = generate_polygon_pdf(Wmm, Hmm, new Float32Array(coords), new Uint32Array(lens), '0:1:0:0')
        const name = contourTraceImage.name.replace(/\.[^.]+$/, '') + '.pdf'
        const file = new File([bytes.buffer as ArrayBuffer], name || 'contur-din-imagine.pdf', { type: 'application/pdf' })
        if (cancelled) return
        if (contourTraceFirstRef.current) {
          // First trace for a freshly picked image: route through the normal handler so
          // it prefills the target size and slots into all downstream state.
          contourTraceFirstRef.current = false
          handleContourBackgroundFileChange(file)
        } else {
          // Slider re-trace: swap the cut PDF in place, keeping the user's size/rotation.
          setContourBackgroundFile(file)
          renderContourPreview(file, 1, contourRotation)
            .then((bg) => { if (!cancelled) setContourBackground(bg) })
            .catch(() => {})
        }
        setContourInteriorMaskPath(maskD)
      } catch (err) {
        if (!cancelled) setContourBackgroundError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      cancelled = true
      URL.revokeObjectURL(url)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contourTraceImage, contourTraceAlpha, contourTraceSmooth, contourSmoothPath, contourSimplifyPath, contourNoSelfIntersect])

  // "Din card": no contour supplied — derive the cut outline from the card itself
  // (`deriveCardOutline`: outermost vector shapes, else the image's alpha silhouette,
  // else the card rectangle) and emit it as a polygon cut PDF the same way the
  // PNG-trace effect above does, so everything downstream treats it like an upload.
  // The first run goes through the normal handler (prefills size); re-runs swap in place.
  const cardContourFirstRef = useRef(true)
  useEffect(() => {
    if (contourSource !== 'card') { cardContourFirstRef.current = true; return }
    const Wmm = effectiveCardWidthMm
    const Hmm = effectiveCardHeightMm
    if (!background || !(Wmm > 0) || !(Hmm > 0)) return
    let cancelled = false
    ;(async () => {
      try {
        const flipX = backgroundSource === 'upload' && bgFlipX
        const flipY = backgroundSource === 'upload' && bgFlipY
        let d: string | null = null
        let vector = false
        if (backgroundFile) {
          ;({ d, vector } = await deriveCardOutline(backgroundFile, backgroundPageNumber, bgRotation, flipX, flipY, contourTraceAlpha, contourTraceSmooth, { smooth: contourSmoothPath, simplify: contourSimplifyPath }))
        }
        if (cancelled) return
        // No shape found (opaque card, solid colour): cut the card rectangle.
        let polys = contourLocalPolygons({ width: Wmm, height: Hmm, cutShape: null, interiorMaskPath: d })
        if (vector) {
          // The vector walk ignores the Step-1 flips (the raster path bakes them in).
          polys = polys.map((sp) => sp.map(([x, y]): Pt => [flipX ? Wmm - x : x, flipY ? Hmm - y : y]))
        }
        let maskD = d
        // Always drop noise specks; the full overlap/self-crossing repair stays opt-in
        // ("Fără autointersectare"), but flag remaining defects so the user can enable it.
        const { dropSpecks, findCutDefects, simplifyEvenOdd } = await loadCutPolygons()
        if (cancelled) return
        const defects = findCutDefects(polys, CUT_SPECK_MM2)
        if (contourNoSelfIntersect || defects.specks > 0) {
          polys = dropSpecks(contourNoSelfIntersect ? simplifyEvenOdd(polys) : polys, CUT_SPECK_MM2)
          maskD = polygonsToPathD(polys.map((sp) => sp.map(([x, y]): Pt => [x / Wmm, y / Hmm]))) || d
        }
        setContourCutDefects(!contourNoSelfIntersect && defects.overlapping)
        const coords: number[] = []
        const lens: number[] = []
        for (const sp of polys) {
          if (sp.length < 3) continue
          for (const [x, y] of sp) coords.push(x * MM, (Hmm - y) * MM) // flip to PDF y-up
          lens.push(sp.length)
        }
        if (coords.length === 0) { setContourBackgroundError(m.errors_trace_failed()); return }
        await ensureWasmInit()
        if (cancelled) return
        const bytes = generate_polygon_pdf(Wmm, Hmm, new Float32Array(coords), new Uint32Array(lens), '0:1:0:0')
        const file = new File([bytes.buffer as ArrayBuffer], 'contur-din-card.pdf', { type: 'application/pdf' })
        if (cancelled) return
        if (cardContourFirstRef.current) {
          cardContourFirstRef.current = false
          handleContourBackgroundFileChange(file)
        } else {
          setContourBackgroundFile(file)
          renderContourPreview(file, 1, contourRotation)
            .then((bg) => { if (!cancelled) setContourBackground(bg) })
            .catch(() => {})
        }
        setContourInteriorMaskPath(maskD)
      } catch (err) {
        if (!cancelled) setContourBackgroundError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contourSource, background, backgroundFile, backgroundPageNumber, bgRotation, bgFlipX, bgFlipY, backgroundSource, effectiveCardWidthMm, effectiveCardHeightMm, contourTraceAlpha, contourTraceSmooth, contourSmoothPath, contourSimplifyPath, contourNoSelfIntersect])

  // "Redesenează": equidistant-offset the base contour outline by `contourRedrawMm`
  // and re-emit it as a fresh cut PDF, a preview mask, and a footprint — the same way
  // for both contour sources (the base outline `contourLocalPolygons` returns already
  // bakes rotation, so the redrawn contour is fully oriented and generated at
  // rotation 0). When the offset is 0 everything reverts to the base contour (no-op).
  useEffect(() => {
    const Wc = effectiveContourWidthMm
    const Hc = effectiveContourHeightMm
    // Clamp an inward offset so it can't collapse/invert the shape into garbage cut
    // geometry (a shrink can only go to just under half the smaller side).
    const dist = Math.max(-0.49 * Math.min(Wc, Hc), contourRedrawMm)
    if (!contourBackground || !(Wc > 0) || !(Hc > 0) || !dist) {
      setRedrawnContourFile(null); setRedrawnContour(null); setRedrawnMaskPath(null); setRedrawnFootprint(null)
      return
    }
    // Base outline in the contour's own box (mm, SVG y-down), then offset it. 1 local
    // unit = 1 card mm on both axes, so `dist` mm is a true equidistant offset.
    const base = contourLocalPolygons({ width: Wc, height: Hc, cutShape: contourCutShape, interiorMaskPath: contourInteriorMaskPath })
    let cancelled = false
    loadCutPolygons().then(({ dropSpecks, offsetClean }) => {
      if (cancelled) return null
      // Offset as one region (Clipper): parts that grow into each other merge and a thin
      // part that shrinks away disappears, so the redrawn cut never doubles back on itself.
      const offset = dropSpecks(offsetClean(base, dist), CUT_SPECK_MM2)
      const bb = polygonsBBox(offset)
      if (!bb || bb.maxX - bb.minX <= 0 || bb.maxY - bb.minY <= 0) {
        setRedrawnContourFile(null); setRedrawnContour(null); setRedrawnMaskPath(null); setRedrawnFootprint(null)
        return null
      }
      const Wf = bb.maxX - bb.minX
      const Hf = bb.maxY - bb.minY
      // Translate the offset outline so its box starts at (0,0). For the cut PDF, flip
      // to PDF points (y-up); for the mask, normalize to 0..1 (y-down).
      const localZeroed = offset.map((sp) => sp.map(([x, y]): Pt => [x - bb.minX, y - bb.minY]))
      const coords: number[] = []
      const lens: number[] = []
      for (const sp of localZeroed) {
        if (sp.length < 3) continue
        for (const [x, y] of sp) coords.push(x * MM, (Hf - y) * MM)
        lens.push(sp.length)
      }
      const maskD = polygonsToPathD(localZeroed.map((sp) => sp.map(([x, y]): Pt => [x / Wf, y / Hf])))
      // Judged on the offset outline itself rather than on the base shape's kind: an inward
      // offset of a rectangle is still a rectangle (the join is mitered on the overlap side),
      // an outward one is a rounded rectangle, and an interior hole leaves two subpaths.
      const footprint = { widthMm: Wf, heightMm: Hf, isRect: polygonsAreAxisAlignedRect(offset) }

      ensureWasmInit()
        .then(() => {
          if (cancelled || coords.length === 0) return null
          const bytes = generate_polygon_pdf(Wf, Hf, new Float32Array(coords), new Uint32Array(lens), '0:1:0:0')
          const file = new File([bytes.buffer as ArrayBuffer], 'contur-redesenat.pdf', { type: 'application/pdf' })
          if (cancelled) return null
          setRedrawnContourFile(file)
          setRedrawnMaskPath(maskD || null)
          setRedrawnFootprint(footprint)
          return renderPdfBackground(file, 1, 0)
        })
        .then((bg) => { if (!cancelled && bg) setRedrawnContour(bg) })
        .catch((err) => { if (!cancelled) setShapeError(err instanceof Error ? err.message : String(err)) })
    }).catch((err) => { if (!cancelled) setShapeError(err instanceof Error ? err.message : String(err)) })
    return () => { cancelled = true }
  }, [contourRedrawMm, effectiveContourWidthMm, effectiveContourHeightMm, contourBackground, contourCutShape, contourInteriorMaskPath, contourNoSelfIntersect])

  // "top"/"middle"/"bottom" snap a word's baseline using the font's ascent and
  // descent, so the snapped `yMm` only matches the chosen edge for the font and
  // size in effect when it was picked. Re-snap whenever the font family, size,
  // text, effective card height or safe margin change so the alignment keeps
  // holding — this is what re-centres an unmoved "middle" code when the user
  // edits the card dimensions. Words set to "custom" keep their explicit
  // (ratio-scaled) position untouched.
  useEffect(() => {
    if (!background || !(effectiveCardHeightMm > 0)) return
    const cardHeightMm = effectiveCardHeightMm
    setWords((prev) => {
      let changed = false
      const next = prev.map((word, index) => {
        if (word.valign === 'custom') return word
        const yMm = verticalAlignYMm(word.valign, word, fontFamilyForWord(fonts, index), cardHeightMm, safeMarginMm, contourAlignRect, contourInsetMm)
        if (Math.abs(yMm - word.yMm) < 1e-6) return word
        changed = true
        return { ...word, yMm }
      })
      return changed ? next : prev
    })
  }, [fonts, background, effectiveCardHeightMm, safeMarginMm, words, contourAlignRect, contourInsetMm])

  // Horizontal analog of the vertical re-snap above, but only for the `contour-*`
  // alignment modes: they're resolved here to an explicit `xMm` (the generator can't
  // frame against the contour). Card left/center/right keep `xMm === null` and stay
  // generator-resolved. Re-runs when the contour rect, text, font or margin change.
  useEffect(() => {
    if (!background || !(effectiveCardWidthMm > 0)) return
    setWords((prev) => {
      let changed = false
      const next = prev.map((word, index) => {
        if (word.align !== 'contour-left' && word.align !== 'contour-center' && word.align !== 'contour-right') return word
        const xMm = horizontalAlignXMm(word.align, word, fontFamilyForWord(fonts, index), effectiveCardWidthMm, safeMarginMm, contourAlignRect, contourInsetMm)
        if (word.xMm !== null && Math.abs(xMm - word.xMm) < 1e-6) return word
        changed = true
        return { ...word, xMm }
      })
      return changed ? next : prev
    })
  }, [fonts, background, effectiveCardWidthMm, safeMarginMm, words, contourAlignRect, contourInsetMm])

  async function handleGenerateCsv() {
    setCodeRowCountDirty(false)
    setCodeCsvProgress(0)
    let duplicates = 0
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for await (const chunk of streamCodesCsv(codeRowCount, codeColumns, codeSeparator)) {
          controller.enqueue(encoder.encode(chunk.text))
          setCodeCsvProgress(chunk.rowsDone)
          duplicates = chunk.duplicates
        }
        controller.close()
      },
    })
    const blob = await new Response(stream).blob()
    setCsvDataFile(new File([blob], 'codes.csv', { type: 'text/csv' }))
    setCodeCsvUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev)
      return URL.createObjectURL(blob)
    })
    setCodeCsvProgress(null)
    setCodeCsvStale(false)
    setCodeCsvDuplicates(duplicates)
  }

  function invalidateCsv() {
    if (codeCsvUrl === null) return
    URL.revokeObjectURL(codeCsvUrl)
    setCodeCsvUrl(null)
    setCsvDataFile(null)
    setCodeCsvProgress(null)
    setCodeCsvStale(true)
    setCodeCsvDuplicates(null)
  }

  function clearUploadedCsv() {
    setCsvDataFile(null)
    setCodeCsvUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return null })
    setUploadedCsvPreview('')
    setUploadedCsvRowCount(0)
    setUploadedCsvInfo(null)
    setUploadedCsvWarnings([])
    setUploadedRawFile(null)
    setUploadedRows([])
    setUploadedSkippedPreview({ before: [], after: [] })
    setDataField('codeFieldMerges', [])
    setDataField('codeSingleField', false)
    setDataField('codeSkipFirst', 0)
    setDataField('codeSkipLast', 0)
    setUploadedMaxRow('')
  }

  // Build the normalised downstream CSV File (and its preview/download URL) from
  // parsed records. PapaParse has already resolved each row into clean fields
  // (honouring quoting/BOM/line endings), so we re-join them with the
  // collision-safe `UPLOAD_SEPARATOR`: the worker and wasm split rows by that
  // same separator, which can't clash with field content even when a field
  // contained the file's original delimiter. The preview keeps the separator so
  // the card sample (split by `effectiveSeparator`) recovers the exact fields;
  // it's only swapped for a readable one at display time (`displayPreview`).
  // `gaps` merges adjacent parsed fields back into one (when detection over-split
  // a value that contained the delimiter), re-joined with `joiner` (the delimiter).
  // When `singleField` is set, every field on a row is re-joined into one value
  // (each row becomes a single code), which `gaps` can't guarantee on ragged rows.
  //
  // `rows` is always the FULL parsed set; `skipFirst`/`skipLast` are applied here
  // so every derived value below comes from the kept rows only. Storing the full
  // set keeps skipping reversible without re-reading the file.
  function applyUploadedCsvRows(
    rows: string[][],
    gaps: number[],
    joiner: string,
    singleField: boolean,
    skipFirst: number,
    skipLast: number,
  ) {
    setUploadedRows(rows)
    const gapSet = new Set(gaps)
    const mergeRow = (r: string[]) => (singleField ? [r.join(joiner)] : mergeFields(r, gapSet, joiner))
    const kept = keptRows(rows, skipFirst, skipLast)

    // Skipping everything leaves nothing to print. Drop the downstream CSV so
    // `dataSourceDone` closes the step-3 gate rather than letting the user walk
    // on to a zero-card PDF. The explanation is *not* pushed into
    // `uploadedCsvWarnings` — those describe the parse and are only rewritten on
    // re-ingest, so this one would linger after the skips were fixed. The panel
    // derives it from the row counts instead, which can't go stale.
    if (kept.length === 0) {
      setCsvDataFile(null)
      setCodeCsvUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return null })
      setUploadedCsvPreview('')
      setUploadedCsvRowCount(0)
      setUploadedMaxRow('')
      setUploadedSkippedPreview({ before: [], after: [] })
      setCodeCsvStale(false)
      return
    }

    const merged = kept.map(mergeRow)
    // Track the row with the most fields — equivalently, the most separation
    // chars (fields = separators + 1) — so the per-word styles cover every row.
    const widest = merged.reduce<string[]>((max, r) => (r.length > max.length ? r : max), merged[0] ?? [])
    setUploadedMaxRow(widest.join(UPLOAD_SEPARATOR))
    const file = new File([serializeRows(merged, UPLOAD_SEPARATOR)], 'uploaded.csv', { type: 'text/csv' })
    setCsvDataFile(file)
    setUploadedCsvPreview(serializeRows(merged.slice(0, CSV_PREVIEW_ROW_COUNT), UPLOAD_SEPARATOR))
    setUploadedCsvRowCount(kept.length)
    // The skipped rows, merged the same way so their fields line up with the kept
    // ones. Show the head of the leading block and the tail of the trailing block:
    // the header line and the final totals row are what the user needs to eyeball.
    const skipped = skippedRows(rows, skipFirst, skipLast)
    const toLine = (r: string[]) => mergeRow(r).join(UPLOAD_SEPARATOR)
    setUploadedSkippedPreview({
      before: skipped.before.slice(0, SKIPPED_PREVIEW_ROWS).map(toLine),
      after: skipped.after.slice(-SKIPPED_PREVIEW_ROWS).map(toLine),
    })
    setCodeCsvUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(file) })
    setCodeCsvStale(false)
  }

  // Re-apply merges to the already-parsed rows when the user toggles a field gap.
  function handleUploadFieldMergesChange(gaps: number[]) {
    // Per-code styles are positional, so re-read them through the new grouping
    // before the sample-text effect resizes them by index. Ignored in single-field
    // mode, where the merges don't shape the fields.
    if (!codeSingleField) {
      const groups = oldFieldsPerField(new Set(codeFieldMerges), new Set(gaps), widestUploadedRow.length)
      const customisation = (old: number) =>
        words[old] ? wordCustomisation(words[old], fonts[old] != null || googleFontSelections[old] != null) : 0
      // Most customised piece first-wins on ties.
      const looks = groups.map((olds) => olds.reduce((best, old) => (customisation(old) > customisation(best) ? old : best), olds[0]))
      const pick = <T,>(items: T[], fallback: T) => looks.map((old) => items[old] ?? fallback)
      setWords((prev) => remapWordsByFields(prev, looks, groups))
      setFonts((prev) => pick(prev, null))
      setFontSources((prev) => pick<FontSource>(prev, 'google'))
      setGoogleFontSelections((prev) => pick(prev, null))
      setSelectedIndex((prev) => (prev === null ? prev : Math.min(prev, groups.length - 1)))
    }
    setDataField('codeFieldMerges', gaps)
    applyUploadedCsvRows(uploadedRows, gaps, codeSeparator || ' ', codeSingleField, codeSkipFirst, codeSkipLast)
  }

  // Toggle "each row is a single code" and re-build the downstream CSV.
  function handleSingleFieldChange(value: boolean) {
    setDataField('codeSingleField', value)
    applyUploadedCsvRows(uploadedRows, codeFieldMerges, codeSeparator || ' ', value, codeSkipFirst, codeSkipLast)
  }

  // Change how many rows are dropped off each end. `uploadedRows` still holds the
  // whole file, so this re-derives from it — no re-parse, and lowering a count
  // brings the rows straight back.
  function handleUploadSkipChange(first: number, last: number) {
    setDataField('codeSkipFirst', first)
    setDataField('codeSkipLast', last)
    applyUploadedCsvRows(uploadedRows, codeFieldMerges, codeSeparator || ' ', codeSingleField, first, last)
  }

  // Rebuild the leader's value list from the rows imported into it. The single
  // derivation path for both the file pick and every skip change — which is what
  // makes a skip change take effect live, and equally what makes it discard
  // edits typed into the list after the import.
  function applyLeaderImport(rows: string[][], skipFirst: number, skipLast: number) {
    const { values, badCounts } = rowsToLeaderValues(keptRows(rows, skipFirst, skipLast))
    setLeaderBadCounts(badCounts)
    handleCodeColumnsChange(codeColumns.map((c, i) => (i === 0 ? { ...c, values } : c)))
  }

  async function handleLeaderFileLoad(file: File | null) {
    if (!file) return
    setLeaderImportError(null)
    let parsed
    try {
      parsed = await parseUploadedCsv(file)
    } catch (err) {
      setLeaderImportError(m.csv_read_failed({ error: err instanceof Error ? err.message : String(err) }))
      return
    }
    // An unreadable or empty file leaves the current list alone — blanking the
    // user's values because a pick went wrong would be the worse failure.
    if (parsed.rows.length === 0) {
      setLeaderImportError(m.csv_no_data())
      return
    }
    setLeaderRows(parsed.rows)
    setLeaderFileName(file.name)
    // A fresh file is a fresh shape, so the skips start over (as in `ingestCsvFile`).
    setLeaderSkipFirst(0)
    setLeaderSkipLast(0)
    applyLeaderImport(parsed.rows, 0, 0)
  }

  function handleLeaderSkipChange(first: number, last: number) {
    setLeaderSkipFirst(first)
    setLeaderSkipLast(last)
    applyLeaderImport(leaderRows, first, last)
  }

  // Read a file (the original upload, or a re-parse with a corrected delimiter)
  // and fold the result into state. `auto` distinguishes the message wording.
  async function ingestCsvFile(
    file: File,
    forcedDelimiter?: string,
    restore?: UploadRestore,
  ) {
    let parsed
    try {
      parsed = await parseUploadedCsv(file, forcedDelimiter)
    } catch (err) {
      clearUploadedCsv()
      setUploadedCsvWarnings([m.csv_read_failed({ error: err instanceof Error ? err.message : String(err) })])
      return
    }
    if (parsed.rows.length === 0) {
      clearUploadedCsv()
      setUploadedRawFile(file)
      setUploadedCsvWarnings(parsed.warnings.length > 0 ? parsed.warnings : [m.csv_no_data()])
      return
    }
    // Remember the detected delimiter as the displayed separator (the friendly
    // label and the "detected wrong?" override field). The actual downstream
    // split uses `UPLOAD_SEPARATOR`, so the user never has to know about CSV
    // separators at all.
    setDataField('codeSeparator', parsed.delimiter)
    setUploadedRawFile(file)
    // Ragged rows (varying field counts) on an auto-detected delimiter mean the
    // split likely fell inside labels (e.g. spaces in "Rasol cu mușchi"). Default
    // to treating each row as one code. A manual override (forcedDelimiter) is an
    // explicit "split like this", so it's respected as-is.
    const ragged = forcedDelimiter === undefined && parsed.rows.some((r) => r.length !== parsed.columnCount)
    // Each choice falls back to its fresh-upload default unless the caller asked
    // to preserve it (see `UploadRestore`). Fresh defaults: no merges (the layout
    // may have changed), the ragged-driven single-code guess, and no skipping —
    // carrying skips onto a different file would silently drop real rows.
    const merges = restore?.merges ?? []
    const singleField = restore?.singleField ?? ragged
    const skipFirst = restore?.skipFirst ?? 0
    const skipLast = restore?.skipLast ?? 0
    setDataField('codeFieldMerges', merges)
    setDataField('codeSingleField', singleField)
    setDataField('codeSkipFirst', skipFirst)
    setDataField('codeSkipLast', skipLast)
    const rowsLabel = m.csv_rows_count({ count: parsed.rows.length, countFormatted: formatNumber(parsed.rows.length) })
    if (singleField) {
      setUploadedCsvInfo(m.csv_info_single_field({ rows: rowsLabel }))
    } else if (parsed.columnCount <= 1) {
      // A single code per row needs no separator, so don't mention one.
      setUploadedCsvInfo(m.csv_info_one_column({ rows: rowsLabel }))
    } else {
      const info = forcedDelimiter !== undefined ? m.csv_info_forced : m.csv_info_detected
      setUploadedCsvInfo(info({ delimiter: describeDelimiter(parsed.delimiter), rows: rowsLabel, columns: parsed.columnCount }))
    }
    // The ragged-columns warning is moot once each row is collapsed to one code,
    // and its "check the separator" advice would now mislead — drop just that one.
    setUploadedCsvWarnings(
      singleField ? parsed.warnings.filter((w) => !isRaggedRowsWarning(w)) : parsed.warnings,
    )
    applyUploadedCsvRows(parsed.rows, merges, parsed.delimiter || ' ', singleField, skipFirst, skipLast)
  }

  async function handleCsvUpload(
    file: File | null,
    restore?: UploadRestore,
  ) {
    if (!file) {
      clearUploadedCsv()
      return
    }
    await ingestCsvFile(file, undefined, restore)
  }

  function handleCodeDataModeChange(mode: CodeDataMode) {
    setDataField('codeDataMode', mode)
    // Clear the current CSV when switching so the gate re-opens cleanly.
    clearUploadedCsv()
    setCodeCsvStale(false)
  }

  function handleCodeRowCountChange(value: number) {
    setDataField('codeRowCount', value)
    setCodeRowCountDirty(true)
    invalidateCsv()
  }

  function handleCodeColumnsChange(columns: CodeColumnConfig[]) {
    // Removing code 1 promotes code 2 into its place; only the first code may
    // lead, so a promoted list has to be demoted.
    setDataField('codeColumns', normalizeColumns(columns))
    invalidateCsv()
  }

  const [generateUnlocked, setGenerateUnlocked] = useState(
    () => !GENERATE_PASSWORD || sessionStorage.getItem(GENERATE_UNLOCKED_KEY) === '1',
  )
  const [passwordInput, setPasswordInput] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)

  function handleUnlock() {
    if (passwordInput === GENERATE_PASSWORD) {
      setGenerateUnlocked(true)
      setPasswordError(null)
      sessionStorage.setItem(GENERATE_UNLOCKED_KEY, '1')
    } else {
      setPasswordError(m.errors_wrong_password())
    }
  }

  function buildPresetBundleArgs(): [Preset, PresetResources] {
    const preset: Preset = {
      version: 1,
      sampleText,
      codeSeparator,
      codeDataMode,
      codeRowCount,
      codeColumns,
      codeFieldMerges,
      codeSingleField,
      codeSkipFirst,
      codeSkipLast,
      words,
      safeMarginMm,
      correctOverflow,
      minFontSizePt,
      overflowCorrectionMode,
      contourInsetMm,
      minCutDistanceMm,
      bleedMm,
      backgroundPaddingMm,
      contourOpacity,
      contourBlendMode,
      contourOffsetXMm,
      contourOffsetYMm,
      mode,
      pageOptions,
      backgroundSource,
      backgroundPageNumber,
      backgroundPageMode,
      simpleBgWidthMm,
      simpleBgHeightMm,
      simpleBgColor,
      fontSources,
      googleFontSelections,
      contourSource,
      contourPageNumber,
      contourTrimToPath,
      contourNoSelfIntersect,
      contourTraceAlpha,
      contourTraceSmooth,
      contourSmoothPath,
      contourSimplifyPath,
      shapeKind,
      shapeCornerRadiusMm,
      shapeCornerOrientation,
      polygonSides,
      polygonStar,
      polygonStarInnerRatio,
      polygonStarTipsOnly,
      polygonStarRefWMm,
      polygonStarRefHMm,
      rectangleContour,
    }

    const fontsToBundle = new Map<number, File>()
    fontSources.forEach((source, index) => {
      if (source !== 'custom') return
      const font = fonts[index]
      if (font) fontsToBundle.set(index, font.file)
    })

    return [
      preset,
      {
        background: backgroundFile ?? undefined,
        // A traced-image contour bundles the *original* image (re-traced on load with the
        // saved sliders); any other upload bundles the contour PDF itself.
        contour: contourSource === 'upload'
          ? (contourTraceImage ?? contourBackgroundFile ?? undefined)
          : undefined,
        // For an uploaded source bundle the *original* file (not the processed,
        // UPLOAD_SEPARATOR-joined `csvDataFile`, which `parseUploadedCsv` can't
        // round-trip): on load it's re-parsed and the saved merges/single-code
        // choice are re-applied to reproduce the exact field layout.
        csv: (codeDataMode === 'upload' ? uploadedRawFile : csvDataFile) ?? undefined,
        fonts: fontsToBundle,
      },
    ]
  }

  async function handleSavePreset() {
    const [preset, resources] = buildPresetBundleArgs()
    // Name the archive after the user-provided background (e.g.
    // "mircea-macelaru-setari.zip"); fall back to a generic name when the
    // background is a generated simple one or absent.
    const stem = backgroundSource === 'upload' && backgroundFile ? sanitizeFileStem(backgroundFile.name) : ''
    const filename = stem ? `${stem}-setari.zip` : 'pdfcodes-preview-setari.zip'
    // Also bundle a thumbnail of the current preview (contour-cropped when a contour is
    // loaded), scaled so its longest side is ~512px. Null — e.g. no background, so no
    // preview to capture — simply omits thumbnail.png without blocking the save.
    const svg = previewRef.current?.querySelector('svg') as SVGSVGElement | null
    const longestPt = svg ? Math.max(svg.viewBox.baseVal.width, svg.viewBox.baseVal.height) : 0
    const thumbScale = longestPt > 0 ? Math.min(2, 512 / longestPt) : 1
    const thumbnail = await capturePreviewPng(hasContour, thumbScale)
    await downloadPresetBundle(filename, preset, { ...resources, thumbnail: thumbnail ?? undefined })
  }

  // "Resetează": return the app to its fresh, just-loaded state (keeps only the
  // theme). The tracked (undoable) atoms go back to their defaults through the
  // existing restore path, so the whole reset batches into ONE commit and lands
  // as a single Ctrl+Z-reversible undo step. The default literal is typed as
  // `UndoSnapshot`, so adding a future atom to `undoSnapshot` won't compile here
  // until its default is filled in.
  function handleReset() {
    const defaults: UndoSnapshot = {
      // ACTIVE — mirrors the initial values of the useState atoms above.
      bgConfig: defaultBgConfig,
      contourConfig: defaultContourConfig,
      dataConfig: defaultDataConfig,
      styleConfig: defaultStyleConfig,
      pageOptions: defaultPageOptions,
      words: resizeWords([], splitWords('', '')),
      fonts: [],
      fontSources: [],
      googleFontSelections: [],
      mode: 'print',
      lockAspect: true,
      contourLockAspect: true,
      bgNudgeMode: false,
      genBgTransparent: false,
      genBgBackdropColor: null,
      backgroundFile: null,
      genBgImageFile: null,
      contourBackgroundFile: null,
      contourTraceImage: null,
      csvDataFile: null,
      uploadedRawFile: null,
      // PASSIVE
      step: 'fundal',
      selectedIndex: null,
      contourSelected: false,
      background: null,
      contourBackground: null,
      backgroundPageCount: 1,
      contourPageCount: 1,
      refCardDims: null,
      refContourBounds: null,
      refShapeAuto: true,
    }
    applyUndoSnapshot(defaults)

    // Untracked transient/derived/generated state the undo snapshot doesn't
    // cover. Effects re-derive some of it, but generated artifacts and the CSV
    // upload scratch must be cleared explicitly. `codeCsvUrl` is a revocable
    // object URL kept out of the snapshot on purpose, so revoke it here.
    setCodeCsvUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return null })
    setCodeCsvProgress(null)
    setCodeCsvStale(false)
    setCodeCsvDuplicates(null)
    setUploadedRows([])
    setUploadedMaxRow('')
    setUploadedCsvPreview('')
    setUploadedCsvRowCount(0)
    setUploadedCsvInfo(null)
    setUploadedCsvWarnings([])
    setPrintArtifact(null)
    setContourResult(null)
    setSampleArtifact(null)
    setGenProgress(null)
    setGenError(null)
    setRedrawnContourFile(null)
    setRedrawnContour(null)
    setRedrawnMaskPath(null)
    setRedrawnFootprint(null)
    setContourInteriorMaskPath(null)
    setBackgroundError(null)
    setContourBackgroundError(null)
    setShapeError(null)
    setPresetError(null)
    setPresetNotice(null)
    setQuoteError(null)
    setFontsError(null)
    setFontsNotice(null)
    setGenBgSvgTextWarning(false)
    setContourSvgTextWarning(false)
    setContourTraceNoAlpha(false)
    setContourPageAutoPicked(false)
    // Non-snapshot guard refs back to their mount values (the snapshot already
    // re-baselines prevCardDimsRef/prevContourBoundsRef/contourShapeTargetAutoRef).
    contourTraceFirstRef.current = true
    starInnerRatioTouchedRef.current = false
  }

  async function handleRequestQuote() {
    if (!backgroundFile) {
      setQuoteError(m.quote_need_background())
      return
    }
    if (!contourBackgroundFile) {
      setQuoteError(m.quote_need_contour())
      return
    }
    setQuoteError(null)
    const [preset, resources] = buildPresetBundleArgs()
    await downloadPresetBundle('pdfcodes-cerere-oferta.zip', preset, resources)
  }

  // `notice` is shown once the restore succeeds, for loads the user didn't
  // trigger from the file picker (a preset handed over by the host page).
  function handleLoadPresetFile(file: File | null, notice?: string) {
    setPresetError(null)
    setPresetNotice(null)
    setFontsError(null)
    setFontsNotice(null)
    if (!file) return Promise.resolve()
    return loadPresetBundle(file)
      .then(({ preset: rawPreset, background: bgFile, contour: contourFile, csv: csvFile, fonts: bundledFonts }) => {
        const preset = rawPreset as Partial<Preset>
        if (!Array.isArray(preset.words)) {
          throw new Error(m.errors_preset_missing_words())
        }
        setDataField('sampleText', preset.sampleText ?? '')
        setDataField('codeSeparator', preset.codeSeparator ?? '')
        if (typeof preset.codeRowCount === 'number') setDataField('codeRowCount', preset.codeRowCount)
        // Presets written before leaders existed have no `values` at all, so
        // normalising also backfills it.
        if (Array.isArray(preset.codeColumns)) setDataField('codeColumns', normalizeColumns(preset.codeColumns))
        const presetMerges = Array.isArray(preset.codeFieldMerges) ? preset.codeFieldMerges : []
        const presetSingleField = preset.codeSingleField === true
        // Absent in presets written before row skipping existed.
        const presetSkipFirst = typeof preset.codeSkipFirst === 'number' ? preset.codeSkipFirst : 0
        const presetSkipLast = typeof preset.codeSkipLast === 'number' ? preset.codeSkipLast : 0
        setDataField('codeFieldMerges', presetMerges)
        setDataField('codeSingleField', presetSingleField)
        setDataField('codeSkipFirst', presetSkipFirst)
        setDataField('codeSkipLast', presetSkipLast)
        const length = preset.words.length
        setWords(preset.words.map((w, i) => migrateWord({ ...defaultWordStyle(i), ...w })))
        // The preset carries its own text colors; don't override them with the
        // background-contrast default.
        setStyleField('autoTextColor', false)
        setFonts(resizeFonts([], length))
        const sources = resizeFontSources(preset.fontSources ?? [], length)
        const selections = resizeGoogleFontSelections(preset.googleFontSelections ?? [], length)
        setFontSources(sources)
        setGoogleFontSelections(selections)
        setSelectedIndex(null)
        if (typeof preset.safeMarginMm === 'number') setStyleField('safeMarginMm', preset.safeMarginMm)
        if (typeof preset.correctOverflow === 'boolean') setStyleField('correctOverflow', preset.correctOverflow)
        if (typeof preset.minFontSizePt === 'number') setStyleField('minFontSizePt', preset.minFontSizePt)
        if (preset.overflowCorrectionMode === 'per-code' || preset.overflowCorrectionMode === 'column')
          setStyleField('overflowCorrectionMode', preset.overflowCorrectionMode)
        if (typeof preset.contourInsetMm === 'number') setStyleField('contourInsetMm', preset.contourInsetMm)
        // Absent in presets written before the cut-safety checks existed; the guard
        // leaves the 1 mm defaults in place rather than writing undefined into state.
        if (typeof preset.minCutDistanceMm === 'number') setStyleField('minCutDistanceMm', preset.minCutDistanceMm)
        if (typeof preset.bleedMm === 'number') setStyleField('bleedMm', preset.bleedMm)
        if (typeof preset.backgroundPaddingMm === 'number') setStyleField('backgroundPaddingMm', preset.backgroundPaddingMm)
        if (typeof preset.contourOpacity === 'number') setContourField('contourOpacity', preset.contourOpacity)
        if (preset.contourBlendMode) setContourField('contourBlendMode', preset.contourBlendMode)
        // A saved offset is an explicit placement — load it as the new baseline
        // (clearing remembered bounds so it isn't rescaled against stale slack).
        prevContourBoundsRef.current = null
        if (typeof preset.contourOffsetXMm === 'number') setContourField('contourOffsetXMm', preset.contourOffsetXMm)
        if (typeof preset.contourOffsetYMm === 'number') setContourField('contourOffsetYMm', preset.contourOffsetYMm)
        if (preset.mode) setMode(preset.mode)
        if (preset.pageOptions) {
          // Presets saved before the option flipped polarity carry the negative `noCircles`.
          // Honor what they stored — an old preset must still regenerate the PDF it did
          // before — and drop the dead key. A preset predating the option entirely was made
          // when the contour always carried the circles, so it keeps them too.
          const { noCircles, ...rest } = preset.pageOptions as PageOptions & { noCircles?: boolean }
          const loaded = typeof rest.drawCircles === 'boolean'
            ? rest
            : { ...rest, drawCircles: typeof noCircles === 'boolean' ? !noCircles : true }
          setPageOptions((prev) => ({ ...prev, ...loaded }))
        }
        const loadedBackgroundSource = preset.backgroundSource === 'simple' ? 'simple' : 'upload'
        setBgField('backgroundSource', loadedBackgroundSource)
        if (typeof preset.simpleBgWidthMm === 'number') setBgField('simpleBgWidthMm', preset.simpleBgWidthMm)
        if (typeof preset.simpleBgHeightMm === 'number') setBgField('simpleBgHeightMm', preset.simpleBgHeightMm)
        if (preset.simpleBgColor === null || typeof preset.simpleBgColor === 'string') setBgField('simpleBgColor', preset.simpleBgColor)
        if (preset.contourSource === 'upload' || preset.contourSource === 'shape' || preset.contourSource === 'card') setContourField('contourSource', preset.contourSource)
        if (preset.shapeKind && SHAPE_OPTIONS.some((o) => o.value === preset.shapeKind)) setContourField('shapeKind', preset.shapeKind)
        if (typeof preset.shapeCornerRadiusMm === 'number') setContourField('shapeCornerRadiusMm', preset.shapeCornerRadiusMm)
        if (preset.shapeCornerOrientation === 'in' || preset.shapeCornerOrientation === 'out')
          setContourField('shapeCornerOrientation', preset.shapeCornerOrientation)
        if (typeof preset.polygonSides === 'number') setContourField('polygonSides', preset.polygonSides)
        if (typeof preset.polygonStar === 'boolean') setContourField('polygonStar', preset.polygonStar)
        if (typeof preset.polygonStarInnerRatio === 'number') { setContourField('polygonStarInnerRatio', preset.polygonStarInnerRatio); starInnerRatioTouchedRef.current = preset.polygonStarInnerRatio > 0 }
        if (typeof preset.polygonStarTipsOnly === 'boolean') setContourField('polygonStarTipsOnly', preset.polygonStarTipsOnly)
        if (typeof preset.polygonStarRefWMm === 'number') setContourField('polygonStarRefWMm', preset.polygonStarRefWMm)
        if (typeof preset.polygonStarRefHMm === 'number') setContourField('polygonStarRefHMm', preset.polygonStarRefHMm)
        if (typeof preset.rectangleContour === 'boolean') setContourField('rectangleContour', preset.rectangleContour)

        // Restore the print/contour background PDFs bundled in the archive, if any.
        // A simple background is regenerated from its saved dimensions/color by
        // the effect, so the bundled file is only used for the upload source.
        // Restore the saved page for each multi-page PDF: a single uploaded file
        // often holds the print artwork on one page and the cut outline on another,
        // so background/contour can point at different pages of the same document.
        // `renderPdfBackground` clamps internally; re-clamp the stored page once the
        // real page count is known so the preview and the generator agree.
        const savedBgPage = typeof preset.backgroundPageNumber === 'number' ? preset.backgroundPageNumber : 1
        const savedContourPage = typeof preset.contourPageNumber === 'number' ? preset.contourPageNumber : 1
        // New presets carry `backgroundPageMode` directly; older ones only ever
        // wrote the legacy `backgroundUseAllPages` boolean, which maps to 'joined'.
        const loadedBgPageMode: BgConfig['backgroundPageMode'] =
          preset.backgroundPageMode === 'joined' || preset.backgroundPageMode === 'sequential' || preset.backgroundPageMode === 'single'
            ? preset.backgroundPageMode
            : preset.backgroundUseAllPages === true ? 'joined' : 'single'
        setBgField('backgroundPageMode', loadedBgPageMode)
        if (bgFile && loadedBackgroundSource === 'upload') {
          setBackgroundFile(bgFile)
          setBgField('backgroundPageNumber', savedBgPage)
          renderPdfBackground(bgFile, savedBgPage)
            .then((bg) => {
              setBackground(bg)
              setBackgroundPageCount(bg.pageCount)
              setBgField('backgroundPageNumber', Math.min(Math.max(1, savedBgPage), bg.pageCount))
            })
            .catch((err) => setBackgroundError(err instanceof Error ? err.message : String(err)))
        }
        const savedContourTrim = preset.contourTrimToPath === true
        setContourField('contourTrimToPath', savedContourTrim)
        if (typeof preset.contourNoSelfIntersect === 'boolean') setContourField('contourNoSelfIntersect', preset.contourNoSelfIntersect)
        if (typeof preset.contourTraceAlpha === 'number') setContourField('contourTraceAlpha', preset.contourTraceAlpha)
        if (typeof preset.contourTraceSmooth === 'number') setContourField('contourTraceSmooth', preset.contourTraceSmooth)
        setContourField('contourSmoothPath', preset.contourSmoothPath === true)
        setContourField('contourSimplifyPath', preset.contourSimplifyPath === true)
        if (contourFile && (preset.contourSource ?? 'upload') === 'upload') {
          if (isRasterImageFile(contourFile)) {
            // A traced-image contour: re-trace the bundled image with the saved sliders
            // (the trace effect regenerates the cut PDF, preview and interior mask).
            handleContourTraceImageChange(contourFile)
          } else {
            setContourBackgroundFile(contourFile)
            setContourField('contourPageNumber', savedContourPage)
            renderContourPreview(contourFile, savedContourPage, 0, savedContourTrim)
              .then((bg) => {
                setContourBackground(bg)
                setContourPageCount(bg.pageCount)
                setContourField('contourPageNumber', Math.min(Math.max(1, savedContourPage), bg.pageCount))
              })
              .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
          }
        }
        const loadedDataMode: CodeDataMode = preset.codeDataMode === 'upload' ? 'upload' : 'generate'
        setDataField('codeDataMode', loadedDataMode)
        if (csvFile && loadedDataMode === 'upload') {
          // Re-ingesting the file would otherwise re-detect the layout and wipe
          // the merges set above, so pass the saved joining through to be honoured.
          void handleCsvUpload(csvFile, {
            merges: presetMerges,
            singleField: presetSingleField,
            skipFirst: presetSkipFirst,
            skipLast: presetSkipLast,
          })
        } else if (csvFile) {
          setCsvDataFile(csvFile)
        }

        // Re-fetch any Google Fonts referenced by the preset.
        selections.forEach((selection, index) => {
          if (sources[index] !== 'google' || !selection) return
          fetchGoogleFont(selection.family, selection.style)
            .then((font) => setFonts((prev) => prev.map((f, i) => (i === index ? font : f))))
            .catch((err) => setFontsError(err instanceof Error ? err.message : String(err)))
        })

        // Restore custom fonts bundled in the archive; warn about any that
        // are missing (e.g. older JSON-only presets) and must be re-uploaded.
        const missingCustomWords: number[] = []
        sources.forEach((source, index) => {
          if (source !== 'custom') return
          const fontFile = bundledFonts.get(index)
          if (!fontFile) {
            missingCustomWords.push(index + 1)
            return
          }
          loadFontFile(fontFile)
            .then((font) => setFonts((prev) => prev.map((f, i) => (i === index ? font : f))))
            .catch((err) => setFontsError(err instanceof Error ? err.message : String(err)))
        })
        if (missingCustomWords.length > 0) {
          setFontsNotice(
            m.fonts_missing_custom({ count: missingCustomWords.length, list: missingCustomWords.join(', ') }),
          )
        }
        if (notice) setPresetNotice({ text: notice, tone: 'ok' })
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        setPresetError(message)
        // A host-page load has no file picker for the user to look back at, so
        // the failure has to be stated where the success would have been.
        if (notice) setPresetNotice({ text: message, tone: 'error' })
      })
  }

  // A cut-contour model handed over by the host page (?decupare=). Unlike a full
  // preset it carries only the contour, so it is applied *over* whatever is already
  // loaded — background, codes, fonts and layout stay as they are, and only the
  // contour source, its parameters and its file change. Anything a model leaves
  // out keeps the current value.
  function handleApplyCutFile(file: File, notice: string) {
    setPresetError(null)
    setPresetNotice(null)
    loadPresetBundle(file)
      .then(({ preset: rawCut, contour: contourFile }) => {
        const cut = rawCut as Partial<Preset>
        const source: ContourSource =
          cut.contourSource === 'shape' || cut.contourSource === 'card' ? cut.contourSource : 'upload'
        if (source === 'upload' && !contourFile) throw new Error(m.errors_cut_model_without_contour())

        // Start from a clean contour, as if the user had switched source by hand.
        handleContourSourceChange(source)
        if (cut.shapeKind && SHAPE_OPTIONS.some((o) => o.value === cut.shapeKind)) setContourField('shapeKind', cut.shapeKind)
        if (typeof cut.shapeCornerRadiusMm === 'number') setContourField('shapeCornerRadiusMm', cut.shapeCornerRadiusMm)
        if (cut.shapeCornerOrientation === 'in' || cut.shapeCornerOrientation === 'out')
          setContourField('shapeCornerOrientation', cut.shapeCornerOrientation)
        if (typeof cut.polygonSides === 'number') setContourField('polygonSides', cut.polygonSides)
        if (typeof cut.polygonStar === 'boolean') setContourField('polygonStar', cut.polygonStar)
        if (typeof cut.polygonStarInnerRatio === 'number') {
          setContourField('polygonStarInnerRatio', cut.polygonStarInnerRatio)
          starInnerRatioTouchedRef.current = cut.polygonStarInnerRatio > 0
        }
        if (typeof cut.polygonStarTipsOnly === 'boolean') setContourField('polygonStarTipsOnly', cut.polygonStarTipsOnly)
        if (typeof cut.polygonStarRefWMm === 'number') setContourField('polygonStarRefWMm', cut.polygonStarRefWMm)
        if (typeof cut.polygonStarRefHMm === 'number') setContourField('polygonStarRefHMm', cut.polygonStarRefHMm)
        if (typeof cut.rectangleContour === 'boolean') setContourField('rectangleContour', cut.rectangleContour)
        if (typeof cut.contourNoSelfIntersect === 'boolean') setContourField('contourNoSelfIntersect', cut.contourNoSelfIntersect)
        if (typeof cut.contourTraceAlpha === 'number') setContourField('contourTraceAlpha', cut.contourTraceAlpha)
        if (typeof cut.contourTraceSmooth === 'number') setContourField('contourTraceSmooth', cut.contourTraceSmooth)
        setContourField('contourSmoothPath', cut.contourSmoothPath === true)
        setContourField('contourSimplifyPath', cut.contourSimplifyPath === true)
        const trim = cut.contourTrimToPath === true
        setContourField('contourTrimToPath', trim)

        if (source === 'upload' && contourFile) {
          if (isRasterImageFile(contourFile)) {
            handleContourTraceImageChange(contourFile)
          } else {
            const page = typeof cut.contourPageNumber === 'number' ? cut.contourPageNumber : 1
            setContourTraceImage(null)
            setContourBackgroundFile(contourFile)
            setContourField('contourPageNumber', page)
            renderContourPreview(contourFile, page, 0, trim)
              .then((bg) => {
                setContourBackground(bg)
                setContourPageCount(bg.pageCount)
                setContourField('contourPageNumber', Math.min(Math.max(1, page), bg.pageCount))
              })
              .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
          }
        }
        setPresetNotice({ text: notice, tone: 'ok' })
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        setPresetError(message)
        setPresetNotice({ text: message, tone: 'error' })
      })
  }

  // A preset handed over by the host page (a gallery of saved settings linking
  // here) is downloaded once on mount and restored through the very same path
  // as a hand-picked file, so the user lands on step 1 with everything already
  // filled in. The ref guards against StrictMode's double-invoked effect: the
  // second run must not re-download and re-apply on top of the first.
  //
  // Two hosts, one seam. Served standalone, the descriptor arrives through the
  // `pdfcodes:preset` marker in index.html and is read off the window global.
  // Mounted as a component (pd.ro renders <App preset={…} /> from a Blade data
  // attribute), there is no index.html to rewrite, so it arrives as a prop —
  // which wins, because a host that passes one is not also planting a global.
  useEffect(() => {
    if (hostPresetLoadedRef.current) return
    hostPresetLoadedRef.current = true
    const hosted = preset ?? readHostPreset()
    const onFetchError = (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      setPresetError(message)
      setPresetNotice({ text: message, tone: 'error' })
    }
    // A full preset first, then a cut model over it: both in one link is allowed, and the
    // contour must land on the loaded job, not be wiped by it.
    const applyCut = () => {
      if (!cutModel) return
      fetchHostPreset(cutModel)
        .then((file) => handleApplyCutFile(file, m.cut_models_loaded({ name: cutModel.name ?? file.name })))
        .catch(onFetchError)
    }
    if (!hosted) { applyCut(); return }
    fetchHostPreset(hosted)
      .then((file) => handleLoadPresetFile(file, m.presets_gallery_loaded({ name: hosted.name ?? file.name })))
      .then(applyCut)
      .catch(onFetchError)
    // Runs once on mount; `handleLoadPresetFile` only closes over state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function handleBackgroundFileChange(file: File | null) {
    setBackground(null)
    setBackgroundError(null)
    setBackgroundFile(file)
    setBgField('bgTargetWidthMm', NaN)
    setBgField('bgTargetHeightMm', NaN)
    setBgField('bgRotation', 0)
    setBgField('bgFlipX', false)
    setBgField('bgFlipY', false)
    setBgField('backgroundPageNumber', 1)
    setBackgroundPageCount(1)
    if (!file) return
    renderPdfBackground(file)
      .then(async (bg) => {
        setBackground(bg)
        setBackgroundPageCount(bg.pageCount)
        setBgField('bgTargetWidthMm', bg.widthPt / MM)
        setBgField('bgTargetHeightMm', bg.heightPt / MM)
        await ensureDefaultFont()
        // Seed a sample row only for the very first background; replacing the file
        // must not touch the codes (text, count, styles) the user already set up.
        if (!sampleText) {
          const maxWidthPt = bg.widthPt * 0.9
          const word = randomWordFittingWidth(maxWidthPt, defaultWordStyle(0).fontSizePt)
          handleSampleTextChange(word)
        }
      })
      .catch((err) => setBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // Re-render the background preview from a different page of the uploaded PDF.
  // The new page may have a different MediaBox, so dimensions are re-detected
  // (same as a fresh upload). The page number is also forwarded to the generator.
  function handleBackgroundPageChange(pageNumber: number) {
    if (!backgroundFile) return
    const page = Math.min(Math.max(1, Math.round(pageNumber)), backgroundPageCount)
    setBgField('backgroundPageNumber', page)
    setBackgroundError(null)
    renderPdfBackground(backgroundFile, page, bgRotation, 2, bgFlipX, bgFlipY)
      .then((bg) => {
        setBackground(bg)
        setBgField('bgTargetWidthMm', bg.widthPt / MM)
        setBgField('bgTargetHeightMm', bg.heightPt / MM)
      })
      .catch((err) => setBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // Rotate the background (uploaded PDF or generated-from-image) by another 90°
  // clockwise (cycling 0→90→180→270). The rotation is applied non-destructively
  // (preview viewport + the `backgroundRotation` generation option); here we
  // re-render the preview and transpose the active source's target dimensions so
  // the card follows the new orientation.
  function rotateBackground() {
    if (!backgroundFile) return
    const next = (bgRotation + 90) % 360
    setBgField('bgRotation', next)
    if (backgroundSource === 'generate') {
      const w = genBgWidthMm
      setBgField('genBgWidthMm', genBgHeightMm)
      setBgField('genBgHeightMm', w)
    } else {
      const w = bgTargetWidthMm
      setBgField('bgTargetWidthMm', bgTargetHeightMm)
      setBgField('bgTargetHeightMm', w)
    }
    setBackgroundError(null)
    // A generated image background bakes the flip into its PDF, so only the uploaded
    // source flips at render time (passing it for `generate` would double-flip).
    const fx = backgroundSource === 'upload' ? bgFlipX : false
    const fy = backgroundSource === 'upload' ? bgFlipY : false
    renderPdfBackground(backgroundFile, backgroundPageNumber, next, 2, fx, fy)
      .then(setBackground)
      .catch((err) => setBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // Toggle a mirror axis for an uploaded PDF background and re-render the preview
  // (the generated-image source instead re-bakes the flip in its build effect).
  function flipUploadBackground(axis: 'x' | 'y', value: boolean) {
    const nextX = axis === 'x' ? value : bgFlipX
    const nextY = axis === 'y' ? value : bgFlipY
    setBgField(axis === 'x' ? 'bgFlipX' : 'bgFlipY', value)
    if (!backgroundFile) return
    setBackgroundError(null)
    renderPdfBackground(backgroundFile, backgroundPageNumber, bgRotation, 2, nextX, nextY)
      .then(setBackground)
      .catch((err) => setBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  function handleBackgroundSourceChange(source: BackgroundSource) {
    setBgField('backgroundSource', source)
    setBackgroundError(null)
    // Upload and generate both start from an empty background until the user
    // provides input (a PDF / an image); simple instead regenerates from its
    // dimensions+color via the effect below. (A kept `genBgImageFile` lets the
    // generate effect re-render if the user returns to that source.)
    if (source !== 'simple') {
      setBackground(null)
      setBackgroundFile(null)
      setBgField('bgTargetWidthMm', NaN)
      setBgField('bgTargetHeightMm', NaN)
      setBgField('bgRotation', 0)
      setBgField('backgroundPageNumber', 1)
      setBackgroundPageCount(1)
    }
    // The "Fundal imagine" (generate) source holds the source image
    // (`genBgImageFile`) — including the clipboard sub-source; drop it when leaving.
    if (source !== 'generate') {
      setGenBgImageFile(null)
      setGenBgSvgTextWarning(false)
    }
  }

  // Generate a simple solid-color (or blank) background PDF whenever the simple
  // background source is active and its dimensions/color change, feeding it
  // through the same `backgroundFile`/`background` pipeline as an uploaded PDF.
  useEffect(() => {
    if (backgroundSource !== 'simple') return
    if (!(simpleBgWidthMm > 0) || !(simpleBgHeightMm > 0)) {
      setBackground(null)
      setBackgroundFile(null)
      setBackgroundError(m.errors_bg_dims_positive())
      return
    }
    let cancelled = false
    ensureWasmInit()
      .then(async () => {
        const bytes = generate_simple_background_pdf(simpleBgWidthMm, simpleBgHeightMm, simpleBgColor ?? '')
        const file = new File([bytes.buffer as ArrayBuffer], 'fundal-simplu.pdf', { type: 'application/pdf' })
        if (cancelled) return null
        setBackgroundFile(file)
        setBackgroundError(null)
        await ensureDefaultFont()
        // Preview the solid color via the app's own CMYK->RGB conversion so it
        // matches the picker swatch; the print PDF (`file`) stays CMYK.
        return solidColorBackground(simpleBgColor, simpleBgWidthMm * MM, simpleBgHeightMm * MM)
      })
      .then((bg) => {
        if (cancelled || !bg) return
        setBackground(bg)
        // Populate a sample row for the preview, but only when empty so tweaking
        // the dimensions doesn't clobber text the user already entered.
        if (!sampleText) {
          const maxWidthPt = bg.widthPt * 0.9
          const word = randomWordFittingWidth(maxWidthPt, defaultWordStyle(0).fontSizePt)
          handleSampleTextChange(word)
        }
      })
      .catch((err) => {
        if (!cancelled) setBackgroundError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backgroundSource, simpleBgWidthMm, simpleBgHeightMm, simpleBgColor])

  // A freshly loaded SVG should prefill the target size from its intrinsic
  // physical size (known only after the svg→PDF conversion below). One-shot so
  // rebuilds on flip/backdrop changes don't clobber the user's later edits.
  const genBgSizePrefillPendingRef = useRef(false)

  // Loading a source image resets the shared rotation and prefills the target
  // inputs with the image's own size: an SVG's intrinsic physical size (adopted
  // after the svg→PDF conversion), or a raster's pixel size read at RASTER_DPI.
  async function handleBgLibraryPick(asset: PoolAsset) {
    setGenBgLoading(true)
    setBackgroundError(null)
    try {
      handleGenBgImageChange(await downloadPoolAsset(asset))
      setBgOverlay(null)
    } catch (err) {
      setBgOverlay(null)
      setBackgroundError(err instanceof Error ? err.message : String(err))
    } finally {
      setGenBgLoading(false)
    }
  }

  function handleBgCameraCapture(file: File) {
    handleGenBgImageChange(file)
    setBgOverlay(null)
  }

  function handleGenBgImageChange(file: File | null) {
    setGenBgImageFile(file)
    setBgField('bgRotation', 0)
    setGenBgSvgTextWarning(false)
    genBgSizePrefillPendingRef.current = false
    if (!file) {
      setGenBgTransparent(false)
      return
    }
    if (isSvgFile(file)) {
      genBgSizePrefillPendingRef.current = true
      // Vector source: the aspect comes from the parsed viewBox/width/height
      // (createImageBitmap on SVG blobs is unreliable cross-browser). SVGs are
      // transparency-capable, so the checkerboard backdrop + backdrop color
      // control always apply; <text> content gets a warning (see the state doc).
      setGenBgTransparent(true)
      file
        .text()
        .then((text) => {
          const info = inspectSvg(text)
          setGenBgSvgTextWarning(info.hasText)
          if (info.aspect && info.aspect > 0) {
            setBgField('genBgHeightMm', Math.round((genBgWidthMm / info.aspect) * 100) / 100)
          }
        })
        .catch(() => {}) // a broken SVG surfaces via the conversion effect's error
      return
    }
    // `imageOrientation: 'from-image'` applies the JPEG's EXIF orientation so the
    // measured aspect matches the oriented image the generator bakes in (see
    // `build_image_background_pdf` / `apply_orientation` in src/generate/image_bg.rs).
    createImageBitmap(file, { imageOrientation: 'from-image' })
      .then((bmp) => {
        // Detect transparency while the bitmap is live (drives the preview's
        // checkerboard backdrop); orientation doesn't affect the alpha channel.
        const transparent = bitmapHasTransparency(bmp)
        const { width: pxW, height: pxH } = bmp
        if (typeof bmp.close === 'function') bmp.close()
        setGenBgTransparent(transparent)
        if (pxW > 0 && pxH > 0) {
          setBgField('genBgWidthMm', Math.round((pxW / RASTER_DPI) * 25.4 * 100) / 100)
          setBgField('genBgHeightMm', Math.round((pxH / RASTER_DPI) * 25.4 * 100) / 100)
        }
      })
      .catch(() => {})
  }

  // Fetch a remote PNG/JPEG/SVG (via `fetchProxiedFile`) and feed it through
  // the same pipeline as a local file, so `handleGenBgImageChange` drives the
  // rest unchanged.
  async function handleGenBgUrlLoad() {
    const url = genBgImageUrl.trim()
    if (!url) return
    setGenBgLoading(true)
    setBackgroundError(null)
    try {
      const file = await fetchProxiedFile({
        url,
        sniff: (head) => {
          if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
            return { type: 'image/png', fallbackName: 'fundal.png' }
          }
          if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
            return { type: 'image/jpeg', fallbackName: 'fundal.jpg' }
          }
          // SVG is text with no magic number, so it gets a prolog-aware sniff instead.
          if (looksLikeSvg(head)) return { type: 'image/svg+xml', fallbackName: 'fundal.svg' }
          // WebP / GIF / AVIF / BMP: what most image CDNs serve, often under a URL with no extension.
          const other = sniffBrowserRaster(head)
          return other ? { type: other.type, fallbackName: `fundal.${other.ext}` } : null
        },
        rejectMessage: m.errors_only_images_accepted(),
        httpMessage: (status) => m.errors_image_download({ status }),
      })
      // The generator reads PNG and JPEG only, so anything else the browser decoded becomes a PNG.
      handleGenBgImageChange(
        needsPngConversion(file.type) ? await blobToPngFile(file, file.name.replace(/\.[a-z0-9]{2,5}$/i, '') + '.png') : file,
      )
    } catch (err) {
      setBackgroundError(err instanceof Error ? err.message : String(err))
      setGenBgImageFile(null)
    } finally {
      setGenBgLoading(false)
    }
  }

  // Turn a clipboard image blob into a PNG file and feed it through the shared raster
  // pipeline (same as an uploaded image) — except SVG, which stays text and goes down
  // the vector path instead of being rasterized. `null` blob → friendly error.
  async function loadClipboardImageBlob(blob: Blob | null) {
    if (!blob) {
      setBackgroundError(m.errors_clipboard_no_image())
      return
    }
    setGenBgLoading(true)
    setBackgroundError(null)
    try {
      const file = blob.type === 'image/svg+xml'
        ? new File([blob], 'fundal.svg', { type: 'image/svg+xml' })
        : await blobToPngFile(blob)
      handleGenBgImageChange(file)
    } catch (err) {
      setBackgroundError(err instanceof Error ? err.message : String(err))
    } finally {
      setGenBgLoading(false)
    }
  }

  // "Lipește imaginea" button: read the clipboard via the async Clipboard API.
  async function handlePasteBackgroundFromButton() {
    await loadClipboardImageBlob(await readImageBlobFromClipboard())
  }

  // Ctrl/Cmd+V over the clipboard-source area: read the image from the paste event
  // (works where the async Clipboard API is unavailable).
  function handleBackgroundPaste(e: ReactClipboardEvent) {
    const blob = imageBlobFromDataTransfer(e.clipboardData)
    if (!blob) return // let non-image pastes fall through untouched
    e.preventDefault()
    void loadClipboardImageBlob(blob)
  }

  // A file dropped on the same zone rides the paste pipeline (a drop's
  // DataTransfer is read identically) — only the "nothing usable" message
  // differs, since here the user dragged a concrete file, not the clipboard.
  function handleBackgroundDrop(e: ReactDragEvent) {
    e.preventDefault()
    setBgPasteZoneDragOver(false)
    const blob = imageBlobFromDataTransfer(e.dataTransfer)
    if (!blob) {
      setBackgroundError(m.errors_drop_not_image())
      return
    }
    void loadClipboardImageBlob(blob)
  }

  // Build a print background PDF from a raster image (PNG/JPEG) or an SVG
  // (converted to a vector PDF) whenever the "create background" source is
  // active and the image / dimensions change, feeding it through the same
  // `backgroundFile`/`background` pipeline as an uploaded PDF. Unlike the simple
  // source there's no shortcut swatch — the produced PDF is rasterised via
  // `renderPdfBackground` for the preview.
  useEffect(() => {
    if (backgroundSource !== 'generate' || !genBgImageFile) return
    let cancelled = false
    setGenBgLoading(true)
    setBackgroundError(null)
    ensureWasmInit()
      .then(async () => {
        let bytes: Uint8Array
        if (isSvgFile(genBgImageFile)) {
          // Vector source: flips and the backdrop color are baked into the SVG
          // text (a mirror <g> / an underlying <rect> — see prepareSvgForBackground),
          // then the lazily-loaded svg-wasm module converts it to a vector PDF at
          // the SVG's own size. Downstream is identical to the raster branch: the
          // target size / rotation are applied by the shared machinery.
          const svgText = await genBgImageFile.text()
          const prepared = prepareSvgForBackground(svgText, {
            flipX: bgFlipX,
            flipY: bgFlipY,
            backdropCss: genBgBackdropColor ? colorToCss(genBgBackdropColor) : null,
          })
          // Normalize conversion failures to the same user-facing message the
          // helper's pre-parse throws, keeping the raw usvg detail for diagnosis.
          bytes = await svgToPdf(prepared).catch((err) => {
            throw new Error(m.errors_svg_invalid_detail({ detail: err instanceof Error ? err.message : String(err) }))
          })
        } else {
          // Build the image PDF once at the image's own aspect (normalized width);
          // `genBgWidthMm/HeightMm` is the *target* card size (applied as a scale at
          // generation) and `bgRotation` the rotation — exactly like an uploaded PDF,
          // so both sources share the same rotate/scale/override machinery and the
          // build no longer rebuilds on dimension/rotation changes.
          // Match the generator's EXIF-oriented decode (see handleGenBgImageChange).
          const bmp = await createImageBitmap(genBgImageFile, { imageOrientation: 'from-image' })
          const aspect = bmp.width / bmp.height
          bmp.close() // plain reads above cannot throw
          const refW = 100
          const refH = aspect > 0 ? 100 / aspect : 100
          const imageBytes = new Uint8Array(await genBgImageFile.arrayBuffer())
          // Flip X/Y is baked into the image PDF so preview and output match. A chosen
          // backdrop color (converted to the #RRGGBB the generator parses, via the same
          // `colorToCss` the preview uses) fills transparent pixels in the exported PDF;
          // an empty string keeps the transparency (the generator embeds an /SMask).
          const backdrop = genBgBackdropColor ? colorToCss(genBgBackdropColor) : ''
          bytes = generate_image_background_pdf(imageBytes, refW, refH, bgFlipX, bgFlipY, backdrop)
        }
        if (cancelled) return null
        const file = new File([bytes.buffer as ArrayBuffer], 'fundal-imagine.pdf', { type: 'application/pdf' })
        setBackgroundFile(file)
        await ensureDefaultFont()
        return renderPdfBackground(file, 1, bgRotation)
      })
      .then((bg) => {
        if (cancelled || !bg) return
        setBackground(bg)
        setBackgroundPageCount(bg.pageCount)
        if (genBgSizePrefillPendingRef.current) {
          // First conversion of a newly loaded SVG: adopt its intrinsic size
          // (the PDF MediaBox), same as the uploaded-PDF branch does.
          setBgField('genBgWidthMm', Math.round((bg.widthPt / MM) * 100) / 100)
          setBgField('genBgHeightMm', Math.round((bg.heightPt / MM) * 100) / 100)
          genBgSizePrefillPendingRef.current = false
        }
        if (!sampleText) {
          const maxWidthPt = bg.widthPt * 0.9
          const word = randomWordFittingWidth(maxWidthPt, defaultWordStyle(0).fontSizePt)
          handleSampleTextChange(word)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setBackgroundError(err instanceof Error ? err.message : String(err))
          setBackground(null)
          setBackgroundFile(null)
        }
      })
      .finally(() => {
        if (!cancelled) setGenBgLoading(false)
      })
    return () => {
      cancelled = true
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backgroundSource, genBgImageFile, bgFlipX, bgFlipY, genBgBackdropColor])

  // Default the code/text color to one that contrasts the simple background so
  // codes are visible. Stays in effect (also recoloring newly added words) only
  // until the user picks a text color, then leaves their choices untouched.
  useEffect(() => {
    if (backgroundSource !== 'simple' || !autoTextColor) return
    const target = contrastColor(simpleBgColor)
    // Syncing a derived default into word state; the equality guard prevents re-renders.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWords((prev) => (prev.every((w) => w.color === target) ? prev : prev.map((w) => ({ ...w, color: target }))))
  }, [backgroundSource, autoTextColor, simpleBgColor, words.length])

  // Render the contour preview as a crisp vector SVG image (so enlarging it doesn't
  // pixelate); fall back to the raster renderer for contours with no painted vector
  // geometry (image/text-only PDFs). Both return the same PdfBackground shape, so every
  // contour render site can share this.
  // `trim` (default = current toggle) trims the vector render to the artwork's box;
  // the raster fallback can't trim, so an image/text-only contour stays page-sized
  // (matching the backend, which also falls back to the page when nothing paints).
  function renderContourPreview(file: File, pageNumber = 1, rotation = 0, trim = contourTrimToPath): Promise<PdfBackground> {
    return renderContourVectorImage(file, pageNumber, rotation, trim)
      .then((vec) => vec ?? renderPdfBackground(file, pageNumber, rotation))
      .catch(() => renderPdfBackground(file, pageNumber, rotation))
  }

  function handleContourBackgroundFileChange(file: File | null) {
    setContourBackground(null)
    setContourBackgroundError(null)
    setContourSelected(false)
    setContourBackgroundFile(file)
    setContourField('contourPageNumber', 1)
    setContourPageCount(1)
    setContourPageAutoPicked(false)
    setContourField('contourTargetWidthMm', NaN)
    setContourField('contourTargetHeightMm', NaN)
    setContourField('contourRotation', 0)
    if (!file) return
    // When the contour reuses the same PDF as the background (Step 1), default to
    // a DIFFERENT page than the one chosen for the background: a multi-page PDF
    // usually carries the print design and the cut outline on separate pages.
    const sameAsBackground = backgroundFile != null && isSameFile(file, backgroundFile)
    const prefill = (bg: PdfBackground) => {
      setContourBackground(bg)
      setContourField('contourTargetWidthMm', bg.widthPt / MM)
      setContourField('contourTargetHeightMm', bg.heightPt / MM)
    }
    renderContourPreview(file)
      .then((bg) => {
        setContourPageCount(bg.pageCount)
        // Pick a page other than the background's: prefer the next page, fall back
        // to the previous one when the background is on the last page, and settle
        // for the background's own page when there's no other (single-page PDF).
        const contourPage = sameAsBackground ? pickDistinctPage(backgroundPageNumber, bg.pageCount) : 1
        if (sameAsBackground && contourPage !== 1) {
          setContourField('contourPageNumber', contourPage)
          setContourPageAutoPicked(true)
          return renderContourPreview(file, contourPage).then(prefill)
        }
        prefill(bg)
      })
      .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // "Încarcă SVG": convert the picked SVG to a vector PDF (same lazily-loaded
  // svg-wasm module as the Step-1 background) and feed it through
  // `handleContourBackgroundFileChange`, so the whole uploaded-contour machinery
  // (preview, trim-to-path, rotation, generation) runs on the converted PDF.
  function handleContourSvgFileChange(file: File | null) {
    setContourSvgTextWarning(false)
    if (!file) {
      handleContourBackgroundFileChange(null)
      return
    }
    setContourBackgroundError(null)
    file
      .text()
      .then(async (text) => {
        // inspectSvg's parse failure already carries the final user-facing
        // message; only the wasm conversion error needs normalizing (same
        // treatment as the background's generate effect).
        setContourSvgTextWarning(inspectSvg(text).hasText)
        const bytes = await svgToPdf(text).catch((err) => {
          throw new Error(m.errors_svg_invalid_detail({ detail: err instanceof Error ? err.message : String(err) }))
        })
        // Keep the SVG's name (with a .pdf suffix) so the file field shows what
        // the user picked, not an internal name.
        const name = file.name.replace(/\.svg$/i, '') + '.pdf'
        handleContourBackgroundFileChange(new File([bytes.buffer as ArrayBuffer], name, { type: 'application/pdf' }))
      })
      .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // "Trasare din imagine": a raster image (PNG/JPEG) picked as the contour. Store the
  // original image (the trace effect turns its alpha border into a cut PDF and re-runs
  // when the alpha/smoothing sliders move) and reset the "first trace" flag so the
  // effect prefills the target size. Also probe transparency for the soft warning.
  function handleContourTraceImageChange(file: File) {
    setContourBackgroundError(null)
    setContourSvgTextWarning(false)
    setContourTraceNoAlpha(false)
    contourTraceFirstRef.current = true
    imageHasTransparency(file)
      .then((has) => setContourTraceNoAlpha(!has))
      .catch(() => {})
    setContourTraceImage(file)
  }

  // Unified entry point for the "Încarcă PDF/SVG/PNG" source: every acquisition path
  // (local file, URL, clipboard, drop) lands here and is routed by kind — an SVG goes
  // through the convert-to-PDF path, a raster image is traced, anything else is a PDF.
  function handleContourFileChange(file: File | null) {
    if (file && isSvgFile(file)) {
      setContourTraceImage(null)
      setContourTraceNoAlpha(false)
      handleContourSvgFileChange(file)
    } else if (file && isRasterImageFile(file)) {
      handleContourTraceImageChange(file)
    } else {
      // Clear a previous SVG's <text> warning here, not in the PDF handler: the
      // SVG path computes the new warning and then delegates to that handler,
      // which would wipe it again.
      setContourSvgTextWarning(false)
      setContourTraceImage(null)
      setContourTraceNoAlpha(false)
      handleContourBackgroundFileChange(file)
    }
  }

  // Fetch a remote PDF/SVG (via `fetchProxiedFile`) and feed it through the same
  // pipeline as a locally picked file.
  async function handleContourUrlLoad() {
    const url = contourUploadUrl.trim()
    if (!url) return
    setContourUrlLoading(true)
    setContourBackgroundError(null)
    try {
      const file = await fetchProxiedFile({
        url,
        sniff: (head) => {
          // %PDF
          if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
            return { type: 'application/pdf', fallbackName: 'contur.pdf' }
          }
          if (looksLikeSvg(head)) return { type: 'image/svg+xml', fallbackName: 'contur.svg' }
          // PNG (89 50 4E 47) / JPEG (FF D8 FF) — traced into a cut outline.
          if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
            return { type: 'image/png', fallbackName: 'contur.png' }
          }
          if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
            return { type: 'image/jpeg', fallbackName: 'contur.jpg' }
          }
          const other = sniffBrowserRaster(head)
          return other ? { type: other.type, fallbackName: `contur.${other.ext}` } : null
        },
        rejectMessage: m.errors_only_files_accepted(),
        httpMessage: (status) => m.errors_file_download({ status }),
      })
      handleContourFileChange(
        needsPngConversion(file.type) ? await blobToPngFile(file, file.name.replace(/\.[a-z0-9]{2,5}$/i, '') + '.png') : file,
      )
    } catch (err) {
      setContourBackgroundError(err instanceof Error ? err.message : String(err))
    } finally {
      setContourUrlLoading(false)
    }
  }

  // Feed a PDF/SVG/image File pulled off the clipboard into the shared pipeline.
  // `null` (nothing usable on the clipboard) → friendly error. The Ctrl+V hint
  // matters: browsers never expose OS-copied files to the button's async
  // Clipboard API, only to a real paste event.
  function loadContourClipboardFile(file: File | null) {
    if (!file) {
      setContourBackgroundError(m.errors_clipboard_no_file())
      return
    }
    setContourBackgroundError(null)
    handleContourFileChange(file)
  }

  // "Lipește fișierul" button: read the clipboard via the async Clipboard API —
  // a vector file (PDF/SVG) first, else a raster image (traced into a cut outline).
  async function handleContourPasteFromButton() {
    const vec = await readVectorFileFromClipboard()
    if (vec) { loadContourClipboardFile(vec); return }
    const blob = await readImageBlobFromClipboard()
    loadContourClipboardFile(blob ? await blobToPngFile(blob, 'contur.png') : null)
  }

  // Ctrl/Cmd+V over the clipboard-source area: read the file from the paste event
  // (works where the async Clipboard API is unavailable, and is the only path that
  // sees files copied from a file manager).
  function handleContourPaste(e: ReactClipboardEvent) {
    const file = vectorFileFromDataTransfer(e.clipboardData)
    if (file) { e.preventDefault(); loadContourClipboardFile(file); return }
    const blob = imageBlobFromDataTransfer(e.clipboardData)
    if (!blob) return // let non-matching pastes fall through untouched
    e.preventDefault()
    blobToPngFile(blob, 'contur.png').then(loadContourClipboardFile)
  }

  // A file dropped on the same zone rides the paste pipeline — only the
  // "nothing usable" message differs (the user dragged a concrete file).
  function handleContourDrop(e: ReactDragEvent) {
    e.preventDefault()
    setContourPasteZoneDragOver(false)
    const file = vectorFileFromDataTransfer(e.dataTransfer)
    if (file) { loadContourClipboardFile(file); return }
    const blob = imageBlobFromDataTransfer(e.dataTransfer)
    if (!blob) {
      setContourBackgroundError(m.errors_drop_not_file())
      return
    }
    blobToPngFile(blob, 'contur.png').then(loadContourClipboardFile)
  }

  // Re-render the contour preview from a different page of the uploaded PDF.
  // A new page may have a different MediaBox, so its dimensions are re-detected
  // (same as a fresh upload), keeping the current rotation.
  function handleContourPageChange(pageNumber: number) {
    if (!contourBackgroundFile) return
    const page = Math.min(Math.max(1, Math.round(pageNumber)), contourPageCount)
    setContourField('contourPageNumber', page)
    setContourPageAutoPicked(false)
    setContourBackgroundError(null)
    renderContourPreview(contourBackgroundFile, page, contourRotation)
      .then((bg) => {
        setContourBackground(bg)
        setContourField('contourTargetWidthMm', bg.widthPt / MM)
        setContourField('contourTargetHeightMm', bg.heightPt / MM)
      })
      .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // Toggle "size by path vs. page": re-render the preview with the new trim and
  // re-detect the contour size from the result (the box snaps to the artwork or back
  // to the page). Resets any manual resize override, like a page change does.
  function handleContourTrimChange(trim: boolean) {
    setContourField('contourTrimToPath', trim)
    if (!contourBackgroundFile) return
    setContourBackgroundError(null)
    renderContourPreview(contourBackgroundFile, contourPageNumber, contourRotation, trim)
      .then((bg) => {
        setContourBackground(bg)
        setContourField('contourTargetWidthMm', bg.widthPt / MM)
        setContourField('contourTargetHeightMm', bg.heightPt / MM)
      })
      .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
  }

  // Rotate the uploaded contour by another 90° clockwise (cycling 0→90→180→270),
  // mirroring rotateBackground: re-render the preview rotated and transpose the
  // target dimensions so the contour box follows the new orientation.
  function rotateContour() {
    if (!contourBackgroundFile) return
    const next = (contourRotation + 90) % 360
    setContourField('contourRotation', next)
    const w = contourTargetWidthMm
    setContourField('contourTargetWidthMm', contourTargetHeightMm)
    setContourField('contourTargetHeightMm', w)
    setContourBackgroundError(null)
    // A preset shape's generation effect depends on contourRotation and re-renders
    // the rotated outline itself; only the uploaded file needs a manual re-render.
    if (contourSource !== 'shape') {
      renderContourPreview(contourBackgroundFile, contourPageNumber, next)
        .then(setContourBackground)
        .catch((err) => setContourBackgroundError(err instanceof Error ? err.message : String(err)))
    }
  }

  function handleContourSourceChange(source: ContourSource) {
    setContourField('contourSource', source)
    setShapeError(null)
    setContourSelected(false)
    // Reset the resize/rotate overrides on every switch so the new source starts
    // from its own detected/card size (upload re-detects on load; the preset
    // shape re-prefills to the card size in its generation effect).
    setContourField('contourTargetWidthMm', NaN)
    setContourField('contourTargetHeightMm', NaN)
    setContourField('contourRotation', 0)
    setContourField('contourRedrawMm', 0)
    // A freshly selected preset shape starts full-card (auto-tracks the card).
    // Drop the remembered offset bounds so the new contour isn't rescaled
    // against the previous source's slack.
    contourShapeTargetAutoRef.current = true
    prevContourBoundsRef.current = null
    if (source === 'upload' || source === 'card') {
      setContourBackground(null)
      setContourBackgroundFile(null)
      setContourInteriorMaskPath(null)
      setContourBackgroundError(null)
      setContourField('contourPageNumber', 1)
      setContourPageCount(1)
    }
  }

  // Keep each word's fractional position within the contour box constant when the
  // card dimensions change: a word's stored position is remapped to the same
  // fraction of the reference box's new size. For a preset shape the reference is
  // the contour's tight bbox (the card inset on all sides), so a code placed
  // inside the cut shape keeps its spot inside the shape; otherwise the reference
  // is the full card. Horizontal auto-centering (`xMm === null`) and snapped
  // vertical alignment (`valign !== 'custom'`) are left to the align/valign
  // machinery, which already tracks the card size — so a word that was dead-centre
  // stays dead-centre across a resize. The first valid size only establishes the
  // baseline (no scaling on initial placement).
  useEffect(() => {
    const w = effectiveCardWidthMm
    const h = effectiveCardHeightMm
    const prev = prevCardDimsRef.current
    if (prev && prev.w > 0 && prev.h > 0 && w > 0 && h > 0 && (prev.w !== w || prev.h !== h)) {
      // Reference box: the contour's tight bbox for a preset shape, or the full
      // card otherwise. Remapping uses the box's origin AND size so a code keeps
      // its fraction within the shape — including a circle, whose box is capped to
      // `min(w, h)` and re-centred (so it doesn't grow along the longer axis).
      const useContour = contourSource === 'shape'
      const oldBox = useContour
        ? contourBoxMm(shapeKind, prev.w, prev.h)
        : { x: 0, y: 0, w: prev.w, h: prev.h }
      const newBox = useContour
        ? contourBoxMm(shapeKind, w, h)
        : { x: 0, y: 0, w, h }
      // Skip a degenerate box (zero-size card) to avoid divide-by-zero.
      if (oldBox.w > 0 && oldBox.h > 0 && newBox.w > 0 && newBox.h > 0) {
        const sx = newBox.w / oldBox.w
        const sy = newBox.h / oldBox.h
        setWords((words) => {
          let changed = false
          const next = words.map((word) => {
            const xMm = word.xMm !== null ? newBox.x + (word.xMm - oldBox.x) * sx : word.xMm
            const yMm = word.valign === 'custom' ? newBox.y + (word.yMm - oldBox.y) * sy : word.yMm
            if (xMm === word.xMm && yMm === word.yMm) return word
            changed = true
            return { ...word, xMm, yMm }
          })
          return changed ? next : words
        })
      }
    }
    prevCardDimsRef.current = w > 0 && h > 0 ? { w, h } : null
  }, [effectiveCardWidthMm, effectiveCardHeightMm, contourSource, shapeKind])

  // Generate a preset-shape contour PDF in its own (design) frame, then let
  // `renderPdfBackground` re-apply `contourRotation`. `effectiveContour*` is the host box
  // (already swapped for 90/270), so swapping it back here recovers the design dims — the
  // shape is drawn true-size and the reorient rotates it onto the swapped host footprint.
  useEffect(() => {
    if (contourSource !== 'shape' || !background) return
    const rot = (((contourRotation % 360) + 360) % 360)
    const swapped = rot === 90 || rot === 270
    const genW = swapped ? effectiveContourHeightMm : effectiveContourWidthMm
    const genH = swapped ? effectiveContourWidthMm : effectiveContourHeightMm
    if (!(genW > 0) || !(genH > 0)) return
    let cancelled = false
    const strokeColor = '0:1:0:0'
    ensureWasmInit()
      .then(() => {
        // genW/genH are already the design (unrotated) dims, matching starInnerRatioXY's frame.
        const bytes = generate_shape_pdf(genW, genH, shapeKind, 0, shapeCornerRadiusMm, shapeCornerOrientation, strokeColor, Math.max(3, Math.round(polygonSides)), polygonStar, starInnerRatioXY[0], starInnerRatioXY[1])
        const file = new File([bytes.buffer as ArrayBuffer], `${shapeKind}.pdf`, { type: 'application/pdf' })
        if (cancelled) return null
        setContourBackgroundFile(file)
        return renderPdfBackground(file, 1, contourRotation)
      })
      .then((bg) => {
        if (!cancelled && bg) {
          setContourBackground(bg)
          setContourField('contourPageNumber', 1)
          setContourPageCount(1)
          setShapeError(null)
          // Default the contour size the first time; a later user resize is kept.
          // Circle → the inscribed min(w,h) square; polygon → its natural regular
          // bounding box; every other shape fills the available card.
          const box = shapeKind === 'polygon'
            ? polygonNaturalBoxMm(polygonSides, polygonStar, contourAvailWidthMm, contourAvailHeightMm)
            : contourBoxMm(shapeKind, contourAvailWidthMm, contourAvailHeightMm)
          setContourField('contourTargetWidthMm', (v) => (isFinite(v) && v > 0 ? v : box.w))
          setContourField('contourTargetHeightMm', (v) => (isFinite(v) && v > 0 ? v : box.h))
        }
      })
      .catch((err) => {
        if (!cancelled) setShapeError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [contourSource, shapeKind, shapeCornerRadiusMm, shapeCornerOrientation, polygonSides, polygonStar, starInnerRatioXY, contourRotation, background, backgroundSource, simpleBgColor, effectiveContourWidthMm, effectiveContourHeightMm, contourAvailWidthMm, contourAvailHeightMm])

  // Auto-track: while a shape auto-fits, keep its target equal to the shape's
  // tight box (min(w,h) square for a circle, the full card for shapes that fill
  // it) as the BACKGROUND is resized or the shape is switched.
  useEffect(() => {
    if (contourSource !== 'shape' || !background || !contourShapeTargetAutoRef.current) return
    const box = shapeKind === 'polygon'
      ? polygonNaturalBoxMm(polygonSides, polygonStar, effectiveCardWidthMm, effectiveCardHeightMm)
      : contourBoxMm(shapeKind, effectiveCardWidthMm, effectiveCardHeightMm)
    setContourField('contourTargetWidthMm', box.w)
    setContourField('contourTargetHeightMm', box.h)
  }, [contourSource, background, shapeKind, polygonSides, polygonStar, effectiveCardWidthMm, effectiveCardHeightMm])

  function setPageOption<K extends keyof PageOptions>(key: K, value: PageOptions[K]) {
    setPageOptions((prev) => ({ ...prev, [key]: value }))
  }

  function handleWordFontFileChange(index: number, file: File | null) {
    setFontsError(null)
    if (!file) {
      setFonts((prev) => prev.map((f, i) => (i === index ? null : f)))
      return
    }
    loadFontFile(file)
      .then((font) => setFonts((prev) => prev.map((f, i) => (i === index ? font : f))))
      .catch((err) => setFontsError(err instanceof Error ? err.message : String(err)))
  }

  function handleWordFontSourceChange(index: number, source: FontSource) {
    setFontsError(null)
    setFontSources((prev) => prev.map((s, i) => (i === index ? source : s)))
    setFonts((prev) => prev.map((f, i) => (i === index ? null : f)))
    if (source === 'google') {
      setGoogleFontSelections((prev) => prev.map((s, i) => (i === index ? null : s)))
    }
  }

  function handleWordGoogleFontChange(index: number, selection: GoogleFontSelection | null, font: LoadedFont | null) {
    setFontsError(null)
    setGoogleFontSelections((prev) => prev.map((s, i) => (i === index ? selection : s)))
    setFonts((prev) => prev.map((f, i) => (i === index ? font : f)))
  }

  // Splits `value` into per-word texts. Defaults to `effectiveSeparator` (the
  // sentinel for uploaded rows mirrored from the file); the manually editable
  // sample field passes the friendly `codeSeparator` so the user can type and
  // see ordinary separators.
  // `presplit` overrides the separator split with an exact field list — used for
  // uploaded rows so the word count matches the generator's separator-based
  // count (which keeps empty fields) instead of `splitWords` (which drops them).
  function handleSampleTextChange(value: string, separator: string = effectiveSeparator, presplit?: string[]) {
    setDataField('sampleText', value)
    const texts = presplit ?? splitWords(value, separator)
    setWords((prev) => resizeWords(prev, texts))
    setFonts((prev) => resizeFonts(prev, texts.length))
    setFontSources((prev) => resizeFontSources(prev, texts.length))
    setGoogleFontSelections((prev) => resizeGoogleFontSelections(prev, texts.length))
  }

  function handleCodeSeparatorChange(value: string) {
    setDataField('codeSeparator', value)
    // The split structure changes, so previously chosen merges no longer line up.
    setDataField('codeFieldMerges', [])
    if (codeDataMode === 'generate') {
      invalidateCsv()
    } else if (uploadedRawFile && value.length > 0) {
      // Manual override after auto-detection: re-parse the original file with
      // the corrected delimiter so fields split (and re-join) correctly. Only the
      // field boundaries move — the rows themselves are unchanged, so the skip
      // counts still point at the same header/footer lines and must be kept.
      void ingestCsvFile(uploadedRawFile, value, { skipFirst: codeSkipFirst, skipLast: codeSkipLast })
    }
  }

  function updateWord(index: number, next: Partial<WordStyle>) {
    setWords((prev) => prev.map((w, i) => {
      if (i !== index) return w
      const merged = { ...w, ...next }
      // Setting an explicit finite X (a horizontal drag or the "X (mm)" field) on a
      // contour-aligned word freezes it as a custom position: strip the `contour-*`
      // mode to its base so the horizontal re-snap effect stops overriding the value.
      if (next.xMm != null && Number.isFinite(next.xMm) && next.align === undefined && merged.align.startsWith('contour-')) {
        merged.align = baseAlign(merged.align)
      }
      return merged
    }))
  }

  // ---- the shop assistant's door ------------------------------------------------------
  //
  // `window.pdfcodesAgent`, which the host's chat widget reads before every message and calls
  // with the operations the assistant chose. The validator (lib/agentOps.ts) and the step
  // runner are fetched on the first `apply`, since most visitors never use the assistant;
  // `read` is synchronous and comes from a small eager module. Every change goes through the
  // same setters a click uses, so the undo history records it like any other edit. The ref
  // keeps the effect from re-registering on every edit.
  const agentRef = useRef<{
    step: WizardStepId
    mode: Mode
    selectedIndex: number | null
    sampleText: string
    codeDataMode: CodeDataMode
    words: WordStyle[]
    bgConfig: BgConfig
    contourConfig: ContourConfig
    styleConfig: StyleConfig
    undo: () => void
    redo: () => void
    updateWord: (index: number, next: Partial<WordStyle>) => void
    handleBackgroundSourceChange: (source: BackgroundSource) => void
    handleContourSourceChange: (source: ContourSource) => void
    handleSampleTextChange: (value: string) => void
  } | null>(null)
  agentRef.current = {
    step, mode, selectedIndex, sampleText, codeDataMode, words, bgConfig, contourConfig, styleConfig,
    undo, redo, updateWord, handleBackgroundSourceChange, handleContourSourceChange, handleSampleTextChange,
  }
  useEffect(() => {
    const bridge = {
      read: () => {
        const s = agentRef.current!
        return describePdfCodes({
          step: s.step,
          mode: s.mode,
          selectedIndex: s.selectedIndex,
          textFromFile: s.codeDataMode === 'upload',
          sampleText: s.sampleText,
          words: s.words as unknown as Record<string, unknown>[],
          bgConfig: s.bgConfig as unknown as Record<string, unknown>,
          contourConfig: s.contourConfig as unknown as Record<string, unknown>,
          styleConfig: s.styleConfig as unknown as Record<string, unknown>,
        })
      },
      apply: async (ops: unknown) => {
        const [{ agentActions }, { runAgentSteps }] = await Promise.all([import('./lib/agentOps'), import('./lib/agentRun')])
        const now = agentRef.current!
        const { steps, rejected } = agentActions(ops, { wordCount: now.words.length, textFromFile: now.codeDataMode === 'upload' })
        const { applied, failures } = await runAgentSteps(steps, {
          patchWord: (index, patch) => agentRef.current!.updateWord(index, patch as Partial<WordStyle>),
          patchConfig: (target, patch) => {
            if (target === 'bg') setBgConfig((prev) => ({ ...prev, ...(patch as Partial<BgConfig>) }))
            else if (target === 'contour') setContourConfig((prev) => ({ ...prev, ...(patch as Partial<ContourConfig>) }))
            else setStyleConfig((prev) => ({ ...prev, ...(patch as Partial<StyleConfig>) }))
          },
          setMode,
          history: (kind) => agentRef.current![kind](),
          host: async (source) => {
            const cur = agentRef.current!
            switch (source.kind) {
              case 'background_simple':
                if (cur.bgConfig.backgroundSource !== 'simple') cur.handleBackgroundSourceChange('simple')
                return
              case 'contour_source':
                if (cur.contourConfig.contourSource !== source.source) cur.handleContourSourceChange(source.source)
                return
              case 'sample_text':
                cur.handleSampleTextChange(source.text)
                return
              case 'select_word':
                setSelectedIndex(source.index)
                return
              case 'show_step':
                setStep(source.step as WizardStepId)
                return
            }
          },
        })
        return { applied, rejected: [...rejected, ...failures] }
      },
    }
    window.pdfcodesAgent = bridge
    return () => {
      if (window.pdfcodesAgent === bridge) delete window.pdfcodesAgent
    }
  }, [])

  const selected = selectedIndex !== null ? words[selectedIndex] : null

  // The selected symbol, used only for the two warnings in its panel: how narrow a
  // module ends up (below the per-kind floor it stops scanning reliably) and whether
  // the symbology accepts the payload at all. The overlay encodes separately; both go
  // through the same wasm encoder, so they agree.
  const selectedSymbol = useMemo(
    () => (selected && isSymbolKind(selected.kind) ? encodeSymbol(selected) : null),
    [selected],
  )
  const symbolGrid = selectedSymbol && 'grid' in selectedSymbol ? selectedSymbol.grid : null
  const symbolError = selectedSymbol && 'error' in selectedSymbol ? selectedSymbol.error : null
  const moduleMm = selected && isSymbolKind(selected.kind)
    ? moduleWidthMm(symbolGrid, symbolSizeMm(selected).widthMm)
    : null
  // The floor differs by kind: a barcode's narrow bar may print finer than a QR module.
  const minModuleMm = selected?.kind === 'barcode' ? MIN_NARROW_BAR_MM : QR_MIN_MODULE_MM
  // Whether the code source can satisfy the chosen symbology at all — worth saying up
  // front, since EAN against alphanumeric codes fails every row.
  const symbologyMismatch = selected?.kind === 'barcode'
    ? symbologyFitsColumn(selected.symbology, codeColumns[selectedIndex ?? 0] ?? codeColumns[0])
    : null

  // The "Fundal" and "Contur" steps each gate the rest of the wizard: the print
  // background must be set before the contour step unlocks, and the contour must
  // be set before the data step unlocks.
  const backgroundDone = background !== null
  const contourDone = contourBackground !== null
  const backgroundLockedHint = m.wizard_locked_background()
  const contourLockedHint = m.wizard_locked_contour()

  // The "Date" step adds a further gate: the data source must be fixed before the
  // remaining steps unlock. `codeCsvUrl` is the signal — set either by uploading a
  // CSV (`applyUploadedCsvRows`) or by pressing "Generează CSV" (`handleGenerateCsv`).
  // The unlock action differs per mode, so the hint must match the mode on screen:
  // "Generează coduri" has a "Generează CSV" button; "Încarcă CSV" wants a file.
  const dataSourceDone = codeCsvUrl !== null
  const dataSourceLockedHint = codeDataMode === 'upload'
    ? m.wizard_locked_data_upload()
    : m.wizard_locked_data_generate()

  // Single hint surfaced on locked steps: whichever gate is currently blocking.
  const lockedHint = !backgroundDone
    ? backgroundLockedHint
    : !contourDone
      ? contourLockedHint
      : dataSourceLockedHint

  const needsPrintInput = mode === 'print' || mode === 'both'
  const needsContourInput = mode === 'contour' || mode === 'both'

  // The cutter reserves a registration-circle band around the sheet, so it can only
  // cut within the page minus one circle diameter on every edge (see
  // `CardLayout::compute`: available = host − 2·circle_d). The contour must fit that
  // "legit cutting size". Only meaningful in grid mode (no-cut sizes the page to the
  // card, no circles) when a cut is produced and its size is known.
  const cuttableWidthMm = pageOptions.hostWidthMm - 2 * pageOptions.circleDiameterMm
  const cuttableHeightMm = pageOptions.hostHeightMm - 2 * pageOptions.circleDiameterMm
  // The contour's real host-oriented footprint (the 90° reorient and the free spin are
  // both folded into `footprintWidth/HeightMm`), so the cut-zone check uses the true
  // extent rather than the un-rotated box.
  const contourFitWidthMm = footprintWidthMm
  const contourFitHeightMm = footprintHeightMm
  const cutExceedsSheet =
    needsContourInput &&
    !pageOptions.noCut &&
    pageOptions.circleDiameterMm > 0 &&
    effectiveContourWidthMm > 0 &&
    effectiveContourHeightMm > 0 &&
    (cuttableWidthMm <= 0 ||
      cuttableHeightMm <= 0 ||
      contourFitWidthMm > cuttableWidthMm + 1e-6 ||
      contourFitHeightMm > cuttableHeightMm + 1e-6)

  // How close do the cut lines of two neighbouring cards actually come?
  //
  // This used to ask only whether the "Decalaj X/Y" gutter cleared 1 mm, exempting any
  // plain rectangle. That measured the wrong thing in both directions: a contour inset
  // well away from the card edges was flagged despite its neighbours being far apart,
  // while a contour touching both edges passed as long as the gutter cleared 1 mm —
  // even though the cuts were then only that gutter apart. And keying the exemption to
  // the shape *kind* let a rectangle inset a fraction of a millimetre through, which is
  // the sliver case exactly.
  //
  // The real distance is the gutter itself: the cut page's card *is* the contour, so
  // every cut fills its own cell and neighbours are exactly a gutter apart, however much
  // room the contour leaves inside the print card. Zero is only safe when the cut is
  // drawn as spanning grid lines — one line serving both cards — so the exemption reads
  // `contourIsGrid`, the generator's own decision, rather than the shape's kind: with
  // tiled rectangles the common edge really is stroked twice. See lib/cutClearance.ts.
  //
  // Keyed to the configured contour (its shape/source), not the print/contour/both
  // `mode`: the double-cut risk exists whenever that contour is cut, and `mode`
  // defaults to 'print', which would otherwise hide the warning in the common case.
  // `contourBackground` is non-null once a shape or an uploaded contour is available.
  const cutClearanceX = axisClearance({
    gutterMm: pageOptions.offsetXMm,
    minDistanceMm: minCutDistanceMm,
    canShareEdge: contourIsGrid,
  })
  const cutClearanceY = axisClearance({
    gutterMm: pageOptions.offsetYMm,
    minDistanceMm: minCutDistanceMm,
    canShareEdge: contourIsGrid,
  })
  const cutsTooClose =
    contourBackground != null &&
    !pageOptions.noCut &&
    (cutClearanceX.unsafe || cutClearanceY.unsafe)
  // The distance to name in the warning: the tighter of the axes that are actually
  // offending. Taking the tighter of the two outright quoted a legally shared 0.0 mm
  // edge in a warning raised by the other axis, which read as the shared-edge exemption
  // being ignored. Falls back to X only when neither is unsafe, i.e. nothing is shown.
  const tightestCut =
    cutClearanceX.unsafe && (!cutClearanceY.unsafe || cutClearanceX.cutToCutMm <= cutClearanceY.cutToCutMm)
      ? cutClearanceX
      : cutClearanceY.unsafe ? cutClearanceY : cutClearanceX

  // A cut landing where nothing was printed exposes bare stock, and registration is
  // never perfect, so the background has to overshoot the cut rather than merely meet
  // it. Only reachable once the background is panned or spun without a free-zone color
  // filling what that vacates.
  const backgroundMissesBleed =
    contourBackground != null &&
    background != null &&
    !backgroundCoversCut({
      cardWidthMm: effectiveCardWidthMm,
      cardHeightMm: effectiveCardHeightMm,
      bgOffsetXMm,
      bgOffsetYMm,
      bgSpinDeg,
      hasBackdropColor: bgBackdropColor != null,
      footprintLeftMm: clampedContourOffsetXMm + footprintLeft0Mm,
      footprintBottomMm: clampedContourOffsetYMm + footprintBottom0Mm,
      footprintWidthMm,
      footprintHeightMm,
      bleedMm,
    })

  // "Decalaj X/Y" is meaningful in decupare mode (the gutter between cards, and — in
  // minimal mode — a bleed that grows each cell). In non-decupare (no-cut) mode there is
  // no grid, so its only remaining effect is that minimal-mode bleed, which enlarges the
  // single output page by Decalaj per axis beyond the card's original size (see
  // `bleed_x`/`bleed_y` in src/generate/mod.rs). That bleed only applies with minimal on,
  // so flag a non-zero offset only then, and let the user reset it to preserve the
  // original dimensions.
  const noCutOffsetEnlargesPage =
    pageOptions.noCut &&
    pageOptions.minimal &&
    (pageOptions.offsetXMm !== 0 || pageOptions.offsetYMm !== 0)

  // The page fields are the media (sheet) size. The print background is one card
  // tiled onto that sheet, so a single card must fit within the media. (Printing can
  // use the whole sheet — only cutting reserves the circle band, handled above. In
  // no-cut mode the page is sized to the card, and in minimal the page is cropped to
  // the contour, so neither constrains the card against a fixed media.)
  const bgExceedsSheet =
    needsPrintInput &&
    !pageOptions.noCut &&
    !pageOptions.minimal &&
    effectiveCardWidthMm > 0 &&
    effectiveCardHeightMm > 0 &&
    (effectiveCardWidthMm > pageOptions.hostWidthMm + 1e-6 ||
      effectiveCardHeightMm > pageOptions.hostHeightMm + 1e-6)

  async function handleGenerate() {
    if (needsPrintInput && !backgroundFile) {
      setGenError(m.generate_need_print_background())
      return
    }
    if (needsContourInput && !contourBackgroundFile) {
      setGenError(m.generate_need_contour_background())
      return
    }
    if (!csvDataFile) {
      setGenError(m.generate_need_csv())
      return
    }

    const fontResult = resolveFontFiles(fonts)
    if ('error' in fontResult) {
      setGenError(fontResult.error)
      return
    }

    setGenLoading(true)
    setGenError(null)
    setGenProgress(null)
    setPrintArtifact(null)
    setContourResult(null)
    // Drop any one-card proof so the full run's results don't sit next to a stale one.
    setSampleArtifact(null)
    try {
      const bgWidthOverride = isFinite(cardTargetWidthMm) && cardTargetWidthMm > 0 ? cardTargetWidthMm : null
      const bgHeightOverride = isFinite(cardTargetHeightMm) && cardTargetHeightMm > 0 ? cardTargetHeightMm : null
      // Only the uploaded PDF flips at output time; the generated-image source
      // already bakes the flip into its PDF, so passing it here would double-flip.
      const bgOutFlipX = backgroundSource === 'upload' ? bgFlipX : false
      const bgOutFlipY = backgroundSource === 'upload' ? bgFlipY : false
      // Contour resize/rotate (uploaded PDF or preset shape alike). For the
      // standalone cut the contour PDF *is* the background, so these feed
      // cardWidth/Height + backgroundRotation; for the combine overlay they ride
      // the dedicated contour* options so `build_overlay` applies the same transform.
      // The contour PDF is generated at the effective (margin-clamped, true) size
      // for shapes, so the override = that size → scale 1; uploads still scale to
      // their target. Either way the override is the effective contour size.
      // With "Redesenează" active the contour is the offset outline (a freshly
      // generated cut PDF), so every contour input below reads the `active*` values.
      const contourWidthOverride = activeContourWidthMm > 0 ? activeContourWidthMm : null
      const contourHeightOverride = activeContourHeightMm > 0 ? activeContourHeightMm : null
      // "Combină paginile" (combine) overlays the contour onto the print pages as
      // a view-only (non-printing) layer. It is irrelevant in no-cut mode (the
      // checkbox is hidden there), so gate it on `!noCut`. Require a loaded contour:
      // the overlay needs the contour bytes (and `build_overlay` errors without
      // them), so this also keeps a stale combine flag from failing generation.
      const combine = pageOptions.combine === true && !pageOptions.noCut && activeContourFile != null
      // "Minimal": crop the print page/cells down to the contour box. Needs a loaded
      // contour (its effective size is the crop window); a no-op otherwise.
      const minimal = pageOptions.minimal === true && activeContourFile != null
      // Page picks from multi-page uploads. The print background uses
      // `backgroundPageNumber`; for the combine overlay the contour PDF's page is
      // also sent on the print options. The contour job loads the contour PDF as
      // its background, so its page is passed there as `backgroundPageNumber`.
      // Contour offset (clamped to keep the contour inside the background). When
      // a nonzero offset is set, send the background card size as the contour
      // "canvas" so the no-cut cut page is sized to the background (a smaller,
      // offset contour then cuts in the right place); otherwise leave it so the
      // contour keeps its own page size (unchanged behaviour).
      // The cut's drawing unit is the spun *footprint* (Rust re-origins a spun contour
      // to it), so the cut and the overlay place by the footprint origin — identical
      // to the box offset at 0° spin.
      const contourOffsetActive = contourFootprintLeftMm !== 0 || contourFootprintBottomMm !== 0
      // Two independent reasons the cut job's own grid needs a canvas size
      // different from the drawn contour Form's native size (src/generate/mod.rs
      // picks the branch, keyed on `noCut`):
      //  - no-cut: the contour is offset within the print background card.
      //  - the multi-cell grid: "Redesenează" is active, so the drawn Form's
      //    native size no longer matches the contour's pre-redraw nominal size;
      //    pin the grid pitch to the nominal size instead. Skipped when a free
      //    spin is also active — spin already grows/shrinks the pitch to its
      //    own footprint, which takes priority (see src/generate/mod.rs).
      const bgPositionCanvasWMm = contourOffsetActive ? effectiveCardWidthMm : undefined
      const bgPositionCanvasHMm = contourOffsetActive ? effectiveCardHeightMm : undefined
      // Not in Minimal: there the print cell is the redrawn (offset) box + Decalaj, so
      // the cut grid must use that same box rather than the pre-redraw nominal size.
      const redrawPitchCanvasWMm =
        (!pageOptions.noCut && contourRedrawActive && activeContourSpinDeg === 0 && !minimal) ? effectiveContourWidthMm : undefined
      const redrawPitchCanvasHMm =
        (!pageOptions.noCut && contourRedrawActive && activeContourSpinDeg === 0 && !minimal) ? effectiveContourHeightMm : undefined
      const contourCanvasWMm = pageOptions.noCut ? bgPositionCanvasWMm : redrawPitchCanvasWMm
      const contourCanvasHMm = pageOptions.noCut ? bgPositionCanvasHMm : redrawPitchCanvasHMm
      // Minimal sends the contour offset (the crop origin) and the contour window even
      // without combine; the window is the last two args. The window and its origin are
      // the contour's *display footprint* (rotation + spin folded in), so the crop
      // envelops the actually-drawn contour rather than the un-spun box; the combine
      // overlay places by the same footprint origin (in minimal mode Rust puts it at
      // bleed/2 instead).
      const cropOriginXMm = (combine || minimal) ? contourFootprintLeftMm : undefined
      const cropOriginYMm = (combine || minimal) ? contourFootprintBottomMm : undefined
      const printOptions = needsPrintInput
        ? buildJsOptions(words, effectiveSeparator, safeMarginMm, backgroundPaddingMm, { ...pageOptions, combine }, false, bgWidthOverride, bgHeightOverride, backgroundPageNumber, combine ? activeContourPageNumber : undefined, cropOriginXMm, cropOriginYMm, undefined, undefined, bgRotation, combine ? contourWidthOverride : undefined, combine ? contourHeightOverride : undefined, combine ? activeContourRotation : undefined, minimal ? footprintWidthMm : undefined, minimal ? footprintHeightMm : undefined, activeContourTrimToPath, contourKeepRegion, correctOverflow, minFontSizePt, overflowCorrectionMode === 'column', contourInsetMm, bgOutFlipX, bgOutFlipY, bgOffsetXMm, bgOffsetYMm, bgBackdropColor ? colorToCss(bgBackdropColor) : '', contourAlignRect?.leftMm ?? null, contourAlignRect?.widthMm ?? null, bgSpinDeg, combine ? activeContourSpinDeg : undefined, combine ? footprintLeft0Mm : undefined, combine ? footprintBottom0Mm : undefined, combine ? footprintWidthMm : undefined, combine ? footprintHeightMm : undefined, backgroundPageMode, undefined)
        : null
      // In minimal mode the cut page is the contour's own footprint at origin (matching
      // the cropped print page), so drop the background canvas and zero the offset —
      // but only for the no-cut positioning use: Minimal crops the *print* job's own
      // pages/cells (src/generate/mod.rs), it never touches the standalone contour
      // job, so it must not also suppress the (unrelated) redraw grid-pitch fix above.
      const cutOffsetXMm = (minimal && pageOptions.noCut) ? 0 : contourFootprintLeftMm
      const cutOffsetYMm = (minimal && pageOptions.noCut) ? 0 : contourFootprintBottomMm
      const cutCanvasWMm = (minimal && pageOptions.noCut) ? undefined : contourCanvasWMm
      const cutCanvasHMm = (minimal && pageOptions.noCut) ? undefined : contourCanvasHMm
      const contourOptions = needsContourInput
        // The contour job loads the contour PDF as its background, so its page is
        // the 9th arg (backgroundPageNumber) and its resize/rotate ride the
        // background slots: cardWidth/Height (7th/8th) and backgroundRotation
        // (15th). The 10th (contourPageNumber, only for the combine overlay) is
        // unused here — undefined so the offset/canvas args land in their slots.
        ? { ...buildJsOptions(words, effectiveSeparator, safeMarginMm, backgroundPaddingMm, pageOptions, true, contourWidthOverride, contourHeightOverride, activeContourPageNumber, undefined, cutOffsetXMm, cutOffsetYMm, cutCanvasWMm, cutCanvasHMm, activeContourRotation, undefined, undefined, undefined, undefined, undefined, activeContourTrimToPath, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, activeContourSpinDeg, undefined, footprintLeft0Mm, footprintBottom0Mm, footprintWidthMm, footprintHeightMm), ...(contourIsGrid ? { contourAsGrid: true } : {}) }
        : null

      const background = needsPrintInput ? await backgroundFile!.arrayBuffer() : new ArrayBuffer(0)
      const contour =
        (needsContourInput || combine) && activeContourFile ? await activeContourFile.arrayBuffer() : null
      const fontBufs = await Promise.all(fontResult.files.map((f) => f.arrayBuffer()))
      const mode: 'print' | 'contour' | 'both' =
        needsPrintInput && needsContourInput ? 'both' : needsPrintInput ? 'print' : 'contour'

      // Effective row count of the data source feeding the job: the uploaded
      // CSV's rows in upload mode, the generated row count otherwise. Drives the
      // progress total and the ZIP-size estimate that gates OPFS streaming.
      const effectiveRowCount = codeDataMode === 'upload' ? uploadedCsvRowCount : codeTotalRows

      const handle = generateBatched(
        {
          mode,
          background,
          contour,
          fonts: fontBufs,
          printOptions,
          contourOptions,
          // "Pe coloană" needs the whole dataset in one pass so the uniform per-column
          // size is consistent across every card (a per-batch size would differ between
          // batches); generate it as a single batch. Per-code correction and the
          // no-correction path keep normal row-batching.
          pagesPerBatch: correctOverflow && overflowCorrectionMode === 'column' ? Number.MAX_SAFE_INTEGER : PAGES_PER_BATCH,
          totalRows: effectiveRowCount > 0 ? effectiveRowCount : null,
          csv: csvDataFile,
        },
        setGenProgress,
      )
      cancelGenRef.current = handle.cancel
      const result = await handle.promise
      setPrintArtifact(result.print)
      setContourResult(result.contour)
    } catch (err) {
      // A user cancellation is not an error.
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setGenError(err instanceof Error ? err.message : String(err))
      }
      setPrintArtifact(null)
      setContourResult(null)
    } finally {
      setGenLoading(false)
      setGenProgress(null)
      cancelGenRef.current = null
    }
  }

  // Generate a single sample card ("Mostră") with the contour over it — a quick
  // proof of how one code renders, without producing the whole batch. Runs on the
  // main thread via the same WASM entry point as the worker, forcing a single
  // no-cut card and the (view-only) combine overlay when a contour is loaded.
  async function handleGenerateSample() {
    if (!backgroundFile) {
      setGenError(m.generate_need_print_background())
      return
    }
    const fontResult = resolveFontFiles(fonts)
    if ('error' in fontResult) {
      setGenError(fontResult.error)
      return
    }

    setSampleLoading(true)
    setGenError(null)
    try {
      // One data row, independent of the full "Generează CSV" run: a fresh first
      // code in generate mode, or the first line of the uploaded CSV.
      let row: string
      if (codeDataMode === 'upload') {
        if (!csvDataFile) {
          setGenError(m.generate_upload_csv_first())
          return
        }
        row = (await csvDataFile.text()).split('\n').find((l) => l.trim().length > 0) ?? ''
      } else {
        row = codeSampleRow
      }

      const bgWidthOverride = isFinite(cardTargetWidthMm) && cardTargetWidthMm > 0 ? cardTargetWidthMm : null
      const bgHeightOverride = isFinite(cardTargetHeightMm) && cardTargetHeightMm > 0 ? cardTargetHeightMm : null
      const sampleCombine = activeContourFile != null
      // The contour PDF is generated at the effective (margin-clamped, true) size
      // for shapes, so the override = that size → scale 1; uploads still scale to
      // their target. With "Redesenează" active the override is the offset contour.
      const contourWidthOverride = activeContourWidthMm > 0 ? activeContourWidthMm : null
      const contourHeightOverride = activeContourHeightMm > 0 ? activeContourHeightMm : null
      // Force a single isolated card (no-cut) with the contour overlaid.
      const samplePageOptions = { ...pageOptions, noCut: true, combine: sampleCombine }
      // Mirror Minimal so the proof reflects the cropped output (the contour offset is
      // already sent for the overlay; add the contour box as the crop window).
      const sampleMinimal = pageOptions.minimal === true && activeContourFile != null
      const printOptions = buildJsOptions(
        words, effectiveSeparator, safeMarginMm, backgroundPaddingMm, samplePageOptions, false,
        bgWidthOverride, bgHeightOverride, backgroundPageNumber,
        sampleCombine ? activeContourPageNumber : undefined,
        // The overlay and the minimal crop both place by the contour's footprint
        // origin (= the box offset at 0° spin); see the batch flow above.
        (sampleCombine || sampleMinimal) ? contourFootprintLeftMm : undefined,
        (sampleCombine || sampleMinimal) ? contourFootprintBottomMm : undefined,
        undefined, undefined, bgRotation,
        sampleCombine ? contourWidthOverride : undefined,
        sampleCombine ? contourHeightOverride : undefined,
        sampleCombine ? activeContourRotation : undefined,
        sampleMinimal ? footprintWidthMm : undefined,
        sampleMinimal ? footprintHeightMm : undefined,
        activeContourTrimToPath,
        contourKeepRegion,
        correctOverflow,
        minFontSizePt,
        overflowCorrectionMode === 'column',
        contourInsetMm,
        backgroundSource === 'upload' ? bgFlipX : false,
        backgroundSource === 'upload' ? bgFlipY : false,
        bgOffsetXMm, bgOffsetYMm,
        bgBackdropColor ? colorToCss(bgBackdropColor) : '',
        contourAlignRect?.leftMm ?? null, contourAlignRect?.widthMm ?? null,
        bgSpinDeg, sampleCombine ? activeContourSpinDeg : undefined,
        sampleCombine ? footprintLeft0Mm : undefined,
        sampleCombine ? footprintBottom0Mm : undefined,
        sampleCombine ? footprintWidthMm : undefined,
        sampleCombine ? footprintHeightMm : undefined,
      )

      await ensureWasmInit()
      const bgBytes = new Uint8Array(await backgroundFile.arrayBuffer())
      const contourBytes = sampleCombine ? new Uint8Array(await activeContourFile!.arrayBuffer()) : undefined
      const fontBytes = await Promise.all(fontResult.files.map(async (f) => new Uint8Array(await f.arrayBuffer())))

      const out = generate_with_options(row, bgBytes, contourBytes, fontBytes, printOptions)
      const pdf = out.pdf.slice()
      out.free()
      setSampleArtifact({ blob: new Blob([pdf], { type: 'application/pdf' }) })
    } catch (err) {
      setGenError(err instanceof Error ? err.message : String(err))
    } finally {
      setSampleLoading(false)
    }
  }

  // Eyedropper: when a ColorField requests a sample, arm a one-shot pointer
  // capture over the preview. The next click on the preview reads that pixel of
  // the background image (a same-origin data URL, so getImageData is allowed)
  // and resolves the stored color; Esc or a click off the preview cancels.
  // Capturing on `window` pre-empts word dragging and the picker's outside-click
  // close. Works in every browser — no EyeDropper API needed.
  const previewRef = useRef<HTMLDivElement>(null)
  const [colorSamplingActive, setColorSamplingActive] = useState(false)
  // Display-only magnification of the preview (1 = fit-to-panel). Applied as the
  // wrapper width so the `w-full` CardCanvas SVG follows it; dragging and color
  // sampling read the SVG's live size, so no coordinate math depends on this.
  const [previewZoom, setPreviewZoom] = useState(1)
  const zoomInPreview = () => setPreviewZoom((z) => Math.min(PREVIEW_ZOOM_MAX, Math.round(z * PREVIEW_ZOOM_STEP * 100) / 100))
  const zoomOutPreview = () => setPreviewZoom((z) => Math.max(PREVIEW_ZOOM_MIN, Math.round((z / PREVIEW_ZOOM_STEP) * 100) / 100))
  // "Screenshot": rasterize the live preview SVG to a PNG and copy it to the clipboard,
  // falling back to a download when the browser refuses clipboard image-writes. The
  // transient status drives brief button feedback.
  type ScreenshotStatus = 'idle' | 'busy' | 'copied' | 'downloaded' | 'error'
  const [screenshotStatus, setScreenshotStatus] = useState<ScreenshotStatus>('idle')
  // "Conturat": capture only the print + codes cut to the contour shape, as a
  // transparent PNG. A capture-time modifier, so it lives outside the Preset.
  const [contourCutout, setContourCutout] = useState(false)
  const hasContour = contourBackground != null
  const captureCutout = contourCutout && hasContour
  // "Descarcă": force the capture to download a file instead of copying to the
  // clipboard. Also a capture-time modifier, so it stays out of the Preset.
  const [captureDownload, setCaptureDownload] = useState(false)
  // Rasterize the live preview SVG to a PNG Blob, reused by the 📷 screenshot and by
  // the settings-preset thumbnail. Returns null when there's no preview to capture
  // (no background ⇒ no mounted SVG) or if rasterization fails, so callers can just
  // skip rather than error. `scale` overrides the default resolution (used to keep the
  // preset thumbnail small); `clipToContour` renders the transparent contour cut-out.
  async function capturePreviewPng(clipToContour: boolean, scale?: number): Promise<Blob | null> {
    const svg = previewRef.current?.querySelector('svg')
    if (!svg) return null
    try {
      // Gather bytes for every font family the preview actually uses: the default for
      // words without a custom font, plus each uploaded font in play.
      const families = new Map<string, ArrayBuffer>()
      for (let i = 0; i < words.length; i++) {
        const family = fontFamilyForWord(fonts, i)
        if (families.has(family)) continue
        if (family === DEFAULT_FONT_FAMILY) {
          families.set(family, await getDefaultFontBytes())
        } else {
          const lf = fonts.find((f): f is LoadedFont => f !== null && f.family === family)
          if (lf) families.set(family, await lf.file.arrayBuffer())
        }
      }
      const css = buildFontFaceCss([...families].map(([family, bytes]) => ({ family, bytes })))
      return await rasterizePreview(svg as SVGSVGElement, css, scale, clipToContour)
    } catch {
      return null
    }
  }
  async function handleScreenshot() {
    if (!previewRef.current?.querySelector('svg')) return
    setScreenshotStatus('busy')
    const blob = await capturePreviewPng(captureCutout)
    if (!blob) {
      setScreenshotStatus('error')
      return
    }
    const filename = captureCutout ? 'previzualizare-contur.png' : 'previzualizare.png'
    // "Descarcă" forces a download; otherwise copy to the clipboard and only fall
    // back to a download when the browser can't.
    const copied = captureDownload ? false : await copyBlobToClipboard(blob)
    if (!copied) downloadBlob(blob, filename)
    setScreenshotStatus(copied ? 'copied' : 'downloaded')
  }
  // Clear the transient screenshot feedback after a moment.
  useEffect(() => {
    if (screenshotStatus === 'idle' || screenshotStatus === 'busy') return
    const t = setTimeout(() => setScreenshotStatus('idle'), 2000)
    return () => clearTimeout(t)
  }, [screenshotStatus])
  // Drag-to-pan the zoomed preview by scrolling its viewport. Mouse-only — touch
  // and trackpad keep their native scrolling. Word drags stop propagation, so
  // this only fires for pointer-downs on the background (never hijacks a word).
  const previewScrollRef = useRef<HTMLDivElement>(null)
  function handlePreviewPanStart(e: ReactPointerEvent<HTMLDivElement>) {
    const el = previewScrollRef.current
    if (!el || colorSamplingActive) return
    if (e.pointerType !== 'mouse' || e.button !== 0) return
    if (previewZoom <= 1) return
    e.preventDefault()
    const startX = e.clientX
    const startY = e.clientY
    const startLeft = el.scrollLeft
    const startTop = el.scrollTop
    el.setPointerCapture(e.pointerId)
    el.style.cursor = 'grabbing'
    const onMove = (ev: PointerEvent) => {
      el.scrollLeft = startLeft - (ev.clientX - startX)
      el.scrollTop = startTop - (ev.clientY - startY)
    }
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      el.releasePointerCapture(ev.pointerId)
      el.style.cursor = ''
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }
  async function requestColorSample(): Promise<string | null> {
    // Arming twice must not strand the first listeners/promise.
    cancelColorSampleRef.current?.()
    if (!background || !previewRef.current?.querySelector('svg')) return null
    // Rasterize the background up front so the click samples synchronously.
    let canvas: HTMLCanvasElement
    try {
      canvas = await imageUrlToCanvas(background.imageUrl)
    } catch {
      return null
    }
    return new Promise<string | null>((resolve) => {
      let settled = false
      function finish(result: string | null) {
        if (settled) return
        settled = true
        window.removeEventListener('pointerdown', onPointerDown, true)
        window.removeEventListener('keydown', onKeyDown, true)
        if (cancelColorSampleRef.current === cancelSampling) cancelColorSampleRef.current = null
        setColorSamplingActive(false)
        resolve(result)
      }
      const cancelSampling = () => finish(null)
      cancelColorSampleRef.current = cancelSampling
      function onKeyDown(e: KeyboardEvent) {
        if (e.key === 'Escape') finish(null)
      }
      function onPointerDown(e: PointerEvent) {
        const svg = previewRef.current?.querySelector('svg')
        const rect = svg?.getBoundingClientRect()
        const fx = rect ? (e.clientX - rect.left) / rect.width : -1
        const fy = rect ? (e.clientY - rect.top) / rect.height : -1
        if (fx < 0 || fx > 1 || fy < 0 || fy > 1) {
          finish(null) // clicked off the preview → cancel
          return
        }
        // Claim the click so it can't drag a word or dismiss the picker.
        e.preventDefault()
        e.stopPropagation()
        // What's actually visible behind transparent pixels / vacated zones:
        // the backdrop when set, else the card white (the checkerboard only
        // indicates transparency; print renders white).
        const baseRgb = bgBackdropColor ? cmykToRgb(parseCmyk(bgBackdropColor)) : { r: 255, g: 255, b: 255 }
        // The background is drawn panned/spun (see CardCanvas); map the click
        // through the inverse transform so the sampled pixel is the one under
        // the cursor. Outside the image, the base color itself is what's shown.
        const pos = previewPointToBackgroundFrac(fx, fy, {
          cardWidthPt: effectiveCardWidthMm * MM,
          cardHeightPt: effectiveCardHeightMm * MM,
          offsetXPt: bgOffsetXMm * MM,
          offsetYPt: bgOffsetYMm * MM,
          spinDeg: bgSpinDeg,
        })
        finish(pos ? sampleCanvasColorAt(canvas, pos.fx, pos.fy, baseRgb) : (bgBackdropColor ?? '0:0:0:0'))
      }
      setColorSamplingActive(true)
      window.addEventListener('pointerdown', onPointerDown, true)
      window.addEventListener('keydown', onKeyDown, true)
    })
  }

  return (
    <ColorSampleContext.Provider value={background ? requestColorSample : null}>
    <div className="mx-auto max-w-6xl px-block py-section dark:bg-gray-950 dark:text-gray-100">
      <div className="mb-tight flex items-start justify-between gap-block">
        <h1 className="text-page font-bold text-gray-900 dark:text-gray-100">{m.app_title()}</h1>
        <div className="flex items-center gap-inner">
          <button
            type="button"
            onClick={handleReset}
            title={m.app_reset_title()}
            className="rounded-lg border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {m.app_reset()}
          </button>
          <button
            type="button"
            onClick={handleSavePreset}
            className="rounded-lg border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {m.app_save_settings()}
          </button>
          <button
            type="button"
            onClick={undo}
            disabled={!canUndo}
            title={m.app_undo_title()}
            aria-label={m.app_undo_title()}
            className="rounded-lg border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            ↶
          </button>
          <button
            type="button"
            onClick={redo}
            disabled={!canRedo}
            title={m.app_redo_title()}
            aria-label={m.app_redo_title()}
            className="rounded-lg border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            ↷
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            className="rounded-lg border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {theme === 'dark' ? m.app_light_mode() : m.app_dark_mode()}
          </button>
        </div>
      </div>
      <p className="mb-block text-label text-gray-500 dark:text-gray-400">
        {m.app_subtitle()}
      </p>

      {/* Outside the (collapsed by default) "Presetări" section, so the outcome
          is visible the moment the page opens from the gallery. */}
      {presetNotice && (
        <div
          role={presetNotice.tone === 'error' ? 'alert' : 'status'}
          className={`mb-block flex items-start justify-between gap-inner rounded-lg border px-3 py-2 text-label ${
            presetNotice.tone === 'error'
              ? 'border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-300'
              : 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950 dark:text-emerald-200'
          }`}
        >
          <span>{presetNotice.text}</span>
          <button
            type="button"
            onClick={() => setPresetNotice(null)}
            title={m.presets_gallery_dismiss()}
            aria-label={m.presets_gallery_dismiss()}
            className="shrink-0 px-1 leading-none hover:opacity-70"
          >
            ×
          </button>
        </div>
      )}

      <Section title={m.presets_title()} collapsible defaultCollapsed>
        <div className="flex flex-wrap items-end gap-field">
          <FileField
            label={m.presets_load_label()}
            accept=".zip,application/zip,application/json,.json"
            onChange={(files) => handleLoadPresetFile(files?.[0] ?? null)}
          />
        </div>
        {presetError && <p className="text-label text-red-600 dark:text-red-400">{presetError}</p>}
      </Section>

      <div className="my-block">
        <WizardNav
          steps={WIZARD_STEPS}
          current={step}
          onSelect={(id) => setStep(id as WizardStepId)}
          isEnabled={(s) =>
            s.id === 'fundal'
              ? true
              : s.id === 'contur'
                ? backgroundDone
                : s.id === 'date'
                  ? backgroundDone && contourDone
                  : backgroundDone && contourDone && dataSourceDone
          }
          lockedHint={lockedHint}
        />
      </div>

      <div className="grid grid-cols-1 gap-section lg:grid-cols-2">
        <div className="flex flex-col gap-block">
          {step === 'fundal' && (
          <Section title={m.common_settings_title()} frame="top">
            <RadioGroupField<BackgroundSource>
              label={m.common_source_label()}
              value={backgroundSource}
              onChange={handleBackgroundSourceChange}
              options={[
                { value: 'upload', label: m.background_source_upload() },
                { value: 'simple', label: m.background_source_simple() },
                { value: 'generate', label: m.background_source_image() },
              ]}
            />
            {backgroundSource === 'upload' ? (
              // File input and its page picker are tightly related: keep them on
              // one row (the file grows, the page field stays narrow) and only let
              // them wrap when the row genuinely can't fit.
              <div className="flex flex-wrap items-start gap-field">
                <div className="min-w-0 flex-1">
                  {/* Step 1's primary control in "Încarcă PDF" mode — accented so the
                      step reads as "start here". Cosmetic only; see `highlight` in fields.tsx. */}
                  <FileField
                    label={m.background_pdf_label()}
                    accept="application/pdf"
                    onChange={(files) => handleBackgroundFileChange(files?.[0] ?? null)}
                    currentName={backgroundFile?.name}
                    highlight
                  />
                </div>
                {backgroundPageCount > 1 && (
                  <>
                    <div className="min-w-0 flex-1">
                      <RadioGroupField<'single' | 'joined' | 'sequential'>
                        label={m.background_page_mode_label()}
                        value={backgroundPageMode}
                        onChange={(v) => setBgField('backgroundPageMode', v)}
                        options={[
                          { value: 'single', label: m.background_page_mode_single() },
                          { value: 'joined', label: m.background_page_mode_joined({ count: backgroundPageCount }), description: m.background_page_mode_joined_hint() },
                          { value: 'sequential', label: m.background_page_mode_sequential({ count: backgroundPageCount }), description: m.background_page_mode_sequential_hint() },
                        ]}
                      />
                    </div>
                    {backgroundPageMode === 'single' && (
                      <div className="w-28 shrink-0">
                        <NumberField
                          label={m.common_page_label({ count: backgroundPageCount })}
                          value={backgroundPageNumber}
                          onChange={handleBackgroundPageChange}
                        />
                      </div>
                    )}
                  </>
                )}
              </div>
            ) : backgroundSource === 'simple' ? (
              <>
                <LinkedDimensions
                  widthLabel={m.common_width_mm()}
                  heightLabel={m.common_height_mm()}
                  width={simpleBgWidthMm}
                  height={simpleBgHeightMm}
                  onWidth={(v) => setBgField('simpleBgWidthMm', v)}
                  onHeight={(v) => setBgField('simpleBgHeightMm', v)}
                  // No source artwork — lock keeps the ratio currently set.
                  aspect={simpleBgWidthMm / simpleBgHeightMm}
                  locked={lockAspect}
                  onToggleLock={() => setLockAspect((v) => !v)}
                  // Step 1's primary control in "Simplu" mode.
                  highlightWidth
                />
                <ColorField
                  label={m.background_color_label()}
                  value={simpleBgColor}
                  onChange={(v) => setBgField('simpleBgColor', v)}
                  allowNone
                  noneLabel={m.background_no_color()}
                />
              </>
            ) : (
              <>
                <RadioGroupField<GenBgImageSource>
                  label={m.background_image_source_label()}
                  value={genBgImageSource}
                  onChange={(v) => setBgField('genBgImageSource', v)}
                  options={[
                    { value: 'file', label: m.common_source_file() },
                    { value: 'url', label: m.common_source_url() },
                    { value: 'clipboard', label: m.common_source_clipboard() },
                    ...(assetPool ? [{ value: 'library' as const, label: m.common_source_library() }] : []),
                    ...(cameraAvailable ? [{ value: 'camera' as const, label: m.common_source_camera() }] : []),
                  ]}
                />
                {genBgImageSource === 'library' || genBgImageSource === 'camera' ? (
                  <div className="flex items-center gap-inner">
                    <button
                      type="button"
                      onClick={() => setBgOverlay(genBgImageSource)}
                      disabled={genBgLoading}
                      className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      {genBgImageSource === 'library' ? m.background_library_open() : m.background_camera_open()}
                    </button>
                    {genBgImageFile && (
                      <span className="min-w-0 truncate text-hint text-gray-500 dark:text-gray-400">{genBgImageFile.name}</span>
                    )}
                  </div>
                ) : genBgImageSource === 'file' ? (
                  <FileField
                    label={m.background_image_label()}
                    accept="image/png,image/jpeg,image/svg+xml,.svg"
                    onChange={(files) => handleGenBgImageChange(files?.[0] ?? null)}
                    currentName={genBgImageFile?.name}
                    highlight
                  />
                ) : genBgImageSource === 'url' ? (
                  <div className="flex items-end gap-inner">
                    <div className="min-w-0 flex-1">
                      <TextField
                        label={m.background_image_url_label()}
                        value={genBgImageUrl}
                        onChange={(v) => setBgField('genBgImageUrl', v)}
                        placeholder={m.background_url_placeholder()}
                        highlight
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleGenBgUrlLoad}
                      disabled={genBgLoading}
                      className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      {m.common_load()}
                    </button>
                  </div>
                ) : (
                  <div
                    onPaste={handleBackgroundPaste}
                    onDragOver={(e) => {
                      e.preventDefault()
                      setBgPasteZoneDragOver(true)
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) setBgPasteZoneDragOver(false)
                    }}
                    onDrop={handleBackgroundDrop}
                    tabIndex={0}
                    className={
                      'flex flex-col gap-inner rounded border border-dashed p-field focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ' +
                      (bgPasteZoneDragOver
                        ? 'border-blue-500 bg-blue-50 dark:border-blue-400 dark:bg-blue-950/40'
                        : 'border-gray-300 dark:border-gray-600')
                    }
                  >
                    <button
                      type="button"
                      onClick={handlePasteBackgroundFromButton}
                      disabled={genBgLoading}
                      className="self-start rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      {m.background_paste_button()}
                    </button>
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.background_paste_hint()}
                    </p>
                  </div>
                )}
                {background && (
                  <p className="text-hint text-gray-500 dark:text-gray-400">
                    {m.background_stretched_hint()}
                  </p>
                )}
                {genBgSvgTextWarning && (
                  <p className="text-label text-amber-600 dark:text-amber-400">
                    {m.common_svg_text_warning()}
                  </p>
                )}
                {genBgLoading && (
                  <p className="text-label text-gray-500 dark:text-gray-400">{m.background_generating()}</p>
                )}
              </>
            )}
            {backgroundError && <p className="text-label text-red-600 dark:text-red-400">{backgroundError}</p>}
            {backgroundSource === 'upload' && background && (
              <>
                <div className="flex flex-wrap items-baseline gap-x-field gap-y-tight rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-label dark:border-sky-800 dark:bg-sky-950/40">
                  <span className="text-hint font-medium uppercase tracking-wide text-sky-500 dark:text-sky-500">{m.background_detected_dims()}</span>
                  <span className="font-semibold tabular-nums text-sky-700 dark:text-sky-300">
                    {(background.widthPt / MM).toFixed(1)} × {(background.heightPt / MM).toFixed(1)} mm
                  </span>
                  <span className="text-hint text-sky-500 dark:text-sky-600">
                    ({background.widthPt.toFixed(0)} × {background.heightPt.toFixed(0)} pt)
                  </span>
                </div>
                <LinkedDimensions
                  widthLabel={m.common_target_width_mm()}
                  heightLabel={m.common_target_height_mm()}
                  width={bgTargetWidthMm}
                  height={bgTargetHeightMm}
                  onWidth={(v) => setBgField('bgTargetWidthMm', v)}
                  onHeight={(v) => setBgField('bgTargetHeightMm', v)}
                  // Live target ratio (starts at the PDF's detected ratio) so the
                  // lock follows the orientation after a swap or rotation.
                  aspect={bgTargetWidthMm / bgTargetHeightMm}
                  locked={lockAspect}
                  onToggleLock={() => setLockAspect((v) => !v)}
                  onSwap={() => {
                    const w = bgTargetWidthMm
                    setBgField('bgTargetWidthMm', bgTargetHeightMm)
                    setBgField('bgTargetHeightMm', w)
                  }}
                />
                <div className="flex flex-wrap items-center gap-x-field gap-y-inner">
                  <button
                    type="button"
                    onClick={rotateBackground}
                    title={m.background_rotate_pdf_title()}
                    className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    {m.common_rotate_90()}
                  </button>
                  <span className="text-label text-gray-600 dark:text-gray-400">{m.common_rotation_status({ deg: bgRotation })}</span>
                  <CheckboxField label={m.common_flip_x()} checked={bgFlipX} onChange={(v) => flipUploadBackground('x', v)} />
                  <CheckboxField label={m.common_flip_y()} checked={bgFlipY} onChange={(v) => flipUploadBackground('y', v)} />
                </div>
              </>
            )}
            {backgroundSource === 'generate' && background && (
              <>
                <LinkedDimensions
                  widthLabel={m.common_target_width_mm()}
                  heightLabel={m.common_target_height_mm()}
                  width={genBgWidthMm}
                  height={genBgHeightMm}
                  onWidth={(v) => setBgField('genBgWidthMm', v)}
                  onHeight={(v) => setBgField('genBgHeightMm', v)}
                  // Live target ratio (starts at the image's aspect) so the lock
                  // follows the orientation after a swap or rotation.
                  aspect={genBgWidthMm / genBgHeightMm}
                  locked={lockAspect}
                  onToggleLock={() => setLockAspect((v) => !v)}
                  onSwap={() => {
                    const w = genBgWidthMm
                    setBgField('genBgWidthMm', genBgHeightMm)
                    setBgField('genBgHeightMm', w)
                  }}
                />
                <div className="flex flex-wrap items-center gap-x-field gap-y-inner">
                  <button
                    type="button"
                    onClick={rotateBackground}
                    title={m.background_rotate_image_title()}
                    className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    {m.common_rotate_90()}
                  </button>
                  <span className="text-label text-gray-600 dark:text-gray-400">{m.common_rotation_status({ deg: bgRotation })}</span>
                  <CheckboxField label={m.common_flip_x()} checked={bgFlipX} onChange={(v) => setBgField('bgFlipX', v)} />
                  <CheckboxField label={m.common_flip_y()} checked={bgFlipY} onChange={(v) => setBgField('bgFlipY', v)} />
                </div>
                {genBgTransparent && (
                  <>
                    <ColorField
                      label={m.background_transparent_color_label()}
                      value={genBgBackdropColor}
                      onChange={setGenBgBackdropColor}
                      allowNone
                      noneLabel={m.background_transparent_none()}
                      hideWhenNull
                    />
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.background_transparent_hint()}
                    </p>
                  </>
                )}
              </>
            )}
            {background && (
              <div className="flex flex-col gap-inner border-t border-gray-200 pt-field dark:border-gray-700">
                <div className="flex items-center justify-between">
                  <span className="text-label font-medium text-gray-700 dark:text-gray-300">{m.background_positioning()}</span>
                  <CheckboxField label={m.background_nudge_label()} checked={bgNudgeMode} onChange={setBgNudgeMode} />
                </div>
                <div className="grid grid-cols-2 gap-field">
                  <NumberField label={m.common_offset_x_mm()} value={bgOffsetXMm} onChange={(v) => handleBackgroundOffsetChange(v, bgOffsetYMm)} />
                  <NumberField label={m.common_offset_y_mm()} value={bgOffsetYMm} onChange={(v) => handleBackgroundOffsetChange(bgOffsetXMm, v)} />
                </div>
                <NumberField label={m.common_rotation_deg_label()} value={bgSpinDeg} onChange={(v) => setBgField('bgSpinDeg', v)} step={1} />
                <ColorField
                  label={m.background_free_zones_color()}
                  value={bgBackdropColor}
                  onChange={(v) => setBgField('bgBackdropColor', v)}
                  allowNone
                  noneLabel={m.background_free_zones_none()}
                  hideWhenNull
                />
                <p className="text-hint text-gray-500 dark:text-gray-400">
                  {m.background_pan_hint()}
                </p>
              </div>
            )}
          </Section>
          )}

          {step === 'contur' && (
          <Section title={m.common_settings_title()} frame="top">
            {/* An uploaded SVG is converted to a vector PDF on pick
                (handleContourFileChange), so ContourSource stays 'upload' | 'shape'. */}
            <RadioGroupField<ContourSource>
              label={m.common_source_label()}
              value={contourSource}
              onChange={(v) => {
                setContourSvgTextWarning(false)
                handleContourSourceChange(v)
              }}
              options={[
                { value: 'upload', label: m.contour_source_upload() },
                { value: 'shape', label: m.contour_source_shape() },
                { value: 'card', label: m.contour_source_card() },
              ]}
            />

            {contourSource === 'upload' ? (
              <>
                <RadioGroupField<GenBgImageSource>
                  label={m.contour_file_source_label()}
                  value={contourUploadSource}
                  onChange={(v) => setContourField('contourUploadSource', v)}
                  options={[
                    { value: 'file', label: m.common_source_file() },
                    { value: 'url', label: m.common_source_url() },
                    { value: 'clipboard', label: m.common_source_clipboard() },
                  ]}
                />
                {contourUploadSource === 'file' ? (
                  // File input and its page picker share one row (file grows, page
                  // stays narrow, wrapping only when it can't fit) — same as Step 1.
                  <div className="flex flex-wrap items-start gap-field">
                    <div className="min-w-0 flex-1">
                      <FileField
                        label={m.contour_file_label()}
                        accept="application/pdf,image/svg+xml,.svg,image/png,image/jpeg,.png,.jpg,.jpeg"
                        onChange={(files) => handleContourFileChange(files?.[0] ?? null)}
                        currentName={contourTraceImage?.name ?? contourBackgroundFile?.name}
                        highlight
                      />
                    </div>
                    {contourPageCount > 1 && (
                      <div className="w-28 shrink-0">
                        <NumberField
                          label={m.common_page_label({ count: contourPageCount })}
                          value={contourPageNumber}
                          onChange={handleContourPageChange}
                        />
                      </div>
                    )}
                  </div>
                ) : contourUploadSource === 'url' ? (
                  <div className="flex items-end gap-inner">
                    <div className="min-w-0 flex-1">
                      <TextField
                        label={m.contour_url_label()}
                        value={contourUploadUrl}
                        onChange={(v) => setContourField('contourUploadUrl', v)}
                        placeholder={m.contour_url_placeholder()}
                        highlight
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleContourUrlLoad}
                      disabled={contourUrlLoading}
                      className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      {m.common_load()}
                    </button>
                  </div>
                ) : (
                  <div
                    onPaste={handleContourPaste}
                    onDragOver={(e) => {
                      e.preventDefault()
                      setContourPasteZoneDragOver(true)
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) setContourPasteZoneDragOver(false)
                    }}
                    onDrop={handleContourDrop}
                    tabIndex={0}
                    className={
                      'flex flex-col gap-inner rounded border border-dashed p-field focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ' +
                      (contourPasteZoneDragOver
                        ? 'border-blue-500 bg-blue-50 dark:border-blue-400 dark:bg-blue-950/40'
                        : 'border-gray-300 dark:border-gray-600')
                    }
                  >
                    <button
                      type="button"
                      onClick={handleContourPasteFromButton}
                      disabled={contourUrlLoading}
                      className="self-start rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      {m.contour_paste_button()}
                    </button>
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_paste_hint()}
                    </p>
                  </div>
                )}
                {contourUrlLoading && (
                  <p className="text-label text-gray-500 dark:text-gray-400">{m.common_loading()}</p>
                )}
                {contourSvgTextWarning && (
                  <p className="text-label text-amber-600 dark:text-amber-400">
                    {m.common_svg_text_warning()}
                  </p>
                )}
                {contourPageCount > 1 && (
                  <>
                    {/* In 'file' mode the page picker is inline with the file input (above);
                        for URL/Clipboard it stays here so those modes keep page selection. */}
                    {contourUploadSource !== 'file' && (
                      <NumberField
                        label={m.common_page_label({ count: contourPageCount })}
                        value={contourPageNumber}
                        onChange={handleContourPageChange}
                      />
                    )}
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {contourPageAutoPicked
                        ? m.contour_page_auto_hint({ page: contourPageNumber, count: contourPageCount })
                        : m.contour_page_hint({ page: contourPageNumber, count: contourPageCount })}
                    </p>
                  </>
                )}
                {/* Trim-to-path is meaningless for a traced image (the outline already
                    is the drawing's bbox); show it only for a real PDF/SVG upload. */}
                {contourBackgroundFile && !contourTraceImage && (
                  <>
                    <CheckboxField
                      label={m.contour_trim_label()}
                      checked={contourTrimToPath}
                      onChange={handleContourTrimChange}
                    />
                    {contourTrimToPath && (
                      <p className="text-hint text-amber-600 dark:text-amber-500">
                        {m.contour_trim_warning()}
                      </p>
                    )}
                  </>
                )}
                {/* Trace-from-image controls: the outline follows the visible pixels
                    (alpha border); the two knobs feed computeContourInteriorMaskPath. */}
                {contourTraceImage && (
                  <div className="flex flex-col gap-inner rounded border border-gray-200 p-field dark:border-gray-700">
                    <p className="text-label font-medium text-gray-700 dark:text-gray-300">{m.contour_trace_title()}</p>
                    {contourTraceNoAlpha && (
                      <p className="text-hint text-amber-600 dark:text-amber-500">
                        {m.contour_trace_no_alpha()}
                      </p>
                    )}
                    <div className="flex flex-wrap items-start gap-field">
                      <div className="w-40 shrink-0">
                        <NumberField
                          label={m.contour_trace_alpha_label()}
                          value={contourTraceAlpha}
                          onChange={(v) => setContourField('contourTraceAlpha', Math.max(1, Math.min(255, v)))}
                          step={1}
                          min={1}
                          max={255}
                        />
                      </div>
                      <div className="w-40 shrink-0">
                        <NumberField
                          label={m.contour_trace_smooth_label()}
                          value={contourTraceSmooth}
                          onChange={(v) => setContourField('contourTraceSmooth', Math.max(0, Math.min(8, v)))}
                          step={0.25}
                          min={0}
                          max={8}
                        />
                      </div>
                    </div>
                    <CheckboxField
                      label={m.contour_smooth_path_label()}
                      checked={contourSmoothPath}
                      onChange={(v) => setContourField('contourSmoothPath', v)}
                    />
                    <CheckboxField
                      label={m.contour_simplify_path_label()}
                      checked={contourSimplifyPath}
                      onChange={(v) => setContourField('contourSimplifyPath', v)}
                    />
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_refine_path_hint()}
                    </p>
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_trace_hint()}
                    </p>
                  </div>
                )}
              </>
            ) : contourSource === 'card' ? (
              <>
                <p className="text-label text-gray-500 dark:text-gray-400">{m.contour_card_hint()}</p>
                    <CheckboxField
                      label={m.contour_smooth_path_label()}
                      checked={contourSmoothPath}
                      onChange={(v) => setContourField('contourSmoothPath', v)}
                    />
                    <CheckboxField
                      label={m.contour_simplify_path_label()}
                      checked={contourSimplifyPath}
                      onChange={(v) => setContourField('contourSimplifyPath', v)}
                    />
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_refine_path_hint()}
                    </p>
                {!background && (
                  <p className="text-label text-gray-500 dark:text-gray-400">{m.contour_need_card()}</p>
                )}
              </>
            ) : (
              <>
                {/* Shape and its corner controls are tightly related: keep them on
                    one row (fragments are DOM-transparent, so the conditional fields
                    become direct flex children) and only wrap as a last resort. */}
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                  <SelectField
                    label={m.contour_shape_label()}
                    value={shapeKind}
                    options={SHAPE_OPTIONS}
                    onChange={(v) => setContourField('shapeKind', v)}
                    highlight
                  />
                  {shapeKind === 'rounded-rectangle' && (
                    <>
                      <NumberField label={m.contour_corner_radius_label()} value={shapeCornerRadiusMm} onChange={(v) => setContourField('shapeCornerRadiusMm', v)} />
                      <SelectField
                        label={m.contour_corner_orientation_label()}
                        value={shapeCornerOrientation}
                        options={CORNER_ORIENTATION_OPTIONS}
                        onChange={(v) => setContourField('shapeCornerOrientation', v)}
                      />
                    </>
                  )}
                  {shapeKind === 'beveled-rectangle' && (
                    <NumberField label={m.contour_bevel_label()} value={shapeCornerRadiusMm} onChange={(v) => setContourField('shapeCornerRadiusMm', v)} />
                  )}
                  {shapeKind === 'polygon' && (
                    <NumberField label={m.contour_polygon_sides_label()} value={polygonSides} onChange={(v) => setContourField('polygonSides', v)} min={3} step={1} />
                  )}
                  {shapeKind === 'polygon' && (
                    <CheckboxField label={m.contour_star_label()} checked={polygonStar} onChange={(v) => setContourField('polygonStar', v)} />
                  )}
                </div>
                {shapeKind === 'polygon' && polygonStar && (
                  <div className="flex flex-col gap-inner rounded border border-gray-200 p-field dark:border-gray-700">
                    <div className="w-44">
                      <NumberField
                        label={m.contour_star_depth_label()}
                        value={polygonStarInnerRatio > 0 ? polygonStarInnerRatio : starInnerRatio(Math.max(3, Math.round(polygonSides)))}
                        step={0.05}
                        min={0.05}
                        max={0.95}
                        onChange={(v) => {
                          starInnerRatioTouchedRef.current = true
                          setContourField('polygonStarInnerRatio', Math.min(0.95, Math.max(0.05, isFinite(v) ? v : 0.05)))
                        }}
                      />
                    </div>
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_star_depth_hint()}
                    </p>
                    <CheckboxField
                      label={m.contour_star_tips_label()}
                      checked={polygonStarTipsOnly}
                      onChange={setPolygonStarTipsOnly}
                    />
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_star_tips_hint()}
                    </p>
                  </div>
                )}
                {!background && (
                  <p className="text-label text-gray-500 dark:text-gray-400">{m.contour_need_background()}</p>
                )}
                {shapeError && <p className="text-label text-red-600 dark:text-red-400">{shapeError}</p>}
              </>
            )}
            {contourBackgroundError && <p className="text-label text-red-600 dark:text-red-400">{contourBackgroundError}</p>}
            {contourCutDefects && !contourNoSelfIntersect && (
              <p className="text-label text-amber-600 dark:text-amber-400">{m.contour_cut_defects_warning()}</p>
            )}
            {contourBackground && (
              <>
                {/* Native contour size. The "Redesenează" offset never changes the
                    design-size controls below; it only affects the resulting cut,
                    reported as the "Tăiere finală" line under the Redesenează control. */}
                <p className="text-label text-gray-500 dark:text-gray-400">
                  {m.contour_size_status({ w: (contourBackground.widthPt / MM).toFixed(1), h: (contourBackground.heightPt / MM).toFixed(1) })}
                </p>
                {/* Resize / switch dimensions / rotate apply to both the uploaded
                    contour PDF and the generated preset shape (treated alike). */}
                {(contourSource === 'upload' || contourSource === 'shape' || contourSource === 'card') && (
                  <>
                    <LinkedDimensions
                      widthLabel={m.common_target_width_mm()}
                      heightLabel={m.common_target_height_mm()}
                      width={contourTargetWidthMm}
                      height={contourTargetHeightMm}
                      // Editing the target is an explicit resize: stop auto-tracking
                      // the card so a preset shape keeps the user's chosen size.
                      // Editing the target is an explicit resize: stop auto-tracking
                      // the card so a preset shape keeps the user's chosen size. The
                      // offset stays auto-centered (see the effect below) so the
                      // resized shape doesn't jump to the corner.
                      onWidth={(v) => { contourShapeTargetAutoRef.current = false; setContourField('contourTargetWidthMm', v) }}
                      onHeight={(v) => { contourShapeTargetAutoRef.current = false; setContourField('contourTargetHeightMm', v) }}
                      // A preset circle must stay 1:1 — resizing it non-proportionally
                      // would just be an ellipse — so force the lock on (and disable the
                      // toggle + swap). Other shapes use the live target ratio so the
                      // lock follows the orientation after a swap or rotation.
                      aspect={contourSource === 'shape' && shapeKind === 'circle' ? 1 : contourTargetWidthMm / contourTargetHeightMm}
                      locked={(contourSource === 'shape' && shapeKind === 'circle') || contourLockAspect}
                      onToggleLock={() => setContourLockAspect((v) => !v)}
                      lockToggleDisabled={contourSource === 'shape' && shapeKind === 'circle'}
                      // A preset shape can't exceed the background: cap each target at
                      // the available card size (the same bound the effective-size math
                      // already enforces, now reflected in the inputs).
                      maxWidth={contourSource === 'shape' ? contourAvailWidthMm : undefined}
                      maxHeight={contourSource === 'shape' ? contourAvailHeightMm : undefined}
                      onSwap={contourSource === 'shape' && shapeKind === 'circle' ? undefined : () => {
                        contourShapeTargetAutoRef.current = false
                        const w = contourTargetWidthMm
                        setContourField('contourTargetWidthMm', contourTargetHeightMm)
                        setContourField('contourTargetHeightMm', w)
                      }}
                    />
                    {/* When Redesenează is active these fields still hold the base
                        (design) outline, not the offset cut — say so and point to the
                        "Tăiere finală" line below, so the two numbers don't read as a
                        mismatch. */}
                    {contourRedrawActive && (
                      <p className="text-hint text-gray-500 dark:text-gray-400">
                        {m.contour_redraw_base_hint({ offset: `${contourRedrawMm > 0 ? '+' : ''}${contourRedrawMm}` })}
                      </p>
                    )}
                    <div className="flex items-center gap-field">
                      <button
                        type="button"
                        onClick={rotateContour}
                        title={m.contour_rotate_title()}
                        className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                      >
                        {m.common_rotate_90()}
                      </button>
                      <span className="text-label text-gray-600 dark:text-gray-400">{m.common_rotation_status({ deg: contourRotation })}</span>
                    </div>
                    <NumberField label={m.common_rotation_deg_label()} value={contourSpinDeg} onChange={(v) => setContourField('contourSpinDeg', v)} step={1} />
                  </>
                )}
                {/* "Redesenează": equidistant offset of the cut outline, applied to
                    both sources. Positive grows it outward (bleed), negative shrinks
                    it inward (safety margin). */}
                <NumberField
                  label={m.contour_redraw_label()}
                  value={contourRedrawMm}
                  step={0.5}
                  onChange={(v) => setContourField('contourRedrawMm', isFinite(v) ? v : 0)}
                />
                {/* The effective cut size produced by the offset above — the result of
                    Redesenează, shown right under it (emphasised, not a muted hint). */}
                {contourRedrawActive && (
                  <p className="text-label font-medium text-amber-600 dark:text-amber-400">
                    {m.contour_final_cut({ w: activeContourWidthMm.toFixed(1), h: activeContourHeightMm.toFixed(1) })}
                  </p>
                )}
                <p className="text-hint text-gray-500 dark:text-gray-400">
                  {m.contour_redraw_hint()}
                </p>
                {/* Only meaningful for the paths we generate: the traced outline and the
                    Redesenează offset (both can self-intersect). */}
                {(contourTraceImage || contourRedrawMm !== 0) && (
                  <>
                    <CheckboxField
                      label={m.contour_no_self_intersect_label()}
                      checked={contourNoSelfIntersect}
                      onChange={(v) => setContourField('contourNoSelfIntersect', v)}
                    />
                    <p className="text-hint text-gray-500 dark:text-gray-400">
                      {m.contour_no_self_intersect_hint()}
                    </p>
                  </>
                )}
                {contourOffsetMaxXMm > 0 || contourOffsetMaxYMm > 0 ? (
                  <>
                    <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                      <NumberField
                        label={m.contour_offset_x_range_label({ min: contourOffsetMinXMm.toFixed(1), max: contourOffsetMaxXMm.toFixed(1) })}
                        value={clampedContourOffsetXMm}
                        // A nudge sets a relative position that's then preserved
                        // proportionally across later resizes (see the effect above).
                        onChange={(v) => setContourField('contourOffsetXMm', Math.min(Math.max(contourOffsetMinXMm, v), contourOffsetMaxXMm))}
                      />
                      <NumberField
                        label={m.contour_offset_y_range_label({ min: contourOffsetMinYMm.toFixed(1), max: contourOffsetMaxYMm.toFixed(1) })}
                        value={clampedContourOffsetYMm}
                        onChange={(v) => setContourField('contourOffsetYMm', Math.min(Math.max(contourOffsetMinYMm, v), contourOffsetMaxYMm))}
                      />
                    </div>
                    {/* Snap the contour to the centre of its available room on each
                        axis: the midpoint of [min, max] (0 for a centred full-card
                        shape, (card − contour)/2 for a resized/corner-anchored one). */}
                    <div className="flex flex-wrap items-center gap-field">
                      <span className="text-label text-gray-600 dark:text-gray-400">{m.contour_center_label()}</span>
                      <button
                        type="button"
                        onClick={() => setContourField('contourOffsetXMm', (contourOffsetMinXMm + contourOffsetMaxXMm) / 2)}
                        disabled={!(contourOffsetMaxXMm > contourOffsetMinXMm)}
                        title={m.contour_center_h_title()}
                        className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                      >
                        {m.contour_center_h()}
                      </button>
                      <button
                        type="button"
                        onClick={() => setContourField('contourOffsetYMm', (contourOffsetMinYMm + contourOffsetMaxYMm) / 2)}
                        disabled={!(contourOffsetMaxYMm > contourOffsetMinYMm)}
                        title={m.contour_center_v_title()}
                        className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                      >
                        {m.contour_center_v()}
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="text-label text-gray-500 dark:text-gray-400">
                    {m.contour_no_offset_room()}
                  </p>
                )}
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                  <NumberField label={m.common_opacity_label()} value={contourOpacity} onChange={(v) => setContourField('contourOpacity', v)} step={0.1} min={0} max={1} />
                  <SelectField
                    label={m.contour_blend_label()}
                    value={contourBlendMode}
                    options={BLEND_MODES.map((mode) => ({ value: mode, label: mode }))}
                    onChange={(v) => setContourField('contourBlendMode', v)}
                  />
                </div>
                {/* Preview-only aid: dims the background outside the cut so the
                    user sees what the contour keeps. Doesn't change the output. */}
                <CheckboxField
                  label={m.contour_dim_exterior_label()}
                  checked={dimContourExterior}
                  onChange={(v) => setContourField('dimContourExterior', v)}
                />
                {/* Preview-only aid: pulses a highlight outline around the cut-line so
                    it stands out on a busy background. Doesn't change the output. */}
                <CheckboxField
                  label={m.contour_pulse_label()}
                  checked={pulseContour}
                  onChange={(v) => setContourField('pulseContour', v)}
                />

              </>
            )}
          </Section>
          )}

          {step === 'aspect' && (
          <>
          <Section title={m.words_sample_title()} frame="top">
            {/* Step 4's primary control: the pills below auto-select "Cod 1" on entry,
                so this is the first field the user actually edits. */}
            <TextField
              label={m.words_sample_label({ separator: describeSeparator(codeSeparator) })}
              value={sampleTextDisplay}
              onChange={(v) => handleSampleTextChange(v, codeSeparator)}
              highlight
            />
            <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
              <NumberField label={m.words_margin_label()} value={safeMarginMm} onChange={(v) => setStyleField('safeMarginMm', v)} />
              <NumberField label={m.words_contour_inset_label()} value={contourInsetMm} onChange={(v) => setStyleField('contourInsetMm', v)} min={0} step={0.5} />
            </div>
            <p className="text-label text-gray-500 dark:text-gray-400">
              {m.words_contour_inset_hint()}
            </p>
            {fontsError && <p className="text-label text-red-600 dark:text-red-400">{fontsError}</p>}
            {fontsNotice && <p className="text-label text-amber-600 dark:text-amber-400">{fontsNotice}</p>}
          </Section>

          <Section title={m.common_settings_title()} frame="top">
            <div className="flex flex-wrap gap-inner">
              {words.map((word, index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => setSelectedIndex(index)}
                  className={`rounded-full px-3 py-1 text-label font-medium ${
                    selectedIndex === index
                      ? 'bg-blue-600 text-white'
                      : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
                  }`}
                >
                  {word.text || m.words_word_n({ n: index + 1 })}
                </button>
              ))}
            </div>

            {selected && selectedIndex !== null && (
              <div className="flex flex-col gap-field border-t border-gray-200 pt-field dark:border-gray-700">
              {/* Text or QR. Everything below (position, colour, background) applies to
                  both; only the typography/QR block above the fold swaps out. */}
              <div className="w-56">
                <SelectField<CodeKind>
                  label={m.words_kind_label()}
                  value={selected.kind}
                  options={[
                    { value: 'text', label: m.words_kind_text() },
                    { value: 'qr', label: m.words_kind_qr() },
                    { value: 'barcode', label: m.words_kind_barcode() },
                  ]}
                  onChange={(v) => updateWord(selectedIndex, { kind: v })}
                />
              </div>
              {isSymbolKind(selected.kind) && (
              <Section title={selected.kind === 'qr' ? m.words_qr_title() : m.words_barcode_title()} collapsible>
                {selected.kind === 'qr' ? (
                  <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                    <NumberField
                      label={m.words_qr_size_label()}
                      value={selected.qrSizeMm}
                      onChange={(v) => updateWord(selectedIndex, { qrSizeMm: v })}
                      step={0.5}
                      min={0}
                    />
                    <SelectField<QrEcc>
                      label={m.words_qr_ecc_label()}
                      value={selected.qrEcc}
                      options={QR_ECC_LEVELS.map((level) => ({ value: level, label: level }))}
                      onChange={(v) => updateWord(selectedIndex, { qrEcc: v })}
                    />
                  </div>
                ) : (
                  <>
                    <SelectField<Symbology>
                      label={m.words_barcode_symbology_label()}
                      value={selected.symbology}
                      options={SYMBOLOGIES.map((sym) => ({ value: sym, label: m[`words_symbology_${sym}`]() }))}
                      onChange={(v) => updateWord(selectedIndex, { symbology: v })}
                    />
                    <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                      <NumberField
                        label={m.words_barcode_width_label()}
                        value={selected.barcodeWidthMm}
                        onChange={(v) => updateWord(selectedIndex, { barcodeWidthMm: v })}
                        step={0.5}
                        min={0}
                      />
                      <NumberField
                        label={m.words_barcode_height_label()}
                        value={selected.barcodeHeightMm}
                        onChange={(v) => updateWord(selectedIndex, { barcodeHeightMm: v })}
                        step={0.5}
                        min={0}
                      />
                    </div>
                  </>
                )}
                {/* The payload template applies to both symbol kinds. */}
                <TextField
                  label={m.words_qr_template_label()}
                  value={selected.payloadTemplate}
                  placeholder={`https://exemplu.ro/v?c=${QR_CODE_PLACEHOLDER}`}
                  onChange={(v) => updateWord(selectedIndex, { payloadTemplate: v })}
                />
                <p className="text-label text-gray-500 dark:text-gray-400">
                  {m.words_qr_template_help({ placeholder: QR_CODE_PLACEHOLDER })}
                </p>
                {moduleMm !== null && moduleMm < minModuleMm && (
                  <p className="text-label text-amber-600 dark:text-amber-400">
                    {selected.kind === 'qr'
                      ? m.words_qr_module_warning({ module: moduleMm.toFixed(2), min: minModuleMm.toFixed(2) })
                      : m.words_barcode_narrow_warning({ module: moduleMm.toFixed(2), min: minModuleMm.toFixed(2) })}
                  </p>
                )}
                {/* The symbology refused the *sample* code. The reason the encoder
                    gives is English (it comes from Rust, which has no locale), so the
                    panel says it in the app's language; the verbatim reason still
                    reaches the per-row CSV in the result panel. */}
                {symbolError !== null && (
                  <p className="text-label text-amber-600 dark:text-amber-400">
                    {selected.kind === 'qr'
                      ? m.words_qr_too_long()
                      : m.words_barcode_invalid({
                          code: selected.text,
                          symbology: m[`words_symbology_${selected.symbology}`](),
                        })}
                  </p>
                )}
                {/* Distinct from the error above: that one is about the *sample* code,
                    this one about every code the source will generate. */}
                {symbologyMismatch !== null && (
                  <p className="text-label text-amber-600 dark:text-amber-400">
                    {m.words_barcode_source_mismatch({
                      symbology: m[`words_symbology_${selected.symbology}`](),
                      need: String(symbologyMismatch.needDigits),
                    })}
                  </p>
                )}
              </Section>
              )}
              {selected.kind === 'text' && (
              <Section title={m.words_typography_title()} collapsible>
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                <NumberField label={m.words_font_size_label()} value={selected.fontSizePt} onChange={(v) => updateWord(selectedIndex, { fontSizePt: v })} />
                <NumberField label={m.words_char_spacing_label()} value={selected.charSpacingPt} onChange={(v) => updateWord(selectedIndex, { charSpacingPt: v })} step={0.1} />
                </div>
                <div className="w-full">
                  <RadioGroupField<FontSource>
                    label={m.words_font_source_label()}
                    value={fontSources[selectedIndex]}
                    onChange={(v) => handleWordFontSourceChange(selectedIndex, v)}
                    options={[
                      { value: 'google', label: m.fonts_google_font_label() },
                      { value: 'custom', label: m.words_font_custom() },
                    ]}
                  />
                  <div className="mt-inner">
                    {fontSources[selectedIndex] === 'google' ? (
                      <Suspense fallback={null}>
                        <GoogleFontPicker
                          key={selectedIndex}
                          value={googleFontSelections[selectedIndex]}
                          onChange={(selection, font) => handleWordGoogleFontChange(selectedIndex, selection, font)}
                        />
                      </Suspense>
                    ) : (
                      <>
                        <FileField
                          key={selectedIndex}
                          label={m.words_font_file_label()}
                          accept=".ttf,.otf,font/ttf,font/otf"
                          onChange={(files) => handleWordFontFileChange(selectedIndex, files?.[0] ?? null)}
                        />
                        {fonts[selectedIndex] && (
                          <p className="mt-tight text-label text-gray-500 dark:text-gray-400">{fonts[selectedIndex]?.fileName}</p>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </Section>
              )}
              <Section title={m.words_position_title()} collapsible>
                {canJoinPrevious(words, selectedIndex) && (
                  <>
                    <CheckboxField
                      label={m.words_join_prev_label()}
                      checked={selected.joinPrev}
                      onChange={(v) => updateWord(selectedIndex, { joinPrev: v })}
                    />
                    <p className="text-label text-gray-500 dark:text-gray-400">
                      {continuesPrevious(words, selectedIndex) ? m.words_join_prev_active_help() : m.words_join_prev_help()}
                    </p>
                  </>
                )}
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                <SelectField<Align | 'custom'>
                  label={m.words_halign_label()}
                  warning={selected.xMm !== null && !selected.align.startsWith('contour-') ? m.words_overflow_warning() : undefined}
                  value={selected.align.startsWith('contour-') ? selected.align : selected.xMm !== null ? 'custom' : selected.align}
                  onChange={(v) => {
                    if (v === 'custom') {
                      // Freeze at the current on-screen position and drop any contour mode.
                      const xMm = selected.xMm ??
                        (effectiveCardWidthMm > 0
                          ? horizontalAlignXMm(selected.align, selected, fontFamilyForWord(fonts, selectedIndex), effectiveCardWidthMm, safeMarginMm, contourAlignRect, contourInsetMm)
                          : 0)
                      updateWord(selectedIndex, { align: baseAlign(selected.align), xMm })
                    } else if (v.startsWith('contour-')) {
                      // Contour modes resolve to an explicit xMm (kept in sync by the effect).
                      const xMm = effectiveCardWidthMm > 0
                        ? horizontalAlignXMm(v, selected, fontFamilyForWord(fonts, selectedIndex), effectiveCardWidthMm, safeMarginMm, contourAlignRect, contourInsetMm)
                        : 0
                      updateWord(selectedIndex, { align: v, xMm })
                    } else {
                      updateWord(selectedIndex, { align: v, xMm: null })
                    }
                  }}
                  options={[
                    { value: 'left', label: m.words_align_left() },
                    { value: 'center', label: m.words_align_center() },
                    { value: 'right', label: m.words_align_right() },
                    ...(contourAlignRect || selected.align.startsWith('contour-')
                      ? ([
                          { value: 'contour-left', label: m.words_align_contour_left() },
                          { value: 'contour-center', label: m.words_align_contour_center() },
                          { value: 'contour-right', label: m.words_align_contour_right() },
                        ] as const)
                      : []),
                    { value: 'custom', label: m.words_align_custom() },
                  ]}
                />
                <SelectField<VAlign>
                  label={m.words_valign_label()}
                  warning={selected.valign === 'custom' ? m.words_overflow_warning() : undefined}
                  value={selected.valign}
                  onChange={(v) =>
                    updateWord(selectedIndex, {
                      valign: v,
                      yMm: background
                        ? verticalAlignYMm(
                            v,
                            selected,
                            fontFamilyForWord(fonts, selectedIndex),
                            background.heightPt / MM,
                            safeMarginMm,
                            contourAlignRect,
                            contourInsetMm,
                          )
                        : selected.yMm,
                    })
                  }
                  options={[
                    { value: 'top', label: m.words_valign_top() },
                    { value: 'middle', label: m.words_valign_middle() },
                    { value: 'bottom', label: m.words_valign_bottom() },
                    ...(contourAlignRect || selected.valign.startsWith('contour-')
                      ? ([
                          { value: 'contour-top', label: m.words_valign_contour_top() },
                          { value: 'contour-middle', label: m.words_valign_contour_middle() },
                          { value: 'contour-bottom', label: m.words_valign_contour_bottom() },
                        ] as const)
                      : []),
                    { value: 'custom', label: m.words_align_custom() },
                  ]}
                />
                <NumberField label={m.words_y_label()} value={selected.yMm} onChange={(v) => updateWord(selectedIndex, { yMm: v, valign: 'custom' })} />
                <NumberField
                  label={m.words_x_label()}
                  value={selected.xMm ?? NaN}
                  onChange={(v) => updateWord(selectedIndex, { xMm: Number.isNaN(v) ? null : v })}
                />
                </div>
              </Section>
              <Section title={m.words_style_title()} collapsible defaultCollapsed>
                <ColorField
                  label={m.words_text_color_label()}
                  value={selected.color}
                  onChange={(v) => {
                    setStyleField('autoTextColor', false)
                    updateWord(selectedIndex, { color: v ?? '0:0:0:1' })
                  }}
                />
                {/* Opacity, blend mode and rotation are tightly related: a small
                    min-width floor keeps them sharing one row and wrapping only as
                    a last resort when the column is too narrow. */}
                <div className="flex flex-wrap gap-field [&>*]:min-w-24 [&>*]:flex-1">
                  <NumberField
                    label={m.words_opacity_label()}
                    value={selected.opacity}
                    onChange={(v) => updateWord(selectedIndex, { opacity: v })}
                    step={0.1}
                    min={0}
                    max={1}
                  />
                  <SelectField
                    label={m.words_text_blend_label()}
                    value={selected.blendMode}
                    options={BLEND_MODES.map((mode) => ({ value: mode, label: mode }))}
                    onChange={(v) => updateWord(selectedIndex, { blendMode: v })}
                  />
                  <NumberField label={m.common_rotation_deg_label()} value={selected.rotationDeg} onChange={(v) => updateWord(selectedIndex, { rotationDeg: v })} />
                </div>
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                  <CheckboxField label={m.common_flip_x()} checked={selected.flipX} onChange={(v) => updateWord(selectedIndex, { flipX: v })} />
                  <CheckboxField label={m.common_flip_y()} checked={selected.flipY} onChange={(v) => updateWord(selectedIndex, { flipY: v })} />
                </div>
              </Section>
              <Section title={m.words_bg_title()} collapsible defaultCollapsed>
                <ColorField
                  label={m.words_bg_title()}
                  value={selected.background}
                  allowNone
                  onChange={(v) => updateWord(selectedIndex, { background: v })}
                />
                {/* Padding is a global text-background style (applies to every code's
                    background), not per-word — hence setStyleField, not updateWord. Shown
                    always so it's discoverable, though it only has effect once a background
                    color is set. */}
                <div className="w-44">
                  <NumberField label={m.words_bg_padding_label()} value={backgroundPaddingMm} onChange={(v) => setStyleField('backgroundPaddingMm', v)} />
                </div>
                {selected.background !== null && (
                  // Width, transparency and blend mode are tightly related: a small
                  // min-width floor keeps them sharing one row and wrapping only as
                  // a last resort when the column is too narrow.
                  <div className="flex flex-wrap gap-field [&>*]:min-w-24 [&>*]:flex-1">
                    <NumberField
                      label={m.words_bg_width_label()}
                      value={selected.backgroundWidthMm ?? NaN}
                      onChange={(v) => updateWord(selectedIndex, { backgroundWidthMm: Number.isNaN(v) ? null : v })}
                    />
                    <NumberField label={m.common_opacity_label()} value={selected.backgroundAlpha} onChange={(v) => updateWord(selectedIndex, { backgroundAlpha: v })} step={0.1} min={0} max={1} />
                    {/* Blend-mode select hugs its content (min-content) instead of
                        stretching, so the two number fields take the extra width.
                        `!` overrides the row's `[&>*]:flex-1 [&>*]:min-w-24`. */}
                    <div className="w-min !min-w-0 !flex-none">
                      <SelectField
                        label={m.words_bg_blend_label()}
                        value={selected.backgroundBlendMode}
                        options={BLEND_MODES.map((mode) => ({ value: mode, label: mode }))}
                        onChange={(v) => updateWord(selectedIndex, { backgroundBlendMode: v })}
                      />
                    </div>
                  </div>
                )}
              </Section>
              {/* Glyph outline: text only. Stroking a QR's module edges just fattens
                  them and costs the symbol its scannability, so the generator ignores
                  `text_contour_colors` for a QR (see src/generate/cards.rs). */}
              {selected.kind === 'text' && (
              <Section title={m.words_outline_title()} collapsible defaultCollapsed>
                <ColorField
                  label={m.words_outline_title()}
                  value={selected.contourColor}
                  allowNone
                  noneLabel={m.words_outline_none()}
                  onChange={(v) => updateWord(selectedIndex, { contourColor: v })}
                />
                {selected.contourColor !== null && (
                  <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                    <NumberField label={m.words_outline_width_label()} value={selected.contourWidthMm} onChange={(v) => updateWord(selectedIndex, { contourWidthMm: v })} />
                    <SelectField
                      label={m.words_outline_blend_label()}
                      value={selected.contourBlendMode}
                      options={BLEND_MODES.map((mode) => ({ value: mode, label: mode }))}
                      onChange={(v) => updateWord(selectedIndex, { contourBlendMode: v })}
                    />
                  </div>
                )}
              </Section>
              )}
              </div>
            )}
          </Section>
          </>
          )}

          {step === 'date' && (
          <Suspense fallback={null}>
          <CodeSourceSection
            dataMode={codeDataMode}
            onDataModeChange={handleCodeDataModeChange}
            onCsvUpload={(f) => void handleCsvUpload(f)}
            uploadFileName={uploadedRawFile?.name}
            uploadRowCount={uploadedCsvRowCount}
            uploadTotalRows={uploadedRows.length}
            uploadInfo={uploadedCsvInfo}
            uploadWarnings={uploadedCsvWarnings}
            skipFirst={codeSkipFirst}
            skipLast={codeSkipLast}
            onSkipChange={handleUploadSkipChange}
            skippedPreview={displaySkippedPreview}
            rowCount={codeRowCount}
            onRowCountChange={handleCodeRowCountChange}
            totalRows={codeTotalRows}
            maxGroupRows={codeMaxGroupRows}
            hasLeader={codeHasLeader}
            separator={codeSeparator}
            onSeparatorChange={handleCodeSeparatorChange}
            columns={codeColumns}
            onColumnsChange={handleCodeColumnsChange}
            leaderFileName={leaderFileName}
            leaderFileRows={leaderRows.length}
            leaderSkipFirst={leaderSkipFirst}
            leaderSkipLast={leaderSkipLast}
            leaderBadCounts={leaderBadCounts}
            leaderImportError={leaderImportError}
            onLeaderFileLoad={(f) => void handleLeaderFileLoad(f)}
            onLeaderSkipChange={handleLeaderSkipChange}
            fieldPieces={widestUploadedRow}
            fieldMerges={codeFieldMerges}
            onFieldMergesChange={handleUploadFieldMergesChange}
            singleFieldPerRow={codeSingleField}
            onSingleFieldPerRowChange={handleSingleFieldChange}
            onGenerate={handleGenerateCsv}
            preview={displayPreview}
            previewShown={codeCsvPreview.shown}
            downloadUrl={codeDataMode === 'generate' ? codeCsvUrl : null}
            progress={codeCsvProgress}
            stale={codeCsvStale}
            pulseGenerate={codeRowCountDirty || codeCsvUrl === null}
            blocked={codeUniquenessImpossible}
            duplicates={codeDataMode === 'generate' ? codeCsvDuplicates : null}
          />
          </Suspense>
          )}

          {step === 'generare' && (
          <>
          {!generateUnlocked && (
            <Section title={m.quote_title()}>
              <p className="text-label text-gray-600 dark:text-gray-400">
                {m.quote_hint()}
              </p>
              <button
                type="button"
                onClick={() => void handleRequestQuote()}
                className="self-start rounded-lg bg-blue-600 px-4 py-2 text-label font-medium text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600"
              >
                {m.quote_download_button()}
              </button>
              {quoteError && <p className="text-label text-red-600 dark:text-red-400">{quoteError}</p>}
              <p className="text-label text-gray-600 dark:text-gray-400">
                {m.quote_after_download_before()}{' '}
                <a
                  href={`mailto:braila.gabriel@gmail.com?subject=${encodeURIComponent(m.quote_email_subject())}&body=${encodeURIComponent(m.quote_email_body())}`}
                  className="text-blue-600 underline hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300"
                >
                  {m.quote_email_link()}
                </a>{' '}
                {m.quote_after_download_after()}
              </p>
            </Section>
          )}

          <Section title={m.common_settings_title()} frame="top">
            {!generateUnlocked ? (
              <>
                <TextField label={m.generate_password_label()} type="password" value={passwordInput} onChange={setPasswordInput} highlight />
                <button
                  type="button"
                  onClick={handleUnlock}
                  className="self-start rounded-lg bg-blue-600 px-4 py-2 text-label font-medium text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600"
                >
                  {m.generate_unlock()}
                </button>
                {passwordError && <p className="text-label text-red-600 dark:text-red-400">{passwordError}</p>}
              </>
            ) : (
              <>
            <RadioGroupField<Mode>
              label={m.generate_what_label()}
              value={mode}
              onChange={setMode}
              options={[
                { value: 'print', label: m.generate_mode_print(), description: m.generate_mode_print_desc() },
                { value: 'contour', label: m.generate_mode_contour(), description: m.generate_mode_contour_desc() },
                { value: 'both', label: m.generate_mode_both(), description: m.generate_mode_both_desc() },
              ]}
              highlight
            />

            {/* No-cut mode skips imposition, so the host-sheet/circle fields are ignored. */}
            {!pageOptions.noCut && (
              <>
                <p className="text-label font-medium text-gray-700 dark:text-gray-300">{m.generate_page_layout()}</p>
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                  <NumberField label={m.generate_page_width()} value={pageOptions.hostWidthMm} onChange={(v) => setPageOption('hostWidthMm', v)} />
                  <NumberField label={m.generate_page_height()} value={pageOptions.hostHeightMm} onChange={(v) => setPageOption('hostHeightMm', v)} />
                  <NumberField label={m.common_offset_x_mm()} value={pageOptions.offsetXMm} onChange={(v) => setPageOption('offsetXMm', Math.max(0, v))} />
                  <NumberField label={m.common_offset_y_mm()} value={pageOptions.offsetYMm} onChange={(v) => setPageOption('offsetYMm', Math.max(0, v))} />
                  <NumberField label={m.generate_circle_diameter()} value={pageOptions.circleDiameterMm} onChange={(v) => setPageOption('circleDiameterMm', v)} />
                </div>
                {/* Cutting tolerances. They sit beside the gutter because that is the
                    other half of the distance they measure, and they drive only the
                    warnings below — never the generated PDF. */}
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                  <NumberField label={m.generate_min_cut_distance()} value={minCutDistanceMm}
                    onChange={(v) => setStyleField('minCutDistanceMm', Math.max(0, v))} min={0} step={0.5} />
                  <NumberField label={m.generate_bleed()} value={bleedMm}
                    onChange={(v) => setStyleField('bleedMm', Math.max(0, v))} min={0} step={0.5} />
                </div>
              </>
            )}

            <p className="text-label font-medium text-gray-700 dark:text-gray-300">{m.generate_options()}</p>
            <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
              <CheckboxField
                label={m.generate_no_cut()}
                checked={pageOptions.noCut}
                onChange={(v) => setPageOption('noCut', v)}
              />
              {/* "Combină paginile" overlays the contour onto the print pages, so it's
                  meaningless without a print output (Contur mode) and in no-cut mode. */}
              {needsPrintInput && !pageOptions.noCut && (
                <CheckboxField label={m.generate_combine()} checked={pageOptions.combine} onChange={(v) => setPageOption('combine', v)} />
              )}
              {/* "Nu printa codurile" renders the print PDF without code text (same
                  imposition, backgrounds only), so it needs a print output. */}
              {needsPrintInput && (
                <CheckboxField label={m.generate_no_codes()} checked={pageOptions.noCodes} onChange={(v) => setPageOption('noCodes', v)} />
              )}
              {/* "Neimprimabil": the print PDF shows on screen but prints blank pages. The cut
                  PDF is never affected, so it needs a print output (like "Nu printa codurile"). */}
              {needsPrintInput && (
                <CheckboxField label={m.generate_unprintable()} checked={pageOptions.unprintable} onChange={(v) => setPageOption('unprintable', v)} />
              )}
              {/* "Minimal" crops the generated page down to the contour box (needs a contour). */}
              <CheckboxField label={m.generate_minimal()} checked={pageOptions.minimal} onChange={(v) => setPageOption('minimal', v)} />
              {/* "Contur Dreptunghi" emits plain rectangles instead of the optimized grid
                  lines — only for a rectangle contour in a contour-producing mode. */}
              {needsContourInput && contourSource === 'shape' && shapeKind === 'rectangle' && (
                <CheckboxField label={m.generate_rectangle_contour()} checked={rectangleContour} onChange={(v) => setContourField('rectangleContour', v)} />
              )}
              {/* The contour PDF omits the registration circles by default (they're print
                  marks, not cut lines); "Desenează cercurile de reglaj" adds them back. The
                  imposition is the same either way, so it only makes sense when a contour is
                  produced — and in "Non-decupare" there are no circles at all. */}
              {needsContourInput && !pageOptions.noCut && (
                <CheckboxField label={m.generate_draw_circles()} checked={pageOptions.drawCircles} onChange={(v) => setPageOption('drawCircles', v)} />
              )}
              {/* "Corectare depășire" shrinks overflowing code text in the print
                  output, so it needs a print output (like "Nu printa codurile"). */}
              {needsPrintInput && (
                <CheckboxField
                  label={m.generate_correct_overflow()}
                  checked={correctOverflow}
                  onChange={(v) => setStyleField('correctOverflow', v)}
                />
              )}
              <CheckboxField label={m.generate_debug()} checked={pageOptions.debug} onChange={(v) => setPageOption('debug', v)} />
              {needsContourInput && (
                <CheckboxField label={m.generate_measure_paths()} checked={pageOptions.measurePaths} onChange={(v) => setPageOption('measurePaths', v)} />
              )}
            </div>
            {needsPrintInput && pageOptions.unprintable && (
              <p className="-mt-tight text-label text-gray-500 dark:text-gray-400">{m.generate_unprintable_hint()}</p>
            )}
            {needsPrintInput && correctOverflow && (
              <div className="-mt-tight flex flex-col gap-inner border-l-2 border-gray-200 pl-3 dark:border-gray-700">
                <p className="text-label text-gray-500 dark:text-gray-400">
                  {m.generate_overflow_hint()}
                </p>
                <NumberField
                  label={m.generate_min_font()}
                  value={minFontSizePt}
                  onChange={(v) => setStyleField('minFontSizePt', v)}
                  min={1}
                  step={0.5}
                />
                <RadioGroupField<'per-code' | 'column'>
                  label={m.generate_shrink_apply()}
                  value={overflowCorrectionMode}
                  onChange={(v) => setStyleField('overflowCorrectionMode', v)}
                  options={[
                    { value: 'per-code', label: m.generate_shrink_per_code() },
                    { value: 'column', label: m.generate_shrink_per_column() },
                  ]}
                />
              </div>
            )}
            {pageOptions.noCut && (
              <p className="text-label text-gray-600 dark:text-gray-400">
                {m.generate_no_cut_hint()}
              </p>
            )}

            {noCutOffsetEnlargesPage && (
              <p className="text-label text-amber-600 dark:text-amber-400">
                {m.generate_no_cut_offset({ x: pageOptions.offsetXMm.toFixed(1), y: pageOptions.offsetYMm.toFixed(1) })}{' '}
                <button
                  type="button"
                  className="underline hover:no-underline"
                  onClick={() => {
                    setPageOption('offsetXMm', 0)
                    setPageOption('offsetYMm', 0)
                  }}
                >
                  {m.generate_no_cut_offset_reset()}
                </button>
              </p>
            )}

            {bgExceedsSheet && (
              <p className="text-label text-amber-600 dark:text-amber-400">
                {m.generate_bg_exceeds({ bgW: effectiveCardWidthMm.toFixed(1), bgH: effectiveCardHeightMm.toFixed(1), pageW: pageOptions.hostWidthMm.toFixed(1), pageH: pageOptions.hostHeightMm.toFixed(1) })}
              </p>
            )}

            {cutExceedsSheet && (
              <p className="text-label text-amber-600 dark:text-amber-400">
                {m.generate_cut_exceeds({ w: contourFitWidthMm.toFixed(1), h: contourFitHeightMm.toFixed(1), cw: Math.max(0, cuttableWidthMm).toFixed(1), ch: Math.max(0, cuttableHeightMm).toFixed(1) })}
              </p>
            )}

            {contourCappedToFit && (
              <p className="text-label text-amber-600 dark:text-amber-400">
                {m.generate_contour_capped({
                  bgW: effectiveCardWidthMm.toFixed(1),
                  bgH: effectiveCardHeightMm.toFixed(1),
                  reason: Math.abs(cappedContourSpinDeg - contourSpinDeg) > 1e-3
                    ? m.generate_capped_spin({ capped: cappedContourSpinDeg.toFixed(0), requested: contourSpinDeg.toFixed(0) })
                    : m.generate_capped_size(),
                })}
              </p>
            )}

            {cutsTooClose && (
              <p className="text-label text-amber-600 dark:text-amber-400">
                {m.generate_cuts_too_close({
                  d: tightestCut.cutToCutMm.toFixed(1),
                  min: minCutDistanceMm.toFixed(1),
                })}
              </p>
            )}

            {backgroundMissesBleed && (
              <p className="text-label text-amber-600 dark:text-amber-400">
                {m.generate_background_no_bleed({ bleed: bleedMm.toFixed(1) })}
              </p>
            )}

            {needsContourInput && pageOptions.measurePaths && (
              <>
                <p className="text-label font-medium text-gray-700 dark:text-gray-300">{m.generate_cutting_time()}</p>
                <div className="flex flex-wrap gap-field [&>*]:min-w-40 [&>*]:flex-1">
                  <NumberField label={m.generate_cutting_speed()} value={pageOptions.cuttingSpeedMmS} onChange={(v) => setPageOption('cuttingSpeedMmS', v)} />
                  <NumberField label={m.generate_corner_penalty()} value={pageOptions.cornerPenaltyS} onChange={(v) => setPageOption('cornerPenaltyS', v)} />
                  <NumberField label={m.generate_prep_time()} value={pageOptions.preparationTimeS} onChange={(v) => setPageOption('preparationTimeS', v)} />
                  <NumberField label={m.generate_travel_speed()} value={pageOptions.travelSpeedMmS} onChange={(v) => setPageOption('travelSpeedMmS', v)} />
                </div>
              </>
            )}

            {genLoading ? (
              <div className="flex flex-wrap items-center gap-field">
                <button
                  type="button"
                  onClick={() => cancelGenRef.current?.()}
                  className="self-start rounded-lg border border-gray-300 px-3 py-2 text-label font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                >
                  {m.common_cancel()}
                </button>
                <span className="text-label text-gray-600 dark:text-gray-400">
                  {genProgress
                    ? m.generate_progress({
                        phase: genProgress.phase === 'contour' ? m.generate_phase_contour() : m.generate_phase_print(),
                        done: formatNumber(genProgress.rowsDone),
                        total: genProgress.totalRows ? ` / ${formatNumber(genProgress.totalRows)}` : '',
                        batches: genProgress.batchesDone,
                        mb: Math.round(genProgress.wasmBytes / 1048576),
                      })
                    : m.generate_in_progress()}
                </span>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-field">
                <button
                  type="button"
                  onClick={handleGenerate}
                  disabled={sampleLoading}
                  className="self-start rounded-lg bg-blue-600 px-4 py-2 text-label font-medium text-white hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
                >
                  {m.generate_pdf_button()}
                </button>
                <button
                  type="button"
                  onClick={handleGenerateSample}
                  disabled={sampleLoading}
                  title={m.generate_sample_title()}
                  className="self-start rounded-lg border border-gray-300 px-4 py-2 text-label font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                >
                  {sampleLoading ? m.generate_sample_busy() : m.generate_sample_button()}
                </button>
              </div>
            )}
            {genError && <p className="text-label text-red-600 dark:text-red-400">{genError}</p>}
              </>
            )}
          </Section>
          </>
          )}

          {step === 'fundal' && !backgroundDone && (
            <p className="text-label text-amber-600 dark:text-amber-400">{backgroundLockedHint}</p>
          )}
          {step === 'contur' && !contourDone && (
            <p className="text-label text-amber-600 dark:text-amber-400">{contourLockedHint}</p>
          )}
          {step === 'date' && !dataSourceDone && (
            <p className="text-label text-amber-600 dark:text-amber-400">{dataSourceLockedHint}</p>
          )}
          <WizardFooter
            stepIndex={stepIndex}
            stepCount={WIZARD_STEPS.length}
            onBack={() => setStep(WIZARD_STEPS[stepIndex - 1].id)}
            onNext={() => setStep(WIZARD_STEPS[stepIndex + 1].id)}
            nextDisabled={
              (step === 'fundal' && !backgroundDone) ||
              (step === 'contur' && !contourDone) ||
              (step === 'date' && !dataSourceDone)
            }
          />
        </div>

        <div className="flex flex-col gap-block">
          <Section title={m.preview_title()}>
            {background ? (
              <>
                <div className="flex items-center gap-inner">
                  <span className="text-label text-gray-600 dark:text-gray-400">{m.preview_zoom_label()}</span>
                  <button
                    type="button"
                    onClick={zoomOutPreview}
                    disabled={previewZoom <= PREVIEW_ZOOM_MIN}
                    aria-label={m.preview_zoom_out_aria()}
                    title={m.preview_zoom_out_title()}
                    className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    −
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewZoom(1)}
                    aria-label={m.preview_zoom_reset_aria()}
                    title={m.preview_zoom_reset_title()}
                    className="min-w-14 rounded border border-gray-300 px-2 py-1 text-label font-medium tabular-nums text-gray-700 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    {Math.round(previewZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={zoomInPreview}
                    disabled={previewZoom >= PREVIEW_ZOOM_MAX}
                    aria-label={m.preview_zoom_in_aria()}
                    title={m.preview_zoom_in_title()}
                    className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    +
                  </button>
                  <label
                    className="ml-auto flex cursor-pointer items-center gap-tight text-label text-gray-700 dark:text-gray-300"
                    title={m.preview_download_title()}
                  >
                    <input
                      type="checkbox"
                      checked={captureDownload}
                      onChange={(e) => setCaptureDownload(e.target.checked)}
                      className="h-4 w-4 cursor-pointer rounded border-gray-300 dark:border-gray-600 dark:bg-gray-800"
                    />
                    <span className="font-medium">{m.preview_download_label()}</span>
                  </label>
                  <label
                    className={`flex items-center gap-tight text-label ${hasContour ? 'cursor-pointer text-gray-700 dark:text-gray-300' : 'cursor-not-allowed text-gray-400 dark:text-gray-600'}`}
                    title={m.preview_cutout_title()}
                  >
                    <input
                      type="checkbox"
                      checked={captureCutout}
                      disabled={!hasContour}
                      onChange={(e) => setContourCutout(e.target.checked)}
                      className="h-4 w-4 cursor-pointer rounded border-gray-300 disabled:cursor-not-allowed dark:border-gray-600 dark:bg-gray-800"
                    />
                    <span className="font-medium">{m.preview_cutout_label()}</span>
                  </label>
                  <button
                    type="button"
                    onClick={handleScreenshot}
                    disabled={screenshotStatus === 'busy'}
                    aria-label={m.preview_screenshot_aria()}
                    title={m.preview_screenshot_title()}
                    className="rounded border border-gray-300 px-3 py-1 text-label font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    {m.preview_screenshot_button()}
                  </button>
                  {screenshotStatus !== 'idle' && screenshotStatus !== 'busy' && (
                    <span
                      className={`text-hint ${screenshotStatus === 'error' ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}
                      role="status"
                    >
                      {screenshotStatus === 'copied' ? m.preview_copied() : screenshotStatus === 'downloaded' ? m.preview_downloaded() : m.preview_error()}
                    </span>
                  )}
                </div>
                <div
                  ref={previewScrollRef}
                  onPointerDown={handlePreviewPanStart}
                  className={`overflow-auto select-none ${previewZoom > 1 ? 'max-h-[75vh]' : ''} ${previewZoom > 1 && !colorSamplingActive ? 'cursor-grab' : ''}`}
                >
                  <div
                    ref={previewRef}
                    style={{ width: `${previewZoom * 100}%` }}
                    className={[previewZoom <= 1 ? 'mx-auto' : '', colorSamplingActive ? 'cursor-crosshair [&_*]:!cursor-crosshair' : ''].filter(Boolean).join(' ') || undefined}
                  >
                    <CardCanvas
                      backgroundImageUrl={background.imageUrl}
                      backgroundOffsetXPt={bgOffsetXMm * MM}
                      backgroundOffsetYPt={bgOffsetYMm * MM}
                      backgroundSpinDeg={bgSpinDeg}
                      contourSpinDeg={activeContourSpinDeg}
                      backgroundBackdropColor={bgBackdropColor}
                      bgNudgeMode={bgNudgeMode}
                      onBackgroundOffsetChange={handleBackgroundOffsetChange}
                      cardWidthPt={effectiveCardWidthMm * MM}
                      cardHeightPt={effectiveCardHeightMm * MM}
                      contourImageUrl={activeContourBackground?.imageUrl ?? null}
                      contourWidthPt={activeContourWidthMm * MM}
                      contourHeightPt={activeContourHeightMm * MM}
                      contourOffsetXPt={activeContourOffsetXMm * MM}
                      contourOffsetYPt={activeContourOffsetYMm * MM}
                      contourOpacity={contourOpacity}
                      contourBlendMode={contourBlendMode}
                      dimExterior={dimContourExterior}
                      pulseContour={pulseContour}
                      contourCutShape={activeContourCutShape}
                      contourInteriorMaskPath={activeInteriorMaskPath}
                      contourSelected={contourSelected && contourBackground != null}
                      onContourSelect={() => setContourSelected(true)}
                      onContourOffsetChange={handleContourOffsetChange}
                      words={words}
                      fonts={fonts}
                      safeMarginMm={safeMarginMm}
                      backgroundPaddingMm={backgroundPaddingMm}
                      contourAlignRect={contourAlignRect}
                      contourInsetMm={contourInsetMm}
                      selectedIndex={selectedIndex}
                      onSelect={(i) => { setSelectedIndex(i); setContourSelected(false) }}
                      onChangeWord={updateWord}
                    />
                  </div>
                </div>
                {colorSamplingActive && (
                  <p className="text-center text-hint text-blue-600 dark:text-blue-400">
                    {m.preview_sampling_hint()}
                  </p>
                )}
              </>
            ) : (
              <p className="text-label text-gray-500 dark:text-gray-400">{m.preview_need_background()}</p>
            )}
          </Section>

          {(printArtifact || contourResult || sampleArtifact) && (
            <Section title={m.result_title()}>
              <Suspense fallback={null}>
                {sampleArtifact && (
                  <FileDownload
                    title={m.result_sample_title()}
                    blob={sampleArtifact.blob}
                    name="mostra.pdf"
                    note={m.result_sample_note()}
                  />
                )}
                {printArtifact && (
                  <FileDownload
                    title={m.result_print_title()}
                    blob={printArtifact.blob}
                    name={printArtifact.name}
                    isZip={printArtifact.isZip}
                    note={
                      printArtifact.isZip
                        ? m.result_zip_note() +
                          (printArtifact.sink === 'opfs' ? ` ${m.result_zip_opfs_note()}` : '')
                        : undefined
                    }
                  />
                )}
                {printArtifact && printArtifact.overflowCount > 0 && (
                  <div className="mt-inner flex flex-col gap-tight">
                    <p className="text-label text-amber-600 dark:text-amber-400">
                      {m.result_overflow({
                        count: printArtifact.overflowCount,
                        samples: printArtifact.overflowSamples.length > 0
                          ? ` ${m.result_overflow_examples({ list: printArtifact.overflowSamples.slice(0, 5).join(' | ') + (printArtifact.overflowSamples.length > 5 ? '…' : '') })}`
                          : '',
                      })}
                    </p>
                    {printArtifact.overflowSamples.length > 0 && (
                      <button
                        type="button"
                        onClick={() => downloadOverflowCsv(printArtifact.overflowSamples)}
                        className="self-start text-label font-medium text-blue-600 hover:underline dark:text-blue-400"
                      >
                        {m.result_download_overflows({ count: printArtifact.overflowSamples.length })}
                      </button>
                    )}
                  </div>
                )}
                {/* A separate channel from the overflow above: those codes are drawn but
                    stick out, these could not be encoded at all and are missing from
                    their cards. */}
                {printArtifact && printArtifact.symbolFailureCount > 0 && (
                  <div className="mt-inner flex flex-col gap-tight">
                    <p className="text-label text-amber-600 dark:text-amber-400">
                      {m.result_symbol_failures({ count: printArtifact.symbolFailureCount })}
                    </p>
                    {printArtifact.symbolFailureSamples.length > 0 && (
                      <>
                        {/* One example in full, since the reason is the actionable part. */}
                        <p className="text-label text-gray-500 dark:text-gray-400">
                          {printArtifact.symbolFailureSamples[0].replace('\t', ' — ')}
                        </p>
                        <button
                          type="button"
                          onClick={() => downloadSymbolFailureCsv(printArtifact.symbolFailureSamples)}
                          className="self-start text-label font-medium text-blue-600 hover:underline dark:text-blue-400"
                        >
                          {m.result_download_symbol_failures({ count: printArtifact.symbolFailureSamples.length })}
                        </button>
                      </>
                    )}
                  </div>
                )}
                {contourResult && <ResultPanel title={m.result_contour_title()} result={contourResult} downloadName="contur.pdf" />}
                {mode === 'both' && printArtifact && contourResult && (
                  <DownloadBothButton
                    print={{ blob: printArtifact.blob, name: printArtifact.name, isZip: printArtifact.isZip }}
                    contourPdf={contourResult.pdf}
                  />
                )}
              </Suspense>
            </Section>
          )}
        </div>
      </div>
      {bgOverlay && (
        <div className="fixed inset-0 z-50">
          <Suspense fallback={null}>
            {bgOverlay === 'library' && assetPool ? (
              <AssetPoolOverlay
                endpoints={assetPool}
                target="background"
                title={m.background_library_title()}
                busy={genBgLoading}
                onPick={(asset) => void handleBgLibraryPick(asset)}
                onClose={() => setBgOverlay(null)}
              />
            ) : (
              <CameraOverlay
                title={m.background_camera_title()}
                busy={genBgLoading}
                onCapture={handleBgCameraCapture}
                onClose={() => setBgOverlay(null)}
              />
            )}
          </Suspense>
        </div>
      )}
    </div>
    </ColorSampleContext.Provider>
  )
}
