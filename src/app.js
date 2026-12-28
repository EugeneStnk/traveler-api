import express from 'express';
import { errorHandler, notFound } from './errors.js';
import { health } from './routes/health.js';
import { locationsRouter } from './routes/locations.js';
import { plansRouter } from './routes/plans.js';

export const app = express();
app.disable('x-powered-by');

// XSS: answers are JSON only, and the browser must never treat them as HTML.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'none'");
  next();
});
app.use(express.json());

app.get('/health', health);
app.use('/api/travel-plans', plansRouter);
app.use('/api/locations', locationsRouter);

app.use(() => {
  throw notFound('Route');
});
app.use(errorHandler);
