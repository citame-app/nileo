INSERT INTO "user"(id,name,email,email_verified,created_at)
  VALUES ('staff-demo','Alicia','synthetic@example.invalid',true,'2026-03-29 01:59:59.123456+01');
INSERT INTO session(id,token,user_id,expires_at) VALUES ('sess','synthetic-secret','staff-demo','2027-07-26T14:00:00Z');
UPDATE working_hours SET end_time = '24:00:00' WHERE weekday = 1;
INSERT INTO staff_portrait(staff_id,version,image) VALUES ('0198f5a0-7b1c-7000-8000-000000000201',uuidv7(),decode(repeat('ff000122',220000),'hex'));
INSERT INTO client_profile(id,name,notes,tags,contact_details)
  VALUES ('0198f5a0-7b1c-7000-8000-00000000a001','José 🧪','new
line',ARRAY['Ñ','"quoted"','literal,null','null','',NULL,'\u0000','\ud800','🧪'],
'{"large":90071992547409931234,"nested":[null,false,"á",{"🧪":"\\u0000","\\ud800":"\\udfff"}]}'::jsonb);
INSERT INTO client_body_mark(id,client_id,kind,region,label,x,y,z)
  VALUES (uuidv7(),'0198f5a0-7b1c-7000-8000-00000000a001','other','arm','fixture',0.1234,-0.5,1.25);
INSERT INTO service_combination(id,service_ids,idempotency_key,request_fingerprint,created_by,name,fixed_prices_cents,fixed_staff_ids)
  VALUES (uuidv7(),ARRAY['0198f5a0-7b1c-7000-8000-000000000101','0198f5a0-7b1c-7000-8000-000000000102']::uuid[],
    uuidv7(),repeat('a',64),'staff-demo','Synthetic',ARRAY[123,456],ARRAY['0198f5a0-7b1c-7000-8000-000000000201']::uuid[]);
INSERT INTO appointment(id,staff_id,client_id,starts_at,ends_at,version)
  VALUES ('0198f5a0-7b1c-7000-8000-00000000a101','0198f5a0-7b1c-7000-8000-000000000201','0198f5a0-7b1c-7000-8000-00000000a001',
  '2026-12-15 09:00:00+01','2026-12-15 09:50:00+01',4);
INSERT INTO retail_product(id,sku,name,price_cents,stock_on_hand,package_content_quantity,package_content_unit,idempotency_key,request_hash)
  VALUES ('0198f5a0-7b1c-7000-8000-00000000b001','SYNTH','Test',3500,20,10.010,'ml','fixture','fake');
INSERT INTO stock_receipt(id,received_on,line_count,lines,idempotency_key,request_hash)
  VALUES (uuidv7(),'2026-12-01',1,'[{"qty":20}]','fixture','fake');
INSERT INTO stock_movement(id,product_id,quantity_delta,kind,reason,idempotency_key,request_hash)
  VALUES (uuidv7(),'0198f5a0-7b1c-7000-8000-00000000b001',20,'opening','Test','fixture','fake');
INSERT INTO payment_hook(id,name,url,secret,events)
  VALUES (uuidv7(),'synthetic','https://invalid.invalid/hook','fake-secret',ARRAY['payment.succeeded']);
INSERT INTO checkout(id,appointment_id,total_cents,subtotal_cents,idempotency_key,request_hash)
  VALUES ('0198f5a0-7b1c-7000-8000-00000000c001','0198f5a0-7b1c-7000-8000-00000000a101',3500,3500,'fixture','fake');
INSERT INTO checkout_payment(id,checkout_id,amount_cents,status,method,idempotency_key,request_hash)
  VALUES (uuidv7(),'0198f5a0-7b1c-7000-8000-00000000c001',3500,'succeeded','cash','fixture','fake');
INSERT INTO fiscal_b2b(message_id,reference,direction,state,payload)
  VALUES (uuidv7(),'synthetic-reference','in','invoice','{"ok":true}');
INSERT INTO fiscal_invoice(id,kind,series,year,number,full_number,checkout_id,issued_at,issue_date,issuer_name,
  issuer_tax_id,issuer_address,lines,breakdown,total_cents,tax_cents,sequence,hash,record_timestamp,qr_url,aeat_payload)
  VALUES ('0198f5a0-7b1c-7000-8000-00000000f001','F2','T',2026,42,'T-2026-42',
    '0198f5a0-7b1c-7000-8000-00000000c001',now(),'2026-12-15','Demo','SYNTHETIC','Fixture',
    '[]','[]',3500,607,1,'h1','2026-12-15T12:00:00+01:00','https://invalid.invalid/qr','<synthetic/>');
INSERT INTO fiscal_delivery(invoice_id,environment,sequence)
  VALUES ('0198f5a0-7b1c-7000-8000-00000000f001','test',1);
INSERT INTO fiscal_journal(position,occurred_at,event,hash,document)
  VALUES (1,now(),'synthetic','h1','A');
INSERT INTO fiscal_counter(series,year,last) VALUES ('T',2026,42);
INSERT INTO fiscal_chain(records,last_hash) VALUES(1,'h1');
INSERT INTO audit_log(id,actor_user_id,action,entity,metadata)
  SELECT uuidv7(),'staff-demo','synthetic','staff',jsonb_build_object('count', n) FROM generate_series(1,300) AS n;

SET CONSTRAINTS ALL IMMEDIATE;
INSERT INTO sync_change(entity,row_id,op) VALUES ('client','0198f5a0-7b1c-7000-8000-000000009000','delete');
INSERT INTO sync_mutation(mutation_id,device_id,user_id,kind,status,result,applied_seq,request_hash)
  SELECT uuidv7(),'dev','staff-demo','service.update','applied','{"version":4}',max(seq),'test-123' FROM sync_change;
ALTER SEQUENCE stock_receipt_number_seq RESTART WITH 810;
ALTER SEQUENCE sync_change_seq_seq RESTART WITH 1001;
ALTER SEQUENCE service_price_history_id_seq RESTART WITH 300;
ALTER SEQUENCE fiscal_b2b_seq_seq RESTART WITH 50;
