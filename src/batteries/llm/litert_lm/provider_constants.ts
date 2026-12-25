/** LiteRT-LM 0.21.0 GPU backend value; kept local because the provider is an optional peer. */
export const LITERT_GPU_BACKEND = 3

/** LiteRT-LM 0.21.0 CPU backend value. */
export const LITERT_CPU_BACKEND = 2

/** Image MIME types supported by LiteRT-LM 0.21.0. */
export const LITERT_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/bmp',
  'image/gif',
  'image/x-tga',
  'image/vnd.adobe.photoshop',
  'image/vnd.radiance',
  'image/x-portable-pixmap',
  'image/x-portable-graymap',
])

/** Audio MIME types supported by LiteRT-LM 0.21.0. */
export const LITERT_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp3',
  'audio/mpeg',
  'audio/flac',
  'audio/x-flac',
])
