import crypto from 'crypto'
import sharp from 'sharp'

export interface ImageTelemetry {
  sha256: string
  exifTakenAt: string | null
  width: number | null
  height: number | null
}

/**
 * Extracts raw SHA-256 hash, EXIF DateTimeOriginal (converted to -04:00 ISO),
 * and image dimensions directly in Node without external AI APIs.
 */
export async function extractImageTelemetry(rawBuffer: Buffer): Promise<ImageTelemetry> {
  const sha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex')

  const image = sharp(rawBuffer)
  const meta = await image.metadata()

  let exifTakenAt: string | null = null
  if (meta.exif) {
    const ascii = meta.exif.toString('latin1')
    const match = ascii.match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/)
    if (match) {
      const [, y, mo, d, hh, mm, ss] = match
      exifTakenAt = `${y}-${mo}-${d}T${hh}:${mm}:${ss}-04:00`
    }
  }

  return {
    sha256,
    exifTakenAt,
    width: meta.width ?? null,
    height: meta.height ?? null,
  }
}

/**
 * Fetches an image URL safely to verify Storage availability and extract SHA-256 + EXIF metadata.
 */
export async function inspectReceiptUrl(ticketUrl: string): Promise<{
  ok: boolean
  brokenPhoto: boolean
  telemetry: ImageTelemetry | null
  error?: string
}> {
  let rawBuffer: Buffer
  try {
    const res = await fetch(ticketUrl, { cache: 'no-store' })
    if (!res.ok) {
      return {
        ok: false,
        brokenPhoto: true,
        telemetry: null,
        error: `No se pudo descargar la foto (HTTP ${res.status})`,
      }
    }
    const ab = await res.arrayBuffer()
    rawBuffer = Buffer.from(ab)
  } catch (err: unknown) {
    return {
      ok: false,
      brokenPhoto: true,
      telemetry: null,
      error: err instanceof Error ? err.message : 'Error descargando imagen',
    }
  }

  try {
    const telemetry = await extractImageTelemetry(rawBuffer)
    return {
      ok: true,
      brokenPhoto: false,
      telemetry,
    }
  } catch (err: unknown) {
    return {
      ok: false,
      brokenPhoto: true,
      telemetry: null,
      error: err instanceof Error ? err.message : 'Archivo de imagen inválido',
    }
  }
}
