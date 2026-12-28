# Тести продуктивності TravelerAPI (k6)

За основу взято шаблон https://github.com/potapuff/SumDU.DDS.25F.lab2

1. Встановіть [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) і перевірте: `k6 version`.
2. Запустіть застосунок (`npm start` у корені проєкту) і PostgreSQL на цьому ж комп'ютері, без Docker.
3. Запустіть тест: `run.bat smoke`

Адресу API можна змінити: `k6 run -e API_URL=http://127.0.0.1:4567 tests/smoke-test.js`.

Підсумки зберігаються в папці `reports`. Під час тесту графіки видно на http://127.0.0.1:5665.
