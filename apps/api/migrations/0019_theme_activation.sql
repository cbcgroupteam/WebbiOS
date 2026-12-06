-- Additive forward-only Theme Activation & Canonical Slot Uniqueness migration (no DROP statements)
-- Local/D1 additive schema invariant for wb_themes (created in 0017_foundation_registry.sql):
-- 1. Enforces canonical slug and canonical mapped_domain (NULL for default slot, or lowercase bare DNS hostname)
--    on all new/updated rows via SQLite triggers.
-- 2. Fails closed WITHOUT destructive cleanup if pre-existing rows contain non-canonical slugs/domains
--    or duplicate active themes in the same canonical domain/default slot.
-- 3. Enforces at most one active theme per canonical domain or default slot at DB level via partial unique index.

-- 1. Guard all future inserts against non-canonical slug or mapped_domain values
CREATE TRIGGER IF NOT EXISTS `trg_wb_themes_canonical_insert`
BEFORE INSERT ON `wb_themes`
WHEN (
  NEW.`slug` != lower(trim(NEW.`slug`))
  OR length(NEW.`slug`) < 2
  OR length(NEW.`slug`) > 32
  OR NEW.`slug` NOT GLOB '[a-z]*'
  OR NEW.`slug` GLOB '*[^a-z0-9-]*'
  OR NEW.`slug` IN ('core', 'system', 'admin', 'public', 'broker', 'gateway')
) OR (
  NEW.`mapped_domain` IS NOT NULL AND (
    NEW.`mapped_domain` != lower(trim(NEW.`mapped_domain`))
    OR length(NEW.`mapped_domain`) < 4
    OR length(NEW.`mapped_domain`) > 253
    OR NEW.`mapped_domain` GLOB '*[^a-z0-9.-]*'
    OR instr(NEW.`mapped_domain`, '.') = 0
    OR substr(NEW.`mapped_domain`, 1, 1) IN ('.', '-')
    OR substr(NEW.`mapped_domain`, -1, 1) IN ('.', '-')
    OR instr(NEW.`mapped_domain`, '..') > 0
    OR instr(NEW.`mapped_domain`, '.-') > 0
    OR instr(NEW.`mapped_domain`, '-.') > 0
    OR substr(NEW.`mapped_domain`, -2, 2) NOT GLOB '[a-z][a-z]'
    OR NEW.`mapped_domain` = 'localhost'
    OR NEW.`mapped_domain` LIKE '%.localhost'
    OR NEW.`mapped_domain` LIKE '%.workers.dev'
    OR NEW.`mapped_domain` LIKE '%.pages.dev'
  )
)
BEGIN
  SELECT RAISE(ABORT, 'ERR_WB_THEMES_NONCANONICAL_ROW');
END;

-- 2. Guard all future updates against non-canonical slug or mapped_domain values
CREATE TRIGGER IF NOT EXISTS `trg_wb_themes_canonical_update`
BEFORE UPDATE OF `slug`, `mapped_domain`, `status` ON `wb_themes`
WHEN (
  NEW.`slug` != lower(trim(NEW.`slug`))
  OR length(NEW.`slug`) < 2
  OR length(NEW.`slug`) > 32
  OR NEW.`slug` NOT GLOB '[a-z]*'
  OR NEW.`slug` GLOB '*[^a-z0-9-]*'
  OR NEW.`slug` IN ('core', 'system', 'admin', 'public', 'broker', 'gateway')
) OR (
  NEW.`mapped_domain` IS NOT NULL AND (
    NEW.`mapped_domain` != lower(trim(NEW.`mapped_domain`))
    OR length(NEW.`mapped_domain`) < 4
    OR length(NEW.`mapped_domain`) > 253
    OR NEW.`mapped_domain` GLOB '*[^a-z0-9.-]*'
    OR instr(NEW.`mapped_domain`, '.') = 0
    OR substr(NEW.`mapped_domain`, 1, 1) IN ('.', '-')
    OR substr(NEW.`mapped_domain`, -1, 1) IN ('.', '-')
    OR instr(NEW.`mapped_domain`, '..') > 0
    OR instr(NEW.`mapped_domain`, '.-') > 0
    OR instr(NEW.`mapped_domain`, '-.') > 0
    OR substr(NEW.`mapped_domain`, -2, 2) NOT GLOB '[a-z][a-z]'
    OR NEW.`mapped_domain` = 'localhost'
    OR NEW.`mapped_domain` LIKE '%.localhost'
    OR NEW.`mapped_domain` LIKE '%.workers.dev'
    OR NEW.`mapped_domain` LIKE '%.pages.dev'
  )
)
BEGIN
  SELECT RAISE(ABORT, 'ERR_WB_THEMES_NONCANONICAL_ROW');
END;

-- 3. Non-destructive fail-closed preflight for existing non-canonical rows:
--    Matches 0 rows (0 writes) when existing data is clean; immediately aborts via
--    trg_wb_themes_canonical_update without mutating or deleting any row if dirty data exists.
UPDATE `wb_themes`
SET `mapped_domain` = `mapped_domain`
WHERE (
  `slug` != lower(trim(`slug`))
  OR length(`slug`) < 2
  OR length(`slug`) > 32
  OR `slug` NOT GLOB '[a-z]*'
  OR `slug` GLOB '*[^a-z0-9-]*'
  OR `slug` IN ('core', 'system', 'admin', 'public', 'broker', 'gateway')
) OR (
  `mapped_domain` IS NOT NULL AND (
    `mapped_domain` != lower(trim(`mapped_domain`))
    OR length(`mapped_domain`) < 4
    OR length(`mapped_domain`) > 253
    OR `mapped_domain` GLOB '*[^a-z0-9.-]*'
    OR instr(`mapped_domain`, '.') = 0
    OR substr(`mapped_domain`, 1, 1) IN ('.', '-')
    OR substr(`mapped_domain`, -1, 1) IN ('.', '-')
    OR instr(`mapped_domain`, '..') > 0
    OR instr(`mapped_domain`, '.-') > 0
    OR instr(`mapped_domain`, '-.') > 0
    OR substr(`mapped_domain`, -2, 2) NOT GLOB '[a-z][a-z]'
    OR `mapped_domain` = 'localhost'
    OR `mapped_domain` LIKE '%.localhost'
    OR `mapped_domain` LIKE '%.workers.dev'
    OR `mapped_domain` LIKE '%.pages.dev'
  )
);

-- 4. Partial unique index enforcing at most ONE active theme per canonical mapped_domain or default slot (NULL -> '').
--    Automatically fails closed (SQLITE_CONSTRAINT / UNIQUE constraint failed) without destructive cleanup
--    if duplicate active themes already exist for the same canonical domain or default slot.
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_themes_active_slot`
  ON `wb_themes` (COALESCE(lower(trim(`mapped_domain`)), ''))
  WHERE `status` = 'active';
