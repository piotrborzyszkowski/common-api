import dotenv from 'dotenv';
dotenv.config();

import { loadConfig } from './config';
import { logger } from './config/logger';
import { initFeatureFlags } from './services/featureFlags';
import app from './app';

const { port } = loadConfig();

// Best-effort: prime the feature-flag cache and start its background refresh
// before serving. initFeatureFlags never rejects (it falls back to safe code
// defaults), so a slow/unavailable S3 must not delay or block startup.
void initFeatureFlags();

app.listen(port, () => {
  logger.info(`organizer-api listening on port ${port}`);
});
