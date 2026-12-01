import type { FleetDb } from '../../db/database.js';
import {
  type LegacySecondaryShip,
  mapLegacySecondaryShip,
  type RegistryParticulars,
} from '../../domain/registry.js';
import type { RegistryRepository } from './registry.repository.js';

/** Rows upserted per statement. */
const IMPORT_BATCH_SIZE = 500;

/** Outcome of an import. */
export interface RegistryImportReport {
  readonly read: number;
  readonly inserted: number;
  readonly updated: number;
  /** Of the inserted/updated rows: entries known only by their IMO number. */
  readonly imoOnly: number;
  /** IMO-only entries replaced by an entry with an MMSI and the same IMO number. */
  readonly replacedImoOnly: number;
  /** IMO-only documents skipped: their IMO number belongs to an entry with an MMSI. */
  readonly skippedKnownImo: number;
  /** Documents refused, with the reason (first 20). */
  readonly rejected: number;
  readonly rejections: readonly {
    readonly index: number;
    readonly reason: string;
  }[];
}

/**
 * Imports legacy `SecondaryShip` documents (a mongoexport of the MVP
 * collection) into `registry_particulars`: upsert by MMSI, the last
 * document of a duplicated MMSI wins; documents without an MMSI but with a
 * valid IMO number are upserted by IMO number as IMO-only entries, unless an
 * entry with an MMSI has that IMO number (in the same import or already
 * stored), and are replaced once such an entry arrives. Invalid documents
 * are skipped and reported. Idempotent.
 */
export async function importLegacyRegistry(
  db: FleetDb,
  repository: RegistryRepository,
  documents: readonly LegacySecondaryShip[],
): Promise<RegistryImportReport> {
  const byMmsi = new Map<number, RegistryParticulars & { mmsi: number }>();
  const byImo = new Map<string, RegistryParticulars & { imo: string }>();
  const rejections: { index: number; reason: string }[] = [];
  documents.forEach((document, index) => {
    const mapped = mapLegacySecondaryShip(document);
    if (!mapped.ok) {
      rejections.push({ index, reason: mapped.reason });
      return;
    }
    const { particulars } = mapped;
    if (particulars.mmsi !== null) {
      byMmsi.set(particulars.mmsi, { ...particulars, mmsi: particulars.mmsi });
    } else if (particulars.imo !== null) {
      byImo.set(particulars.imo, { ...particulars, imo: particulars.imo });
    }
  });
  // An IMO number with an MMSI in this import belongs to that entry.
  const mmsiEntries = [...byMmsi.values()];
  let skippedKnownImo = 0;
  for (const entry of mmsiEntries) {
    if (entry.imo !== null && byImo.delete(entry.imo)) skippedKnownImo += 1;
  }
  const imoEntries = [...byImo.values()];
  let inserted = 0;
  let updated = 0;
  let imoOnly = 0;
  let replacedImoOnly = 0;
  for (let start = 0; start < mmsiEntries.length; start += IMPORT_BATCH_SIZE) {
    const result = await repository.upsertMany(
      db,
      mmsiEntries.slice(start, start + IMPORT_BATCH_SIZE),
    );
    inserted += result.inserted;
    updated += result.updated;
    replacedImoOnly += result.replacedImoOnly;
  }
  for (let start = 0; start < imoEntries.length; start += IMPORT_BATCH_SIZE) {
    const result = await repository.upsertImoOnly(
      db,
      imoEntries.slice(start, start + IMPORT_BATCH_SIZE),
    );
    inserted += result.inserted;
    updated += result.updated;
    imoOnly += result.inserted + result.updated;
    skippedKnownImo += result.skipped;
  }
  return {
    read: documents.length,
    inserted,
    updated,
    imoOnly,
    replacedImoOnly,
    skippedKnownImo,
    rejected: rejections.length,
    rejections: rejections.slice(0, 20),
  };
}
