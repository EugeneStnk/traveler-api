// shard:storage - the storage of all 16 databases is changed together: everywhere or nowhere.
import { SHARD_KEYS, addressOf } from '../../src/shard-map.js';
import {
  CHANGES,
  DISCONNECT_APP,
  StorageError,
  commandSql,
  describeState,
  nextStep,
  readState,
} from '../storage/sql.js';
import { CommandError, exclusive, readStores, withClient } from './lib.js';
import { runSql } from './sql.js';

const onEveryShard = async (map, fn) =>
  Promise.all(SHARD_KEYS.map((key) => withClient(map[key], map[key].database, fn)));

async function change(command, stillLocked) {
  const { map } = await readStores();
  const states = await onEveryShard(map, (db) => readState(db));
  const kind = ({ storage, relational, jsonb }) => `${storage} ${Boolean(relational)} ${Boolean(jsonb)}`;
  if (new Set(states.map(kind)).size > 1) {
    throw new CommandError('The databases have different storages, check: npm run shard:tx -- list');
  }
  const sql = await commandSql(command, states[0]).catch((err) => {
    throw err instanceof StorageError ? new CommandError(err.message) : err;
  });
  const started = performance.now();
  await runSql(sql, `storage ${command}`, stillLocked);
  console.log(`Done in ${SHARD_KEYS.length} databases in ${Math.round(performance.now() - started)} ms`);
  if (command !== 'drop-old') await onEveryShard(map, (db) => db.query(DISCONNECT_APP));
  console.log(nextStep(command));
}

export async function storage(command) {
  if (CHANGES.includes(command)) await exclusive((stillLocked) => change(command, stillLocked));
  const { map } = await readStores();
  const states = await onEveryShard(map, (db) => readState(db, { count: true }));
  console.table(
    Object.fromEntries(SHARD_KEYS.map((key, i) => [addressOf(map[key]), describeState(states[i])])),
  );
}
