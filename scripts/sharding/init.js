// Prepares empty servers: roles, 16 databases, tables and the registry.
// Everything that already exists is left as it is, so it runs at every start.
import { readFile } from 'node:fs/promises';
import { SHARD_KEYS } from '../../src/shard-map.js';
import {
  CommandError,
  MAP_FILE,
  admin,
  allServers,
  app,
  databaseExists,
  ident,
  literal,
  readStores,
  registryServers,
  replicator,
  sameServer,
  withClient,
  writeRegistry,
} from './lib.js';
import { runSql } from './sql.js';

const sqlFile = (name) => readFile(new URL(`../../db/${name}`, import.meta.url), 'utf8');

export async function init(stillLocked) {
  const { map } = await readStores();
  const servers = allServers(map);
  for (const server of servers) await createRoles(server);
  for (const key of SHARD_KEYS) await createDatabase(map[key], map[key].database);
  for (const server of registryServers) await createDatabase(server, 'registry');
  await createRegistry();

  const { map: current, registry } = await readStores();
  for (const key of SHARD_KEYS) {
    if (!registry[key]) await writeRegistry(key, current[key]);
  }
  const { file, registry: stored } = await readStores();
  if (SHARD_KEYS.some((key) => file[key].version !== stored[key].version)) {
    console.error(`${MAP_FILE} and the registry differ, run: npm run shard:map -- sync`);
  }
  await createTables(current, stillLocked);
  console.log(`${SHARD_KEYS.length} databases on ${servers.length} servers are ready`);
}

async function createRoles(server) {
  await withClient(server, 'postgres', async (db) => {
    const role = async ({ user, password }, options) => {
      const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [user]);
      const action = rowCount === 0 ? 'CREATE' : 'ALTER';
      await db.query(
        `${action} ROLE ${ident(user)} WITH LOGIN PASSWORD ${literal(password)}
         NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS ${options}`,
      );
    };
    if ([app.user, replicator.user].includes(admin.user) || app.user === replicator.user) {
      throw new CommandError('DB_USER, APP_DB_USER and REPLICATION_USER must be different roles');
    }
    await role(app, 'NOREPLICATION');
    await role(replicator, 'REPLICATION');
    await db.query(`GRANT pg_read_all_data TO ${ident(replicator.user)}`); // the initial copy
  });
}

async function createDatabase(server, database) {
  if (await databaseExists(server, database)) return;
  await withClient(server, 'postgres', (db) =>
    db.query(`CREATE DATABASE ${ident(database)} TEMPLATE template0`),
  );
}

/** Tables created later by shard:sql become available to the application by themselves. */
async function grantFutureTables(entry) {
  const role = ident(app.user);
  await withClient(entry, entry.database, async (db) => {
    await db.query(
      `ALTER DEFAULT PRIVILEGES GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
    );
    await db.query(`ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO ${role}`);
    await db.query(`ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO ${role}`);
  });
}

async function createTables(map, stillLocked) {
  const states = await Promise.all(
    SHARD_KEYS.map((key) =>
      withClient(map[key], map[key].database, async (db) => {
        const { rows } = await db.query(
          // Without the tables of plans the data may be in JSONB: npm run shard:storage
          "SELECT coalesce(to_regclass('travel_plans'), to_regclass('storage_info')) IS NOT NULL AS ready",
        );
        return rows[0].ready;
      }),
    ),
  );
  if (states.every(Boolean)) return;
  if (states.some(Boolean)) {
    throw new CommandError('Only a part of the databases has tables, check: npm run shard:tx -- list');
  }
  for (const key of SHARD_KEYS) await grantFutureTables(map[key]);
  await runSql(await sqlFile('migrations/001_schema.sql'), '001_schema.sql', stillLocked);
}

/** The first server holds the registry, the others receive it by logical replication. */
async function createRegistry() {
  const [main, ...copies] = registryServers;
  const exists = async (db, query) => (await db.query(query)).rowCount > 0;
  for (const server of registryServers) {
    await withClient(server, 'registry', async (db) => {
      if (!(await exists(db, "SELECT 1 FROM pg_tables WHERE tablename = 'shard_map'"))) {
        await db.query(await sqlFile('sharding/registry.sql'));
      }
      await db.query(`GRANT SELECT ON shard_map TO ${ident(app.user)}`);
      if (!sameServer(server, main)) return;
      if (!(await exists(db, "SELECT 1 FROM pg_tables WHERE tablename = 'sql_runs'"))) {
        await db.query(await sqlFile('sharding/sql_runs.sql'));
      }
      if (!(await exists(db, "SELECT 1 FROM pg_publication WHERE pubname = 'registry'"))) {
        await db.query('CREATE PUBLICATION registry FOR TABLE shard_map');
      }
    });
  }
  const connection =
    `host='${main.host}' port='${main.port}' dbname='registry' ` +
    `user='${replicator.user}' password='${replicator.password.replace(/[\\']/g, '\\$&')}'`;
  for (const server of copies) {
    await withClient(server, 'registry', async (db) => {
      const slot = `registry_${server.host}`.toLowerCase().replace(/\W/g, '_');
      if (await exists(db, "SELECT 1 FROM pg_subscription WHERE subname = 'registry'")) {
        await db.query(`ALTER SUBSCRIPTION registry CONNECTION ${literal(connection)}`);
        return;
      }
      await db.query(
        `CREATE SUBSCRIPTION registry CONNECTION ${literal(connection)}
         PUBLICATION registry WITH (slot_name = ${ident(slot)})`,
      );
    });
  }
}
