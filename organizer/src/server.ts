import dotenv from 'dotenv';
dotenv.config();

import { loadConfig } from './config';
import { logger } from './config/logger';
import app from './app';

const { port } = loadConfig();

app.listen(port, () => {
  logger.info(`organizer-api listening on port ${port}`);
});
