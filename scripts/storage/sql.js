// SQL of the storage commands. The same text works for one database and for each of the 16.
import { readFile } from 'node:fs/promises';

const sqlFile = (name) => readFile(new URL(`../../db/${name}`, import.meta.url), 'utf8');
export const CHANGES = ['to-jsonb', 'to-relational', 'drop-old'];

/** An expected problem: the message is enough, the stack is not shown. */
export class StorageError extends Error {}

const SIZES = `SELECT
  to_regclass('travel_plans') IS NOT NULL AS relational,
  to_regclass('travel_plan_documents') IS NOT NULL AS jsonb,
  to_regclass('storage_info') IS NOT NULL AS marked,
  coalesce(pg_total_relation_size(to_regclass('travel_plans')), 0)::float8
    + coalesce(pg_total_relation_size(to_regclass('locations')), 0)::float8 AS relational_bytes,
  coalesce(pg_total_relation_size(to_regclass('travel_plan_documents')), 0)::float8 AS jsonb_bytes`;

/** { storage, changedAt, relational, jsonb }: every copy is null or { plans, locations, bytes }. */
export async function readState(db, { count = false } = {}) {
  const [found] = (await db.query(SIZES)).rows;
  const [marker] = found.marked
    ? (await db.query('SELECT storage, changed_at FROM storage_info')).rows
    : [];
  const counts = async (sql) => (count ? (await db.query(sql)).rows[0] : {});
  return {
    storage: marker?.storage ?? 'relational',
    changedAt: marker?.changed_at,
    relational: found.relational && {
      bytes: found.relational_bytes,
      ...(await counts(`SELECT (SELECT count(*)::int FROM travel_plans) AS plans,
                               (SELECT count(*)::int FROM locations) AS locations`)),
    },
    jsonb: found.jsonb && {
      bytes: found.jsonb_bytes,
      ...(await counts(`SELECT count(*)::int AS plans,
                               coalesce(sum(cardinality(location_ids)), 0)::int AS locations
                        FROM travel_plan_documents`)),
    },
  };
}

/** Creates the tables of both storages; nothing changes if they already exist. */
export const schemaSql = async (state) =>
  (state.relational ? '' : `${await sqlFile('migrations/001_schema.sql')}\n`) +
  (await sqlFile('migrations/002_jsonb_storage.sql'));

/** The whole command as one text, it must be run in one transaction. */
export async function commandSql(command, state) {
  if (command === 'drop-old') {
    if (!(state.storage === 'jsonb' ? state.relational : state.jsonb)) {
      throw new StorageError('There is no old copy');
    }
    return sqlFile('storage/drop-old.sql');
  }
  const target = command.replace('to-', '');
  if (state.storage === target) throw new StorageError(`The storage is already ${target}`);
  return `${await schemaSql(state)}\n${await sqlFile(`storage/${command}.sql`)}`;
}

/** The application checks the marker on new connections, so the old ones are closed. */
export const DISCONNECT_APP = `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE datname = current_database() AND application_name = 'traveler-api'`;

export const describeState = (state) => ({
  storage: state.storage,
  ...Object.fromEntries(
    ['relational', 'jsonb'].map((name) => {
      const copy = state[name];
      if (!copy) return [name, '-'];
      const size = `${Math.round(copy.bytes / 1024)} KiB`;
      return [name, `${copy.plans} plans, ${copy.locations} locations, ${size}`];
    }),
  ),
  'changed at': state.changedAt?.toISOString() ?? '-',
});

export function nextStep(command) {
  if (command === 'drop-old') return 'The old copy is dropped';
  const target = command.replace('to-', '');
  return `The data is now ${target}. Start the application with STORAGE=${target}. The old copy is kept, drop-old removes it`;
}
