/**
 * Image preprocessing for recognition.
 *
 * Downsizes the input to fit within maxEdge x maxEdge while preserving aspect
 * ratio (never upscales), and re-encodes as JPEG to keep the payload sent to
 * the model small and cheap. Returns the processed bytes plus the resolved
 * dimensions for telemetry/debugging.
 */
import sharp from 'sharp';
import { ApiError } from '../errors';

export interface PreprocessedImage {
  buffer: Buffer;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
}

export async function preprocessImage(
  input: Buffer,
  maxEdge: number,
): Promise<PreprocessedImage> {
  try {
    const pipeline = sharp(input, { failOn: 'error' })
      .rotate() // honor EXIF orientation before resizing
      .resize(maxEdge, maxEdge, {
        fit: 'inside', // preserve aspect ratio, fit within the box
        withoutEnlargement: true, // never upscale small images
      })
      .jpeg({ quality: 80 });

    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    return {
      buffer: data,
      mimeType: 'image/jpeg',
      width: info.width,
      height: info.height,
    };
  } catch (err) {
    throw ApiError.badRequest('Could not decode image', { reason: (err as Error).message });
  }
}
