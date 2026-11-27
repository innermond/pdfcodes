/**
 * Raster formats the browser can decode but the generator cannot (it reads PNG/JPEG only):
 * WebP, GIF, AVIF, BMP. Identified by their first bytes, never by a URL extension or the
 * server's content-type. A file of one of these kinds is re-encoded to PNG on the way in
 * (`blobToPngFile`), the same as a pasted image.
 */
export function sniffBrowserRaster(head: Uint8Array): { type: string; ext: string } | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.slice(from, to))
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { type: 'image/webp', ext: 'webp' }
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return { type: 'image/gif', ext: 'gif' }
  if (ascii(4, 8) === 'ftyp' && (ascii(8, 12) === 'avif' || ascii(8, 12) === 'avis')) {
    return { type: 'image/avif', ext: 'avif' }
  }
  if (ascii(0, 2) === 'BM') return { type: 'image/bmp', ext: 'bmp' }
  return null
}

/** True for a type `sniffBrowserRaster` can return, i.e. one that needs converting to PNG. */
export function needsPngConversion(type: string): boolean {
  return ['image/webp', 'image/gif', 'image/avif', 'image/bmp'].includes(type)
}
