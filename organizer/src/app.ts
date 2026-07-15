import express from 'express';
import cors from 'cors';
import { loadConfig } from './config';
import { requestLogging } from './middleware/logging';
import { metricsMiddleware } from './middleware/metrics';
import { errorHandler } from './errors';

import healthRouter from './routes/health';
import recognitionRouter from './routes/v1/recognition';
import accessorySuggestionsRouter from './routes/v1/accessorySuggestions';

const app = express();
const config = loadConfig();

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: config.maxUploadBytes + 1024 * 1024 }));
app.use(requestLogging);
app.use(metricsMiddleware);

// Unauthenticated
app.use(healthRouter);

// Authenticated organizer recognition endpoints (app-level auth inside router)
app.use('/v1/recognition', recognitionRouter);

// Authenticated organizer accessory-suggestion endpoints (feature-flagged inside router)
app.use('/v1/organizer', accessorySuggestionsRouter);

// Centralized error handling (must be last)
app.use(errorHandler);

export default app;
