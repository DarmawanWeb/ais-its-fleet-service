import { newId } from '@darmawanweb/ais-its-contracts/domain';
import { Injectable } from '@nestjs/common';
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';

import type { FleetDb } from '../../db/database.js';
import { registryParticulars, vessels } from '../../db/schema.js';
import {
  mergeImoOnlyEdits,
  REGISTRY_COMPLETENESS_FIELDS,
  type RegistryCompletenessField,
  type RegistryEditableField,
  type RegistryEdits,
  type RegistryFilter,
  type RegistryKey,
  type RegistryManualState,
  type RegistryParticulars,
  type RegistrySearchPlan,
  type RegistrySortKey,
} from '../../domain/registry.js';
import type { SortOrder } from '../../domain/vessel-list.js';
import { escapeLikePattern } from '../common/validation.js';

/** A stored registry entry. */
export type RegistryEntry = RegistryParticulars &
  RegistryManualState & {
    readonly id: string;
    readonly createdAt: Date;
    readonly updatedAt: Date;
  };

/** A registry entry as `GET /registry/entries/:id` shows it to a principal. */
export interface RegistryEntryView {
  readonly entry: RegistryEntry;
  readonly missingFields: RegistryCompletenessField[];
  readonly editedFields: RegistryEditableField[];
  /** Presigned GET URL of the photo (1 h), `null` without a photo. */
  readonly photoUrl: string | null;
  /** MMSI of the principal's organization's vessel that is this ship, if any. */
  readonly fleetVesselMmsi: number | null;
}

/** Order of `GET /registry`. */
export interface RegistrySort {
  readonly key: RegistrySortKey;
  readonly order: SortOrder;
}

/** Filters and order of a registry search that browses (`GET /registry?q=`). */
export interface RegistryBrowseOptions {
  /** Conditions on `registry_particulars` every match meets ({@link registryFilterSql}). */
  readonly where?: SQL | undefined;
  /** Order of the page; best match first (rank, name, MMSI) when absent. */
  readonly sort?: RegistrySort | undefined;
}

/** The identity columns of an entry with an MMSI (`GET /registry/identities`). */
export interface RegistryIdentity {
  readonly mmsi: number;
  readonly id: string;
  readonly name: string;
  readonly imo: string | null;
  readonly type: string | null;
  readonly typeName: string | null;
  readonly flag: string | null;
  readonly flagName: string | null;
}

/** One value of a facet of `GET /registry/facets`. */
export interface RegistryFacet {
  readonly name: string;
  readonly count: number;
}

/** Most values a facet lists (the most frequent ones). */
export const REGISTRY_FACET_LIMIT = 1000;

const t = registryParticulars;

/** Columns of the completeness fields. */
const COMPLETENESS_COLUMNS = {
  mmsi: t.mmsi,
  imo: t.imo,
  typeName: t.typeName,
  flagName: t.flagName,
  built: t.built,
  gt: t.gt,
  dwt: t.dwt,
  loa: t.loa,
  beam: t.beam,
} satisfies Record<RegistryCompletenessField, unknown>;

/** Database columns of the editable fields. */
const EDITABLE_COLUMNS: Readonly<Record<RegistryEditableField, string>> = {
  name: 'name',
  imo: 'imo',
  mmsi: 'mmsi',
  built: 'built',
  flag: 'flag',
  flagName: 'flag_name',
  type: 'type',
  typeName: 'type_name',
  gt: 'gt',
  dwt: 'dwt',
  loa: 'loa',
  beam: 'beam',
  draught: 'draught',
  class: 'class',
  classCode: 'class_code',
};

/**
 * The value an import writes to `field`: `imported`, unless the entry lists
 * the field in `edited_fields` (a hand edit), which keeps the stored value.
 */
function unlessEdited(field: RegistryEditableField, imported: SQL): SQL {
  const column = EDITABLE_COLUMNS[field];
  return sql`CASE WHEN ${sql.raw(`'${field}'`)} = ANY(registry_particulars.edited_fields) THEN ${sql.raw(`registry_particulars.${column}`)} ELSE ${imported} END`;
}

/** Conditions of the filters of `GET /registry` (allow-listed columns, bound values). */
export function registryFilterSql(filter: RegistryFilter): SQL | undefined {
  const missing = REGISTRY_COMPLETENESS_FIELDS.map((field) =>
    isNull(COMPLETENESS_COLUMNS[field]),
  );
  const present = REGISTRY_COMPLETENESS_FIELDS.map((field) =>
    isNotNull(COMPLETENESS_COLUMNS[field]),
  );
  return and(
    filter.typeName === undefined
      ? undefined
      : sql`lower(${t.typeName}) = lower(${filter.typeName})`,
    filter.flagName === undefined
      ? undefined
      : sql`lower(${t.flagName}) = lower(${filter.flagName})`,
    filter.hasMmsi === undefined
      ? undefined
      : filter.hasMmsi
        ? isNotNull(t.mmsi)
        : isNull(t.mmsi),
    filter.incomplete === undefined
      ? undefined
      : filter.incomplete
        ? or(...missing)
        : and(...present),
    filter.builtFrom === undefined ? undefined : gte(t.built, filter.builtFrom),
    filter.builtTo === undefined ? undefined : lte(t.built, filter.builtTo),
  );
}

/** The value a sort key orders by (`name`: `lower(name)`, the indexed expression). */
function sortValue(key: RegistrySortKey): SQL {
  switch (key) {
    case 'name':
      return sql`lower(${t.name})`;
    case 'built':
      return sql`${t.built}`;
    case 'gt':
      return sql`${t.gt}`;
    case 'dwt':
      return sql`${t.dwt}`;
    case 'updatedAt':
      return sql`${t.updatedAt}`;
  }
}

/**
 * The ORDER BY of a registry sort over `ref` (the table, or the columns of
 * the search query): names compare byte-wise (`USING ~<~`, the operator of
 * `registry_particulars_name_idx`, so a name-ordered page is an index scan);
 * other values `NULLS LAST` in both directions, then name; then id, so
 * pages are stable.
 */
function registryOrderSql(
  sort: RegistrySort,
  ref: { readonly value: SQL; readonly name: SQL; readonly id: SQL },
): SQL[] {
  if (sort.key === 'name') {
    const operator = sql.raw(sort.order === 'desc' ? '~>~' : '~<~');
    return [sql`${ref.value} USING ${operator}`, sql`${ref.id}`];
  }
  const direction = sql.raw(sort.order === 'desc' ? 'DESC' : 'ASC');
  return [
    sql`${ref.value} ${direction} NULLS LAST`,
    sql`lower(${ref.name}) USING ~<~`,
    sql`${ref.id}`,
  ];
}

/** Options of {@link registrySearchSql}. */
export interface RegistrySearchOptions {
  /** Adds the substring arm `name ILIKE '%text%'` (a sequential scan). */
  readonly substring: boolean;
}

/** A page of a registry search query. */
export interface RegistrySearchPage {
  readonly offset: number;
  readonly limit: number;
}

/**
 * The id query of a registry search. Each arm of the plan is its own
 * `UNION ALL` branch, so every indexed arm is an index range scan:
 * `lower(name) LIKE 'text%'` (`registry_particulars_name_idx`), `imo LIKE
 * 'digits%'` (`registry_particulars_imo_idx`) and the MMSI range
 * (`registry_particulars_mmsi_key`); only the optional substring arm scans.
 * Entries matched by several arms keep their best rank (0 exact, 1 prefix,
 * 2 substring); the matches are counted once and paged by rank, name and
 * MMSI. The result always has one row: `total`, with `id` `NULL` when the
 * page is empty.
 */
export function registrySearchSql(
  plan: RegistrySearchPlan,
  options: RegistrySearchOptions,
  page: RegistrySearchPage,
  browse: RegistryBrowseOptions = {},
): SQL {
  const { sort } = browse;
  const columns =
    sort === undefined
      ? sql`${t.id} AS id, ${t.name} AS name, ${t.mmsi} AS mmsi`
      : sql`${t.id} AS id, ${t.name} AS name, ${t.mmsi} AS mmsi, ${sortValue(sort.key)} AS sort_key`;
  const filter =
    browse.where === undefined ? sql`` : sql` AND (${browse.where})`;
  const arms: SQL[] = [
    sql`SELECT ${columns}, CASE WHEN lower(${t.name}) = ${plan.text} THEN 0 ELSE 1 END AS rank
          FROM ${t} WHERE lower(${t.name}) LIKE ${`${escapeLikePattern(plan.text)}%`}${filter}`,
  ];
  if (plan.imoPrefix !== undefined) {
    arms.push(
      sql`SELECT ${columns}, CASE WHEN ${t.imo} = ${plan.imoPrefix} THEN 0 ELSE 1 END
            FROM ${t} WHERE ${t.imo} LIKE ${`${plan.imoPrefix}%`}${filter}`,
    );
  }
  if (plan.mmsiRange !== undefined) {
    const [low, high] = plan.mmsiRange;
    // A range of one MMSI is the exact MMSI of a 9-digit query.
    const rank = low === high ? sql`0` : sql`1`;
    arms.push(
      sql`SELECT ${columns}, ${rank} FROM ${t} WHERE ${t.mmsi} BETWEEN ${low} AND ${high}${filter}`,
    );
  }
  if (options.substring) {
    arms.push(
      sql`SELECT ${columns}, 2 FROM ${t} WHERE ${t.name} ILIKE ${`%${escapeLikePattern(plan.text)}%`}${filter}`,
    );
  }
  const kept = sort === undefined ? sql`` : sql`, sort_key`;
  const order = (prefix: string): SQL => {
    if (sort === undefined) {
      return sql.raw(`${prefix}rank, ${prefix}name, ${prefix}mmsi`);
    }
    return sql.join(
      registryOrderSql(sort, {
        value: sql.raw(`${prefix}sort_key`),
        name: sql.raw(`${prefix}name`),
        id: sql.raw(`${prefix}id`),
      }),
      sql`, `,
    );
  };
  return sql`
    WITH candidates AS (${sql.join(arms, sql` UNION ALL `)}),
         ranked AS (SELECT DISTINCT ON (id) id, name, mmsi, rank${kept} FROM candidates ORDER BY id, rank),
         total AS (SELECT count(*)::int AS total FROM ranked)
    SELECT total.total, page.id
      FROM total
      LEFT JOIN LATERAL (
             SELECT id, rank, name, mmsi${kept} FROM ranked
              ORDER BY ${order('')}
              LIMIT ${page.limit} OFFSET ${page.offset}
           ) page ON true
     ORDER BY ${order('page.')}`;
}

/** Drizzle access to `registry_particulars`. */
@Injectable()
export class RegistryRepository {
  /**
   * One page of the entries matching the plan (see {@link registrySearchSql}),
   * best matches first, and how many match in total.
   */
  async search(
    db: FleetDb,
    plan: RegistrySearchPlan,
    options: RegistrySearchOptions,
    page: RegistrySearchPage,
    browse: RegistryBrowseOptions = {},
  ): Promise<{ rows: RegistryEntry[]; total: number }> {
    const { rows: hits } = await db.execute<{
      total: number;
      id: string | null;
    }>(registrySearchSql(plan, options, page, browse));
    const total = hits[0]?.total ?? 0;
    const ids = hits.flatMap((hit) => (hit.id === null ? [] : [hit.id]));
    if (ids.length === 0) return { rows: [], total };
    const entries = await db
      .select()
      .from(registryParticulars)
      .where(inArray(registryParticulars.id, ids));
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    return {
      // A row deleted between the two statements is simply left out.
      rows: ids.flatMap((id) => {
        const entry = byId.get(id);
        return entry === undefined ? [] : [entry];
      }),
      total,
    };
  }

  /** The entry of an MMSI, or the most recently updated entry of an IMO number. */
  async findByKey(
    db: FleetDb,
    key: RegistryKey,
  ): Promise<RegistryEntry | undefined> {
    const [row] = await db
      .select()
      .from(registryParticulars)
      .where(
        key.kind === 'mmsi'
          ? eq(registryParticulars.mmsi, key.mmsi)
          : eq(registryParticulars.imo, key.imo),
      )
      .orderBy(desc(registryParticulars.updatedAt))
      .limit(1);
    return row;
  }

  /** One page of the entries meeting `where`, in `sort` order, and how many meet it. */
  async browse(
    db: FleetDb,
    where: SQL | undefined,
    sort: RegistrySort,
    page: RegistrySearchPage,
  ): Promise<{ rows: RegistryEntry[]; total: number }> {
    const [rows, totals] = await Promise.all([
      db
        .select()
        .from(t)
        .where(where)
        .orderBy(
          ...registryOrderSql(sort, {
            value: sortValue(sort.key),
            name: sql`${t.name}`,
            id: sql`${t.id}`,
          }),
        )
        .limit(page.limit)
        .offset(page.offset),
      db.select({ total: count() }).from(t).where(where),
    ]);
    return { rows, total: totals[0]?.total ?? 0 };
  }

  /**
   * Gives every spelling variant of a type or flag name the group's most frequent spelling:
   * names that differ only in case, spacing or punctuation ("TUG", "tug", "Tug";
   * "Containership", "Container Ship") are one group. Fields edited by hand
   * (`edited_fields`) keep their value; the source document stays in `raw`.
   *
   * @returns how many type and flag names were changed
   */
  async normalizeNameSpellings(
    db: FleetDb,
  ): Promise<{ typeNames: number; flagNames: number }> {
    const normalize = async (
      column: 'type_name' | 'flag_name',
      field: 'typeName' | 'flagName',
    ): Promise<number> => {
      const name = sql.identifier(column);
      const key = sql`lower(regexp_replace(${name}, '[^[:alnum:]]+', '', 'g'))`;
      const { rows } = await db.execute<{ changed: number }>(
        sql`WITH canon AS (
              SELECT ${key} AS k, mode() WITHIN GROUP (ORDER BY ${name}) AS spelling
                FROM ${t} WHERE ${name} IS NOT NULL GROUP BY 1
            ), changed AS (
              UPDATE ${t} AS r SET ${name} = canon.spelling, updated_at = now()
                FROM canon
               WHERE r.${name} IS NOT NULL
                 AND lower(regexp_replace(r.${name}, '[^[:alnum:]]+', '', 'g')) = canon.k
                 AND r.${name} <> canon.spelling
                 AND NOT (${field} = ANY (r.edited_fields))
              RETURNING 1
            )
            SELECT count(*)::int AS changed FROM changed`,
      );
      return rows[0]?.changed ?? 0;
    };
    return {
      typeNames: await normalize('type_name', 'typeName'),
      flagNames: await normalize('flag_name', 'flagName'),
    };
  }

  /**
   * Type and flag names with their entry counts, most frequent first. Case variants count
   * together and the facet carries their most frequent spelling ("Tug", not the rarer "TUG").
   */
  async facets(
    db: FleetDb,
  ): Promise<{ types: RegistryFacet[]; flags: RegistryFacet[] }> {
    const facet = async (
      column: typeof t.typeName | typeof t.flagName,
    ): Promise<RegistryFacet[]> => {
      const { rows } = await db.execute<{ name: string; count: number }>(
        sql`SELECT mode() WITHIN GROUP (ORDER BY ${column}) AS name, count(*)::int AS count
              FROM ${t} WHERE ${column} IS NOT NULL
             GROUP BY lower(${column})
             ORDER BY count DESC, name
             LIMIT ${REGISTRY_FACET_LIMIT}`,
      );
      return rows.map((row) => ({ name: row.name, count: row.count }));
    };
    const [types, flags] = await Promise.all([
      facet(t.typeName),
      facet(t.flagName),
    ]);
    return { types, flags };
  }

  /** The identities of the entries with these MMSIs (unique index on `mmsi`); unknown ones are absent. */
  async identities(
    db: FleetDb,
    mmsis: readonly number[],
  ): Promise<RegistryIdentity[]> {
    if (mmsis.length === 0) return [];
    const rows = await db
      .select({
        mmsi: t.mmsi,
        id: t.id,
        name: t.name,
        imo: t.imo,
        type: t.type,
        typeName: t.typeName,
        flag: t.flag,
        flagName: t.flagName,
      })
      .from(t)
      .where(inArray(t.mmsi, [...mmsis]));
    return rows.flatMap((row) =>
      row.mmsi === null ? [] : [{ ...row, mmsi: row.mmsi }],
    );
  }

  /** The entry with `id`; `lock` takes its row lock (`FOR UPDATE`). */
  async findById(
    db: FleetDb,
    id: string,
    lock = false,
  ): Promise<RegistryEntry | undefined> {
    const query = db.select().from(t).where(eq(t.id, id)).limit(1);
    const [row] = await (lock ? query.for('update') : query);
    return row;
  }

  /** Another entry (not `exceptId`) with the MMSI or IMO number, if any. */
  async findOwner(
    db: FleetDb,
    key: { readonly mmsi: number } | { readonly imo: string },
    exceptId: string,
  ): Promise<string | undefined> {
    const [row] = await db
      .select({ id: t.id })
      .from(t)
      .where(
        and(
          'mmsi' in key ? eq(t.mmsi, key.mmsi) : eq(t.imo, key.imo),
          ne(t.id, exceptId),
        ),
      )
      .limit(1);
    return row?.id;
  }

  /** Applies hand edits: the values, the edited fields, who and when. */
  async applyEdits(
    db: FleetDb,
    id: string,
    changes: RegistryEdits,
    editedFields: readonly RegistryEditableField[],
    editedBy: string | null,
  ): Promise<RegistryEntry | undefined> {
    const [row] = await db
      .update(t)
      .set({
        ...changes,
        editedFields: [...editedFields],
        editedAt: sql`clock_timestamp()`,
        editedBy,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(t.id, id))
      .returning();
    return row;
  }

  /** Sets or clears the photo of an entry (a hand edit). */
  async setPhoto(
    db: FleetDb,
    id: string,
    photoKey: string | null,
    editedBy: string | null,
  ): Promise<RegistryEntry | undefined> {
    const [row] = await db
      .update(t)
      .set({
        photoKey,
        editedAt: sql`clock_timestamp()`,
        editedBy,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(t.id, id))
      .returning();
    return row;
  }

  /**
   * The vessels of an organization (`null`: platform-owned vessels) that
   * share an MMSI or IMO number with the entries.
   */
  async fleetVessels(
    db: FleetDb,
    orgId: string | null,
    entries: readonly Pick<RegistryEntry, 'mmsi' | 'imo'>[],
  ): Promise<{ mmsi: number; imo: string | null }[]> {
    const mmsis = [...new Set(entries.flatMap((entry) => entry.mmsi ?? []))];
    const imos = [...new Set(entries.flatMap((entry) => entry.imo ?? []))];
    if (mmsis.length === 0 && imos.length === 0) return [];
    return db
      .select({ mmsi: vessels.mmsi, imo: vessels.imo })
      .from(vessels)
      .where(
        and(
          orgId === null ? isNull(vessels.orgId) : eq(vessels.orgId, orgId),
          or(
            mmsis.length === 0 ? undefined : inArray(vessels.mmsi, mmsis),
            imos.length === 0 ? undefined : inArray(vessels.imo, imos),
          ),
        ),
      );
  }

  /** The columns an import writes (everything but the identity, `created_at` and the manual state), keeping hand edits. */
  private static readonly IMPORTED = {
    imo: unlessEdited('imo', sql`excluded.imo`),
    name: unlessEdited('name', sql`excluded.name`),
    built: unlessEdited('built', sql`excluded.built`),
    flag: unlessEdited('flag', sql`excluded.flag`),
    flagName: unlessEdited('flagName', sql`excluded.flag_name`),
    type: unlessEdited('type', sql`excluded.type`),
    typeName: unlessEdited('typeName', sql`excluded.type_name`),
    gt: unlessEdited('gt', sql`excluded.gt`),
    dwt: unlessEdited('dwt', sql`excluded.dwt`),
    loa: unlessEdited('loa', sql`excluded.loa`),
    beam: unlessEdited('beam', sql`excluded.beam`),
    draught: unlessEdited('draught', sql`excluded.draught`),
    class: unlessEdited('class', sql`excluded.class`),
    classCode: unlessEdited('classCode', sql`excluded.class_code`),
    raw: sql`excluded.raw`,
    updatedAt: sql`now()`,
  };

  /**
   * Entries whose MMSI or IMO number was changed by hand, with the source
   * document they were imported from (to recognize it in later imports).
   */
  async identityEdited(db: FleetDb): Promise<
    {
      id: string;
      mmsi: number | null;
      imo: string | null;
      raw: Record<string, unknown>;
    }[]
  > {
    return db
      .select({ id: t.id, mmsi: t.mmsi, imo: t.imo, raw: t.raw })
      .from(t)
      .where(sql`${t.editedFields} && ARRAY['mmsi', 'imo']::text[]`);
  }

  /**
   * Writes an imported document to the entry `id` (whose identity was
   * edited by hand), keeping the edited fields like an upsert does.
   *
   * @returns whether the entry still exists
   */
  async updateImported(
    db: FleetDb,
    id: string,
    entry: RegistryParticulars,
  ): Promise<boolean> {
    const rows = await db
      .update(t)
      .set({
        mmsi: unlessEdited('mmsi', sql`${entry.mmsi}`),
        imo: unlessEdited('imo', sql`${entry.imo}`),
        name: unlessEdited('name', sql`${entry.name}`),
        built: unlessEdited('built', sql`${entry.built}`),
        flag: unlessEdited('flag', sql`${entry.flag}`),
        flagName: unlessEdited('flagName', sql`${entry.flagName}`),
        type: unlessEdited('type', sql`${entry.type}`),
        typeName: unlessEdited('typeName', sql`${entry.typeName}`),
        gt: unlessEdited('gt', sql`${entry.gt}`),
        dwt: unlessEdited('dwt', sql`${entry.dwt}`),
        loa: unlessEdited('loa', sql`${entry.loa}`),
        beam: unlessEdited('beam', sql`${entry.beam}`),
        draught: unlessEdited('draught', sql`${entry.draught}`),
        class: unlessEdited('class', sql`${entry.class}`),
        classCode: unlessEdited('classCode', sql`${entry.classCode}`),
        raw: { ...entry.raw },
        updatedAt: sql`now()`,
      })
      .where(eq(t.id, id))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /**
   * Keeps the IMO-only entries with hand edits or a photo that entries with
   * an MMSI and the same IMO number are about to replace: such an entry
   * takes the arriving MMSI in place (the upsert then updates it, keeping
   * its edits), or, when that MMSI already has an entry, is merged into it
   * ({@link mergeImoOnlyEdits}). An entry whose MMSI was cleared by hand
   * stays as it is.
   *
   * @returns how many IMO-only entries were converted or merged
   */
  private async keepEditedImoOnly(
    db: FleetDb,
    entries: readonly (RegistryParticulars & { readonly mmsi: number })[],
  ): Promise<number> {
    const byImo = new Map<string, number>();
    for (const entry of entries) {
      if (entry.imo !== null && !byImo.has(entry.imo)) {
        byImo.set(entry.imo, entry.mmsi);
      }
    }
    if (byImo.size === 0) return 0;
    const candidates = await db
      .select()
      .from(t)
      .where(
        and(
          isNull(t.mmsi),
          inArray(t.imo, [...byImo.keys()]),
          or(sql`cardinality(${t.editedFields}) > 0`, isNotNull(t.photoKey)),
          sql`NOT ('mmsi' = ANY(${t.editedFields}))`,
        ),
      )
      .for('update');
    let kept = 0;
    for (const candidate of candidates) {
      const mmsi =
        candidate.imo === null ? undefined : byImo.get(candidate.imo);
      if (mmsi === undefined) continue;
      const [owner] = await db
        .select()
        .from(t)
        .where(eq(t.mmsi, mmsi))
        .for('update');
      if (owner === undefined) {
        await db.update(t).set({ mmsi }).where(eq(t.id, candidate.id));
      } else {
        const merge = mergeImoOnlyEdits(owner, candidate);
        await db.delete(t).where(eq(t.id, candidate.id));
        await db
          .update(t)
          .set({
            ...merge.changes,
            editedFields: merge.editedFields,
            editedAt: merge.editedAt,
            editedBy: merge.editedBy,
            photoKey: merge.photoKey,
          })
          .where(eq(t.id, owner.id));
      }
      kept += 1;
    }
    return kept;
  }

  /**
   * Inserts or replaces entries with an MMSI (the legacy unique key),
   * keeping the fields edited by hand, and deletes the IMO-only entries
   * their IMO numbers replace — except those with hand edits or a photo,
   * which are converted or merged ({@link keepEditedImoOnly}).
   *
   * @returns how many rows were inserted and updated, how many IMO-only
   *   entries were replaced, and how many were kept by conversion or merge
   */
  async upsertMany(
    db: FleetDb,
    entries: readonly (RegistryParticulars & { readonly mmsi: number })[],
  ): Promise<{
    inserted: number;
    updated: number;
    replacedImoOnly: number;
    convertedImoOnly: number;
  }> {
    if (entries.length === 0) {
      return {
        inserted: 0,
        updated: 0,
        replacedImoOnly: 0,
        convertedImoOnly: 0,
      };
    }
    const convertedImoOnly = await this.keepEditedImoOnly(db, entries);
    const rows = await db
      .insert(registryParticulars)
      .values(
        entries.map((entry) => ({
          ...entry,
          id: newId(),
          raw: { ...entry.raw },
        })),
      )
      .onConflictDoUpdate({
        target: registryParticulars.mmsi,
        set: RegistryRepository.IMPORTED,
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    const inserted = rows.filter((row) => row.inserted).length;
    const imos = [
      ...new Set(
        entries.flatMap((entry) => (entry.imo === null ? [] : [entry.imo])),
      ),
    ];
    const replaced =
      imos.length === 0
        ? []
        : await db
            .delete(registryParticulars)
            .where(
              and(
                isNull(registryParticulars.mmsi),
                inArray(registryParticulars.imo, imos),
                // Edited or photographed ones were converted or merged above.
                sql`cardinality(${registryParticulars.editedFields}) = 0`,
                isNull(registryParticulars.photoKey),
              ),
            )
            .returning({ id: registryParticulars.id });
    return {
      inserted,
      updated: rows.length - inserted,
      replacedImoOnly: replaced.length,
      convertedImoOnly,
    };
  }

  /**
   * Inserts or replaces IMO-only entries (no MMSI) by IMO number. An entry
   * whose IMO number already belongs to an entry with an MMSI is skipped:
   * the entry with the radio identity wins.
   *
   * @returns how many rows were inserted and updated, and how many skipped
   */
  async upsertImoOnly(
    db: FleetDb,
    entries: readonly (RegistryParticulars & { readonly imo: string })[],
  ): Promise<{ inserted: number; updated: number; skipped: number }> {
    if (entries.length === 0) return { inserted: 0, updated: 0, skipped: 0 };
    const known = await db
      .select({ imo: registryParticulars.imo })
      .from(registryParticulars)
      .where(
        and(
          isNotNull(registryParticulars.mmsi),
          inArray(
            registryParticulars.imo,
            entries.map((entry) => entry.imo),
          ),
        ),
      );
    const knownImos = new Set(known.map((row) => row.imo));
    const fresh = entries.filter((entry) => !knownImos.has(entry.imo));
    if (fresh.length === 0) {
      return { inserted: 0, updated: 0, skipped: entries.length };
    }
    const rows = await db
      .insert(registryParticulars)
      .values(
        fresh.map((entry) => ({
          ...entry,
          mmsi: null,
          id: newId(),
          raw: { ...entry.raw },
        })),
      )
      .onConflictDoUpdate({
        target: registryParticulars.imo,
        targetWhere: sql`mmsi IS NULL`,
        set: RegistryRepository.IMPORTED,
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    const inserted = rows.filter((row) => row.inserted).length;
    return {
      inserted,
      updated: rows.length - inserted,
      skipped: entries.length - fresh.length,
    };
  }
}
