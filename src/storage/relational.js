// Plans and locations are rows of two tables. Rules are checked by the constraints.
import { notFound, versionConflict } from '../errors.js';
import { LOCATION_COLUMNS, PLAN_COLUMNS } from '../validation.js';

export const TABLE = 'travel_plans';

function insertSql(table, columns, data) {
  const used = columns.filter((column) => data[column] !== undefined);
  return {
    text: `INSERT INTO ${table} (${used.join(', ')})
           VALUES (${used.map((_, i) => `$${i + 1}`).join(', ')})
           RETURNING *`,
    values: used.map((column) => data[column]),
  };
}

/**
 * Builds the "a = $1, b = $2" part of an UPDATE from the fields that were sent.
 * Column names come only from the `columns` whitelist, values go as parameters.
 */
function buildSet(columns, data, params) {
  return columns
    .filter((column) => data[column] !== undefined)
    .map((column) => {
      params.push(data[column]);
      return `${column} = $${params.length}`;
    });
}

export async function listPlans(db) {
  const { rows } = await db.query(
    `SELECT p.*,
       (SELECT COUNT(*)::int FROM locations l WHERE l.travel_plan_id = p.id)
         AS location_count
     FROM travel_plans p
     ORDER BY p.updated_at DESC`,
  );
  return rows;
}

export async function createPlan(db, id, data) {
  const { text, values } = insertSql('travel_plans', ['id', ...PLAN_COLUMNS], { ...data, id });
  return (await db.query(text, values)).rows[0];
}

// The plan and its locations are read by a single statement, i.e. from one
// snapshot, so the answer never mixes states "before" and "after" someone's edit.
export async function readPlan(db, id) {
  const { rows } = await db.query(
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
  return plan;
}

// Problem 1: optimistic locking. The version check and the write are one atomic
// UPDATE; fields missing from the request keep their current values.
export async function updatePlan(db, id, version, data) {
  const params = [id, version];
  const set = buildSet(PLAN_COLUMNS, data, params);
  const { rows } = await db.query(
    `UPDATE travel_plans
     SET ${[...set, 'version = version + 1'].join(', ')}
     WHERE id = $1 AND version = $2
     RETURNING *`,
    params,
  );
  if (rows.length === 0) {
    // 0 rows affected: either there is no such plan or the version is outdated
    const current = await db.query('SELECT version FROM travel_plans WHERE id = $1', [id]);
    if (current.rows.length === 0) throw notFound('Travel plan');
    throw versionConflict('Travel plan', current.rows[0].version);
  }
  return rows[0];
}

export async function deletePlan(db, id) {
  return (await db.query('DELETE FROM travel_plans WHERE id = $1', [id])).rowCount > 0;
}

// Problem 2: parallel additions to the same plan are queued by the lock on the
// plan row, so the trigger computes MAX(visit_order) + 1 on up-to-date data.
// Different plans do not block each other.
export function addLocation(db, planId, id, data) {
  return db.withTransaction(async (client) => {
    const plan = await client.query('SELECT id FROM travel_plans WHERE id = $1 FOR UPDATE', [
      planId,
    ]);
    if (plan.rows.length === 0) throw notFound('Travel plan');
    const { text, values } = insertSql('locations', ['id', 'travel_plan_id', ...LOCATION_COLUMNS], {
      ...data,
      id,
      travel_plan_id: planId,
    });
    return (await client.query(text, values)).rows[0];
  });
}

export function updateLocation(db, id, version, data) {
  return data.visit_order === undefined
    ? changeLocation(db, id, version, data)
    : db.withTransaction((client) => moveLocation(client, id, version, data));
}

// Problem 3: optimistic locking, the same way as for plans. Only the fields that
// were sent are changed.
async function changeLocation(db, id, version, data) {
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
async function moveLocation(client, id, version, data) {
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

  const updated = await changeLocation(client, id, version, data);
  if (taken) {
    await client.query(
      `UPDATE locations SET visit_order = visit_order + $5, version = version + 1
       WHERE travel_plan_id = $1 AND id <> $2 AND visit_order BETWEEN $3 AND $4`,
      [planId, id, Math.min(from, to), Math.max(from, to), from > to ? 1 : -1],
    );
  }
  return updated;
}

export async function deleteLocation(db, id) {
  const { rows } = await db.query(
    'DELETE FROM locations WHERE id = $1 RETURNING travel_plan_id',
    [id],
  );
  return rows[0]?.travel_plan_id;
}
