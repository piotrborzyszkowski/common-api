import express from 'express';
import cors from 'cors';
import { requestLogging } from './middleware/logging';

import v1AuthRouter from './routes/v1/auth';
import v1UsersRouter from './routes/v1/users';

const app = express();

app.use(cors());
app.use(express.json());
app.use(requestLogging);

// Health check — no auth required
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// v1 API routes (AWS Cognito under the hood)
app.use('/v1/auth', v1AuthRouter);
app.use('/v1/users', v1UsersRouter);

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
