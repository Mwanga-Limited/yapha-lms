-- Certificates are signed by the organisation's Head of Faculty (name, title and signature set by an Admin in
-- Organisation settings › Certificates). The signatory is copied onto each certificate when it is issued, so a
-- certificate never changes afterwards, even if the Head of Faculty or the signature changes later.
-- NULL signatory_name = issued before this change: those certificates show the current settings.

ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
ALTER TABLE files ADD CONSTRAINT files_purpose_check
  CHECK (purpose IN ('photo', 'thumbnail', 'lesson_file', 'lesson_video', 'logo', 'signature'));

ALTER TABLE certificates ADD COLUMN IF NOT EXISTS signatory_name    text;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS signatory_title   text;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS signature_file_id uuid REFERENCES files(id) ON DELETE SET NULL;

-- Yapha's Head of Faculty (only if no certificate settings have been saved yet).
UPDATE tenants
   SET settings = jsonb_set(settings, '{certificate}', '{"facultyName": "Oghenetega Osuzoka", "facultyTitle": "Head of Faculty", "signatureFileId": null}'::jsonb)
 WHERE slug = 'yapha' AND NOT (settings ? 'certificate');
