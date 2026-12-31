# Тести продуктивності TravelerAPI (k6)

За основу взято шаблон https://github.com/potapuff/SumDU.DDS.25F.lab2

1. Встановіть [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) і перевірте: `k6 version`.
2. Запустіть застосунок (`npm start` у корені проєкту) і PostgreSQL на цьому ж комп'ютері, без Docker.
3. Запустіть тест: `run.bat smoke`

Адресу API можна змінити: `k6 run -e API_URL=http://127.0.0.1:4567 tests/smoke-test.js`.

Підсумки зберігаються в папці `reports`. Під час тесту графіки видно на http://127.0.0.1:5665.

## Застосунок у Docker

`node docker-bench.mjs load` запускає контейнери, виконує той самий тест і записує
`docker stats`. Замість `load` можна вказати `smoke`, `stress`, `spike` або `endurance`.
Ліміти ресурсів і кеш задають змінні середовища `WEB_CPUS`, `DB_CPUS`, `CACHE_SIZE`.

Параметр `--replication=none|logical|physical|sync` додає репліку й показує, наскільки вона
відстає: `node docker-bench.mjs load --replication=sync`. Без нього працює лише головна база.

Параметр `--sharding=none|small|large` порівнює одну базу і 16 баз на 4 серверах. `none` — одна
база (2 CPU, 1 ГБ), `small` — 4 сервери з такими самими сумарними ресурсами, `large` — 4 сервери
по 2 CPU і 1 ГБ: `node docker-bench.mjs load --sharding=small`. Результати: `docs/sharding.md`.

Параметр `--monitoring` вмикає Prometheus, Grafana й експортери, а `--screenshots` ще й зберігає
знімки дашбордів: `node docker-bench.mjs load --monitoring --screenshots`. Результати:
`docs/monitoring.md`.

Параметр `--storage=jsonb` переносить базу на JSONB перед тестом. `node storage-bench.mjs` порівнює
таблиці і JSONB у самій базі через pgbench (близько 22 хвилин), `node storage-charts.mjs` будує графіки
зі збережених результатів. Результати: `docs/jsonb.md`.

Тест `capacity` працює без пауз між запитами і показує межу швидкості окремо для читання плану,
списку і запису: `node docker-bench.mjs capacity --sharding=large`.
