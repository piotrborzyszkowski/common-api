/**
 * Unit tests for the audio measurement that backs the transcription allowance.
 *
 * These matter more than their size suggests: the number this module returns is
 * the number of seconds charged against the user's daily 15 minutes, and it is
 * deliberately read from the file rather than taken from the request. Fixtures
 * are hand-built container headers — the parsers only ever read the header, so a
 * real recording would test nothing extra while making the expectations opaque.
 */
import {
  AudioDecodeError,
  decodeAudioBase64,
  estimateSecondsFromBytes,
  measureAudio,
} from '../src/services/audioService';

// ──────────────────────────── MP4 fixtures ────────────────────────────

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

/** mvhd/mdhd share a layout: version+flags, times, timescale, duration. */
function durationHeader(timescale: number, duration: number): Buffer {
  const payload = Buffer.alloc(100);
  payload.writeUInt8(0, 0); // version 0
  payload.writeUInt32BE(0, 4); // creation time
  payload.writeUInt32BE(0, 8); // modification time
  payload.writeUInt32BE(timescale, 12);
  payload.writeUInt32BE(duration, 16);
  return payload;
}

function mp4(timescale: number, duration: number): Buffer {
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A isom', 'latin1')),
    box('mdat', Buffer.alloc(64)),
    box('moov', box('mvhd', durationHeader(timescale, duration))),
  ]);
}

/** Fragmented MP4: mvhd says 0, the track header carries the real length. */
function fragmentedMp4(timescale: number, duration: number): Buffer {
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A isom', 'latin1')),
    box(
      'moov',
      Buffer.concat([
        box('mvhd', durationHeader(1000, 0)),
        box('trak', box('mdia', box('mdhd', durationHeader(timescale, duration)))),
      ]),
    ),
  ]);
}

// ──────────────────────────── WebM fixtures ────────────────────────────

function vintSize(size: number): Buffer {
  // One-byte form is enough for these fixtures (payloads are far below 127 B).
  return Buffer.from([0x80 | size]);
}

function element(id: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id), vintSize(payload.length), payload]);
}

const UNKNOWN_SIZE = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

function webm(opts: { duration?: number; timestampScale?: number; unknownSize?: boolean }): Buffer {
  const info: Buffer[] = [];
  if (opts.timestampScale !== undefined) {
    const scale = Buffer.alloc(4);
    scale.writeUInt32BE(opts.timestampScale);
    info.push(element([0x2a, 0xd7, 0xb1], scale));
  }
  if (opts.duration !== undefined) {
    const value = Buffer.alloc(8);
    value.writeDoubleBE(opts.duration);
    info.push(element([0x44, 0x89], value));
  }

  const infoElement = element([0x15, 0x49, 0xa9, 0x66], Buffer.concat(info));
  const header = element([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x86, 0x81, 0x01]));

  const segmentId = Buffer.from([0x18, 0x53, 0x80, 0x67]);
  const segment = opts.unknownSize
    ? Buffer.concat([segmentId, UNKNOWN_SIZE, infoElement])
    : Buffer.concat([segmentId, vintSize(infoElement.length), infoElement]);

  return Buffer.concat([header, segment]);
}

const b64 = (buf: Buffer): string => buf.toString('base64');

// ──────────────────────────── Tests ────────────────────────────

describe('decodeAudioBase64', () => {
  it('rejects a data: URL, naming the convention', () => {
    expect(() => decodeAudioBase64('data:audio/mp4;base64,AAAA')).toThrow(AudioDecodeError);
    expect(() => decodeAudioBase64('data:audio/mp4;base64,AAAA')).toThrow(/data:/);
  });

  it('rejects payloads Buffer.from would silently accept', () => {
    // Buffer.from('not audio!', 'base64') returns bytes rather than failing, which
    // is exactly why this is checked by hand.
    expect(() => decodeAudioBase64('not audio!')).toThrow(AudioDecodeError);
    expect(() => decodeAudioBase64('')).toThrow(AudioDecodeError);
  });

  it('accepts base64 with embedded whitespace', () => {
    const encoded = b64(Buffer.from('hello world padding'));
    const wrapped = `${encoded.slice(0, 8)}\n${encoded.slice(8)}`;
    expect(decodeAudioBase64(wrapped).toString()).toBe('hello world padding');
  });
});

describe('measureAudio — MP4', () => {
  it('reads the duration out of mvhd', () => {
    const measured = measureAudio(b64(mp4(44_100, 44_100 * 12)), 'mp4');
    expect(measured.source).toBe('container');
    expect(measured.seconds).toBeCloseTo(12, 5);
  });

  it('falls back to the track header when mvhd carries no duration', () => {
    const measured = measureAudio(b64(fragmentedMp4(48_000, 48_000 * 7)), 'mp4');
    expect(measured.source).toBe('container');
    expect(measured.seconds).toBeCloseTo(7, 5);
  });

  it('ignores a longer client claim when the container knows better', () => {
    const measured = measureAudio(b64(mp4(1000, 3000)), 'mp4', 55);
    expect(measured.seconds).toBeCloseTo(3, 5);
  });

  it('ignores a shorter client claim — the point of measuring server-side', () => {
    const measured = measureAudio(b64(mp4(1000, 30_000)), 'mp4', 0.1);
    expect(measured.seconds).toBeCloseTo(30, 5);
  });
});

describe('measureAudio — WebM', () => {
  it('applies the timestamp scale to the duration', () => {
    // 9500 × 1 ms = 9.5 s
    const measured = measureAudio(b64(webm({ duration: 9500, timestampScale: 1_000_000 })), 'webm');
    expect(measured.source).toBe('container');
    expect(measured.seconds).toBeCloseTo(9.5, 5);
  });

  it('defaults the timestamp scale to 1 ms when the file omits it', () => {
    const measured = measureAudio(b64(webm({ duration: 4000 })), 'webm');
    expect(measured.seconds).toBeCloseTo(4, 5);
  });

  it('handles an unknown-size Segment, as live recordings are written', () => {
    const measured = measureAudio(b64(webm({ duration: 2500, unknownSize: true })), 'webm');
    expect(measured.source).toBe('container');
    expect(measured.seconds).toBeCloseTo(2.5, 5);
  });
});

describe('measureAudio — no duration in the container', () => {
  it('estimates from byte length, with the client claim as a floor', () => {
    const silent = webm({ timestampScale: 1_000_000 }); // Info present, Duration absent
    const measured = measureAudio(b64(silent), 'webm', 30);
    expect(measured.source).toBe('estimated');
    expect(measured.seconds).toBe(30);
  });

  it('prefers the byte estimate when it exceeds the claim', () => {
    const bytes = Buffer.alloc(160_000); // ~10 s at the nominal bitrate
    const measured = measureAudio(b64(bytes), 'webm', 1);
    expect(measured.source).toBe('estimated');
    expect(measured.seconds).toBeCloseTo(estimateSecondsFromBytes(160_000), 5);
    expect(measured.seconds).toBeGreaterThan(9);
  });

  it('does not hang or throw on garbage that claims to be a container', () => {
    const junk = Buffer.alloc(2048, 0xff);
    const measured = measureAudio(b64(junk), 'mp4');
    expect(measured.source).toBe('estimated');
    expect(Number.isFinite(measured.seconds)).toBe(true);
  });
});
