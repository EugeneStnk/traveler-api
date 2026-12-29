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
