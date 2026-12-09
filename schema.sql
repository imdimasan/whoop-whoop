-- Database schema for whoop-whoop bot
-- The bot creates and upgrades these tables itself on startup
-- (initializeTables in src/services/database.ts); keep both in sync

-- Message reports table (message-based reporting)
CREATE TABLE IF NOT EXISTS message_reports (
  id SERIAL PRIMARY KEY,
  message_id BIGINT NOT NULL,
  chat_id BIGINT NOT NULL,
  target_user_id BIGINT NOT NULL,
  reporter_user_id BIGINT NOT NULL,
  reported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Kept for the previous release, whose insert names it; message ids repeat
  -- across chats, so the key that matters is the per-chat index below
  UNIQUE(message_id, reporter_user_id)
);

-- One report per reporter per message of a chat
CREATE UNIQUE INDEX IF NOT EXISTS uq_message_reports_chat_message_reporter ON message_reports(chat_id, message_id, reporter_user_id);

-- Group settings table (/settings)
CREATE TABLE IF NOT EXISTS group_settings (
  chat_id BIGINT PRIMARY KEY,
  settings JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Moderation history (bans, mutes), shown by /stats
CREATE TABLE IF NOT EXISTS blocked_members (
  id SERIAL PRIMARY KEY,
  group_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  action_type VARCHAR(20) NOT NULL, -- 'ban', 'mute', 'delete'
  reason TEXT,
  message_content TEXT,
  duration_minutes INTEGER, -- NULL for permanent bans, number for mutes
  blocked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  blocked_by VARCHAR(50) DEFAULT 'bot' -- 'bot', 'admin', 'community_reports'
);

-- Users exempted from moderation per group (managed in /settings)
CREATE TABLE IF NOT EXISTS whitelisted_users (
  id SERIAL PRIMARY KEY,
  chat_id BIGINT NOT NULL,
  username VARCHAR(32) NOT NULL, -- lowercase, without "@"
  user_id BIGINT, -- account first seen with this username, NULL until then
  added_by BIGINT NOT NULL,
  added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (chat_id, username)
);

-- Indexes for better performance
CREATE INDEX IF NOT EXISTS idx_message_reports_message_id ON message_reports(message_id);
CREATE INDEX IF NOT EXISTS idx_message_reports_chat_id ON message_reports(chat_id);
CREATE INDEX IF NOT EXISTS idx_message_reports_target_user ON message_reports(target_user_id);
CREATE INDEX IF NOT EXISTS idx_blocked_members_group_id ON blocked_members(group_id);
CREATE INDEX IF NOT EXISTS idx_blocked_members_user_id ON blocked_members(user_id);
CREATE INDEX IF NOT EXISTS idx_blocked_members_action_type ON blocked_members(action_type);
