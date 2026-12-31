// Runs scripts/storage/cli.js in the "tools" container of docker-compose.yml: the database
// has no open ports, so it is reachable only from the network of the containers.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { status, error } = spawnSync(
  'docker',
  [
    ...['compose', '--progress', 'quiet', 'run', '--rm', '--no-TTY', '--no-deps', 'tools'],
    ...['node', 'scripts/storage/cli.js', ...process.argv.slice(2)],
  ],
  { cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', 'inherit', 'inherit'] },
);
if (error) console.error(error.message);
process.exitCode = status ?? 1;
