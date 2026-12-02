-- SYNTHETIC rows for disposable rehearsal databases only (no real person).
-- Uses only long-standing columns so it applies to any main schema level.
INSERT INTO users (id, email, "passwordHash", role, "firstName", "lastName", "updatedAt")
VALUES ('rehearsal-user-1', 'rehearsal-user-1@example.invalid', 'x', 'ADMIN', 'Synthetic', 'Manager', now())
ON CONFLICT DO NOTHING;
INSERT INTO notifications (id, "userId", type, title, body, "isRead", href, "createdAt") VALUES
  ('rehearsal-notification-1', 'rehearsal-user-1', 'SYSTEM', 'Synthetic notice', 'Synthetic body', false, '/dashboard', now()),
  ('rehearsal-notification-2', 'rehearsal-user-1', 'APPOINTMENT', 'Synthetic appointment notice', 'Synthetic body', true, NULL, now())
ON CONFLICT DO NOTHING;
INSERT INTO app_settings (key, value, "updatedAt") VALUES ('rehearsal_synthetic_setting', '{"synthetic":true}', now()) ON CONFLICT DO NOTHING;
