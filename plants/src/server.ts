import dotenv from 'dotenv';
dotenv.config();

import { logger } from './config/logger';
import app from './app';

const PORT = parseInt(process.env.PORT || '3000', 10);

app.listen(PORT, () => {
  logger.info(`Server running on port ${PORT}`);
});
