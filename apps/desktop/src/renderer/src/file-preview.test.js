import { describe, expect, it } from 'bun:test'
import { filePreviewKind, showsFilePreview } from './file-preview'

describe('filePreviewKind', () => {
  it('treats common raster images as image previews', () => {
    expect(filePreviewKind('/tmp/shot.png')).toBe('image')
    expect(filePreviewKind('C:\\pics\\photo.JPG')).toBe('image')
    expect(filePreviewKind('/tmp/anim.webp?raw=1')).toBe('image')
  })

  it('separates svg from raster images so it can switch to source', () => {
    expect(filePreviewKind('/icons/logo.SVG')).toBe('svg')
  })

  it('keeps text and extension-less files on the editor path', () => {
    expect(filePreviewKind('/tmp/app.tsx')).toBe('text')
    expect(filePreviewKind('/tmp/Makefile')).toBe('text')
  })
})

describe('showsFilePreview', () => {
  it('shows raster image tabs as previews', () => {
    expect(showsFilePreview({ previewKind: 'image' })).toBe(true)
  })

  it('shows svg tabs as preview until their source mode is turned on', () => {
    expect(showsFilePreview({ previewKind: 'svg', previewMode: true })).toBe(true)
    expect(showsFilePreview({ previewKind: 'svg', previewMode: false })).toBe(false)
  })

  it('does not treat regular text or virtual documents as image previews', () => {
    expect(showsFilePreview({ previewKind: null })).toBe(false)
    expect(showsFilePreview({ virtual: true })).toBe(false)
    expect(showsFilePreview(null)).toBe(false)
  })
})
