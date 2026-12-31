import { Router } from 'express';
import { buildSet, dbFor } from '../db.js';
import { notFound, versionConflict } from '../errors.js';
import { invalidate } from '../plan-cache.js';
import {
  LOCATION_COLUMNS,
  checkId,
  parseBody,
  updateLocationSchema,
} from '../validation.js';

export const locationsRouter = Router();
locationsRouter.param('id', checkId);

// Problem 3: optimistic locking, the same way as for plans. Only the fields that
// were sent are changed.
async function updateLocation(db, id, { version, ...data }) {
  const params = [id, version];
  const set = buildSet([...LOCATION_COLUMNS, 'visit_order'], data, params);
  const { rows } = await db.query(
    `UPDATE locations
     SET ${[...set, 'version = version + 1'].join(', ')}
     WHERE id = $1 AND version = $2
     RETURNING *`,
    params,
  );
  if (rows.length === 0) {
    const current = await db.query('SELECT version FROM locations WHERE id = $1', [id]);
    if (current.rows.length === 0) throw notFound('Location');
    throw versionConflict('Location', current.rows[0].version);
  }
  return rows[0];
}

/**
 * Moves a location to another position. If the position is taken, the locations
 * between the old and the new position shift by one, so numbers stay unique.
 * The shifted rows get a new version as well: they have changed too.
 */
async function moveLocation(client, id, data) {
  // The same lock as for adding a location: one order change per plan at a time.
  const plan = await client.query(
    `SELECT id FROM travel_plans
     WHERE id = (SELECT travel_plan_id FROM locations WHERE id = $1)
     FOR UPDATE`,
    [id],
  );
  if (plan.rows.length === 0) throw notFound('Location');
  const planId = plan.rows[0].id;

  // Uniqueness of visit_order is checked at COMMIT, not after every statement
  await client.query('SET CONSTRAINTS unique_plan_order DEFERRED');
  const { rows } = await client.query(
    `SELECT me.visit_order AS old_order,
            EXISTS (SELECT 1 FROM locations o
                    WHERE o.travel_plan_id = $2 AND o.visit_order = $3 AND o.id <> $1)
              AS taken
     FROM locations me WHERE me.id = $1`,
    [id, planId, data.visit_order],
  );
  if (rows.length === 0) throw notFound('Location');
  const { old_order: from, taken } = rows[0];
  const to = data.visit_order;

  const updated = await updateLocation(client, id, data);
  if (taken) {
    await client.query(
      `UPDATE locations SET visit_order = visit_order + $5, version = version + 1
       WHERE travel_plan_id = $1 AND id <> $2 AND visit_order BETWEEN $3 AND $4`,
      [planId, id, Math.min(from, to), Math.max(from, to), from > to ? 1 : -1],
    );
  }
  return updated;
}

locationsRouter.put('/:id', async (req, res) => {
  const data = parseBody(updateLocationSchema, req.body);
  const { id } = req.params;
  const db = dbFor(id);
  const location =
    data.visit_order === undefined
      ? await updateLocation(db, id, data)
      : await db.withTransaction((client) => moveLocation(client, id, data));
  invalidate(location.travel_plan_id);
  res.json(location);
});

locationsRouter.delete('/:id', async (req, res) => {
  const { rows } = await dbFor(req.params.id).query(
    'DELETE FROM locations WHERE id = $1 RETURNING travel_plan_id',
    [req.params.id],
  );
  if (rows.length === 0) throw notFound('Location');
  invalidate(rows[0].travel_plan_id);
  res.status(204).end();
});
