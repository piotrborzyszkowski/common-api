import express from 'express';
import cors from 'cors';
import { requestLogging } from './middleware/logging';
import { metricsMiddleware, getMetrics } from './middleware/metrics';

// v2 routes (DynamoDB + Cognito auth)
import v2AreasRouter from './routes/v2/areas';
import v2PlantsRouter from './routes/v2/plants';
import v2SpeciesRouter from './routes/v2/species';
import v2AnalyzeRouter from './routes/v2/analyze';
import v2AiRouter from './routes/v2/ai';
import v2SyncRouter from './routes/v2/sync';

const app = express();

app.use(cors());
// AI endpoints accept base64 photos in the JSON body — allow up to 15 MB on
// /v2/ai only (photoBase64 itself is capped at 10 MB in the route validation).
// This parser must run before the global one; the global parser then skips
// bodies that are already parsed.
app.use('/v2/ai', express.json({ limit: '15mb' }));
// A sync push carries up to SYNC_MAX_PUSH_BYTES (3 MB by default) of entity
// payloads; leave headroom so a legal push is never rejected by the parser.
app.use('/v2/sync', express.json({ limit: '4mb' }));
app.use(express.json());
app.use(requestLogging);
app.use(metricsMiddleware);

// Health check — no auth required
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Metrics endpoint — no auth required
app.get('/metrics', (_req, res) => {
  res.json(getMetrics());
});

// v2 API routes (DynamoDB + Cognito auth)
app.use('/v2/areas', v2AreasRouter);
app.use('/v2/plants', v2PlantsRouter);
app.use('/v2/species', v2SpeciesRouter);
app.use('/v2/plants', v2AnalyzeRouter);
app.use('/v2/ai', v2AiRouter);
app.use('/v2/sync', v2SyncRouter);

// Body-parser failures (oversized/malformed JSON) otherwise fall through to
// Express' HTML error page — keep the JSON error envelope consistent instead.
app.use(
  (err: Error & { type?: string; status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large' });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON' });
    }
    return next(err);
  },
);

export default app;
