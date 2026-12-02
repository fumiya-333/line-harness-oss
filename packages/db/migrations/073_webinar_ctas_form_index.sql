-- The LIFF form GET and submit check whether any webinar CTA links a form
-- (showIf takes effect only when none does). idx_webinar_ctas_webinar starts
-- with webinar_id, so a lookup by form_id alone had to scan every CTA row.
CREATE INDEX IF NOT EXISTS idx_webinar_ctas_form
  ON webinar_ctas (form_id);
