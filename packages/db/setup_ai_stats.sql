-- Triggers for wb_ai_providers (App: core, Entity: ai_provider)

-- 1. AFTER INSERT: Increment 'total' and 'status_' + isActive
CREATE TRIGGER IF NOT EXISTS trg_ai_provider_insert 
AFTER INSERT ON wb_ai_providers
BEGIN
  -- Increment specific status
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_provider', 'status_' || NEW.is_active, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'status_' || NEW.is_active;
  
  -- Increment total
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_provider', 'total', 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'total';
END;

-- 2. AFTER UPDATE OF is_active: Decrement old status, increment new status
CREATE TRIGGER IF NOT EXISTS trg_ai_provider_update_status
AFTER UPDATE OF is_active ON wb_ai_providers
WHEN OLD.is_active != NEW.is_active
BEGIN
  -- Decrement old status
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'status_' || OLD.is_active;
  
  -- Increment new status
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_provider', 'status_' || NEW.is_active, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'status_' || NEW.is_active;
END;

-- 3. AFTER DELETE: Decrement 'total' and 'status_' + isActive
CREATE TRIGGER IF NOT EXISTS trg_ai_provider_delete
AFTER DELETE ON wb_ai_providers
BEGIN
  -- Decrement specific status
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'status_' || OLD.is_active;
  
  -- Decrement total
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'total';
END;


-- Triggers for wb_ai_model_configs (App: core, Entity: ai_model_config)

-- 1. AFTER INSERT: Increment 'total' and 'type_' + model_type
CREATE TRIGGER IF NOT EXISTS trg_ai_model_config_insert 
AFTER INSERT ON wb_ai_model_configs
BEGIN
  -- Increment specific type
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_model_config', 'type_' || NEW.model_type, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_model_config' AND metric = 'type_' || NEW.model_type;
  
  -- Increment total
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_model_config', 'total', 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_model_config' AND metric = 'total';
END;

-- 2. AFTER DELETE: Decrement 'total' and 'type_' + model_type
CREATE TRIGGER IF NOT EXISTS trg_ai_model_config_delete
AFTER DELETE ON wb_ai_model_configs
BEGIN
  -- Decrement specific type
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'ai_model_config' AND metric = 'type_' || OLD.model_type;
  
  -- Decrement total
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'ai_model_config' AND metric = 'total';
END;

-- 4. Initial Seed for existing AI data
INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_provider', 'total', 0);
UPDATE wb_stats SET value = (SELECT COUNT(*) FROM wb_ai_providers), updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_provider' AND metric = 'total';

REPLACE INTO wb_stats (app_slug, entity, metric, value, updated_at)
SELECT 'core', 'ai_provider', 'status_' || is_active, COUNT(*), CURRENT_TIMESTAMP FROM wb_ai_providers GROUP BY is_active;

INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'ai_model_config', 'total', 0);
UPDATE wb_stats SET value = (SELECT COUNT(*) FROM wb_ai_model_configs), updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'ai_model_config' AND metric = 'total';

REPLACE INTO wb_stats (app_slug, entity, metric, value, updated_at)
SELECT 'core', 'ai_model_config', 'type_' || model_type, COUNT(*), CURRENT_TIMESTAMP FROM wb_ai_model_configs GROUP BY model_type;
