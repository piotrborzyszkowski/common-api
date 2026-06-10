// Configure environment BEFORE importing config/services (config memoizes).
process.env.NODE_ENV = 'test';
process.env.ORGANIZER_VISION_PROVIDER = 'mock';
process.env.ORGANIZER_MIN_CERTAINTY = '0.35';
process.env.ORGANIZER_MAX_IMAGE_EDGE = '384';
process.env.ORGANIZER_MAX_IMAGE_EDGE_RETRY = '1024';

// Keep the pipeline off DynamoDB: taxonomy is a best-effort side-channel here.
jest.mock('../src/services/taxonomyService', () => ({
  getCandidateSets: jest.fn().mockResolvedValue({ categories: [], tags: [] }),
  recordRecognition: jest.fn().mockResolvedValue(undefined),
}));

// Stub image preprocessing so we control the reported dimensions: returning the
// requested maxEdge marks the image as "capped", making the retry eligible.
jest.mock('../src/services/imageService', () => ({
  preprocessImage: jest.fn(async (_buf: Buffer, maxEdge: number) => ({
    buffer: Buffer.from('img'),
    mimeType: 'image/jpeg',
    width: maxEdge,
    height: maxEdge,
  })),
}));

import { runRecognition } from '../src/services/recognitionService';
import { preprocessImage } from '../src/services/imageService';
import { setMockOutcomes } from '../src/services/visionGateway';
import { resetFeatureFlags, setFlagForTest } from '../src/services/featureFlags';
import { resetConfig } from '../src/config';

const IMG = Buffer.from('pretend-image-bytes');

beforeEach(() => {
  resetConfig();
  resetFeatureFlags();
  (preprocessImage as jest.Mock).mockClear();
  setMockOutcomes([]); // default: always 'success'
});

describe('high-resolution retry (flag-guarded)', () => {
  it('does NOT retry when the flag is disabled, even on a failed first pass', async () => {
    setMockOutcomes(['fail', 'success']);
    // flag left at its safe default (false)

    const { result, telemetry } = await runRecognition(IMG);

    expect(result.recognized).toBe(false);
    expect(telemetry.retry.flagEnabled).toBe(false);
    expect(telemetry.retry.triggered).toBe(false);
    expect(telemetry.retry.resolutionPath).toBe('first-pass');
    expect(telemetry.retry.secondPassMaxEdge).toBeNull();
    expect(preprocessImage).toHaveBeenCalledTimes(1);
    expect(preprocessImage).toHaveBeenCalledWith(IMG, 384);
  });

  it('retries once at high resolution and recovers when the flag is enabled', async () => {
    setFlagForTest('OrganizerRecognitionHighResRetryEnabled', true);
    setMockOutcomes(['fail', 'success']);

    const { result, telemetry } = await runRecognition(IMG);

    expect(result.recognized).toBe(true);
    expect(telemetry.retry.triggered).toBe(true);
    expect(telemetry.retry.resolutionPath).toBe('second-pass');
    expect(telemetry.retry.firstPassMaxEdge).toBe(384);
    expect(telemetry.retry.secondPassMaxEdge).toBe(1024);
    expect(telemetry.retry.firstAttemptCertainty).toBeCloseTo(0.1);
    expect(telemetry.retry.retryAttemptCertainty).toBeCloseTo(0.9);
    expect(preprocessImage).toHaveBeenNthCalledWith(1, IMG, 384);
    expect(preprocessImage).toHaveBeenNthCalledWith(2, IMG, 1024);
  });

  it('performs at most one retry and keeps first-pass result when retry also fails', async () => {
    setFlagForTest('OrganizerRecognitionHighResRetryEnabled', true);
    setMockOutcomes(['fail', 'fail']);

    const { result, telemetry } = await runRecognition(IMG);

    expect(result.recognized).toBe(false);
    expect(telemetry.retry.triggered).toBe(true);
    expect(telemetry.retry.resolutionPath).toBe('first-pass');
    expect(preprocessImage).toHaveBeenCalledTimes(2); // exactly one retry, no loop
  });

  it('does not retry when the first pass already succeeds', async () => {
    setFlagForTest('OrganizerRecognitionHighResRetryEnabled', true);
    setMockOutcomes(['success']);

    const { result, telemetry } = await runRecognition(IMG);

    expect(result.recognized).toBe(true);
    expect(telemetry.retry.triggered).toBe(false);
    expect(telemetry.retry.resolutionPath).toBe('first-pass');
    expect(preprocessImage).toHaveBeenCalledTimes(1);
  });
});
