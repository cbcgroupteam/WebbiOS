-- Triggers for wb_chatbot_profiles (App: core, Entity: chatbot_profile)

-- 1. AFTER INSERT
CREATE TRIGGER IF NOT EXISTS trg_chatbot_profile_insert 
AFTER INSERT ON wb_chatbot_profiles
BEGIN
  -- Increment specific status
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_profile', 'status_' || NEW.is_active, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'status_' || NEW.is_active;
  
  -- Increment type
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_profile', 'type_' || NEW.type, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'type_' || NEW.type;

  -- Increment total
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_profile', 'total', 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'total';
END;

-- 2. AFTER UPDATE OF is_active
CREATE TRIGGER IF NOT EXISTS trg_chatbot_profile_update_status
AFTER UPDATE OF is_active ON wb_chatbot_profiles
WHEN OLD.is_active != NEW.is_active
BEGIN
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'status_' || OLD.is_active;
  
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_profile', 'status_' || NEW.is_active, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'status_' || NEW.is_active;
END;

-- 3. AFTER DELETE
CREATE TRIGGER IF NOT EXISTS trg_chatbot_profile_delete
AFTER DELETE ON wb_chatbot_profiles
BEGIN
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'status_' || OLD.is_active;
  
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'type_' || OLD.type;

  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'total';
END;


-- Triggers for wb_chatbot_sessions (App: core, Entity: chatbot_session)

CREATE TRIGGER IF NOT EXISTS trg_chatbot_session_insert 
AFTER INSERT ON wb_chatbot_sessions
BEGIN
  -- Increment bot specific session count
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_session', 'bot_' || NEW.bot_id, 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_session' AND metric = 'bot_' || NEW.bot_id;
  
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_session', 'total', 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_session' AND metric = 'total';
END;

CREATE TRIGGER IF NOT EXISTS trg_chatbot_session_delete
AFTER DELETE ON wb_chatbot_sessions
BEGIN
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_session' AND metric = 'bot_' || OLD.bot_id;
  
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_session' AND metric = 'total';
END;


-- Triggers for wb_chatbot_messages (App: core, Entity: chatbot_message)

CREATE TRIGGER IF NOT EXISTS trg_chatbot_message_insert 
AFTER INSERT ON wb_chatbot_messages
BEGIN
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_message', 'total', 0);
  UPDATE wb_stats SET value = value + 1, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_message' AND metric = 'total';
  
  -- Optionally track tokens
  INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_message', 'tokens_used', 0);
  UPDATE wb_stats SET value = value + NEW.tokens_used, updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_message' AND metric = 'tokens_used';
END;

CREATE TRIGGER IF NOT EXISTS trg_chatbot_message_delete
AFTER DELETE ON wb_chatbot_messages
BEGIN
  UPDATE wb_stats SET value = value - 1, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_message' AND metric = 'total';
  
  UPDATE wb_stats SET value = value - OLD.tokens_used, updated_at = CURRENT_TIMESTAMP 
  WHERE app_slug = 'core' AND entity = 'chatbot_message' AND metric = 'tokens_used';
END;


-- 4. Initial Seed for existing Chatbot data
INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_profile', 'total', 0);
UPDATE wb_stats SET value = (SELECT COUNT(*) FROM wb_chatbot_profiles), updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_profile' AND metric = 'total';

REPLACE INTO wb_stats (app_slug, entity, metric, value, updated_at)
SELECT 'core', 'chatbot_profile', 'status_' || is_active, COUNT(*), CURRENT_TIMESTAMP FROM wb_chatbot_profiles GROUP BY is_active;

REPLACE INTO wb_stats (app_slug, entity, metric, value, updated_at)
SELECT 'core', 'chatbot_profile', 'type_' || type, COUNT(*), CURRENT_TIMESTAMP FROM wb_chatbot_profiles GROUP BY type;

INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_session', 'total', 0);
UPDATE wb_stats SET value = (SELECT COUNT(*) FROM wb_chatbot_sessions), updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_session' AND metric = 'total';

REPLACE INTO wb_stats (app_slug, entity, metric, value, updated_at)
SELECT 'core', 'chatbot_session', 'bot_' || bot_id, COUNT(*), CURRENT_TIMESTAMP FROM wb_chatbot_sessions GROUP BY bot_id;

INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_message', 'total', 0);
UPDATE wb_stats SET value = (SELECT COUNT(*) FROM wb_chatbot_messages), updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_message' AND metric = 'total';

INSERT OR IGNORE INTO wb_stats (app_slug, entity, metric, value) VALUES ('core', 'chatbot_message', 'tokens_used', 0);
UPDATE wb_stats SET value = (SELECT SUM(tokens_used) FROM wb_chatbot_messages), updated_at = CURRENT_TIMESTAMP WHERE app_slug = 'core' AND entity = 'chatbot_message' AND metric = 'tokens_used';
