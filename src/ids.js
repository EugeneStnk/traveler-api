import { randomUUID } from 'node:crypto';

// The last character of an id selects the database, so the application generates ids.
export const newPlanId = randomUUID;

/** PUT /locations/:id has no plan id, so a location ends with the character of its plan. */
export const newLocationId = (planId) => randomUUID().slice(0, -1) + planId.at(-1).toLowerCase();
