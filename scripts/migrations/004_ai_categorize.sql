-- Migration: 004_ai_categorize
-- Description: Category descriptions, categorisation rules, and AI suggestions on staged expenses
-- Date: 2026-12-05

ALTER TABLE categories ADD COLUMN IF NOT EXISTS description TEXT;

CREATE TABLE IF NOT EXISTS category_rules (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    pattern VARCHAR(100) NOT NULL,
    -- 'active' rules apply; 'proposed' rules come from an agent and wait for the user to accept them
    status VARCHAR(10) NOT NULL DEFAULT 'active',
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_category_rules_user ON category_rules(user_id);

ALTER TABLE staged_expenses
    ADD COLUMN IF NOT EXISTS suggested_category_id UUID REFERENCES categories(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS suggestion_confidence REAL,
    ADD COLUMN IF NOT EXISTS suggestion_reason TEXT,
    ADD COLUMN IF NOT EXISTS suggestion_source VARCHAR(10);
