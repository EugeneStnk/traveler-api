import { Router } from 'express';
import { pool, withTransaction, buildSet } from '../db.js';
import { notFound } from '../errors.js';
import {
  LOCATION_COLUMNS,
  checkId,
  parseBody,
  updateLocationSchema,
} from '../validation.js';

export const locationsRouter = Router();
locationsRouter.param('id', checkId);

/** Updates only the fields that were sent. */
async function updateLocation(db, id, data) {
  const params = [id];
  const set = buildSet([...LOCATION_COLUMNS, 'visit_order'], data, params);
  const { rows } = await db.query(
    set.length > 0
      ? `UPDATE locations SET ${set.join(', ')} WHERE id = $1 RETURNING *`
      : 'SELECT * FROM locations WHERE id = $1',
    params,
  );
  if (rows.length === 0) throw notFound('Location');
  return rows[0];
}

/**
 * Moves a location to another position. If the position is taken, the locations
 * between the old and the new position shift by one, so numbers stay unique.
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
      `UPDATE locations SET visit_order = visit_order + $5
       WHERE travel_plan_id = $1 AND id <> $2 AND visit_order BETWEEN $3 AND $4`,
      [planId, id, Math.min(from, to), Math.max(from, to), from > to ? 1 : -1],
    );
  }
  return updated;
}

locationsRouter.put('/:id', async (req, res) => {
  const data = parseBody(updateLocationSchema, req.body);
  const { id } = req.params;
  const location =
    data.visit_order === undefined
      ? await updateLocation(pool, id, data)
      : await withTransaction((client) => moveLocation(client, id, data));
  res.json(location);
});

locationsRouter.delete('/:id', async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM locations WHERE id = $1', [
    req.params.id,
  ]);
  if (rowCount === 0) throw notFound('Location');
  res.status(204).end();
});
