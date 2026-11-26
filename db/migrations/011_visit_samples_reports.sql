-- Run this if you already deployed an earlier version.
-- Samples were previously stored only as comment text. This table records
-- WHICH products and HOW MANY, so reports can filter/total by product.
CREATE TABLE IF NOT EXISTS visit_samples (
    id          SERIAL PRIMARY KEY,
    visit_id    INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
    product_id  INTEGER NOT NULL REFERENCES products(id),
    quantity    INTEGER NOT NULL CHECK (quantity > 0)
);
CREATE INDEX IF NOT EXISTS idx_visit_samples_visit ON visit_samples (visit_id);
CREATE INDEX IF NOT EXISTS idx_visit_samples_product ON visit_samples (product_id);
-- Make date-range reports fast
CREATE INDEX IF NOT EXISTS idx_visits_visited_at ON visits (visited_at DESC);
CREATE INDEX IF NOT EXISTS idx_visits_user_visited_at ON visits (user_id, visited_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_log_user_logged_at ON chemist_stock_log (user_id, logged_at);
