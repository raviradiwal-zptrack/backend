-- Run this if you already deployed v1.0.0 (which only had a free-text
-- prescribing_products field on doctor_chemist_links). This migration adds
-- the products catalog, structured doctor-chemist-product linking, and the
-- chemist stock ledger. Safe to run once against an existing database.

CREATE TABLE IF NOT EXISTS products (
    id           SERIAL PRIMARY KEY,
    name         VARCHAR(150) NOT NULL,
    range        VARCHAR(50),
    sku_code     VARCHAR(50) UNIQUE,
    unit         VARCHAR(20) DEFAULT 'strip',
    active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_products_range ON products (range);

CREATE TABLE IF NOT EXISTS doctor_chemist_products (
    id            SERIAL PRIMARY KEY,
    doctor_id     INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    chemist_id    INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    notes         TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (doctor_id, chemist_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_dcp_doctor ON doctor_chemist_products (doctor_id);
CREATE INDEX IF NOT EXISTS idx_dcp_chemist ON doctor_chemist_products (chemist_id);
CREATE INDEX IF NOT EXISTS idx_dcp_product ON doctor_chemist_products (product_id);

CREATE TABLE IF NOT EXISTS chemist_stock (
    id                      SERIAL PRIMARY KEY,
    chemist_id              INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    product_id              INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    quantity_available       INTEGER NOT NULL DEFAULT 0,
    quantity_supplied_total  INTEGER NOT NULL DEFAULT 0,
    last_checked_at          TIMESTAMPTZ,
    last_supplied_at         TIMESTAMPTZ,
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (chemist_id, product_id)
);

CREATE TABLE IF NOT EXISTS chemist_stock_log (
    id             SERIAL PRIMARY KEY,
    chemist_id     INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    entry_type     VARCHAR(10) NOT NULL CHECK (entry_type IN ('supply','check')),
    quantity       INTEGER NOT NULL,
    notes          TEXT,
    user_id        INTEGER REFERENCES users(id),
    logged_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_log_chemist_product ON chemist_stock_log (chemist_id, product_id, logged_at DESC);

-- If you had data in the old doctor_chemist_links.prescribing_products
-- free-text column, it's not auto-migrated (free text can't be reliably
-- split into product rows). Add a products row for each real SKU, then
-- re-link doctors/chemists/products through the new /api/links endpoint.
-- The old prescribing_products column is left in place and simply unused
-- going forward — drop it later once you've re-entered the structured data:
-- ALTER TABLE doctor_chemist_links DROP COLUMN IF EXISTS prescribing_products;
