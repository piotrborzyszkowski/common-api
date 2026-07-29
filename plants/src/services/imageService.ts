/**
 * Photo preprocessing for the /v2/ai endpoints.
 *
 * Phone cameras produce 12 MP+ images (4032x3024 is typical), but vision models
 * bill by image tiles and gain nothing from that resolution for plant ID. This
 * downsizes to fit maxEdge x maxEdge (aspect preserved, never upscaled) and
 * re-encodes as JPEG, which cuts both token cost and upload-to-model latency.
 *
 * Mirrors organizer/src/services/imageService.ts — same sharp pipeline and the
 * same `<SERVICE>_MAX_IMAGE_EDGE` config convention — so the two services behave
 * identically on the same input.
 *
 * Called from the route BEFORE the quota gate: a photo that cannot be decoded is
 * a client error and must not cost the user a daily call.
 */
import sharp from 'sharp';

/** Undecodable input — mapped to HTTP 400 at the route layer. */
export class ImageDecodeError extends Error {
  constructor(reason: string) {
    super(`Could not decode image: ${reason}`);
    this.name = 'ImageDecodeError';
  }
}

export interface ProcessedPhoto {
  /** Re-encoded image, base64 (no data: prefix), ready for the provider. */
  base64: string;
  /** Always JPEG after processing, whatever came in. */
  mediaType: 'image/jpeg';
  width: number;
  height: number;
  /** Decoded byte sizes, for logging the saving. */
  originalBytes: number;
  processedBytes: number;
}

/**
 * Downsizes and re-encodes a base64 photo.
 *
 * EXIF orientation is applied before resizing (`.rotate()` with no argument) —
 * phone photos routinely carry it, and skipping this feeds the model a sideways
 * plant. Alpha is flattened onto white so transparent PNGs don't become black
 * blocks when encoded as JPEG.
 */
export async function downsizePhoto(
  base64: string,
  maxEdge: number,
  quality: number,
): Promise<ProcessedPhoto> {
  const input = Buffer.from(base64, 'base64');
  if (input.length === 0) {
    throw new ImageDecodeError('payload was empty or not valid base64');
  }

  try {
    const { data, info } = await sharp(input, { failOn: 'error' })
      .rotate()
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality })
      .toBuffer({ resolveWithObject: true });

    return {
      base64: data.toString('base64'),
      mediaType: 'image/jpeg',
      width: info.width,
      height: info.height,
      originalBytes: input.length,
      processedBytes: data.length,
    };
  } catch (err) {
    throw new ImageDecodeError((err as Error).message);
  }
}
