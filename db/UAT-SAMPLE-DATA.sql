-- UAT-SAMPLE-DATA.sql
-- Made-up data for the TEST (UAT) system only: 1 admin, 1 manager, 3 MRs, 45 doctors, 12 chemists and about 45 days of calls.
-- Every name, phone number and place is invented. Do NOT run this on the live database.
-- Test password for every sample login: UatTest#2026   (change it from the Users screen if you want)
-- Safe to run once; it stops quietly if the sample users already exist.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
DECLARE
  pw TEXT := crypt('UatTest#2026', gen_salt('bf', 10));
  adm INT; mgr INT; m1 INT; m2 INT; m3 INT;
  firsts TEXT[] := ARRAY['Asha','Vikram','Neha','Rahul','Meera','Suresh','Anita','Kiran','Pooja','Sanjay','Kavita','Amit','Rekha','Nitin','Smita'];
  lasts  TEXT[] := ARRAY['Kulkarni','Patil','Joshi','Deshmukh','Naik','Shah','Rane','Pawar','Bhosale','Jadhav','Gokhale','Kale'];
  areas  TEXT[] := ARRAY['Kothrud','Baner','Aundh','Hadapsar','Wakad','Shivajinagar','Viman Nagar','Kondhwa'];
  lats   DOUBLE PRECISION[] := ARRAY[18.5074,18.5590,18.5580,18.5089,18.5975,18.5314,18.5679,18.4640];
  lngs   DOUBLE PRECISION[] := ARRAY[73.8077,73.7868,73.8077,73.9260,73.7623,73.8446,73.9143,73.8890];
  specs  TEXT[] := ARRAY['Orthopaedic','Physician','Neurologist','General Practitioner','Rheumatologist'];
  i INT; a INT; owners INT[];
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE username = 'uat.admin') THEN
    RAISE NOTICE 'Sample data already present: nothing done.'; RETURN;
  END IF;

  INSERT INTO users (username, password_hash, full_name, role, phone) VALUES ('uat.admin', pw, 'Test Admin', 'admin', '9000000001') RETURNING id INTO adm;
  INSERT INTO users (username, password_hash, full_name, role, phone) VALUES ('uat.manager', pw, 'Test Manager', 'super', '9000000002') RETURNING id INTO mgr;
  INSERT INTO users (username, password_hash, full_name, role, phone, selfie_mandatory) VALUES ('uat.mr1', pw, 'Test MR One', 'mr', '9000000011', FALSE) RETURNING id INTO m1;
  INSERT INTO users (username, password_hash, full_name, role, phone, selfie_mandatory) VALUES ('uat.mr2', pw, 'Test MR Two', 'mr', '9000000012', FALSE) RETURNING id INTO m2;
  INSERT INTO users (username, password_hash, full_name, role, phone, selfie_mandatory) VALUES ('uat.mr3', pw, 'Test MR Three', 'mr', '9000000013', FALSE) RETURNING id INTO m3;
  owners := ARRAY[m1, m2, m3];

  FOR i IN 1..45 LOOP
    a := 1 + (i % 8);
    INSERT INTO doctors (name, qualification, speciality, hospital_name, address, lat, lng, city, locality, rx_status, core_status, rating, mobile_number, created_by, owner_id, commission_type)
    VALUES ('Dr. ' || firsts[1 + (i % 15)] || ' ' || lasts[1 + ((i * 7) % 12)], 'MBBS', specs[1 + (i % 5)], 'Test Clinic ' || i,
            'Sample address ' || i || ', ' || areas[a], lats[a] + ((i % 7) - 3) * 0.002, lngs[a] + ((i % 5) - 2) * 0.002, 'Pune', areas[a],
            CASE i % 3 WHEN 0 THEN 'RX' WHEN 1 THEN 'POTENTIAL' ELSE 'NON_RX' END,
            CASE WHEN i % 4 = 0 THEN 'NON_CORE' ELSE 'CORE' END,
            1 + (i % 5), '90000' || lpad(i::text, 5, '0'), owners[1 + (i % 3)], owners[1 + (i % 3)],
            CASE WHEN i % 3 = 0 THEN 'MONTHLY' ELSE NULL END);
  END LOOP;

  FOR i IN 1..12 LOOP
    a := 1 + (i % 8);
    INSERT INTO chemists (chemist_name, store_name, address, lat, lng, city, locality, rating, billing_category, mobile_number, created_by, owner_id)
    VALUES ('Test Medical ' || i, 'Test Medical Store ' || i, 'Sample address ' || i || ', ' || areas[a], lats[a] + ((i % 5) - 2) * 0.0015, lngs[a] + ((i % 7) - 3) * 0.0015,
            'Pune', areas[a], 1 + (i % 5), CASE i % 3 WHEN 0 THEN 'own' WHEN 1 THEN 'distributor' ELSE 'hybrid' END,
            '90001' || lpad(i::text, 5, '0'), owners[1 + (i % 3)], owners[1 + (i % 3)]);
  END LOOP;

  -- about 45 days of calls (no Sundays); 4 doctors a day per MR, and roughly 1 in 7 calls on an RX doctor is made with the manager
  INSERT INTO visits (entity_type, entity_id, user_id, comment_text, lat, lng, visited_at, category, is_first_visit, location_status, distance_m, is_manager_call, manager_id)
  SELECT 'doctor', d.id, u.id, 'Sample call note.', d.lat, d.lng,
         ((day::date + time '10:00' + (random() * 7) * interval '1 hour') AT TIME ZONE 'Asia/Kolkata'),
         'visit', FALSE, 'ok', 15 + (random() * 40)::int,
         (d.rx_status = 'RX' AND random() < 0.15), NULL
  FROM users u
  CROSS JOIN generate_series(CURRENT_DATE - 45, CURRENT_DATE - 1, interval '1 day') AS day
  CROSS JOIN LATERAL (SELECT * FROM doctors dd WHERE dd.owner_id = u.id ORDER BY random() LIMIT 4) d
  WHERE u.username LIKE 'uat.mr%' AND extract(dow FROM day) <> 0;
  UPDATE visits SET manager_id = mgr WHERE is_manager_call;
END $$;
