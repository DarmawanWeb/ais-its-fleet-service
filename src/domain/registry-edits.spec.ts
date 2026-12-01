import { describe, expect, it } from 'vitest';

import {
  changedRegistryFields,
  editedIdentityTargets,
  mergeImoOnlyEdits,
  normalizeEditedFields,
  type RegistryManualState,
  registryMissingFields,
  type RegistryParticulars,
} from './registry.js';

const ENTRY: RegistryParticulars = {
  imo: '9037941',
  mmsi: 525005223,
  name: 'DHARMA FERRY VIII',
  built: 1990,
  flag: 'ID',
  flagName: 'Indonesia',
  type: 'PAS',
  typeName: 'Ro-Ro/Passenger Ship',
  gt: 2877,
  dwt: 900,
  loa: 73.3,
  beam: 16.3,
  draught: 4.1,
  class: 'BKI',
  classCode: 'BKI',
  raw: {},
};

const UNEDITED: RegistryManualState = {
  editedFields: [],
  editedAt: null,
  editedBy: null,
  photoKey: null,
};

describe('registryMissingFields', () => {
  it('lists the absent completeness fields in their fixed order', () => {
    expect(registryMissingFields(ENTRY)).toEqual([]);
    expect(
      registryMissingFields({
        ...ENTRY,
        beam: null,
        mmsi: null,
        dwt: null,
        typeName: null,
      }),
    ).toEqual(['mmsi', 'typeName', 'dwt', 'beam']);
    // draught, flag, class are not completeness fields.
    const partial: RegistryParticulars = {
      ...ENTRY,
      draught: null,
      flag: null,
    };
    expect(registryMissingFields(partial)).toEqual([]);
  });
});

describe('changedRegistryFields', () => {
  it('keeps only the members that change the stored value', () => {
    const { changes, fields } = changedRegistryFields(ENTRY, {
      name: ENTRY.name,
      gt: 3000,
      dwt: null,
      imo: ENTRY.imo,
    });
    expect(fields).toEqual(['gt', 'dwt']);
    expect(changes).toEqual({ gt: 3000, dwt: null });
    expect(changedRegistryFields(ENTRY, { ...ENTRY }).fields).toEqual([]);
  });
});

describe('normalizeEditedFields', () => {
  it('dedupes, orders and drops unknown names', () => {
    expect(normalizeEditedFields(['gt', 'name', 'gt', 'raw', 'mmsi'])).toEqual([
      'name',
      'mmsi',
      'gt',
    ]);
  });
});

describe('mergeImoOnlyEdits', () => {
  const earlier = new Date('2026-11-01T00:00:00Z');
  const later = new Date('2026-11-20T00:00:00Z');

  it('takes the values edited only on the IMO-only entry and its photo', () => {
    const merge = mergeImoOnlyEdits(
      {
        ...ENTRY,
        ...UNEDITED,
        editedFields: ['gt'],
        editedAt: earlier,
        editedBy: 'a',
      },
      {
        ...ENTRY,
        mmsi: null,
        gt: 1,
        dwt: 1234,
        typeName: 'Tug',
        editedFields: ['gt', 'dwt', 'typeName'],
        editedAt: later,
        editedBy: 'b',
        photoKey: 'registry/x/p.jpg',
      },
    );
    // The MMSI entry's own edit (gt) wins.
    expect(merge.changes).toEqual({ dwt: 1234, typeName: 'Tug' });
    expect(merge.editedFields).toEqual(['typeName', 'gt', 'dwt']);
    expect(merge).toMatchObject({
      editedAt: later,
      editedBy: 'b',
      photoKey: 'registry/x/p.jpg',
      orphanedPhotoKey: null,
    });
  });

  it('keeps the photo of the MMSI entry and reports the other as orphaned', () => {
    const merge = mergeImoOnlyEdits(
      { ...ENTRY, ...UNEDITED, photoKey: 'registry/a/1.jpg', editedAt: later },
      { ...ENTRY, ...UNEDITED, mmsi: null, photoKey: 'registry/b/2.png' },
    );
    expect(merge).toMatchObject({
      changes: {},
      editedFields: [],
      editedAt: later,
      photoKey: 'registry/a/1.jpg',
      orphanedPhotoKey: 'registry/b/2.png',
    });
  });
});

describe('editedIdentityTargets', () => {
  const raw = (mmsi: string, imo: string) => ({
    MMSI: mmsi,
    IMO: imo,
    NAME: 'SHIP',
  });

  it('maps the source key of entries whose MMSI or IMO number was changed by hand', () => {
    const targets = editedIdentityTargets([
      // MMSI corrected by hand: the source MMSI must find it.
      {
        id: 'a',
        mmsi: 525000002,
        imo: '9037941',
        raw: raw('525000001', '9037941'),
      },
      // IMO edited on an MMSI entry: still found by its MMSI.
      {
        id: 'b',
        mmsi: 525000003,
        imo: '9074729',
        raw: raw('525000003', '9037941'),
      },
      // IMO-only entry given an MMSI by hand: found by its source IMO number.
      { id: 'c', mmsi: 525000004, imo: '9241061', raw: raw('0', '9241061') },
      // IMO-only entry with a corrected IMO number.
      { id: 'd', mmsi: null, imo: '9176187', raw: raw('', '9074729') },
      // Unchanged identity, or no mappable source document.
      { id: 'e', mmsi: 525000005, imo: null, raw: raw('525000005', '') },
      { id: 'f', mmsi: 525000006, imo: null, raw: {} },
    ]);
    expect([...targets]).toEqual([
      ['mmsi:525000001', 'a'],
      ['imo:9241061', 'c'],
      ['imo:9074729', 'd'],
    ]);
  });
});
