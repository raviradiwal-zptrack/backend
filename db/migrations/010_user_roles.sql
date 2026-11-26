-- Run this if you already deployed an earlier version.
-- Formalises the three user roles: 'mr' (Medical Representative),
-- 'super' (Super User), 'admin'. Existing users are all 'mr' or 'admin'
-- so this cannot fail on current data.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('mr','super','admin'));
