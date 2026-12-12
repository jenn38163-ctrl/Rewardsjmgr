-- ==============================================================================
-- 002_ledger_constraints.sql
-- Production Database-Level Financial Invariants & Idempotency Constraints
-- ==============================================================================

BEGIN;

-- 1. Ensure balance_cents column exists on accounts and processed_webhooks table exists
ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS balance_cents BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id VARCHAR(128) PRIMARY KEY,
    order_id VARCHAR(64) NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO accounts (code, name, type, currency, balance_cents) VALUES
    ('ASSET:ZENDIT_PREPAID_INR', 'Zendit Gateway Prepaid Float (INR)', 'ASSET', 'INR', 0),
    ('ASSET:GIFTBIT_PREPAID_INR', 'Giftbit Brand Float (INR)', 'ASSET', 'INR', 0)
ON CONFLICT (code) DO NOTHING;

-- 2. Prevent negative balances on isolated user wallet liability accounts at the DB engine level
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_user_wallet_non_negative'
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT chk_user_wallet_non_negative
            CHECK (code NOT LIKE 'LIABILITY:USER_WALLET:%' OR balance_cents >= 0);
    END IF;
END $$;

-- 3. Add idempotency_key to journal_entries with strict uniqueness when provided
ALTER TABLE journal_entries
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_journal_entries_idempotency_key
    ON journal_entries (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_gateway_orders_idempotency_key
    ON gateway_orders (idempotency_key);

-- 4. Expand reference_type constraint to cover escrow & compensating refund workflows
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_reference_type_check;
ALTER TABLE journal_entries
    ADD CONSTRAINT journal_entries_reference_type_check
    CHECK (reference_type IN (
        'PURCHASE_ORDER',
        'WALLET_TOPUP',
        'GATEWAY_REFUND',
        'AUTO_REPLENISH',
        'ORACLE_SWAP',
        'ORDER_RESERVATION',
        'Fulfillment_FINALIZATION',
        'RESERVATION_RELEASE'
    ));

-- 5. Enforce positive entry amounts and valid entry directions
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_ledger_entry_amount_positive'
    ) THEN
        ALTER TABLE ledger_entries
            ADD CONSTRAINT chk_ledger_entry_amount_positive CHECK (amount_cents > 0);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_ledger_entry_direction_valid'
    ) THEN
        ALTER TABLE ledger_entries
            ADD CONSTRAINT chk_ledger_entry_direction_valid CHECK (direction IN ('DEBIT', 'CREDIT'));
    END IF;
END $$;

-- 6. Deferrable constraint trigger verifying every posted journal transaction balances (Sum Debits == Sum Credits)
CREATE OR REPLACE FUNCTION verify_balanced_ledger_transaction()
RETURNS TRIGGER AS $$
DECLARE
    target_journal_id UUID;
    debit_total BIGINT;
    credit_total BIGINT;
BEGIN
    target_journal_id := COALESCE(NEW.journal_id, OLD.journal_id);

    SELECT
        COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_cents ELSE 0 END), 0)
    INTO debit_total, credit_total
    FROM ledger_entries
    WHERE journal_id = target_journal_id;

    IF debit_total <> credit_total THEN
        RAISE EXCEPTION 'Unbalanced ledger journal %: debits (%) <> credits (%)',
            target_journal_id, debit_total, credit_total;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_verify_balanced_ledger_transaction ON ledger_entries;
CREATE CONSTRAINT TRIGGER trg_verify_balanced_ledger_transaction
AFTER INSERT OR UPDATE OR DELETE ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION verify_balanced_ledger_transaction();

COMMIT;
