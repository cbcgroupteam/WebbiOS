-- 1. AFTER INSERT
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_insert
AFTER INSERT ON wb_audit_logs
BEGIN
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) 
  VALUES ('system', 'audit_log', 'total', 0);

  UPDATE wb_stats 
  SET value = value + 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'system' AND entity = 'audit_log' AND metric = 'total';
END;

-- 2. AFTER DELETE
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_delete
AFTER DELETE ON wb_audit_logs
BEGIN
  UPDATE wb_stats 
  SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'system' AND entity = 'audit_log' AND metric = 'total';
END;

-- BACKFILL INITIAL DATA
INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('system', 'audit_log', 'total', 0);

UPDATE wb_stats 
SET value = (SELECT COUNT(*) FROM wb_audit_logs), updated_at = CURRENT_TIMESTAMP 
WHERE app_slug = 'system' AND entity = 'audit_log' AND metric = 'total';
