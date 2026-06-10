process.env.NODE_ENV = 'test';

import { formatMetric, increment, distribution, resetMetrics } from '../src/services/metrics';
import { resetConfig } from '../src/config';

afterEach(() => {
  resetMetrics();
  resetConfig();
  delete process.env.ORGANIZER_METRICS_ENABLED;
});

describe('DogStatsD line formatting', () => {
  it('builds prefix.name:value|type|#tags', () => {
    expect(formatMetric('organizer', 'request.count', 1, 'c', ['service:organizer-api', 'route:/x'])).toBe(
      'organizer.request.count:1|c|#service:organizer-api,route:/x',
    );
  });

  it('omits the tag section when there are no tags', () => {
    expect(formatMetric('organizer', 'recognition.latency', 42, 'd', [])).toBe(
      'organizer.recognition.latency:42|d',
    );
  });
});

describe('emission is safe when disabled', () => {
  it('no-ops without throwing when metrics are disabled (default in tests)', () => {
    expect(() => {
      increment('request.count', { route: '/v1/recognition/recognize', status_code: 200 });
      distribution('recognition.latency', 12.5, { provider: 'mock' });
    }).not.toThrow();
  });
});
