-- Four thousand returning clients, five visits each. Two professionals see ten clients per day.
SET LOCAL statement_timeout = '240s';

CREATE TEMP TABLE fixture_clients ON COMMIT DROP AS
  SELECT n, uuidv7() AS id FROM generate_series(1, 4000) AS n;

INSERT INTO client_profile(id, name, email, tags, notes)
SELECT id, 'Clienta ' || n, 'c' || n || '@example.invalid',
       ARRAY['Habitual', 'Máquina'], repeat('Documento de prueba. ', 6)
FROM fixture_clients;

CREATE TEMP TABLE fixture_visits ON COMMIT DROP AS
  SELECT uuidv7() AS id, c.id AS customer,
         '2025-01-01T08:00:00Z'::timestamptz - ((i - 1) / 20) * interval '1 day'
            + (((i - 1) % 20) / 2) * interval '1 hour' AS instant,
         CASE WHEN i % 2 = 0 THEN '0198f5a0-7b1c-7000-8000-000000000201'::uuid
              ELSE '0198f5a0-7b1c-7000-8000-000000000202'::uuid END AS stylist
  FROM generate_series(1, 20000) AS i
  JOIN fixture_clients c ON c.n = 1 + ((i - 1) % 4000);

INSERT INTO appointment(id, staff_id, client_id, starts_at, ends_at, status)
SELECT id, stylist, customer, instant, instant + interval '1 hour', 'completed'
FROM fixture_visits;

INSERT INTO appointment_service(id, appointment_id, service_id, position, name,
                                duration_minutes, buffer_minutes, price_cents, currency)
SELECT uuidv7(), a.id, s.id, 0, s.name, s.duration_minutes, s.buffer_minutes, s.price_cents, s.currency
FROM fixture_visits a CROSS JOIN service s
WHERE s.id = '0198f5a0-7b1c-7000-8000-000000000101';

INSERT INTO audit_log(id, actor_user_id, action, entity, metadata)
SELECT uuidv7(), u.id, 'synthetic', 'staff',
       jsonb_build_object('appointment_id', a.id, 'staff', a.stylist)
FROM fixture_visits a JOIN "user" u ON u.email = 'owner@example.com';
