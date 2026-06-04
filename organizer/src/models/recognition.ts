/**
 * Request/response contracts for organizer recognition.
 *
 * These are hand-written validators (no schema library) to stay proportionate
 * with the rest of common-api, which validates inline. Each validator returns
 * the normalized value or throws ApiError.badRequest.
 */
import { ApiError } from '../errors';

export interface RecognizeRequest {
  /** Base64-encoded image bytes (data-URI prefix optional). */
  image: string;
  /** Optional MIME hint; sharp will sniff regardless. */
  mimeType?: string;
}

/** The strict contract we ask the model to fill and return to clients. */
export interface RecognitionResult {
  recognized: boolean;
  suggestedName: string | null;
  category: string | null;
  tags: string[];
  /** Self-reported model certainty in [0,1]. */
  certainty: number;
}

export interface RecognitionTelemetry {
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  latencyMs: number;
  certainty: number;
  /** True when we had to fall back due to a malformed/low-confidence response. */
  fallback: boolean;
}

export interface RecognizeResponse {
  result: RecognitionResult;
  telemetry: RecognitionTelemetry;
}

const DATA_URI_RE = /^data:([^;,]+);base64,/i;

/** Validates the recognize request body and returns raw image bytes + mime. */
export function parseRecognizeRequest(
  body: unknown,
  maxBytes: number,
): { buffer: Buffer; mimeType?: string } {
  if (typeof body !== 'object' || body === null) {
    throw ApiError.badRequest('Request body must be a JSON object');
  }

  const { image, mimeType } = body as Partial<RecognizeRequest>;
  if (typeof image !== 'string' || image.length === 0) {
    throw ApiError.badRequest('"image" (base64-encoded) is required');
  }

  let b64 = image;
  let detectedMime = mimeType;
  const match = DATA_URI_RE.exec(image);
  if (match) {
    detectedMime = match[1];
    b64 = image.slice(match[0].length);
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(b64, 'base64');
  } catch {
    throw ApiError.badRequest('"image" is not valid base64');
  }

  if (buffer.length === 0) {
    throw ApiError.badRequest('"image" decoded to empty bytes');
  }
  if (buffer.length > maxBytes) {
    throw ApiError.payloadTooLarge(
      `Image exceeds maximum size of ${Math.floor(maxBytes / 1024)} KB`,
    );
  }

  return { buffer, mimeType: detectedMime };
}
