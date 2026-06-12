import express from 'express';
import cors from 'cors';
import { loadConfig } from './config';
import { requestLogging } from './middleware/logging';
import { metricsMiddleware, getMetrics } from './middleware/metrics';
import { errorHandler } from './errors';

import healthRouter from './routes/health';
import bakeAnalysisRouter from './routes/v1/bakeAnalysis';

const app = express();
const config = loadConfig();

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: config.maxRequestBytes }));
app.use(requestLogging);
app.use(metricsMiddleware);

// Unauthenticated
app.use(healthRouter);
app.get('/metrics', (_req, res) => {
  res.json(getMetrics());
});

// Bake analysis (optional app-auth + rate-limit applied inside the router)
app.use('/v1/bake-analysis', bakeAnalysisRouter);

// Centralized error handling (must be last)
app.use(errorHandler);

export default app;
