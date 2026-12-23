-- Migration: 005_add_bank_sync
-- Description: Enable Banking connections, linked accounts and seen-transaction refs
-- Date: 2026-12-17

-- One row per bank consent. auth_state is set while the user is at the bank and
-- cleared on the callback. session_id is a secret: never return it to the browser.
CREATE TABLE IF NOT EXISTS bank_connections (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  aspsp_name VARCHAR(255) NOT NULL,
  aspsp_country VARCHAR(2) NOT NULL,
  status VARCHAR(20) NOT NULL, -- pending | authorized | expired | failed
  auth_state VARCHAR(64),
  session_id VARCHAR(64),
  valid_until TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bank_connections_user ON bank_connections(user_id);

-- Accounts in a consent. source maps the account to the extractor source name
-- (for example "DNB Debit"); accounts without a source or sync_from are not synced.
CREATE TABLE IF NOT EXISTS bank_accounts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  connection_id UUID NOT NULL REFERENCES bank_connections(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  uid VARCHAR(64) NOT NULL,
  identification_hash VARCHAR(255),
  name VARCHAR(255),
  currency VARCHAR(3),
  source VARCHAR(100),
  sync_from DATE,
  last_synced_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bank_accounts_user ON bank_accounts(user_id);

-- Every bank transaction that was staged once. A transaction is staged only the
-- first time its ref shows, so a deleted staged row does not come back.
CREATE TABLE IF NOT EXISTS bank_transaction_refs (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ref VARCHAR(512) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW() NOT NULL,
  PRIMARY KEY (user_id, ref)
);

-- Marks staged rows that came from a bank sync, so a file upload does not clear them.
ALTER TABLE staged_expenses ADD COLUMN IF NOT EXISTS bank_ref VARCHAR(512);
