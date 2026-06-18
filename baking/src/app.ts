import express from 'express';
import cors from 'cors';
import { requestLogging } from './middleware/logging';
import { errorHandler } from './errors';

import healthRouter from './routes/health';
import templateRatingsRouter from './routes/v1/templateRatings';

const app = express();

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());
app.use(requestLogging);

// Unauthenticated
app.use(healthRouter);

// Authenticated baking endpoints (app-level auth inside router)
app.use('/v1/template-ratings', templateRatingsRouter);

// Centralized error handling (must be last)
app.use(errorHandler);

export default app;
