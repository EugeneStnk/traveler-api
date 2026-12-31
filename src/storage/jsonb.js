// A plan with all its locations is one row of travel_plan_documents (db/migrations/002_jsonb_storage.sql):
//   document   the fields of the plan
//   locations  array of locations sorted by visit_order
// Every change is a single UPDATE. It locks the row, and a parallel UPDATE of the same plan
// waits and then works with the new document, so no change is lost.
//
// Values are sent as separate parameters and cast to the same types as the columns of the
// tables, so rounding and errors do not depend on the storage.
import { notFound, versionConflict } from '../errors.js';
import { LOCATION_COLUMNS, PLAN_COLUMNS } from '../validation.js';

export const TABLE = 'travel_plan_documents';

const TYPES = {
  start_date: 'date',
  end_date: 'date',
  budget: 'numeric(10,2)',
  is_public: 'boolean',
  latitude: 'numeric(10,6)',
  longitude: 'numeric(11,6)',
  arrival_date: 'timestamptz',
  departure_date: 'timestamptz',
  visit_order: 'integer',
};

// Always UTC and of the same length, so such strings are compared as times
const utc = (value) => `to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** "'title', $1::text, 'budget', $2::numeric(10,2)" for jsonb_build_object. */
function fields(columns, data, params) {
  return columns
    .filter((column) => data[column] !== undefined)
    .map((column) => {
      const value = `$${params.push(data[column])}::${TYPES[column] ?? 'text'}`;
      return `'${column}', ${TYPES[column] === 'timestamptz' ? utc(value) : value}`;
    })
    .join(', ');
}

/** All fields are always present in a document: those that were not sent are null. */
const complete = (columns, data, defaults = {}) =>
  Object.fromEntries(
    columns.map((column) => [column, data[column] === undefined ? (defaults[column] ?? null) : data[column]]),
  );

// ---- Rows to the same objects as the tables give ----

const toDate = (value) => value && new Date(value);

const toPlan = ({ id, version, updated_at, document }) => ({
  id,
  ...Object.fromEntries(PLAN_COLUMNS.map((column) => [column, document[column]])),
  version,
  created_at: toDate(document.created_at),
  updated_at,
});

const toLocation = (planId, location) => ({
  id: location.id,
  travel_plan_id: planId,
  name: location.name,
  address: location.address,
  latitude: location.latitude,
  longitude: location.longitude,
  visit_order: location.visit_order,
  arrival_date: toDate(location.arrival_date),
  departure_date: toDate(location.departure_date),
  budget: location.budget,
  notes: location.notes,
  version: location.version,
  created_at: toDate(location.created_at),
});

// ---- Plans ----

// The locations are not read here: TOAST keeps a long array outside of the row
export async function listPlans(db) {
  const { rows } = await db.query(
    `SELECT id, version, updated_at, document, cardinality(location_ids) AS location_count
     FROM travel_plan_documents
     ORDER BY updated_at DESC`,
  );
  return rows.map((row) => ({ ...toPlan(row), location_count: row.location_count }));
}

export async function createPlan(db, id, data) {
  const params = [id];
  const values = complete(PLAN_COLUMNS, data, { currency: 'USD', is_public: false });
  const { rows } = await db.query(
    `INSERT INTO travel_plan_documents (id, document)
     VALUES ($1, jsonb_build_object(${fields(PLAN_COLUMNS, values, params)},
                                    'created_at', ${utc('now()')}))
     RETURNING id, version, updated_at, document`,
    params,
  );
  return toPlan(rows[0]);
}

export async function readPlan(db, id) {
  const { rows } = await db.query(
    `SELECT id, version, updated_at, document, locations
     FROM travel_plan_documents WHERE id = $1`,
    [id],
  );
  if (rows.length === 0) return undefined;
  const [row] = rows;
  return { ...toPlan(row), locations: row.locations.map((l) => toLocation(row.id, l)) };
}

export async function updatePlan(db, id, version, data) {
  const params = [id, version];
  const { rows } = await db.query(
    `UPDATE travel_plan_documents
     SET document = document || jsonb_build_object(${fields(PLAN_COLUMNS, data, params)}),
         version = version + 1, updated_at = now()
     WHERE id = $1 AND version = $2
     RETURNING id, version, updated_at, document`,
    params,
  );
  if (rows.length === 0) {
    const current = await db.query('SELECT version FROM travel_plan_documents WHERE id = $1', [id]);
    if (current.rows.length === 0) throw notFound('Travel plan');
    throw versionConflict('Travel plan', current.rows[0].version);
  }
  return toPlan(rows[0]);
}

export async function deletePlan(db, id) {
  return (await db.query('DELETE FROM travel_plan_documents WHERE id = $1', [id])).rowCount > 0;
}

// ---- Locations. As in the tables, their changes do not touch version and updated_at of the plan ----

// location_ids has the same order as the array, it is filled in by a trigger
const POSITION = 'array_position(location_ids, $1::uuid) - 1';
const FOUND = 'location_ids @> ARRAY[$1::uuid]'; // GIN index

// The array is sorted, so the last location has the greatest visit_order
export async function addLocation(db, planId, id, data) {
  const params = [planId, id];
  const { rows } = await db.query(
    `UPDATE travel_plan_documents
     SET locations = locations || jsonb_build_object(
       'id', $2::uuid, ${fields(LOCATION_COLUMNS, complete(LOCATION_COLUMNS, data), params)},
       'visit_order', COALESCE((locations -> -1 ->> 'visit_order')::int, 0) + 1,
       'version', 1, 'created_at', ${utc('now()')})
     WHERE id = $1
     RETURNING id, locations -> -1 AS location`,
    params,
  );
  if (rows.length === 0) throw notFound('Travel plan');
  return toLocation(rows[0].id, rows[0].location);
}

export async function updateLocation(db, id, version, data) {
  const params = [id, version];
  const changes = `jsonb_build_object(${fields([...LOCATION_COLUMNS, 'visit_order'], data, params)})
    || jsonb_build_object('version', $2::int + 1)`;
  const locations =
    data.visit_order === undefined
      ? `jsonb_set(locations, ARRAY[(${POSITION})::text], (locations -> (${POSITION})) || ${changes})`
      : reordered(changes, `$${params.push(data.visit_order)}::int`);
  const { rows } = await db.query(
    `UPDATE travel_plan_documents
     SET locations = ${locations}
     WHERE ${FOUND} AND (locations -> (${POSITION}) ->> 'version')::int = $2
     RETURNING id, locations -> (${POSITION}) AS location`,
    params,
  );
  if (rows.length === 0) {
    const current = await db.query(
      `SELECT (locations -> (${POSITION}) ->> 'version')::int AS version
       FROM travel_plan_documents WHERE ${FOUND}`,
      [id],
    );
    if (current.rows.length === 0) throw notFound('Location');
    throw versionConflict('Location', current.rows[0].version);
  }
  return toLocation(rows[0].id, rows[0].location);
}

/**
 * The whole array in the new order. If the position is taken, the locations between the old
 * and the new position shift by one and get a new version, as in relational.js.
 */
const reordered = (changes, to) => `(
  SELECT jsonb_agg(changed ORDER BY (changed ->> 'visit_order')::int)
  FROM (
    SELECT CASE
      WHEN l ->> 'id' = $1::uuid::text THEN l || ${changes}
      WHEN taken AND (l ->> 'visit_order')::int BETWEEN LEAST(old, ${to}) AND GREATEST(old, ${to})
        THEN l || jsonb_build_object(
          'visit_order', (l ->> 'visit_order')::int + CASE WHEN old > ${to} THEN 1 ELSE -1 END,
          'version', (l ->> 'version')::int + 1)
      ELSE l END AS changed
    FROM jsonb_array_elements(locations) AS l,
      (SELECT (locations -> (${POSITION}) ->> 'visit_order')::int AS old,
              locations @> jsonb_build_array(jsonb_build_object('visit_order', ${to})) AS taken) AS me
  ) AS shifted)`;

export async function deleteLocation(db, id) {
  const { rows } = await db.query(
    `UPDATE travel_plan_documents SET locations = locations - (${POSITION})
     WHERE ${FOUND}
     RETURNING id`,
    [id],
  );
  return rows[0]?.id;
}
