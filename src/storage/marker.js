// The database remembers which storage is in use (the table storage_info, created by the
// first migration). The application checks it on every new connection: with another STORAGE
// it would work with the copy that nobody updates any more.
import { config } from '../config.js';
import { HttpError } from '../errors.js';

export class StorageMismatch extends HttpError {
  constructor(message) {
    super(503, { error: 'The storage has been changed, the application must be restarted' });
    this.explanation = message;
  }
}

/** For the option "verify" of pg.Pool. */
export function verifyStorage(client, done) {
  readStorage(client)
    .then(({ storage, database }) => {
      if (storage === config.storage) return;
      const command = `to-${config.storage}`;
      throw new StorageMismatch(
        `STORAGE=${config.storage}, but the database "${database}" keeps its data as ${storage}. ` +
          `Set STORAGE=${storage} or migrate the data: npm run storage -- ${command}`,
      );
    })
    .then(() => done(), done);
}

/** A database without the table has never been migrated, so it is relational. */
export async function readStorage(client) {
  try {
    const { rows } = await client.query(
      'SELECT storage, current_database() AS database FROM storage_info',
    );
    return rows[0] ?? { storage: 'relational' };
  } catch (err) {
    if (err.code !== '42P01') throw err;
    return { storage: 'relational', database: client.database };
  }
}
