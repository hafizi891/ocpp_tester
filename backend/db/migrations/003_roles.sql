-- Five fixed roles (auth/permissions.js). Existing accounts keep what they could do:
-- admin becomes superadmin, read becomes viewer, driver stays driver.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role = 'superadmin' WHERE role = 'admin';
UPDATE users SET role = 'viewer' WHERE role = 'read';
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('superadmin', 'staff', 'technician', 'viewer', 'driver'));
