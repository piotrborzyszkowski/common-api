/**
 * Audio preprocessing for POST /v2/ai/transcribe.
 *
 * Two jobs, both of which happen BEFORE the quota gate and before any provider
 * call:
 *   1. decode the base64 payload (a malformed one is a client error, not an
 *      upstream failure);
 *   2. measure how long the clip actually is.
 *
 * (2) is not a nicety. Transcription is metered in SECONDS per user per day, so
 * the duration is the amount billed — and `durationSeconds` in the request comes
 * from the client, which means it can be understated. The duration is therefore
 * read out of the container itself:
 *
 *   - MP4/M4A  → `moov.mvhd` (falling back to a track's `mdhd` for fragmented
 *                files, where mvhd carries duration 0);
 *   - WebM     → `Segment.Info.Duration` × `TimestampScale`.
 *
 * Both are a handful of integer reads at the head of the file — no decoding, no
 * ffmpeg, no temp files. When a container genuinely carries no duration (browser
 * MediaRecorder WebM is often written that way) the caller falls back to
 * `estimateSecondsFromBytes`, which is documented as approximate.
 *
 * Nothing here writes the audio anywhere. It exists as a Buffer for the length of
 * one request and is never persisted — see docs/AI_API.md §13.
 */

/** Undecodable or unreadable audio — mapped to HTTP 400 at the route layer. */
export class AudioDecodeError extends Error {
  constructor(reason: string) {
    super(`Could not decode audio: ${reason}`);
    this.name = 'AudioDecodeError';
  }
}

/** Container families we can measure; mediaType aliases resolve to these. */
export type AudioContainer = 'mp4' | 'webm';

export interface MeasuredAudio {
  /** Raw bytes, in memory only. */
  buffer: Buffer;
  /** Seconds to bill and to compare against the duration cap. */
  seconds: number;
  /**
   * 'container' — read out of the file, authoritative.
   * 'estimated' — the container carried no duration; derived from byte length
   *               and the client's claim, whichever is larger.
   */
  source: 'container' | 'estimated';
}

/**
 * Nominal bitrate used only when a container carries no duration. Deliberately
 * on the low side of what the clients produce (AAC-LC 128 kbps on mobile, Opus
 * ~64 kbps on web) so the estimate errs towards charging the user LESS than the
 * true length rather than more — an over-charge on a metered allowance is worse
 * than an under-charge, and the byte cap bounds the worst case either way.
 */
const ESTIMATE_BITS_PER_SECOND = 128_000;

/**
 * Decodes `audioBase64` into bytes.
 *
 * Base64 is validated by hand because Buffer.from silently discards anything it
 * cannot parse: `Buffer.from('not audio!', 'base64')` yields plausible-looking
 * bytes rather than an error, and that would surface as a confusing upstream
 * failure two stages later.
 */
export function decodeAudioBase64(base64: string): Buffer {
  if (base64.startsWith('data:')) {
    throw new AudioDecodeError('send raw base64 without the "data:" prefix');
  }

  const compact = base64.replace(/\s+/g, '');
  if (!compact) {
    throw new AudioDecodeError('payload was empty');
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new AudioDecodeError('payload was not valid base64');
  }

  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length === 0) {
    throw new AudioDecodeError('payload was empty');
  }
  return buffer;
}

/** Approximate seconds from byte length. Only used when the container is mute. */
export function estimateSecondsFromBytes(bytes: number): number {
  return (bytes * 8) / ESTIMATE_BITS_PER_SECOND;
}

/**
 * Decodes and measures a clip.
 *
 * `claimedSeconds` (the client's `durationSeconds`) is used ONLY when the
 * container carries no duration, and then only as a floor under the byte-based
 * estimate — never in preference to what the file itself says.
 */
export function measureAudio(
  base64: string,
  container: AudioContainer,
  claimedSeconds?: number,
): MeasuredAudio {
  const buffer = decodeAudioBase64(base64);

  const fromContainer =
    container === 'mp4' ? mp4DurationSeconds(buffer) : webmDurationSeconds(buffer);

  if (fromContainer !== null && fromContainer > 0) {
    return { buffer, seconds: fromContainer, source: 'container' };
  }

  const estimated = Math.max(estimateSecondsFromBytes(buffer.length), claimedSeconds ?? 0);
  return { buffer, seconds: estimated, source: 'estimated' };
}

// ──────────────────────────── MP4 / M4A ────────────────────────────

interface Box {
  type: string;
  /** Payload bounds, excluding the header. */
  start: number;
  end: number;
  /** Offset of the next sibling box. */
  next: number;
}

function readBox(buf: Buffer, offset: number, limit: number): Box | null {
  if (offset + 8 > limit) return null;

  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString('latin1', offset + 4, offset + 8);

  let start = offset + 8;
  let end: number;
  if (size32 === 1) {
    if (offset + 16 > limit) return null;
    const large = buf.readBigUInt64BE(offset + 8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    start = offset + 16;
    end = offset + Number(large);
  } else if (size32 === 0) {
    // "to end of file" — legal for the last box.
    end = limit;
  } else if (size32 < 8) {
    return null; // Malformed: a box cannot be smaller than its header.
  } else {
    end = offset + size32;
  }

  if (start > limit || end > limit || end < start) return null;
  return { type, start, end, next: end };
}

/** First child box of `type` within [start, end). Does not recurse. */
function findBox(buf: Buffer, type: string, start: number, end: number): Box | null {
  let offset = start;
  while (offset < end) {
    const box = readBox(buf, offset, end);
    if (!box) return null;
    if (box.type === type) return box;
    if (box.next <= offset) return null; // No forward progress: give up.
    offset = box.next;
  }
  return null;
}

/**
 * Duration from the movie header, or from the first track header that has one.
 *
 * mvhd layout after the 4-byte version/flags word:
 *   v0 — created(4) modified(4) timescale(4) duration(4)
 *   v1 — created(8) modified(8) timescale(4) duration(8)
 * mdhd is the same shape, which is why one reader serves both.
 */
function mp4DurationSeconds(buf: Buffer): number | null {
  const moov = findBox(buf, 'moov', 0, buf.length);
  if (!moov) return null;

  const mvhd = findBox(buf, 'mvhd', moov.start, moov.end);
  const fromMovie = mvhd ? readDurationHeader(buf, mvhd) : null;
  if (fromMovie !== null) return fromMovie;

  // Fragmented MP4 writes duration 0 in mvhd; the track header still knows.
  let offset = moov.start;
  while (offset < moov.end) {
    const trak = findBox(buf, 'trak', offset, moov.end);
    if (!trak) return null;
    const mdia = findBox(buf, 'mdia', trak.start, trak.end);
    const mdhd = mdia ? findBox(buf, 'mdhd', mdia.start, mdia.end) : null;
    const fromTrack = mdhd ? readDurationHeader(buf, mdhd) : null;
    if (fromTrack !== null) return fromTrack;
    if (trak.next <= offset) return null;
    offset = trak.next;
  }
  return null;
}

function readDurationHeader(buf: Buffer, box: Box): number | null {
  const p = box.start;
  if (p + 4 > box.end) return null;
  const version = buf[p];

  let timescale: number;
  let duration: number;
  if (version === 1) {
    if (p + 32 > box.end) return null;
    timescale = buf.readUInt32BE(p + 20);
    const raw = buf.readBigUInt64BE(p + 24);
    if (raw > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    duration = Number(raw);
  } else if (version === 0) {
    if (p + 20 > box.end) return null;
    timescale = buf.readUInt32BE(p + 12);
    duration = buf.readUInt32BE(p + 16);
  } else {
    return null;
  }

  // 0xFFFFFFFF is the "unknown duration" sentinel.
  if (!timescale || !duration || duration === 0xffffffff) return null;
  return duration / timescale;
}

// ──────────────────────────── WebM / Matroska ────────────────────────────

const EBML_SEGMENT = 0x18538067;
const EBML_INFO = 0x1549a966;
const EBML_TIMESTAMP_SCALE = 0x2ad7b1;
const EBML_DURATION = 0x4489;

/** Element ids keep their length-marker bits, so 0x18538067 compares directly. */
function readElementId(buf: Buffer, pos: number): { id: number; next: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;

  let length = 1;
  for (let mask = 0x80; length <= 4 && (first & mask) === 0; mask >>= 1) length++;
  if (length > 4 || pos + length > buf.length) return null;

  let id = 0;
  for (let i = 0; i < length; i++) id = id * 256 + buf[pos + i];
  return { id, next: pos + length };
}

/** Data size VINT. `size: null` means "unknown length" (streamed files). */
function readElementSize(buf: Buffer, pos: number): { size: number | null; next: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null; // 8+ byte sizes are not worth supporting here.

  let length = 1;
  for (let mask = 0x80; length <= 8 && (first & mask) === 0; mask >>= 1) length++;
  if (length > 8 || pos + length > buf.length) return null;

  // An all-ones value means "unknown length" — how a live-recorded Segment is
  // written, so the 8-byte form (0x01FF…FF) has to be understood, not rejected.
  let size = first & (0xff >> length);
  let allOnes = size === (0xff >> length);
  for (let i = 1; i < length; i++) {
    const byte = buf[pos + i];
    size = size * 256 + byte;
    allOnes = allOnes && byte === 0xff;
  }
  if (allOnes) return { size: null, next: pos + length };
  if (!Number.isSafeInteger(size)) return null;
  return { size, next: pos + length };
}

function readUnsigned(buf: Buffer, start: number, end: number): number | null {
  if (end <= start || end - start > 7) return null;
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + buf[i];
  return value;
}

function readFloat(buf: Buffer, start: number, end: number): number | null {
  const width = end - start;
  if (width === 4) return buf.readFloatBE(start);
  if (width === 8) return buf.readDoubleBE(start);
  return null;
}

/**
 * Duration in seconds from Segment → Info.
 *
 * Matroska stores Duration as a float in TimestampScale units (nanoseconds by
 * default), so seconds = duration × scale / 1e9. Info sits near the head of the
 * file, before any media data, which is why this is cheap on a large buffer.
 */
function webmDurationSeconds(buf: Buffer): number | null {
  const segment = findEbmlChild(buf, 0, buf.length, EBML_SEGMENT);
  if (!segment) return null;

  const info = findEbmlChild(buf, segment.start, segment.end, EBML_INFO);
  if (!info) return null;

  const scaleEl = findEbmlChild(buf, info.start, info.end, EBML_TIMESTAMP_SCALE);
  const durationEl = findEbmlChild(buf, info.start, info.end, EBML_DURATION);
  if (!durationEl) return null;

  const duration = readFloat(buf, durationEl.start, durationEl.end);
  if (duration === null || !Number.isFinite(duration) || duration <= 0) return null;

  const scale = scaleEl ? readUnsigned(buf, scaleEl.start, scaleEl.end) : null;
  return (duration * (scale ?? 1_000_000)) / 1_000_000_000;
}

function findEbmlChild(
  buf: Buffer,
  start: number,
  end: number,
  wantedId: number,
): { start: number; end: number } | null {
  let pos = start;
  // Bounded so a corrupt file cannot spin here; real headers hold few elements.
  for (let guard = 0; guard < 4096 && pos < end; guard++) {
    const id = readElementId(buf, pos);
    if (!id) return null;
    const size = readElementSize(buf, id.next);
    if (!size) return null;

    // Unknown-size elements (live-recorded Segments) run to the end of the parent.
    const payloadEnd = size.size === null ? end : Math.min(size.next + size.size, end);
    if (payloadEnd < size.next) return null;
    if (id.id === wantedId) return { start: size.next, end: payloadEnd };

    if (size.size === null) return null; // Cannot skip past an unbounded sibling.
    if (payloadEnd <= pos) return null;
    pos = payloadEnd;
  }
  return null;
}
