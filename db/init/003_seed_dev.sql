-- Development seed (simulated data, clearly labelled). Safe to skip in production.
INSERT INTO users (email, display_name) VALUES ('demo@hariat.test', 'Demo User')
ON CONFLICT (email) DO NOTHING;

INSERT INTO preferences (user_id, key, value)
SELECT id, 'avoid_tolls', 'true'::jsonb FROM users WHERE email = 'demo@hariat.test'
ON CONFLICT (user_id, key) DO NOTHING;
