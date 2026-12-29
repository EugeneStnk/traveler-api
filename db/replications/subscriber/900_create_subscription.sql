-- Таблиці вже створено міграціями: логічна реплікація не переносить DDL
-- Назва репліки стає назвою підписки та її слота на головній базі
\getenv replica REPLICA_NAME
\getenv user REPLICATION_USER
\getenv password REPLICATION_PASSWORD
SELECT format('host=db port=5432 dbname=%s user=%s password=%s',
              current_database(), :'user', :'password') AS connection \gset
CREATE SUBSCRIPTION :"replica"
CONNECTION :'connection'
PUBLICATION tp_pub
WITH (create_slot = true, slot_name = :'replica', copy_data = true, enabled = true);
