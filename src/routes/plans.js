import { Router } from 'express';
import { allDbs, dbFor } from '../db.js';
import { notFound } from '../errors.js';
import { newLocationId, newPlanId } from '../ids.js';
import { getCached, invalidate } from '../plan-cache.js';
import { storage } from '../storage/index.js';
import {
  checkId,
  createLocationSchema,
  createPlanSchema,
  parseBody,
  updatePlanSchema,
} from '../validation.js';

export const plansRouter = Router();
plansRouter.param('id', checkId);

plansRouter.get('/', async (req, res) => {
  const [first, ...others] = await Promise.all(allDbs.map((db) => storage.listPlans(db)));
  let plans = first;
  if (others.length > 0) {
    // Every part is already sorted by the database; sort() merges sorted runs quickly
    plans = [first, ...others].flat();
    plans.sort((a, b) => b.updated_at - a.updated_at);
  }
  res.json(plans);
});

plansRouter.post('/', async (req, res) => {
  const data = parseBody(createPlanSchema, req.body);
  const id = newPlanId();
  res.status(201).json(await storage.createPlan(dbFor(id), id, data));
});

// The cache keeps ready JSON text, so a hit costs neither SQL nor serialization.
plansRouter.get('/:id', async (req, res) => {
  const id = req.params.id.toLowerCase();
  const { value, hit } = await getCached(id, async () => {
    const plan = await storage.readPlan(dbFor(id), id);
    return plan && JSON.stringify(plan);
  });
  if (value === undefined) throw notFound('Travel plan');
  res.set('X-Cache', hit ? 'HIT' : 'MISS').type('json').send(value);
});

plansRouter.put('/:id', async (req, res) => {
  const { version, ...data } = parseBody(updatePlanSchema, req.body);
  const plan = await storage.updatePlan(dbFor(req.params.id), req.params.id, version, data);
  invalidate(plan.id);
  res.json(plan);
});

plansRouter.delete('/:id', async (req, res) => {
  const deleted = await storage.deletePlan(dbFor(req.params.id), req.params.id);
  if (!deleted) throw notFound('Travel plan');
  invalidate(req.params.id.toLowerCase());
  res.status(204).end();
});

plansRouter.post('/:id/locations', async (req, res) => {
  const data = parseBody(createLocationSchema, req.body);
  const planId = req.params.id;
  const location = await storage.addLocation(dbFor(planId), planId, newLocationId(planId), data);
  invalidate(location.travel_plan_id);
  res.status(201).json(location);
});
