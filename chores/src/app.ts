import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { loadConfig } from './config';
import { cognitoAuthHook } from './auth/cognito';
import { healthRoutes } from './routes/health';
import { templateRoutes } from './routes/templates';
import { familyRoutes } from './routes/families';
import { kidRoutes } from './routes/kids';
import { choreRoutes } from './routes/chores';
import { todayRoutes } from './routes/today';
import { reportRoutes } from './routes/reports';

export async function buildApp(): Promise<FastifyInstance> {
  const config = loadConfig();

  const app = Fastify({
    logger: {
      level: config.logLevel,
    },
  });

  // Register CORS
  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  // Register unauthenticated routes
  await app.register(healthRoutes);

  // Register chore templates (no auth)
  await app.register(templateRoutes, { prefix: '/api/v1' });

  // Auth hook for all /api/v1 routes except templates
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url;

    // Skip auth for health and templates
    if (url === '/health' || url.startsWith('/api/v1/chore-templates')) {
      return;
    }

    // Apply auth to all other /api/v1 routes
    if (url.startsWith('/api/v1')) {
      await cognitoAuthHook(request, reply);
    }
  });

  // Register authenticated routes under /api/v1
  await app.register(familyRoutes, { prefix: '/api/v1' });
  await app.register(kidRoutes, { prefix: '/api/v1' });
  await app.register(choreRoutes, { prefix: '/api/v1' });
  await app.register(todayRoutes, { prefix: '/api/v1' });
  await app.register(reportRoutes, { prefix: '/api/v1' });

  // Global error handler
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    request.log.error({ err: error }, 'Unhandled error');

    const statusCode = error.statusCode || 500;
    const message = statusCode === 500 ? 'Internal Server Error' : error.message;

    reply.code(statusCode).send({
      error: message,
      statusCode,
    });
  });

  return app;
}
