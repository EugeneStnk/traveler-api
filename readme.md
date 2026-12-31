# TravelerAPI

REST API для колаборативного планування подорожей (СумДУ, РСД, лабораторна робота 1).
Головна тема — конкурентне редагування без втрати даних: **optimistic locking** для планів
і локацій та блокування рядка плану для впорядкування локацій.

Стек: Node.js 22+, Express 5, PostgreSQL 14+ (драйвер `pg`, без ORM), zod, Hurl.

## Запуск у Docker

Потрібен лише [Docker Desktop](https://docs.docker.com/desktop/) (або Docker Engine у Linux).

```cmd
copy .env.example .env
docker compose up --build
```

Перед запуском вкажіть у `.env` паролі `DB_PASSWORD` і `REPLICATION_PASSWORD`. Порт 4567 має бути вільним.
Перевірка: http://localhost:4567/health.

| Команда | Дія |
|---|---|
| `docker compose ps` | стан контейнерів |
| `docker compose logs -f web` | журнал застосунку |
| `docker stats` | споживання ресурсів |
| `docker compose down` | зупинити, дані залишаються в томах |
| `docker compose down -v` | зупинити і **видалити дані** |

Таблиці створюються під час першого запуску. Після зміни `db/migrations/001_schema.sql` або пароля
томи треба створити заново: `docker compose down -v`.

## Реплікація PostgreSQL

Сервіс `db` приймає всі запити застосунку, `replica1` і `replica2` отримують від нього зміни.
Вид реплікації визначають файли Compose:

| Реплікація | Команда |
|---|---|
| логічна | `docker compose up --build` |
| фізична асинхронна | `docker compose -f docker-compose.yml -f docker-compose.physical.yml up --build` |
| фізична синхронна | те саме і ще `-f docker-compose.sync.yml` перед `up` |

Перед зміною виду реплікації видаліть старі томи: `docker compose down -v` (**дані буде втрачено**).

| Перевірка | Що показує |
|---|---|
| `node tests/replication/check.mjs` | дані на репліках такі самі, як на `db` |
| `node tests/replication/security.mjs` | відкриті порти і правила доступу до баз |
| `node tests/replication/sync-outage.mjs` | синхронний запис чекає, поки немає жодної репліки |

Порти баз назовні закриті. Для підключення з комп'ютера додайте `-f docker-compose.dev.yml`:
`db` буде на порту 5433, репліки на 55432 і 55433.

## Секціонування

`docker-compose.sharded.yml` запускає 16 баз на 4 серверах PostgreSQL. Базу визначає останній символ
id плану. Додайте в `.env` змінну `APP_DB_PASSWORD`, звільніть порт 4567 (`docker compose stop`) і:

```cmd
docker compose -f docker-compose.sharded.yml up --build
```

| Команда | Дія |
|---|---|
| `npm run shard:map` | де розташована кожна база |
| `npm run shard:sql -- file.sql` | виконати SQL в усіх базах або в жодній |
| `npm run shard:move -- db_5 postgres_02` | перенести базу на інший сервер без зупинки |
| `npm run shard:cleanup -- db_5` | видалити стару копію після перенесення |
| `npm run test:sharding` | тести в окремих контейнерах |

Схема, рішення, поведінка під час збоїв і заміри: [docs/sharding.md](docs/sharding.md).

## Зберігання в JSONB

План з усіма локаціями можна зберігати одним рядком з документами JSONB. Типовий спосіб — таблиці.
Перехід: перенести дані, указати `STORAGE=jsonb` у `.env`, перезапустити застосунок.

| Команда | Дія |
|---|---|
| `npm run storage:docker -- status` | який спосіб чинний, розмір обох копій |
| `npm run storage:docker -- to-jsonb` | перенести дані в JSONB |
| `npm run storage:docker -- to-relational` | повернути в таблиці разом з новими змінами |
| `npm run storage:docker -- drop-old` | видалити копію, яка не використовується |
| `npm run test:storage` | однакові відповіді обох режимів, міграція, збої |

Без Docker — `npm run storage`, для 16 баз — `npm run shard:storage`. Якщо `STORAGE` не збігається з
базою, застосунок не стартує і пояснює причину. Схема, рішення, заміри й висновки:
[docs/jsonb.md](docs/jsonb.md).

## Моніторинг

Prometheus і Grafana вмикає додатковий файл Compose. Додайте в `.env` змінні `GRAFANA_ADMIN_PASSWORD`
і `MONITORING_DB_PASSWORD`, далі:

| Режим | Команда |
|---|---|
| одна база | `docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up --build` |
| 16 баз | `docker compose -f docker-compose.sharded.yml -f docker-compose.monitoring.sharded.yml up --build` |

Grafana: http://127.0.0.1:3000 (користувач `admin`), Prometheus: http://127.0.0.1:9090.
Тести: `npm run test:monitoring`. Метрики, дашборди, сповіщення і досліди:
[docs/monitoring.md](docs/monitoring.md).

## Запуск без Docker

Потрібні [Node.js](https://nodejs.org) 22.9 або новіший і [PostgreSQL](https://www.postgresql.org/download/).

```cmd
npm install
copy .env.example .env
```

У `.env` вкажіть у `DATABASE_URL` пароль користувача `postgres`, заданий під час встановлення
PostgreSQL (спецсимволи в паролі треба записати у форматі URL, наприклад `@` як `%40`). Далі:

```cmd
npm run db:init
npm start
```

`db:init` створює базу `traveler` і таблиці з `db/migrations/001_schema.sql`. Якщо база лишилася від
попередньої версії схеми: `npm run db:init -- --reset` (усі дані буде видалено).

API працює на http://127.0.0.1:4567, перевірка стану: http://127.0.0.1:4567/health.

## Тести

У другому терміналі, коли сервер запущено:

```cmd
npm test
```

* `npm run test:hurl` — сценарії Hurl (сам Hurl встановлюється разом з `npm install`);
* `npm run test:concurrency` — справді паралельні запити для проблем 1–3.

## Endpoints

| Метод і шлях | Дія | Коди |
|---|---|---|
| `GET /api/travel-plans` | список планів | 200 |
| `POST /api/travel-plans` | створити план | 201, 400 |
| `GET /api/travel-plans/{id}` | план з локаціями | 200, 400, 404 |
| `PUT /api/travel-plans/{id}` | оновити, потрібна `version` | 200, 400, 404, 409 |
| `DELETE /api/travel-plans/{id}` | видалити разом з локаціями | 204, 400, 404 |
| `POST /api/travel-plans/{id}/locations` | додати локацію, номер призначається сам | 201, 400, 404 |
| `PUT /api/locations/{id}` | оновити або перемістити, потрібна `version` | 200, 400, 404, 409 |
| `DELETE /api/locations/{id}` | видалити локацію | 204, 400, 404 |
| `GET /health` | стан сервера і БД | 200, 503 |

`PUT` змінює лише передані поля. Повний опис — `docs/travel_api_swagger.json`.

## Структура

```
Dockerfile, docker-compose.yml, .dockerignore
           контейнеризація; docker-compose.dev.yml — доповнення для розробки
           docker-compose.physical.yml і docker-compose.sync.yml — вид реплікації
           docker-compose.sharded.yml — 16 баз на 4 серверах
           docker-compose.monitoring.yml і docker-compose.monitoring.sharded.yml — моніторинг
config/    sharding/mapping.json — на якому сервері кожна база
db/        migrations — таблиці, storage — перенесення в JSONB і назад, replications — налаштування реплікації,
           sharding — реєстр баз і доступ до серверів
docs/      OpenAPI-опис, схема БД (.mermeid, .png), sharding.md — секціонування,
           monitoring.md — моніторинг, jsonb.md — зберігання в JSONB
monitoring/  налаштування Prometheus, правила сповіщень, дашборди Grafana
scripts/   db-init.js — створення бази і таблиць; shard.js, sharding/ — команди shard:*;
           storage/ — міграція на JSONB і назад
src/       код застосунку
  server.js       запуск і зупинка HTTP-сервера
  app.js          Express: middleware і маршрути
  config.js       налаштування зі змінних середовища
  plan-cache.js   LRU-кеш планів та його інвалідація
  db.js           вибір бази за id, транзакції і їх повтори
  storage/        SQL для таблиць і для JSONB, перевірка позначки в базі
  pool.js         пул з'єднань
  metrics.js      метрики Prometheus на окремому порту
  ids.js          створення id планів і локацій
  shards.js       16 баз: пули, повтор запиту після перенесення бази
  shard-map.js    читання карти з mapping.json або реєстру
  errors.js       помилки та їх перетворення на HTTP-коди
  validation.js   схеми перевірки вхідних даних
  routes/         обробники: plans.js, locations.js, health.js
tests/     сценарії Hurl, concurrency.test.js, перевірки реплікації, секціонування, моніторингу й зберігання,
           тести k6
```
