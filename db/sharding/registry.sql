-- Реєстр: де розташована база для кожного останнього символу id.
-- Змінюється лише на першому сервері, решта отримують копії логічною реплікацією.
CREATE TABLE shard_map (
    shard      char(1) PRIMARY KEY CHECK (shard ~ '^[0-9a-f]$'),
    host       text NOT NULL,
    port       integer NOT NULL,
    database   text NOT NULL,
    version    bigint NOT NULL CHECK (version > 0), -- зростає після кожного перенесення
    updated_at timestamptz NOT NULL DEFAULT now()
);
