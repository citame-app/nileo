-- Synthetic counterparts of the accounts, completed visits, review, product
-- and imported waitlist request used by the production proxy smoke test.
INSERT INTO "user" (id, name, email, email_verified)
VALUES ('smoke-client', 'Smoke Client', 'client@example.com', true),
       ('smoke-unlinked', 'Synthetic role review', 'smoke-role-review@example.test', true);

INSERT INTO client_profile (id, user_id, name, email)
SELECT uuidv7(), id, name, email FROM "user" WHERE id IN ('smoke-client','smoke-unlinked');

INSERT INTO marketing_consent(client_id,channel,enabled,source)
SELECT id, 'email', true, 'synthetic' FROM client_profile WHERE user_id = 'smoke-client';

INSERT INTO appointment (id, staff_id, client_id, starts_at, ends_at, status)
SELECT item.id, '0198f5a0-7b1c-7000-8000-000000000201', c.id,
       now() - days * interval '1 day', now() - days * interval '1 day' + interval '1 hour', 'completed'
FROM client_profile c CROSS JOIN (VALUES
   ('0198f5a0-7b1c-7000-8000-00000000a101'::uuid, 2),
   ('0198f5a0-7b1c-7000-8000-00000000a102'::uuid, 3)
) AS item(id,days) WHERE c.user_id='smoke-client';

INSERT INTO appointment_service (id, appointment_id, service_id, position, name, duration_minutes, buffer_minutes, price_cents, currency)
SELECT uuidv7(), a.id, s.id, 0, s.name, s.duration_minutes, s.buffer_minutes, s.price_cents, s.currency
FROM appointment a CROSS JOIN service s WHERE s.name='Corte de pelo';

INSERT INTO review (id, appointment_id, client_id, created_by, idempotency_key,
   request_fingerprint, public_name, rating, body, services, publication_version)
SELECT '0198f5a0-7b1c-7000-8000-00000000a103', id, client_id, 'smoke-client', 'test-review',
   repeat('a',64), 'Client', 4, 'Synthetic desktop review', '[]', '1'
FROM appointment WHERE id = '0198f5a0-7b1c-7000-8000-00000000a101';

INSERT INTO retail_product(id,sku,name,price_cents,stock_on_hand,idempotency_key,request_hash)
VALUES ('0198f5a0-7b1c-7000-8000-00000000b001','SMOKE-PHOTO','Smoke shampoo',2000,0,'smoke-product','synthetic');

WITH customer AS (
  INSERT INTO client_profile (id, name) VALUES (uuidv7(), 'Synthetic waitlist import') RETURNING id
)
INSERT INTO waitlist_source_entry (
  id, client_id, requested_date, duration_minutes, flexible, source_order, source_hash, captured_at
)
SELECT '0198f5a0-7b1c-7000-8000-00000000c001', customer.id, (now() AT TIME ZONE settings.timezone)::date + 21,
  service.duration_minutes + service.buffer_minutes, false, 0, 'synthetic-smoke', now()
FROM customer CROSS JOIN salon_settings settings CROSS JOIN service
WHERE settings.id = 1 AND service.name = 'Corte de pelo' AND service.deleted_at IS NULL;

INSERT INTO whatsapp_connection (waba_id, phone_id, phone, coexistence, encrypted_token, rules)
VALUES ('111110', '111111', '+34 611 000 000', true, 'synthetic-non-credential',
  '[{"kind":"confirmation","templateId":"111112","variables":[],"template":{"id":"111112","name":"smoke_confirmation","language":"es_ES","body":"Synthetic","parameters":[],"named":false}}]'::jsonb);
INSERT INTO reminder (id, appointment_id, kind, channel, appointment_version, scheduled_for, status, whatsapp_delivery)
SELECT uuidv7(), id, 'confirmation', 'whatsapp', version, now(), 'sent', 'read'
FROM appointment WHERE id = '0198f5a0-7b1c-7000-8000-00000000a101';
