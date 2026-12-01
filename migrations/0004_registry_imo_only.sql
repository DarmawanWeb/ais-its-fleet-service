-- ---------------------------------------------------------------------------
-- Registry entries known only by their IMO number: legacy registry sources
-- list many ships without a radio identity (MMSI "0" or blank), older ships
-- above all. They are kept with mmsi NULL, unique by IMO number among the
-- IMO-only entries, and replaced by the importer as soon as an entry with an
-- MMSI and the same IMO number arrives. Every entry still has an identity.
-- Dropping NOT NULL and adding a partial index rewrites nothing; replicas of
-- 0.2 only ever write entries with an MMSI.
-- ---------------------------------------------------------------------------

ALTER TABLE registry_particulars ALTER COLUMN mmsi DROP NOT NULL;

ALTER TABLE registry_particulars
  ADD CONSTRAINT registry_particulars_identity_check
    CHECK (mmsi IS NOT NULL OR imo IS NOT NULL);

CREATE UNIQUE INDEX registry_particulars_imo_only_key
  ON registry_particulars (imo) WHERE mmsi IS NULL;
