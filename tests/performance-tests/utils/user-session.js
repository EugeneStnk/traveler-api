/**
 * Сеанс типового користувача. Його виконують усі чотири сценарії
 * (load, stress, spike, endurance), тому їхні результати можна порівнювати.
 *
 * Сеанс: переглянути чужі плани, створити свій, додати дві локації, уточнити
 * локацію і план, перевірити результат, видалити план. Це 10-11 запитів,
 * приблизно порівну читання і запису, з паузами 0.5-1.5 с.
 */
import { check } from 'k6';
import { ENDPOINTS } from '../config/endpoints.js';
import { makeRequest, thinkTime } from './api-client.js';
import { generateTravelPlan, generateLocation } from './data-generator.js';

const SEED_PLANS = 50;
const LIST_PROBABILITY = 0.2; // частка сеансів, які починаються зі списку планів

/** Готує плани, які користувачі переглядатимуть. Викликається із setup(). */
export function seedPlans() {
  const ids = [];
  for (let i = 0; i < SEED_PLANS; i++) {
    const plan = send('POST', ENDPOINTS.TRAVEL_PLANS, generateTravelPlan(), 201);
    if (!plan) throw new Error('API не відповідає. Запустіть застосунок: npm start');
    for (let j = 0; j < 3; j++) {
      send('POST', ENDPOINTS.LOCATIONS_FOR_PLAN(plan.id), generateLocation(), 201);
    }
    ids.push(plan.id);
  }
  return { ids };
}

/** Видаляє підготовлені плани. Викликається з teardown(). */
export function removeSeedPlans({ ids }) {
  ids.forEach((id) => remove(id));
}

/** Надсилає запит і повертає тіло відповіді або null, якщо статус неочікуваний. */
function send(method, url, body, expected = 200) {
  const response = makeRequest(method, url, body, expected, method === 'GET' ? 'read' : 'write');
  return response.status === expected ? response.json() : null;
}

function remove(planId) {
  makeRequest('DELETE', ENDPOINTS.TRAVEL_PLAN_BY_ID(planId), null, 204, 'write');
}

const pause = () => thinkTime(0.5, 1.5);
const randomOf = (items) => items[Math.floor(Math.random() * items.length)];

export function userSession({ ids }) {
  if (Math.random() < LIST_PROBABILITY) {
    makeRequest('GET', ENDPOINTS.TRAVEL_PLANS);
    pause();
  }
  for (let i = 0; i < 3; i++) {
    makeRequest('GET', ENDPOINTS.TRAVEL_PLAN_BY_ID(randomOf(ids)));
    pause();
  }

  const plan = send('POST', ENDPOINTS.TRAVEL_PLANS, generateTravelPlan(), 201);
  pause();
  if (!plan) return;

  editPlan(plan);
  remove(plan.id); // видаляємо завжди, щоб база не росла протягом тесту
  pause();
}

function editPlan(plan) {
  const planUrl = ENDPOINTS.TRAVEL_PLAN_BY_ID(plan.id);
  const locationsUrl = ENDPOINTS.LOCATIONS_FOR_PLAN(plan.id);

  const first = send('POST', locationsUrl, generateLocation(), 201);
  pause();
  const second = send('POST', locationsUrl, generateLocation(), 201);
  pause();
  if (!first || !second) return;

  send('PUT', ENDPOINTS.LOCATION_BY_ID(first.id), {
    notes: 'Tickets booked!',
    version: first.version,
  });
  pause();
  send('PUT', planUrl, { title: `Updated: ${plan.title}`, version: plan.version });
  pause();

  const saved = send('GET', planUrl);
  pause();
  if (saved) {
    check(saved, {
      'зміни збережено': (p) =>
        p.version === plan.version + 1 &&
        p.locations.length === 2 &&
        p.locations[0].notes === 'Tickets booked!',
    });
  }
}
