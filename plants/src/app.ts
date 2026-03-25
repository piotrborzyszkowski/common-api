import express from 'express';
import cors from 'cors';
import { requestLogging } from './middleware/logging';
import { metricsMiddleware, getMetrics } from './middleware/metrics';
import areasRouter from './routes/areas';
import plantsRouter from './routes/plants';
import speciesRouter from './routes/species';
import plantSuggestionsRouter from './routes/plantSuggestions';

// v2 routes (DynamoDB + Cognito auth)
import v2AreasRouter from './routes/v2/areas';
import v2PlantsRouter from './routes/v2/plants';
import v2SpeciesRouter from './routes/v2/species';
import v2AnalyzeRouter from './routes/v2/analyze';

const app = express();

app.use(cors());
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

// v1 API routes (PostgreSQL + device-id auth — kept for backward compatibility)
app.use('/api/v1/areas', areasRouter);
app.use('/api/v1/plants', plantsRouter);
app.use('/api/v1/species', speciesRouter);
app.use('/api/v1/plant-suggestions', plantSuggestionsRouter);

// v2 API routes (DynamoDB + Cognito auth)
app.use('/api/v2/areas', v2AreasRouter);
app.use('/api/v2/plants', v2PlantsRouter);
app.use('/api/v2/species', v2SpeciesRouter);
app.use('/api/v2/plants', v2AnalyzeRouter);

export default app;
