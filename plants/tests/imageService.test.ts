/**
 * Tests for AI photo preprocessing. Uses real images generated with sharp, so
 * the pipeline is exercised end-to-end rather than against a mock — the whole
 * point of this module is what it does to actual pixels.
 */
import sharp from 'sharp';
import { downsizePhoto, ImageDecodeError } from '../src/services/imageService';

/** Solid-colour JPEG of the given size, as base64. */
async function jpegBase64(width: number, height: number): Promise<string> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: '#2e7d32' },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  return buf.toString('base64');
}

/** PNG with a transparent region, as base64. */
async function transparentPngBase64(width: number, height: number): Promise<string> {
  const buf = await sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 128, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  return buf.toString('base64');
}

async function dimensionsOf(base64: string): Promise<{ width: number; height: number }> {
  const meta = await sharp(Buffer.from(base64, 'base64')).metadata();
  return { width: meta.width ?? 0, height: meta.height ?? 0 };
}

describe('downsizePhoto', () => {
  it('caps the longest edge at maxEdge and preserves aspect ratio', async () => {
    // 4:3 like a typical phone camera.
    const out = await downsizePhoto(await jpegBase64(4032, 3024), 2048, 80);
    expect(out.width).toBe(2048);
    expect(out.height).toBe(1536);
    expect(await dimensionsOf(out.base64)).toEqual({ width: 2048, height: 1536 });
  });

  it('caps on the tall edge for portrait photos', async () => {
    const out = await downsizePhoto(await jpegBase64(3024, 4032), 2048, 80);
    expect(out.width).toBe(1536);
    expect(out.height).toBe(2048);
  });

  it('never upscales an image smaller than maxEdge', async () => {
    const out = await downsizePhoto(await jpegBase64(640, 480), 2048, 80);
    expect(out.width).toBe(640);
    expect(out.height).toBe(480);
  });

  it('honours a configured maxEdge other than the default', async () => {
    const src = await jpegBase64(4032, 3024);
    expect((await downsizePhoto(src, 1024, 80)).width).toBe(1024);
    expect((await downsizePhoto(src, 512, 80)).width).toBe(512);
  });

  it('meaningfully shrinks the payload for a large photo', async () => {
    const out = await downsizePhoto(await jpegBase64(4032, 3024), 2048, 80);
    expect(out.processedBytes).toBeLessThan(out.originalBytes);
  });

  it('always re-encodes to JPEG, whatever came in', async () => {
    const out = await downsizePhoto(await transparentPngBase64(3000, 3000), 2048, 80);
    expect(out.mediaType).toBe('image/jpeg');
    const meta = await sharp(Buffer.from(out.base64, 'base64')).metadata();
    expect(meta.format).toBe('jpeg');
  });

  it('flattens transparency onto white rather than black', async () => {
    const out = await downsizePhoto(await transparentPngBase64(800, 800), 2048, 80);
    const { data } = await sharp(Buffer.from(out.base64, 'base64'))
      .raw()
      .toBuffer({ resolveWithObject: true });
    // A fully transparent source must land near white, not near black.
    expect(data[0]).toBeGreaterThan(200);
    expect(data[1]).toBeGreaterThan(200);
    expect(data[2]).toBeGreaterThan(200);
  });

  it('applies EXIF orientation before resizing', async () => {
    // Orientation 6 = rotate 90° clockwise on display, so a 400x200 stored
    // image should come out 200x400 once the tag is honoured.
    const rotated = await sharp({
      create: { width: 400, height: 200, channels: 3, background: '#2e7d32' },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const out = await downsizePhoto(rotated.toString('base64'), 2048, 80);
    expect(out.width).toBe(200);
    expect(out.height).toBe(400);
  });

  it('respects the quality setting', async () => {
    const src = await jpegBase64(2000, 2000);
    const low = await downsizePhoto(src, 2048, 40);
    const high = await downsizePhoto(src, 2048, 95);
    expect(low.processedBytes).toBeLessThan(high.processedBytes);
  });

  it('throws ImageDecodeError on empty input', async () => {
    await expect(downsizePhoto('', 2048, 80)).rejects.toThrow(ImageDecodeError);
  });

  it('throws ImageDecodeError on data that is not an image', async () => {
    const notAnImage = Buffer.from('this is definitely not an image').toString('base64');
    await expect(downsizePhoto(notAnImage, 2048, 80)).rejects.toThrow(ImageDecodeError);
  });

  it('throws ImageDecodeError on a truncated image', async () => {
    const full = Buffer.from(await jpegBase64(1000, 1000), 'base64');
    const truncated = full.subarray(0, Math.floor(full.length / 3)).toString('base64');
    await expect(downsizePhoto(truncated, 2048, 80)).rejects.toThrow(ImageDecodeError);
  });
});
