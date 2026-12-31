import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { parseServers } from '../../src/config.js';
import { CHANGES } from '../storage/sql.js';
import { init } from './init.js';
import { CommandError, exclusive, syncStores } from './lib.js';
import { cleanup, move, showMap } from './move.js';
import { resolvePrepared, runSql, showPrepared } from './sql.js';
import { storage } from './storage.js';

const USAGE = `Commands:
  npm run shard:sql -- file.sql              run the file in all 16 databases or in none
  npm run shard:tx -- list | resolve         transactions left by an interrupted shard:sql
  npm run shard:move -- db_5 postgres_02     move a database to another server
  npm run shard:move -- db_5 --abort         undo a move interrupted before the switch
  npm run shard:cleanup -- db_5              drop the copy left on the old server
  npm run shard:map [-- sync]                show the map; sync the registry and mapping.json
  npm run shard:storage -- status | to-jsonb | to-relational | drop-old   tables or JSONB
  npm run shard:init                         create what is missing: roles, databases, tables`;

const commands = {
  init: () => exclusive(init),
  async sql([file]) {
    if (!file) return usage();
    const sql = await text(process.stdin); // the file is passed through stdin
    if (!sql.trim()) throw new CommandError(`${file} is empty`);
    const count = await exclusive((stillLocked) => runSql(sql, file, stillLocked));
    console.log(`${file}: done in ${count} databases`);
  },
  tx([action = 'list']) {
    if (action === 'list') return showPrepared();
    if (action === 'resolve') return exclusive(resolvePrepared);
    return usage();
  },
  move([database, server], { abort }) {
    const [target] = parseServers(server);
    if (!database || (!target && !abort)) return usage();
    return exclusive((stillLocked) => move(database, target, stillLocked, { abort }));
  },
  cleanup: ([database]) => (database ? exclusive(() => cleanup(database)) : usage()),
  storage: ([action = 'status']) =>
    ['status', ...CHANGES].includes(action) ? storage(action) : usage(),
  async map([action]) {
    if (action === 'sync') await exclusive(syncStores);
    await showMap();
  },
};

function usage() {
  console.error(USAGE);
  process.exitCode = 1;
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { abort: { type: 'boolean' } },
  });
  const [name, ...args] = positionals;
  await (Object.hasOwn(commands, name) ? commands[name](args, values) : usage());
} catch (err) {
  console.error(err instanceof CommandError ? err.message : err);
  process.exitCode = 1;
}
