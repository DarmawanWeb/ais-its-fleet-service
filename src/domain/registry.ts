import { isValidMmsi } from '@darmawanweb/ais-its-contracts/domain';

/** Registry particulars of a ship (legacy `SecondaryShip`, spec §13.3). */
export interface RegistryParticulars {
  readonly imo: string | null;
  /**
   * MMSI, or `null` for a ship known only by its IMO number (older ships and
   * registry sources without radio identities). Such an entry is replaced by
   * the entry of an MMSI as soon as one with the same IMO number arrives.
   */
  readonly mmsi: number | null;
  readonly name: string;
  /** Year built. */
  readonly built: number | null;
  /** Flag code as delivered by the source (ISO alpha-2 or alpha-3). */
  readonly flag: string | null;
  readonly flagName: string | null;
  readonly type: string | null;
  readonly typeName: string | null;
  /** Gross tonnage. */
  readonly gt: number | null;
  /** Deadweight, t. */
  readonly dwt: number | null;
  /** Length overall, m. */
  readonly loa: number | null;
  /** Breadth, m. */
  readonly beam: number | null;
  /** Draught, m. */
  readonly draught: number | null;
  /** Classification society. */
  readonly class: string | null;
  readonly classCode: string | null;
  /** The source document as imported. */
  readonly raw: Readonly<Record<string, unknown>>;
}

/** How `GET /registry/:imoOrMmsi` reads its key. */
export type RegistryKey =
  | { readonly kind: 'mmsi'; readonly mmsi: number }
  | { readonly kind: 'imo'; readonly imo: string };

/**
 * Reads a registry key: 9 digits are an MMSI, 7 digits (optionally prefixed
 * with `IMO`, as legacy data often writes it) an IMO number.
 *
 * @returns the key, or `undefined` when the value is neither
 */
export function parseRegistryKey(value: string): RegistryKey | undefined {
  const trimmed = value.trim();
  if (/^\d{9}$/.test(trimmed)) {
    const mmsi = Number(trimmed);
    return isValidMmsi(mmsi) ? { kind: 'mmsi', mmsi } : undefined;
  }
  const imo = /^(?:IMO\s*)?(\d{7})$/i.exec(trimmed);
  return imo?.[1] === undefined ? undefined : { kind: 'imo', imo: imo[1] };
}

/**
 * How `GET /registry/search` matches names: `prefix` uses only the indexed
 * arms; `contains` adds the substring arm (a sequential scan); `auto` (the
 * default) adds it only when the indexed arms do not fill one page.
 */
export const REGISTRY_MATCH_MODES = ['auto', 'prefix', 'contains'] as const;

/** A name-matching mode of {@link REGISTRY_MATCH_MODES}. */
export type RegistryMatchMode = (typeof REGISTRY_MATCH_MODES)[number];

/** When a search runs its substring arm (see {@link substringArmNeeded}). */
export type RegistrySubstringPolicy = 'never' | 'always' | 'when_sparse';

/**
 * The arms of a registry search. Every arm except the substring arm is an
 * index range scan; each runs as its own `UNION ALL` branch so PostgreSQL
 * can use its index (an `OR` with an unindexable predicate scans the table).
 */
export interface RegistrySearchPlan {
  /**
   * Case-folded query: names starting with it match through
   * `lower(name) text_pattern_ops` (rank 1), names equal to it rank 0.
   */
  readonly text: string;
  /** The digits of a numeric query (1–9 digits, optionally `IMO…`). */
  readonly digits: string | undefined;
  /** IMO prefix of a numeric query of at most 7 digits (`imo text_pattern_ops`). */
  readonly imoPrefix: string | undefined;
  /** Every MMSI starting with the digits (unique btree index on `mmsi`). */
  readonly mmsiRange: readonly [number, number] | undefined;
  /** The substring arm `name ILIKE '%text%'` (rank 2): never for numeric or short queries. */
  readonly substring: RegistrySubstringPolicy;
}

/** Shortest query matched as a substring of names; shorter ones only match prefixes. */
export const REGISTRY_CONTAINS_MIN_LENGTH = 3;

/**
 * Plans a registry search for a free-text query without trigram indexes
 * (services may not create extensions, spec §6). Names match by prefix
 * through a `text_pattern_ops` index; a query of 1–9 digits (optionally
 * `IMO…`) is an identity lookup that also matches IMO numbers and MMSIs
 * starting with it, through their btree indexes. Only a text query of at
 * least {@link REGISTRY_CONTAINS_MIN_LENGTH} characters may add the
 * substring arm, which scans the table: always with `match=contains`, only
 * when the indexed arms leave the first page short with `match=auto`.
 */
export function planRegistrySearch(
  query: string,
  match: RegistryMatchMode = 'auto',
): RegistrySearchPlan {
  const text = query.trim().toLowerCase();
  const digits = /^(?:imo\s*)?(\d{1,9})$/.exec(text)?.[1];
  let mmsiRange: readonly [number, number] | undefined;
  if (digits !== undefined) {
    const scale = 10 ** (9 - digits.length);
    const low = Number(digits) * scale;
    // MMSIs have exactly 9 digits: a prefix starting with 0 matches none.
    mmsiRange = digits.startsWith('0') ? undefined : [low, low + scale - 1];
  }
  const substringAllowed =
    digits === undefined && text.length >= REGISTRY_CONTAINS_MIN_LENGTH;
  return {
    text,
    digits,
    imoPrefix: digits !== undefined && digits.length <= 7 ? digits : undefined,
    mmsiRange,
    substring: !substringAllowed
      ? 'never'
      : match === 'contains'
        ? 'always'
        : match === 'auto'
          ? 'when_sparse'
          : 'never',
  };
}

/**
 * Whether a search adds the substring arm, given how many entries its
 * indexed arms matched. With `when_sparse` that is the case when they do not
 * fill one page: the decision depends on the query and the page size only,
 * never on the page number, so every page of a search reports the same
 * `total`.
 */
export function substringArmNeeded(
  plan: RegistrySearchPlan,
  indexedTotal: number,
  pageSize: number,
): boolean {
  switch (plan.substring) {
    case 'always':
      return true;
    case 'when_sparse':
      return indexedTotal < pageSize;
    case 'never':
      return false;
  }
}

/** A legacy `SecondaryShip` document (every field a string, as stored by the MVP). */
export type LegacySecondaryShip = Readonly<Record<string, unknown>>;

/** Outcome of {@link mapLegacySecondaryShip}. */
export type LegacyRegistryMapping =
  | { readonly ok: true; readonly particulars: RegistryParticulars }
  | { readonly ok: false; readonly reason: string };

function text(document: LegacySecondaryShip, field: string): string | null {
  const value = document[field];
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** A non-negative number from a legacy string such as `"2877"` or `"73.3"`. */
function measure(document: LegacySecondaryShip, field: string): number | null {
  const value = text(document, field);
  if (value === null) return null;
  const number = Number(value.replace(',', '.'));
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function year(document: LegacySecondaryShip, field: string): number | null {
  const value = text(document, field);
  const match = value === null ? null : /^(\d{4})/.exec(value);
  if (match?.[1] === undefined) return null;
  const built = Number(match[1]);
  return built >= 1800 && built <= 2200 ? built : null;
}

/**
 * Whether a 7-digit IMO ship identification number has a valid check digit:
 * the first six digits weighted 7…2, summed, modulo 10 equal the seventh.
 */
export function isValidImo(imo: string): boolean {
  if (!/^\d{7}$/.test(imo)) return false;
  let sum = 0;
  for (let index = 0; index < 6; index += 1) {
    sum += Number(imo[index]) * (7 - index);
  }
  return sum % 10 === Number(imo[6]);
}

/**
 * Maps a legacy `SecondaryShip` document (upper-case string fields `IMO`,
 * `MMSI`, `NAME`, `BUILT`, `FLAG`, `FLAGNAME`, `TYPE`, `TYPENAME`, `GT`,
 * `DWT`, `LOA`, `BEAM`, `DRAUGHT`, `CLASS`, `CLASSCODE`) to registry
 * particulars. Numbers are parsed leniently (blank or unparsable → `null`);
 * a document without a name is refused, as is one with neither a 9-digit
 * MMSI nor a valid IMO number (check digit). A document without an MMSI
 * (blank or `"0"`) but with a valid IMO number becomes an IMO-only entry
 * (`mmsi: null`). The document is kept as `raw`.
 */
export function mapLegacySecondaryShip(
  document: LegacySecondaryShip,
): LegacyRegistryMapping {
  const mmsiText = text(document, 'MMSI');
  const imo = text(document, 'IMO')?.replace(/^IMO\s*/i, '') ?? null;
  const parsedMmsi = mmsiText === null ? Number.NaN : Number(mmsiText);
  let mmsi: number | null = parsedMmsi;
  if (!isValidMmsi(parsedMmsi)) {
    // No radio identity ("0", blank): keep the ship by its IMO number.
    const noMmsi = mmsiText === null || parsedMmsi === 0;
    if (!noMmsi || imo === null || !isValidImo(imo)) {
      return {
        ok: false,
        reason: noMmsi
          ? `no MMSI and invalid IMO ${JSON.stringify(imo)}`
          : `invalid MMSI ${JSON.stringify(mmsiText)}`,
      };
    }
    mmsi = null;
  }
  const name = text(document, 'NAME');
  if (name === null) return { ok: false, reason: 'missing NAME' };
  return {
    ok: true,
    particulars: {
      imo,
      mmsi,
      name: name.slice(0, 200),
      built: year(document, 'BUILT'),
      flag: text(document, 'FLAG')?.slice(0, 8) ?? null,
      flagName: text(document, 'FLAGNAME')?.slice(0, 120) ?? null,
      type: text(document, 'TYPE')?.slice(0, 120) ?? null,
      typeName: text(document, 'TYPENAME')?.slice(0, 120) ?? null,
      gt: measure(document, 'GT'),
      dwt: measure(document, 'DWT'),
      loa: measure(document, 'LOA'),
      beam: measure(document, 'BEAM'),
      draught: measure(document, 'DRAUGHT'),
      class: text(document, 'CLASS')?.slice(0, 120) ?? null,
      classCode: text(document, 'CLASSCODE')?.slice(0, 64) ?? null,
      raw: { ...document },
    },
  };
}

/**
 * Fields of a registry entry a hand edit may change (`PATCH
 * /registry/entries/:id`, API names). The importer keeps the manual value of
 * every field an entry lists in `editedFields`.
 */
export const REGISTRY_EDITABLE_FIELDS = [
  'name',
  'imo',
  'mmsi',
  'built',
  'flag',
  'flagName',
  'type',
  'typeName',
  'gt',
  'dwt',
  'loa',
  'beam',
  'draught',
  'class',
  'classCode',
] as const;

/** A field of {@link REGISTRY_EDITABLE_FIELDS}. */
export type RegistryEditableField = (typeof REGISTRY_EDITABLE_FIELDS)[number];

/** New values of editable fields (`null` clears; absent keeps). */
export type RegistryEdits = {
  readonly [Field in RegistryEditableField]?: RegistryParticulars[Field];
};

/**
 * Fields an entry should have, in the order `missingFields` lists the absent
 * ones; `GET /registry?incomplete=true` returns the entries missing any.
 */
export const REGISTRY_COMPLETENESS_FIELDS = [
  'mmsi',
  'imo',
  'typeName',
  'flagName',
  'built',
  'gt',
  'dwt',
  'loa',
  'beam',
] as const;

/** A field of {@link REGISTRY_COMPLETENESS_FIELDS}. */
export type RegistryCompletenessField =
  (typeof REGISTRY_COMPLETENESS_FIELDS)[number];

/** The completeness fields an entry lacks (`null`), in {@link REGISTRY_COMPLETENESS_FIELDS} order. */
export function registryMissingFields(
  entry: Pick<RegistryParticulars, RegistryCompletenessField>,
): RegistryCompletenessField[] {
  return REGISTRY_COMPLETENESS_FIELDS.filter((field) => entry[field] === null);
}

/**
 * The edits that change a stored value, and the fields they change: members
 * equal to the stored value are dropped, so a client sending the whole entry
 * marks only what it really changed as edited.
 */
export function changedRegistryFields(
  current: Pick<RegistryParticulars, RegistryEditableField>,
  edits: RegistryEdits,
): {
  readonly changes: RegistryEdits;
  readonly fields: RegistryEditableField[];
} {
  const fields = REGISTRY_EDITABLE_FIELDS.filter(
    (field) => edits[field] !== undefined && edits[field] !== current[field],
  );
  const changes: Record<string, unknown> = {};
  for (const field of fields) changes[field] = edits[field];
  return { changes, fields };
}

/** `fields` without duplicates, in {@link REGISTRY_EDITABLE_FIELDS} order (unknown names dropped). */
export function normalizeEditedFields(
  fields: Iterable<string>,
): RegistryEditableField[] {
  const set = new Set(fields);
  return REGISTRY_EDITABLE_FIELDS.filter((field) => set.has(field));
}

/** The manual state of a stored registry entry. */
export interface RegistryManualState {
  readonly editedFields: readonly string[];
  readonly editedAt: Date | null;
  readonly editedBy: string | null;
  readonly photoKey: string | null;
}

/** What {@link mergeImoOnlyEdits} writes to the entry with the MMSI. */
export interface RegistryEditsMerge {
  /** Values of the fields edited only on the IMO-only entry. */
  readonly changes: RegistryEdits;
  readonly editedFields: RegistryEditableField[];
  readonly editedAt: Date | null;
  readonly editedBy: string | null;
  readonly photoKey: string | null;
  /** The IMO-only entry's photo when both have one (its object is no longer referenced). */
  readonly orphanedPhotoKey: string | null;
}

/**
 * Folds an edited or photographed IMO-only entry into the entry with an MMSI
 * of the same ship (same IMO number) that an import brings while that MMSI
 * already has an entry: the fields edited only on the IMO-only entry take
 * its values (except its missing MMSI), the edited fields are united, the
 * later edit time wins and the photo moves over when the MMSI entry has
 * none. Edits of the MMSI entry always win.
 */
export function mergeImoOnlyEdits(
  target: RegistryParticulars & RegistryManualState,
  source: RegistryParticulars & RegistryManualState,
): RegistryEditsMerge {
  const targetFields = new Set(target.editedFields);
  const taken = normalizeEditedFields(source.editedFields).filter(
    (field) => field !== 'mmsi' && !targetFields.has(field),
  );
  const changes: Record<string, unknown> = {};
  for (const field of taken) changes[field] = source[field];
  const sourceLater =
    source.editedAt !== null &&
    (target.editedAt === null || source.editedAt > target.editedAt);
  return {
    changes,
    editedFields: normalizeEditedFields([...target.editedFields, ...taken]),
    editedAt: sourceLater ? source.editedAt : target.editedAt,
    editedBy: sourceLater ? source.editedBy : target.editedBy,
    photoKey: target.photoKey ?? source.photoKey,
    orphanedPhotoKey:
      target.photoKey !== null && source.photoKey !== null
        ? source.photoKey
        : null,
  };
}

/** Sort keys of `GET /registry`. */
export const REGISTRY_SORT_KEYS = [
  'name',
  'built',
  'gt',
  'dwt',
  'updatedAt',
] as const;

/** A sort key of {@link REGISTRY_SORT_KEYS}. */
export type RegistrySortKey = (typeof REGISTRY_SORT_KEYS)[number];

/** Filters of `GET /registry` (all optional, combined with AND). */
export interface RegistryFilter {
  /** Exact type name, case-insensitive. */
  readonly typeName?: string | undefined;
  /** Exact flag name, case-insensitive. */
  readonly flagName?: string | undefined;
  readonly hasMmsi?: boolean | undefined;
  /** Missing any of {@link REGISTRY_COMPLETENESS_FIELDS} (`false`: none). */
  readonly incomplete?: boolean | undefined;
  readonly builtFrom?: number | undefined;
  readonly builtTo?: number | undefined;
}

/**
 * The identity a stored entry was imported under (from its `raw` source
 * document), or `undefined` when the document does not map (rows written
 * without one). The importer uses it to find entries whose MMSI or IMO
 * number was since changed by hand.
 */
export function sourceIdentityOf(
  raw: LegacySecondaryShip,
): { readonly mmsi: number | null; readonly imo: string | null } | undefined {
  const mapped = mapLegacySecondaryShip(raw);
  return mapped.ok
    ? { mmsi: mapped.particulars.mmsi, imo: mapped.particulars.imo }
    : undefined;
}

/** The key an import matches a document by: its MMSI, or the IMO number of an IMO-only document. */
export function registryImportKey(identity: {
  readonly mmsi: number | null;
  readonly imo: string | null;
}): string | undefined {
  if (identity.mmsi !== null) return `mmsi:${identity.mmsi}`;
  return identity.imo === null ? undefined : `imo:${identity.imo}`;
}

/**
 * Entries an import must write by id: those whose MMSI or IMO number was
 * changed by hand so that the import key of their source document
 * ({@link sourceIdentityOf} of `raw`) no longer finds them. Maps that key to
 * the entry id; the importer then updates the entry, keeping its edits,
 * instead of inserting the document as a new entry.
 */
export function editedIdentityTargets(
  rows: readonly {
    readonly id: string;
    readonly mmsi: number | null;
    readonly imo: string | null;
    readonly raw: LegacySecondaryShip;
  }[],
): Map<string, string> {
  const targets = new Map<string, string>();
  for (const row of rows) {
    const source = sourceIdentityOf(row.raw);
    if (source === undefined) continue;
    const key = registryImportKey(source);
    if (key === undefined || key === registryImportKey(row)) continue;
    // An MMSI entry is found by its MMSI whatever its IMO number.
    if (source.mmsi !== null && row.mmsi === source.mmsi) continue;
    targets.set(key, row.id);
  }
  return targets;
}

/** Most MMSIs one `GET /registry/identities` resolves (the live map asks in batches). */
export const MAX_REGISTRY_IDENTITY_LOOKUP = 500;
