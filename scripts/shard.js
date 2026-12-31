// Runs a command of scripts/sharding/cli.js in the "tools" container: the databases have
// no open ports, so they are reachable only from the network of the containers.
//   node scripts/shard.js move db_5 postgres_02
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [command, ...args] = process.argv.slice(2);
const root = fileURLToPath(new URL('..', import.meta.url));

// The SQL file is passed through stdin, so it may be anywhere on this computer
let input = 'ignore';
if (command === 'sql' && args[0] && !args[0].startsWith('-')) {
  try {
    input = openSync(args[0], 'r');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

// In Linux the files in config/sharding must keep their owner
const user = process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
const { status, error } = spawnSync(
  'docker',
  [
    ...['compose', '-f', 'docker-compose.sharded.yml', '--progress', 'quiet'],
    ...['run', '--rm', '--no-TTY', '--no-deps', ...user, 'tools'],
    ...['node', 'scripts/sharding/cli.js', command ?? 'help', ...args],
  ],
  { cwd: root, stdio: [input, 'inherit', 'inherit'] },
);
if (typeof input === 'number') closeSync(input);
if (error) console.error(error.message);
process.exitCode = status ?? 1;
