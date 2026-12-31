// How plans are stored: rows of two tables, or one row with JSONB documents per plan.
// Both modules export the same functions and return the same objects:
//   listPlans(db)                          [plan with location_count], newest first
//   createPlan(db, id, data)               plan
//   readPlan(db, id)                       plan with locations, or undefined
//   updatePlan(db, id, version, data)      plan; throws 404 or 409
//   deletePlan(db, id)                     true if there was such a plan
//   addLocation(db, planId, id, data)      location; throws 404
//   updateLocation(db, id, version, data)  location; throws 404 or 409
//   deleteLocation(db, id)                 id of its plan, or undefined
import { config } from '../config.js';
import * as jsonb from './jsonb.js';
import * as relational from './relational.js';

export const storage = { relational, jsonb }[config.storage];
