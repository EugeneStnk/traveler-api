import { z } from 'zod';
import { validationError } from './errors.js';

const requiredText = z
  .string()
  .max(200)
  .refine((s) => s.trim().length > 0, 'must not be empty');

const money = z
  .number()
  .min(0)
  .max(99999999.99)
  .refine((n) => /^\d+(\.\d{1,2})?$/.test(String(n)), 'at most 2 decimal places');

// In UTC the year must keep 4 digits: other timestamps cannot be written in ISO 8601
const dateTime = z.iso.datetime({ offset: true }).refine((s) => {
  const year = new Date(s).getUTCFullYear();
  return year >= 1 && year <= 9999;
}, 'must be between the years 1 and 9999');

// ISO dates compare correctly as strings, timestamps need Date.
const datesInOrder = (d) => !d.start_date || !d.end_date || d.end_date >= d.start_date;
const visitInOrder = (d) =>
  !d.arrival_date ||
  !d.departure_date ||
  new Date(d.departure_date) >= new Date(d.arrival_date);

const planFields = z.object({
  title: requiredText,
  description: z.string().nullish(),
  start_date: z.iso.date().nullish(),
  end_date: z.iso.date().nullish(),
  budget: money.nullish(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'must be 3 uppercase letters').optional(),
  is_public: z.boolean().optional(),
});

const locationFields = z.object({
  name: requiredText,
  address: z.string().nullish(),
  latitude: z.number().min(-90).max(90).nullish(),
  longitude: z.number().min(-180).max(180).nullish(),
  arrival_date: dateTime.nullish(),
  departure_date: dateTime.nullish(),
  budget: money.nullish(),
  notes: z.string().nullish(),
});

const planDates = { message: 'must be >= start_date', path: ['end_date'] };
const visitDates = { message: 'must be >= arrival_date', path: ['departure_date'] };

export const createPlanSchema = planFields.refine(datesInOrder, planDates);
export const updatePlanSchema = planFields
  .extend({ version: z.int().min(1) })
  .refine(datesInOrder, planDates);

export const createLocationSchema = locationFields.refine(visitInOrder, visitDates);
export const updateLocationSchema = locationFields
  .partial()
  .extend({
    // The upper bound keeps MAX(visit_order) + 1 far from the INTEGER limit
    visit_order: z.int().min(1).max(1_000_000).optional(),
    version: z.int().min(1),
  })
  .refine(visitInOrder, visitDates);

export const PLAN_COLUMNS = Object.keys(planFields.shape);
export const LOCATION_COLUMNS = Object.keys(locationFields.shape);

/** Returns the checked body (unknown fields dropped) or throws a 400 error. */
export function parseBody(schema, body) {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  throw validationError(
    result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
  );
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Middleware for router.param(): rejects ids that are not UUIDs. */
export function checkId(req, res, next, id) {
  next(UUID.test(id) ? undefined : validationError(['id: must be a UUID']));
}
