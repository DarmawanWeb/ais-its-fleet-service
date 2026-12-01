import type { FleetDb } from '../../db/database.js';
import {
  editedIdentityTargets,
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
  /**
   * IMO-only entries with hand edits or a photo that took the MMSI of an
   * arriving entry with their IMO number in place, or were merged into the
   * existing entry of that MMSI, instead of being replaced.
   */
  readonly convertedImoOnly: number;
  /** Documents written to the entry they came from although its MMSI or IMO number was changed by hand. */
  readonly editedIdentity: number;
  /**
   * Type and flag names given their group's most frequent spelling after the import
   * (`RegistryRepository.normalizeNameSpellings`).
   */
  readonly normalizedSpellings: {
    readonly typeNames: number;
    readonly flagNames: number;
  };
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
 * are skipped and reported. Idempotent. Afterwards every spelling variant of a
 * type or flag name ("TUG", "tug", "Containership") takes the most frequent
 * spelling of its group, so the registry lists each name once.
 *
 * Hand edits survive (`PATCH /registry/entries/:id`): the fields an entry
 * lists in `edited_fields` keep their value, the photo is never touched, an
 * edited or photographed IMO-only entry takes the MMSI of an arriving entry
 * in place (or is merged into it) instead of being replaced, and a document
 * whose entry had its MMSI or IMO number changed by hand is written to that
 * entry, recognized by its source document.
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
  // Documents of entries whose MMSI or IMO number was edited by hand.
  const targets = editedIdentityTargets(await repository.identityEdited(db));
  const redirected: { id: string; particulars: RegistryParticulars }[] = [];
  for (const [mmsi, particulars] of byMmsi) {
    const id = targets.get(`mmsi:${mmsi}`);
    if (id === undefined) continue;
    redirected.push({ id, particulars });
    byMmsi.delete(mmsi);
  }
  for (const [imo, particulars] of byImo) {
    const id = targets.get(`imo:${imo}`);
    if (id === undefined) continue;
    redirected.push({ id, particulars });
    byImo.delete(imo);
  }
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
  let convertedImoOnly = 0;
  let editedIdentity = 0;
  for (const { id, particulars } of redirected) {
    if (await repository.updateImported(db, id, particulars)) {
      updated += 1;
      editedIdentity += 1;
    }
  }
  for (let start = 0; start < mmsiEntries.length; start += IMPORT_BATCH_SIZE) {
    const result = await repository.upsertMany(
      db,
      mmsiEntries.slice(start, start + IMPORT_BATCH_SIZE),
    );
    inserted += result.inserted;
    updated += result.updated;
    replacedImoOnly += result.replacedImoOnly;
    convertedImoOnly += result.convertedImoOnly;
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
  const normalizedSpellings = await repository.normalizeNameSpellings(db);
  return {
    read: documents.length,
    inserted,
    updated,
    imoOnly,
    replacedImoOnly,
    skippedKnownImo,
    convertedImoOnly,
    editedIdentity,
    normalizedSpellings,
    rejected: rejections.length,
    rejections: rejections.slice(0, 20),
  };
}
