import { Router } from 'express';
import { allDbs, buildSet, dbFor } from '../db.js';
import { notFound, versionConflict } from '../errors.js';
import { newLocationId, newPlanId } from '../ids.js';
import { getCached, invalidate } from '../plan-cache.js';
import {
  PLAN_COLUMNS,
  LOCATION_COLUMNS,
  checkId,
  createLocationSchema,
  createPlanSchema,
  parseBody,
  updatePlanSchema,
} from '../validation.js';

export const plansRouter = Router();
plansRouter.param('id', checkId);

function insertSql(table, columns, data) {
  const used = columns.filter((column) => data[column] !== undefined);
  return {
    text: `INSERT INTO ${table} (${used.join(', ')})
           VALUES (${used.map((_, i) => `$${i + 1}`).join(', ')})
           RETURNING *`,
    values: used.map((column) => data[column]),
  };
}

const LIST_SQL = `SELECT p.*,
       (SELECT COUNT(*)::int FROM locations l WHERE l.travel_plan_id = p.id)
         AS location_count
FROM travel_plans p
ORDER BY p.updated_at DESC`;

plansRouter.get('/', async (req, res) => {
  const [first, ...others] = await Promise.all(allDbs.map((db) => db.query(LIST_SQL)));
  let plans = first.rows;
  if (others.length > 0) {
    // Every part is already sorted by the database; sort() merges sorted runs quickly
    plans = [first, ...others].flatMap(({ rows }) => rows);
    plans.sort((a, b) => b.updated_at - a.updated_at);
  }
  res.json(plans);
});

plansRouter.post('/', async (req, res) => {
  const data = parseBody(createPlanSchema, req.body);
  const id = newPlanId();
  const { rows } = await dbFor(id).query(
    insertSql('travel_plans', ['id', ...PLAN_COLUMNS], { ...data, id }),
  );
  res.status(201).json(rows[0]);
});

// The plan and its locations are read by a single statement, i.e. from one
// snapshot, so the answer never mixes states "before" and "after" someone's edit.
async function readPlan(id) {
  const { rows } = await dbFor(id).query(
    `SELECT p.*,
            COALESCE(
              (SELECT json_agg(l ORDER BY l.visit_order)
               FROM locations l WHERE l.travel_plan_id = p.id),
              '[]'
            ) AS locations
     FROM travel_plans p
     WHERE p.id = $1`,
    [id],
  );
  if (rows.length === 0) return undefined;

  const toIso = (value) => value && new Date(value).toISOString();
  const [plan] = rows;
  plan.locations = plan.locations.map((l) => ({
    ...l,
    arrival_date: toIso(l.arrival_date),
    departure_date: toIso(l.departure_date),
    created_at: toIso(l.created_at),
  }));
  return JSON.stringify(plan);
}

// The cache keeps ready JSON text, so a hit costs neither SQL nor serialization.
plansRouter.get('/:id', async (req, res) => {
  const id = req.params.id.toLowerCase();
  const { value, hit } = await getCached(id, () => readPlan(id));
  if (value === undefined) throw notFound('Travel plan');
  res.set('X-Cache', hit ? 'HIT' : 'MISS').type('json').send(value);
});

// Problem 1: optimistic locking. The version check and the write are one atomic
// UPDATE; fields missing from the request keep their current values.
plansRouter.put('/:id', async (req, res) => {
  const { version, ...data } = parseBody(updatePlanSchema, req.body);
  const params = [req.params.id, version];
  const set = buildSet(PLAN_COLUMNS, data, params);
  const db = dbFor(req.params.id);
  const { rows } = await db.query(
    `UPDATE travel_plans
     SET ${[...set, 'version = version + 1'].join(', ')}
     WHERE id = $1 AND version = $2
     RETURNING *`,
    params,
  );
  if (rows.length === 0) {
    // 0 rows affected: either there is no such plan or the version is outdated
    const current = await db.query('SELECT version FROM travel_plans WHERE id = $1', [
      req.params.id,
    ]);
    if (current.rows.length === 0) throw notFound('Travel plan');
    throw versionConflict('Travel plan', current.rows[0].version);
  }
  invalidate(rows[0].id);
  res.json(rows[0]);
});

plansRouter.delete('/:id', async (req, res) => {
  const { rowCount } = await dbFor(req.params.id).query(
    'DELETE FROM travel_plans WHERE id = $1',
    [req.params.id],
  );
  if (rowCount === 0) throw notFound('Travel plan');
  invalidate(req.params.id.toLowerCase());
  res.status(204).end();
});

// Problem 2: parallel additions to the same plan are queued by the lock on the
// plan row, so the trigger computes MAX(visit_order) + 1 on up-to-date data.
// Different plans do not block each other.
plansRouter.post('/:id/locations', async (req, res) => {
  const data = parseBody(createLocationSchema, req.body);
  const planId = req.params.id;
  const id = newLocationId(planId);
  const location = await dbFor(planId).withTransaction(async (client) => {
    const plan = await client.query(
      'SELECT id FROM travel_plans WHERE id = $1 FOR UPDATE',
      [planId],
    );
    if (plan.rows.length === 0) throw notFound('Travel plan');
    const { rows } = await client.query(
      insertSql('locations', ['id', 'travel_plan_id', ...LOCATION_COLUMNS], {
        ...data,
        id,
        travel_plan_id: planId,
      }),
    );
    return rows[0];
  });
  invalidate(location.travel_plan_id);
  res.status(201).json(location);
});
