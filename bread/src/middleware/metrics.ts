import { Request, Response, NextFunction } from 'express';

interface EndpointMetric {
  count: number;
  errors: number;
  totalLatency: number;
}

const metrics: Record<string, EndpointMetric> = {};

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    const key = `${req.method} ${req.route?.path || req.path}`;

    if (!metrics[key]) {
      metrics[key] = { count: 0, errors: 0, totalLatency: 0 };
    }

    metrics[key].count++;
    metrics[key].totalLatency += duration;
    if (res.statusCode >= 400) {
      metrics[key].errors++;
    }
  });

  next();
}

export function getMetrics(): Record<string, EndpointMetric & { avgLatency: number }> {
  const result: Record<string, EndpointMetric & { avgLatency: number }> = {};
  for (const [key, m] of Object.entries(metrics)) {
    result[key] = {
      ...m,
      avgLatency: m.count > 0 ? Math.round(m.totalLatency / m.count) : 0,
    };
  }
  return result;
}
