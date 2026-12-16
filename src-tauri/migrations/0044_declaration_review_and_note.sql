-- Per-modelo upload review (comparison rows + optional AI mismatch analysis), JSON keyed by
-- modelo, saved when a file is approved — and the free-text note the user closes the quarter
-- with (typed or AI-drafted), explaining any accepted discrepancy.
ALTER TABLE quarterly_declarations ADD COLUMN review_json TEXT;
ALTER TABLE quarterly_declarations ADD COLUMN close_note TEXT;
