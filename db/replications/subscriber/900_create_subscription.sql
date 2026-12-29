-- Таблиці вже створено міграціями: логічна реплікація не переносить DDL
\getenv user REPLICATION_USER
\getenv password REPLICATION_PASSWORD
SELECT format('host=db port=5432 dbname=%s user=%s password=%s',
              current_database(), :'user', :'password') AS connection \gset
CREATE SUBSCRIPTION tp_sub
CONNECTION :'connection'
PUBLICATION tp_pub
WITH (create_slot = true, slot_name = 'tp_sub_slot', copy_data = true, enabled = true);
