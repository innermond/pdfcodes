import { describe, expect, it } from 'vitest'
import { needsPngConversion, sniffBrowserRaster } from './imageSniff'

const bytes = (s: string) => new TextEncoder().encode(s)

describe('sniffBrowserRaster', () => {
  it('recognises WebP, GIF, AVIF and BMP by their bytes', () => {
    expect(sniffBrowserRaster(bytes('RIFF\0\0\0\0WEBPVP8 '))?.type).toBe('image/webp')
    expect(sniffBrowserRaster(bytes('GIF89a\0\0\0\0\0\0'))?.type).toBe('image/gif')
    expect(sniffBrowserRaster(bytes('\0\0\0\x1cftypavif\0\0'))?.type).toBe('image/avif')
    expect(sniffBrowserRaster(bytes('BM\0\0\0\0\0\0\0\0\0\0'))?.type).toBe('image/bmp')
  })
  it('knows nothing else', () => {
    expect(sniffBrowserRaster(bytes('<html></html>'))).toBeNull()
    expect(sniffBrowserRaster(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull()
  })
  it('flags the types that need converting', () => {
    expect(needsPngConversion('image/webp')).toBe(true)
    expect(needsPngConversion('image/png')).toBe(false)
  })
})
