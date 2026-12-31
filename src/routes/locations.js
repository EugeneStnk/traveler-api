import { Router } from 'express';
import { dbFor } from '../db.js';
import { notFound } from '../errors.js';
import { invalidate } from '../plan-cache.js';
import { storage } from '../storage/index.js';
import { checkId, parseBody, updateLocationSchema } from '../validation.js';

export const locationsRouter = Router();
locationsRouter.param('id', checkId);

locationsRouter.put('/:id', async (req, res) => {
  const { version, ...data } = parseBody(updateLocationSchema, req.body);
  const { id } = req.params;
  const location = await storage.updateLocation(dbFor(id), id, version, data);
  invalidate(location.travel_plan_id);
  res.json(location);
});

locationsRouter.delete('/:id', async (req, res) => {
  const planId = await storage.deleteLocation(dbFor(req.params.id), req.params.id);
  if (!planId) throw notFound('Location');
  invalidate(planId);
  res.status(204).end();
});
