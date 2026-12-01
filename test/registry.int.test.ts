import { DRIZZLE_DB, PG_POOL, type Pool } from '@darmawanweb/ais-its-nest/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type FleetDb, inTransaction } from '../src/db/database.js';
import { planRegistrySearch } from '../src/domain/registry.js';
import { importLegacyRegistry } from '../src/modules/registry/registry-importer.js';
import {
  RegistryRepository,
  registrySearchSql,
} from '../src/modules/registry/registry.repository.js';
import {
  bodyOf,
  createReferenceSet,
  createVessel,
  problemOf,
  uniqueImo,
  uniqueMmsi,
} from './support/fleet-fixtures.js';
import {
  newOrganization,
  startTestService,
  SUPER_ADMIN,
  type TestService,
} from './support/test-service.js';

interface Particulars {
  id: string;
  imo: string | null;
  mmsi: number | null;
  name: string;
  built: number | null;
  gt: number | null;
  [key: string]: unknown;
}

/** A random IMO number with a valid check digit. */
function validImo(): string {
  const digits = uniqueImo().slice(0, 6);
  let sum = 0;
  for (let index = 0; index < 6; index += 1) {
    sum += Number(digits[index]) * (7 - index);
  }
  return `${digits}${String(sum % 10)}`;
}

interface Entry extends Particulars {
  missingFields: string[];
  editedFields: string[];
  editedAt: string | null;
  photoUrl: string | null;
  fleetVesselMmsi: number | null;
}

describe('registry particulars (legacy SecondaryShip)', () => {
  let service: TestService;
  let pool: Pool;
  const organization = newOrganization();
  const viewer = organization.viewer;
  const ferry = { mmsi: uniqueMmsi(), imo: uniqueImo() };
  const tanker = { mmsi: uniqueMmsi(), imo: uniqueImo() };
  /** A unique word in the names, so searches only see this file's rows. */
  const marker = `Q${Date.now().toString(36)}`;

  /** Legacy documents as mongoexport writes them: every field a string. */
  const documents = [
    {
      _id: { $oid: '64a0c0ffee0000000000aa01' },
      IMO: `IMO ${ferry.imo}`,
      MMSI: String(ferry.mmsi),
      NAME: `DHARMA FERRY ${marker}`,
      BUILT: '1990',
      FLAG: 'ID',
      FLAGNAME: 'Indonesia',
      TYPE: 'PAS',
      TYPENAME: 'Ro-Ro/Passenger Ship',
      GT: '2877',
      DWT: '',
      LOA: '73.3',
      BEAM: '16,3',
      DRAUGHT: '4.1',
      CLASS: 'Biro Klasifikasi Indonesia',
      CLASSCODE: 'BKI',
    },
    {
      IMO: tanker.imo,
      MMSI: String(tanker.mmsi),
      NAME: `SINAR ${marker} TANKER`,
      BUILT: '2008-05',
      GT: 'n/a',
      DWT: '45000',
    },
    { IMO: '1234567', MMSI: '12345', NAME: 'NO VALID MMSI' },
    { IMO: '7654321', MMSI: String(uniqueMmsi()), NAME: '   ' },
  ];

  beforeAll(async () => {
    service = await startTestService();
    pool = service.app.get<unknown, Pool>(PG_POOL);
  });

  afterAll(async () => {
    await service.app.close();
  });

  const importAll = () =>
    inTransaction(pool, (transaction) =>
      importLegacyRegistry(transaction.db, new RegistryRepository(), documents),
    );

  it('imports legacy documents idempotently and reports the refused ones', async () => {
    const first = await importAll();
    expect(first).toMatchObject({
      read: 4,
      inserted: 2,
      updated: 0,
      rejected: 2,
    });
    expect(first.rejections.map((rejection) => rejection.index)).toEqual([
      2, 3,
    ]);
    const again = await importAll();
    expect(again).toMatchObject({ inserted: 0, updated: 2, rejected: 2 });
  });

  it('returns the particulars by MMSI or IMO number', async () => {
    const byMmsi = bodyOf<Particulars>(
      await service.request(viewer, 'GET', `/api/v2/registry/${ferry.mmsi}`),
      200,
    );
    expect(byMmsi).toMatchObject({
      imo: ferry.imo,
      mmsi: ferry.mmsi,
      name: `DHARMA FERRY ${marker}`,
      built: 1990,
      flag: 'ID',
      flagName: 'Indonesia',
      type: 'PAS',
      typeName: 'Ro-Ro/Passenger Ship',
      gt: 2877,
      dwt: null,
      loaM: 73.3,
      beamM: 16.3,
      draughtM: 4.1,
      class: 'Biro Klasifikasi Indonesia',
      classCode: 'BKI',
    });
    for (const key of [ferry.imo, `IMO${ferry.imo}`, `imo ${ferry.imo}`]) {
      const byImo = bodyOf<Particulars>(
        await service.request(
          viewer,
          'GET',
          `/api/v2/registry/${encodeURIComponent(key)}`,
        ),
        200,
      );
      expect(byImo.id, key).toBe(byMmsi.id);
    }
    const tankerRow = bodyOf<Particulars>(
      await service.request(viewer, 'GET', `/api/v2/registry/${tanker.mmsi}`),
      200,
    );
    expect(tankerRow).toMatchObject({ built: 2008, gt: null, dwt: 45_000 });

    expect(
      problemOf(
        await service.request(
          viewer,
          'GET',
          `/api/v2/registry/${uniqueMmsi()}`,
        ),
        404,
      ).code,
    ).toBe('REGISTRY_ENTRY_NOT_FOUND');
    expect(
      problemOf(
        await service.request(viewer, 'GET', '/api/v2/registry/12ab'),
        400,
      ).code,
    ).toBe('VALIDATION_FAILED');
    expect(
      (await service.request(null, 'GET', `/api/v2/registry/${ferry.mmsi}`))
        .statusCode,
    ).toBe(401);
  });

  it('searches names (prefix and substring), IMO and MMSI prefixes', async () => {
    const search = async (q: string): Promise<(number | null)[]> =>
      bodyOf<{ data: Particulars[] }>(
        await service.request(
          viewer,
          'GET',
          `/api/v2/registry/search?q=${encodeURIComponent(q)}&pageSize=100`,
        ),
        200,
      ).data.map((row) => row.mmsi);

    expect(await search(`dharma ferry ${marker}`)).toEqual([ferry.mmsi]);
    // Substring, case-insensitive.
    expect((await search(marker.toLowerCase())).sort()).toEqual(
      [ferry.mmsi, tanker.mmsi].sort(),
    );
    expect(await search(`${marker} tanker`)).toEqual([tanker.mmsi]);
    expect(await search(ferry.imo)).toContain(ferry.mmsi);
    expect(await search(`IMO ${tanker.imo}`)).toContain(tanker.mmsi);
    expect(await search(String(ferry.mmsi))).toEqual([ferry.mmsi]);
    expect(await search(String(ferry.mmsi).slice(0, 6))).toContain(ferry.mmsi);

    const paged = bodyOf<{ data: Particulars[]; meta: { total: number } }>(
      await service.request(
        viewer,
        'GET',
        `/api/v2/registry/search?q=${marker}&pageSize=1`,
      ),
      200,
    );
    expect(paged.data).toHaveLength(1);
    expect(paged.meta.total).toBe(2);

    problemOf(
      await service.request(viewer, 'GET', '/api/v2/registry/search'),
      400,
    );
    problemOf(
      await service.request(viewer, 'GET', '/api/v2/registry/search?q='),
      400,
    );
    problemOf(
      await service.request(
        viewer,
        'GET',
        `/api/v2/registry/search?q=${marker}&match=fuzzy`,
      ),
      400,
    );
  });

  it('ranks exact, prefix and substring matches and scans only as the match mode allows', async () => {
    const word = `R${Date.now().toString(36)}`;
    const rows = [
      { MMSI: String(uniqueMmsi()), NAME: `KM ${word}` }, // substring
      { MMSI: String(uniqueMmsi()), NAME: `${word} BARU` }, // prefix
      { MMSI: String(uniqueMmsi()), NAME: word }, // exact
      { MMSI: String(uniqueMmsi()), NAME: `${word} ALPHA` }, // prefix
    ];
    await inTransaction(pool, (transaction) =>
      importLegacyRegistry(transaction.db, new RegistryRepository(), rows),
    );
    const search = async (query: string) =>
      bodyOf<{ data: Particulars[]; meta: { total: number } }>(
        await service.request(
          viewer,
          'GET',
          `/api/v2/registry/search?${query}`,
        ),
        200,
      );
    const names = (page: { data: Particulars[] }) =>
      page.data.map((row) => row.name);

    // contains: exact first, then prefix (by name), then substring.
    const all = await search(`q=${word}&match=contains`);
    expect(names(all)).toEqual([
      word,
      `${word} ALPHA`,
      `${word} BARU`,
      `KM ${word}`,
    ]);
    expect(all.meta.total).toBe(4);
    // prefix: the indexed arms only.
    const prefix = await search(`q=${word}&match=prefix`);
    expect(names(prefix)).toEqual([word, `${word} ALPHA`, `${word} BARU`]);
    expect(prefix.meta.total).toBe(3);
    // auto: the indexed arms fill a page of 3, so no substring scan, on every page.
    for (const page of [1, 2]) {
      expect(
        (await search(`q=${word}&pageSize=3&page=${page}`)).meta.total,
      ).toBe(3);
    }
    // auto: a page of 4 is not filled by the 3 prefix matches → substring matches join.
    const sparse = await search(`q=${word}&pageSize=4`);
    expect(sparse.meta.total).toBe(4);
    expect(names(sparse).at(-1)).toBe(`KM ${word}`);
    expect((await search(`q=${word}&pageSize=4&page=2`)).meta.total).toBe(4);

    // Digit queries are identity lookups: no substring arm, even when asked.
    const digits = uniqueImo();
    await inTransaction(pool, (transaction) =>
      importLegacyRegistry(transaction.db, new RegistryRepository(), [
        { MMSI: String(uniqueMmsi()), NAME: `SHIP ${digits}` },
      ]),
    );
    expect(
      (await search(`q=${digits}&match=contains`)).data.map((row) => row.name),
    ).not.toContain(`SHIP ${digits}`);
  });

  it('answers numeric and dense prefix searches from the indexes on a large registry', async () => {
    const prefix = `PLAN${Date.now().toString(36).toUpperCase()}`;
    const rows = 20_000;
    // Committed (other searches never match these names or the 9000xxxxx MMSIs).
    await pool.query(
      `INSERT INTO registry_particulars (id, imo, mmsi, name)
       SELECT gen_random_uuid(), (5000000 + i)::text, 900000000 + i, $1 || ' ' || i
         FROM generate_series(1, $2::int) AS i`,
      [prefix, rows],
    );
    await pool.query('ANALYZE registry_particulars');
    const db = service.app.get<unknown, FleetDb>(DRIZZLE_DB);

    /** Node types, relations and indexes of the plan of one search. */
    const planOf = async (query: string, substring: boolean) => {
      const plan = planRegistrySearch(query);
      const { rows: explained } = await db.execute<{
        'QUERY PLAN': unknown;
      }>(
        sql`EXPLAIN (FORMAT JSON) ${registrySearchSql(plan, { substring }, { offset: 0, limit: 20 })}`,
      );
      const nodes: { type: string; relation?: string; index?: string }[] = [];
      const walk = (node: Record<string, unknown>): void => {
        nodes.push({
          type: String(node['Node Type']),
          ...(typeof node['Relation Name'] === 'string'
            ? { relation: node['Relation Name'] }
            : {}),
          ...(typeof node['Index Name'] === 'string'
            ? { index: node['Index Name'] }
            : {}),
        });
        for (const child of (node.Plans as
          Record<string, unknown>[] | undefined) ?? []) {
          walk(child);
        }
      };
      const document = explained[0]?.['QUERY PLAN'] as
        { Plan: Record<string, unknown> }[] | undefined;
      const root = document?.[0]?.Plan;
      if (root === undefined) throw new Error('EXPLAIN returned no plan');
      walk(root);
      return nodes;
    };
    const seqScans = (nodes: { type: string; relation?: string }[]) =>
      nodes.filter(
        (node) =>
          node.type === 'Seq Scan' && node.relation === 'registry_particulars',
      );
    const indexes = (nodes: { index?: string }[]) =>
      new Set(
        nodes.flatMap((node) => (node.index === undefined ? [] : [node.index])),
      );

    // Exact IMO number (7 digits): IMO prefix + MMSI range + name prefix arms.
    const imo = await planOf('5012345', false);
    expect(seqScans(imo)).toEqual([]);
    expect(indexes(imo)).toEqual(
      new Set([
        'registry_particulars_imo_idx',
        'registry_particulars_mmsi_key',
        'registry_particulars_name_idx',
      ]),
    );
    // Exact MMSI (9 digits).
    const mmsi = await planOf('900012345', false);
    expect(seqScans(mmsi)).toEqual([]);
    expect(indexes(mmsi)).toContain('registry_particulars_mmsi_key');
    // A text prefix.
    const name = await planOf(`${prefix} 1234`, false);
    expect(seqScans(name)).toEqual([]);
    expect(indexes(name)).toContain('registry_particulars_name_idx');
    // Only the substring arm scans the table — and only when it runs.
    expect(seqScans(await planOf(`${prefix} 1234`, true))).toHaveLength(1);

    // The API answers from the same arms: a dense prefix fills the page
    // without the substring arm, exact matches first.
    const page = bodyOf<{ data: Particulars[]; meta: { total: number } }>(
      await service.request(
        viewer,
        'GET',
        `/api/v2/registry/search?q=${encodeURIComponent(`${prefix} 1234`)}`,
      ),
      200,
    );
    expect(page.meta.total).toBe(11); // 1234 and 12340–12349
    expect(page.data[0]?.name).toBe(`${prefix} 1234`);
    const byImo = bodyOf<{ data: Particulars[] }>(
      await service.request(viewer, 'GET', '/api/v2/registry/search?q=5012345'),
      200,
    );
    expect(byImo.data[0]).toMatchObject({ imo: '5012345', mmsi: 900_012_345 });
  });

  it('keeps ships without an MMSI by IMO number until an MMSI arrives', async () => {
    /** A random IMO number with a valid check digit. */
    const validImo = (): string => {
      const digits = uniqueImo().slice(0, 6);
      let sum = 0;
      for (let index = 0; index < 6; index += 1) {
        sum += Number(digits[index]) * (7 - index);
      }
      return `${digits}${String(sum % 10)}`;
    };
    const imoOnly = validImo();
    const known = validImo();
    const importDocs = (docs: Record<string, string>[]) =>
      inTransaction(pool, (transaction) =>
        importLegacyRegistry(transaction.db, new RegistryRepository(), docs),
      );

    const first = await importDocs([
      { IMO: imoOnly, MMSI: '0', NAME: `OLD ${marker} TUG`, BUILT: '1975' },
      // Same IMO number with and without an MMSI: the MMSI entry wins.
      { IMO: known, MMSI: '0', NAME: `KNOWN ${marker} A` },
      { IMO: known, MMSI: String(uniqueMmsi()), NAME: `KNOWN ${marker} B` },
    ]);
    expect(first).toMatchObject({
      inserted: 2,
      imoOnly: 1,
      skippedKnownImo: 1,
      rejected: 0,
    });
    expect(
      (await importDocs([{ IMO: known, MMSI: '', NAME: `KNOWN ${marker} C` }]))
        .skippedKnownImo,
    ).toBe(1);

    const stored = bodyOf<Particulars>(
      await service.request(viewer, 'GET', `/api/v2/registry/${imoOnly}`),
      200,
    );
    expect(stored).toMatchObject({ imo: imoOnly, mmsi: null, built: 1975 });
    const found = bodyOf<{ data: Particulars[] }>(
      await service.request(
        viewer,
        'GET',
        `/api/v2/registry/search?q=${imoOnly}`,
      ),
      200,
    );
    expect(found.data.map((row) => row.imo)).toContain(imoOnly);

    // Idempotent: the IMO-only entry is updated in place.
    expect(
      await importDocs([
        { IMO: imoOnly, MMSI: '0', NAME: `OLD ${marker} TUG` },
      ]),
    ).toMatchObject({ inserted: 0, updated: 1, imoOnly: 1 });

    // Once its MMSI is known, the entry with the MMSI replaces the IMO-only one.
    const mmsi = uniqueMmsi();
    expect(
      await importDocs([
        { IMO: imoOnly, MMSI: String(mmsi), NAME: `OLD ${marker} TUG` },
      ]),
    ).toMatchObject({ inserted: 1, replacedImoOnly: 1 });
    const { rows } = await pool.query<{ mmsi: number | null }>(
      'SELECT mmsi FROM fleet.registry_particulars WHERE imo = $1',
      [imoOnly],
    );
    expect(rows).toEqual([{ mmsi }]);
  });
  it('identifies a batch of MMSIs for the live map', async () => {
    const word = `I${Date.now().toString(36).toUpperCase()}`;
    const known = { mmsi: uniqueMmsi(), imo: validImo() };
    const other = uniqueMmsi();
    await inTransaction(pool, (transaction) =>
      importLegacyRegistry(transaction.db, new RegistryRepository(), [
        {
          MMSI: String(known.mmsi),
          IMO: known.imo,
          NAME: `${word} KNOWN`,
          TYPENAME: 'Tug',
          TYPE: 'B32A',
          FLAG: 'ID',
          FLAGNAME: 'Indonesia',
        },
        { MMSI: String(other), NAME: `${word} OTHER` },
      ]),
    );
    const unknown = uniqueMmsi();
    const answer = bodyOf<Record<string, unknown>[]>(
      await service.request(
        viewer,
        'GET',
        `/api/v2/registry/identities?mmsi=${String(known.mmsi)},${String(unknown)},${String(other)}`,
      ),
      200,
    );
    expect(answer.map((row) => row.mmsi).sort()).toEqual(
      [known.mmsi, other].sort(),
    );
    const { id, ...identity } =
      answer.find((row) => row.mmsi === known.mmsi) ?? {};
    expect(typeof id).toBe('string');
    expect(identity).toEqual({
      mmsi: known.mmsi,
      name: `${word} KNOWN`,
      imo: known.imo,
      type: 'B32A',
      typeName: 'Tug',
      flag: 'ID',
      flagName: 'Indonesia',
    });

    const tooMany = Array.from({ length: 501 }, () =>
      String(uniqueMmsi()),
    ).join(',');
    for (const query of [
      'mmsi=12345',
      'mmsi=0525005223',
      `mmsi=${tooMany}`,
      '',
    ]) {
      expect(
        (
          await service.request(
            viewer,
            'GET',
            `/api/v2/registry/identities?${query}`,
          )
        ).statusCode,
      ).toBe(400);
    }
    expect(
      (
        await service.request(
          null,
          'GET',
          `/api/v2/registry/identities?mmsi=${String(known.mmsi)}`,
        )
      ).statusCode,
    ).toBe(401);
  });

  it('gives every spelling variant of a type name the most frequent spelling', async () => {
    const word = `N${Date.now().toString(36).toUpperCase()}`;
    const common = `Tug ${word}`;
    const edited = { mmsi: uniqueMmsi(), spelling: `TUG ${word}` };
    const importDocs = (docs: Record<string, string>[]) =>
      inTransaction(pool, (transaction) =>
        importLegacyRegistry(transaction.db, new RegistryRepository(), docs),
      );
    const documents = [
      { MMSI: String(uniqueMmsi()), NAME: `${word} ONE`, TYPENAME: common },
      { MMSI: String(uniqueMmsi()), NAME: `${word} TWO`, TYPENAME: common },
      { MMSI: String(uniqueMmsi()), NAME: `${word} SIX`, TYPENAME: common },
      {
        MMSI: String(uniqueMmsi()),
        NAME: `${word} THREE`,
        TYPENAME: common.toUpperCase(),
      },
      {
        MMSI: String(uniqueMmsi()),
        NAME: `${word} FOUR`,
        TYPENAME: `tug${word.toLowerCase()}`,
      },
      { MMSI: String(edited.mmsi), NAME: `${word} FIVE`, TYPENAME: common },
    ];
    const first = await importDocs(documents);
    expect(first.normalizedSpellings.typeNames).toBe(2);

    const spellings = async () =>
      (
        await pool.query<{ type_name: string }>(
          'SELECT DISTINCT type_name FROM fleet.registry_particulars WHERE name LIKE $1',
          [`${word} %`],
        )
      ).rows
        .map((row) => row.type_name)
        .sort();
    expect(await spellings()).toEqual([common]);

    // A hand-edited type name keeps its spelling, also across a re-import.
    await pool.query(
      `UPDATE fleet.registry_particulars SET type_name = $2, edited_fields = '{typeName}'
        WHERE mmsi = $1`,
      [edited.mmsi, edited.spelling],
    );
    await importDocs(documents);
    expect(await spellings()).toEqual([edited.spelling, common].sort());

    // The facet counts the variants together under the most frequent spelling.
    const facets = await inTransaction(pool, (transaction) =>
      new RegistryRepository().facets(transaction.db),
    );
    expect(
      facets.types.find(
        (facet) => facet.name.toLowerCase() === common.toLowerCase(),
      ),
    ).toEqual({ name: common, count: 6 });
  });

  it('browses with filters, facets and entry details', async () => {
    const word = `B${Date.now().toString(36).toUpperCase()}`;
    const typeName = `Tug ${word}`;
    const withMmsi = { mmsi: uniqueMmsi(), imo: validImo() };
    const imoOnly = validImo();
    await inTransaction(pool, (transaction) =>
      importLegacyRegistry(transaction.db, new RegistryRepository(), [
        {
          MMSI: String(withMmsi.mmsi),
          IMO: withMmsi.imo,
          NAME: `${word} ALPHA`,
          TYPENAME: typeName,
          FLAGNAME: 'Indonesia',
          BUILT: '2001',
          GT: '300',
          DWT: '120',
          LOA: '30',
          BEAM: '9',
        },
        {
          MMSI: '0',
          IMO: imoOnly,
          NAME: `${word} BETA`,
          TYPENAME: typeName.toUpperCase(),
          BUILT: '1975',
        },
      ]),
    );
    const list = async (query: string) =>
      bodyOf<{ data: Entry[]; meta: { total: number } }>(
        await service.request(viewer, 'GET', `/api/v2/registry?${query}`),
        200,
      );

    // The type filter is exact and case-insensitive; the default order is by name.
    const byType = await list(`typeName=${encodeURIComponent(typeName)}`);
    expect(byType.data.map((row) => row.name)).toEqual([
      `${word} ALPHA`,
      `${word} BETA`,
    ]);
    expect(byType.data[0]).toMatchObject({
      missingFields: [],
      editedFields: [],
      editedAt: null,
      photoUrl: null,
      fleetVesselMmsi: null,
    });
    expect(byType.data[1]?.missingFields).toEqual([
      'mmsi',
      'flagName',
      'gt',
      'dwt',
      'loa',
      'beam',
    ]);
    const filter = `typeName=${encodeURIComponent(typeName)}`;
    expect(
      (await list(`${filter}&hasMmsi=false`)).data.map((row) => row.imo),
    ).toEqual([imoOnly]);
    expect(
      (await list(`${filter}&incomplete=false`)).data.map((row) => row.mmsi),
    ).toEqual([withMmsi.mmsi]);
    expect(
      (await list(`${filter}&builtFrom=1990&builtTo=2010`)).meta.total,
    ).toBe(1);
    expect(
      (await list(`${filter}&sort=built&order=desc`)).data.map(
        (row) => row.built,
      ),
    ).toEqual([2001, 1975]);
    // q matches as /registry/search, with the filters applied.
    const searched = await list(`q=${word}&flagName=indonesia`);
    expect(searched.data.map((row) => row.mmsi)).toEqual([withMmsi.mmsi]);
    expect((await list(`q=${word}&sort=name&order=desc`)).data[0]?.name).toBe(
      `${word} BETA`,
    );
    problemOf(
      await service.request(viewer, 'GET', '/api/v2/registry?sort=raw'),
      400,
    );

    const facets = bodyOf<{
      types: { name: string; count: number }[];
      flags: { name: string; count: number }[];
    }>(await service.request(viewer, 'GET', '/api/v2/registry/facets'), 200);
    expect(
      facets.types.find(
        (facet) => facet.name.toLowerCase() === typeName.toLowerCase(),
      )?.count,
    ).toBe(2);
    expect(facets.flags.length).toBeGreaterThan(0);

    const id = byType.data[0]?.id ?? '';
    expect(
      bodyOf<Entry>(
        await service.request(viewer, 'GET', `/api/v2/registry/entries/${id}`),
        200,
      ).mmsi,
    ).toBe(withMmsi.mmsi);
    expect(
      problemOf(
        await service.request(
          viewer,
          'GET',
          '/api/v2/registry/entries/0190a5a4-0000-7000-8000-000000000000',
        ),
        404,
      ).code,
    ).toBe('REGISTRY_ENTRY_NOT_FOUND');

    // fleetVesselMmsi: only the caller's organization's vessel of the ship.
    const references = await createReferenceSet(service);
    await createVessel(service, organization.fleetManager, references, {
      mmsi: uniqueMmsi(),
      imo: imoOnly,
    });
    const beta = (await list(`${filter}&hasMmsi=false`)).data[0];
    expect(beta?.fleetVesselMmsi).toEqual(expect.any(Number));
    const foreign = bodyOf<Entry>(
      await service.request(
        newOrganization().viewer,
        'GET',
        `/api/v2/registry/entries/${beta?.id ?? ''}`,
      ),
      200,
    );
    expect(foreign.fleetVesselMmsi).toBeNull();
  });

  it('edits entries by hand (409 on taken identities) and keeps the edits across imports', async () => {
    const word = `E${Date.now().toString(36).toUpperCase()}`;
    const first = { mmsi: uniqueMmsi(), imo: validImo() };
    const second = { mmsi: uniqueMmsi(), imo: validImo() };
    const imoOnly = validImo();
    const docs = (): Record<string, string>[] => [
      {
        MMSI: String(first.mmsi),
        IMO: first.imo,
        NAME: `${word} ONE`,
        TYPENAME: 'Cargo',
        GT: '1000',
      },
      { MMSI: String(second.mmsi), IMO: second.imo, NAME: `${word} TWO` },
      { MMSI: '0', IMO: imoOnly, NAME: `${word} OLD`, BUILT: '1970' },
    ];
    const importDocs = (documents: Record<string, string>[]) =>
      inTransaction(pool, (transaction) =>
        importLegacyRegistry(
          transaction.db,
          new RegistryRepository(),
          documents,
        ),
      );
    await importDocs(docs());
    /** The entry of an MMSI or IMO number, as GET /registry/entries/:id shows it. */
    const entryOf = async (key: string | number) => {
      const { id } = bodyOf<Particulars>(
        await service.request(viewer, 'GET', `/api/v2/registry/${key}`),
        200,
      );
      return bodyOf<Entry>(
        await service.request(viewer, 'GET', `/api/v2/registry/entries/${id}`),
        200,
      );
    };
    const one = await entryOf(first.mmsi);
    const patch = (id: string, body: object, actor = SUPER_ADMIN) =>
      service.request(actor, 'PATCH', `/api/v2/registry/entries/${id}`, body);

    expect((await patch(one.id, { gt: 1 }, viewer)).statusCode).toBe(403);
    const edited = bodyOf<Entry>(
      await patch(one.id, {
        name: one.name, // unchanged: not marked as edited
        typeName: 'General Cargo Ship',
        gt: 1200,
        dwt: 2500,
      }),
      200,
    );
    expect(edited).toMatchObject({
      typeName: 'General Cargo Ship',
      gt: 1200,
      dwt: 2500,
      editedFields: ['typeName', 'gt', 'dwt'],
    });
    expect(edited.editedAt).not.toBeNull();

    const mmsiTaken = problemOf(
      await patch(one.id, { mmsi: second.mmsi }),
      409,
    ) as unknown as { code: string; entryId: string; detail: string };
    const two = await entryOf(second.mmsi);
    expect(mmsiTaken).toMatchObject({
      code: 'MMSI_ALREADY_EXISTS',
      entryId: two.id,
    });
    expect(mmsiTaken.detail).toContain(two.id);
    expect(problemOf(await patch(one.id, { imo: second.imo }), 409).code).toBe(
      'IMO_ALREADY_EXISTS',
    );
    expect(problemOf(await patch(one.id, { imo: '1234568' }), 400).code).toBe(
      'VALIDATION_FAILED',
    );
    const old = await entryOf(imoOnly);
    expect(problemOf(await patch(old.id, { imo: null }), 400).code).toBe(
      'VALIDATION_FAILED',
    );
    // Hand edits of the IMO-only entry.
    bodyOf(await patch(old.id, { flagName: 'Indonesia' }), 200);

    // A re-import keeps the edited values and updates the others…
    const again = docs();
    again[0] = { ...again[0], NAME: `${word} ONE RENAMED`, GT: '999' };
    // …and the MMSI of the edited IMO-only entry arrives: converted in place.
    const arrived = uniqueMmsi();
    again[2] = { ...again[2], MMSI: String(arrived) };
    const report = await importDocs(again);
    expect(report).toMatchObject({ convertedImoOnly: 1, replacedImoOnly: 0 });
    expect(await entryOf(first.mmsi)).toMatchObject({
      id: one.id,
      name: `${word} ONE RENAMED`,
      typeName: 'General Cargo Ship',
      gt: 1200,
      editedFields: ['typeName', 'gt', 'dwt'],
    });
    expect(await entryOf(arrived)).toMatchObject({
      id: old.id,
      imo: imoOnly,
      flagName: 'Indonesia',
      editedFields: ['flagName'],
    });

    // An MMSI corrected by hand: the import writes its document to the same entry.
    const corrected = uniqueMmsi();
    bodyOf(await patch(two.id, { mmsi: corrected }), 200);
    const fixed = docs();
    fixed[1] = { ...fixed[1], NAME: `${word} TWO NEW` };
    expect((await importDocs(fixed)).editedIdentity).toBe(1);
    expect(await entryOf(corrected)).toMatchObject({
      id: two.id,
      mmsi: corrected,
      name: `${word} TWO NEW`,
    });
    expect(
      (await service.request(viewer, 'GET', `/api/v2/registry/${second.mmsi}`))
        .statusCode,
    ).toBe(404);
  });
});
