-- Additive forward-only Key Lifecycle & Broker Assertion Replay Guard migration (no DROP statements)
-- Note: Only key metadata and public JWKs are stored in D1. Private signing keys MUST remain in Worker Secrets.

-- 1. Core Asymmetric Signing Keys (ES256)
CREATE TABLE IF NOT EXISTS `wb_signing_keys` (
  `kid` text PRIMARY KEY NOT NULL,
  `alg` text NOT NULL DEFAULT 'ES256' CHECK (`alg` = 'ES256'),
  `public_jwk_json` text NOT NULL,
  `state` text NOT NULL DEFAULT 'pending' CHECK (`state` IN ('pending', 'active', 'verify_only', 'revoked')),
  `activated_at` text,
  `retire_after` text,
  `revoked_at` text,
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS `idx_wb_signing_keys_state` ON `wb_signing_keys` (`state`);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_signing_keys_single_active` ON `wb_signing_keys` (`state`) WHERE `state` = 'active';

-- Prevent reviving a revoked signing key
CREATE TRIGGER IF NOT EXISTS `trg_wb_signing_keys_no_unrevoke`
BEFORE UPDATE OF `state` ON `wb_signing_keys`
WHEN OLD.`state` = 'revoked' AND NEW.`state` != 'revoked'
BEGIN
  SELECT RAISE(ABORT, 'ERR_REVOKED_KEY_IMMUTABLE');
END;

-- 2. Per-App Client Public Keys (ES256) for Inter-App Broker Assertions
CREATE TABLE IF NOT EXISTS `wb_app_client_keys` (
  `id` text PRIMARY KEY NOT NULL,
  `slug` text NOT NULL,
  `kid` text NOT NULL,
  `alg` text NOT NULL DEFAULT 'ES256' CHECK (`alg` = 'ES256'),
  `public_jwk_json` text NOT NULL,
  `state` text NOT NULL DEFAULT 'pending' CHECK (`state` IN ('pending', 'active', 'verify_only', 'revoked')),
  `activated_at` text,
  `retire_after` text,
  `revoked_at` text,
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_app_client_keys_slug_kid` ON `wb_app_client_keys` (`slug`, `kid`);
CREATE INDEX IF NOT EXISTS `idx_wb_app_client_keys_slug_state` ON `wb_app_client_keys` (`slug`, `state`);

-- Prevent reviving a revoked App client key
CREATE TRIGGER IF NOT EXISTS `trg_wb_app_client_keys_no_unrevoke`
BEFORE UPDATE OF `state` ON `wb_app_client_keys`
WHEN OLD.`state` = 'revoked' AND NEW.`state` != 'revoked'
BEGIN
  SELECT RAISE(ABORT, 'ERR_REVOKED_KEY_IMMUTABLE');
END;

-- 3. Atomic Replay Guard for Broker Client Assertions (jti TTL <= 30s)
CREATE TABLE IF NOT EXISTS `wb_broker_jti_replay` (
  `caller_service` text NOT NULL,
  `jti` text NOT NULL,
  `target_slug` text NOT NULL,
  `method` text NOT NULL,
  `path_hash` text NOT NULL,
  `body_sha256` text,
  `expires_at` text NOT NULL,
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (`caller_service`, `jti`)
);
CREATE INDEX IF NOT EXISTS `idx_wb_broker_jti_expires` ON `wb_broker_jti_replay` (`expires_at`);
