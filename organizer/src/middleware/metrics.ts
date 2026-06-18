/**
 * Generic per-request Datadog instrumentation.
 *
 * Emits request volume, latency and success/failure for every route on a single
 * pass, so the broad API surface is observable without per-handler code. Flow-
 * specific signals (recognition outcomes, retry, tokens, cost) are emitted from
 * the services that own that data — see services/recognitionService.
 *
 * Cardinality is kept low by tagging a normalized route template (the mounted
 * path, not the concrete URL) and the status class, never raw paths or ids.
 */
import { Request, Response, NextFunction } from 'express';
import { increment, distribution } from '../services/metrics';

/** Resolves a low-cardinality route label, preferring the Express route template. */
function routeLabel(req: Request): string {
  // req.route is only populated once a handler matches; fall back to the mounted
  // base path so unmatched/404 requests still bucket sensibly.
  const template = (req.route as { path?: string } | undefined)?.path;
  const base = req.baseUrl || '';
  if (template) return `${base}${template}` || '/';
  return base || req.path || 'unknown';
}

function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();

  res.on('finish', () => {
    const status = res.statusCode;
    const tags = {
      method: req.method,
      route: routeLabel(req),
      status_code: status,
      status_class: statusClass(status),
      outcome: status >= 500 ? 'error' : status >= 400 ? 'client_error' : 'success',
    };
    increment('request.count', tags);
    distribution('request.latency', Date.now() - start, tags);
    if (status >= 400) {
      increment('request.error.count', tags);
    }
  });

  next();
}
