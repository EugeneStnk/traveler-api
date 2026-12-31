export class HttpError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

export const validationError = (details) =>
  new HttpError(400, { error: 'Validation error', details });

export const notFound = (what) => new HttpError(404, { error: `${what} not found` });

export const versionConflict = (what, currentVersion) =>
  new HttpError(409, {
    error: `Conflict: ${what} was modified by another user`,
    current_version: currentVersion,
    message: 'Please refresh and try again',
  });

/** Translates known errors into HTTP responses; everything else becomes a 500. */
function toHttpError(err) {
  if (err instanceof HttpError) {
    if (err.explanation) console.error(err.explanation);
    return err;
  }
  // The trigger storage_guard: the data has been migrated while this process was working
  if (err.code === 'TS001') {
    return new HttpError(503, { error: 'The storage has been changed, the application must be restarted' });
  }

  // Errors of express.json(): malformed JSON, too large body, wrong charset
  if (err.type?.startsWith('entity.') || err.type?.endsWith('.unsupported')) {
    return validationError([`Invalid request body: ${err.message}`]);
  }
  // Malformed percent-encoding in the URL
  if (err instanceof URIError) return validationError(['Malformed URL']);
  // PostgreSQL: CHECK violation, or class 22 (value out of range / bad format)
  if (err.code === '23514') {
    return validationError([`Constraint violated: ${err.constraint}`]);
  }
  if (typeof err.code === 'string' && /^22[0-9A-Z]{3}$/.test(err.code)) {
    return validationError([err.message]);
  }
  return null;
}

// Express recognises an error handler by its four arguments.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let httpError = toHttpError(err);
  if (!httpError) {
    console.error(err); // details stay in the log and are not shown to the client
    httpError = new HttpError(500, { error: 'Internal server error' });
  }
  res
    .status(httpError.status)
    .json({ ...httpError.body, timestamp: new Date().toISOString() });
}
