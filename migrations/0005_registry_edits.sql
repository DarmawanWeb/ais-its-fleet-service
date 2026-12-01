-- ---------------------------------------------------------------------------
-- Registry entries edited by hand (PATCH /registry/entries/:id) and their
-- photos. `edited_fields` names the fields (API names: name, imo, mmsi,
-- built, flag, flagName, type, typeName, gt, dwt, loa, beam, draught, class,
-- classCode) whose manual value `pnpm registry:import` keeps; `photo_key` is
-- the S3 key of the photo (like vessels.photo_key), never touched by imports.
-- Adding nullable columns and a column with a constant default rewrites
-- nothing; 0.2 replicas neither read nor write them during a rolling update
-- (their imports replace every field, as before).
-- ---------------------------------------------------------------------------

ALTER TABLE registry_particulars
  ADD COLUMN photo_key text CHECK (char_length(photo_key) <= 512),
  ADD COLUMN edited_fields text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(edited_fields) <= 32),
  ADD COLUMN edited_at timestamptz,
  ADD COLUMN edited_by uuid;

-- Filters of GET /registry (exact, case-insensitive). Sorting by name uses
-- registry_particulars_name_idx (lower(name) text_pattern_ops, ORDER BY … USING ~<~).
CREATE INDEX registry_particulars_type_name_idx ON registry_particulars (lower(type_name));
CREATE INDEX registry_particulars_flag_name_idx ON registry_particulars (lower(flag_name));
