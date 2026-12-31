-- Журнал рішень двофазного коміту. Рядок з'являється, коли сценарій підготовлено в усіх
-- базах, і означає "завершити". Якщо рядка немає, підготовлені транзакції скасовують.
CREATE TABLE sql_runs (
    run_id      text PRIMARY KEY,
    file        text NOT NULL,
    decided_at  timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
);
