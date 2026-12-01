import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { RegistryListQuery, UpdateRegistryEntryDto } from './registry.dto.js';

/** Validates like the kit's ValidationPipe (whitelist, forbidNonWhitelisted). */
async function check<T extends object>(
  type: new () => T,
  input: Record<string, unknown>,
): Promise<{ value: T; failed: string[] }> {
  const value = plainToInstance(type, input);
  const errors = await validate(value, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { value, failed: errors.map((error) => error.property).sort() };
}

describe('UpdateRegistryEntryDto', () => {
  it('accepts IMO numbers with a valid check digit (IMO prefix stripped) and clears with null', async () => {
    const { value, failed } = await check(UpdateRegistryEntryDto, {
      imo: ' IMO 9037941 ',
      mmsi: null,
      dwt: null,
      gt: 2877.5,
      flag: ' id ',
      typeName: ' Tug ',
    });
    expect(failed).toEqual([]);
    expect(value).toMatchObject({
      imo: '9037941',
      mmsi: null,
      dwt: null,
      flag: 'ID',
      typeName: 'Tug',
    });
  });

  it('refuses bad check digits, MMSIs out of range, a null name and unknown members', async () => {
    const { failed } = await check(UpdateRegistryEntryDto, {
      imo: '9037942',
      mmsi: 12_345,
      name: null,
      built: 1700,
      gt: -1,
      loaM: 70,
    });
    expect(failed).toEqual(['built', 'gt', 'imo', 'loaM', 'mmsi', 'name']);
    expect(
      (await check(UpdateRegistryEntryDto, { imo: '12345678', name: '  ' }))
        .failed,
    ).toEqual(['imo', 'name']);
  });
});

describe('RegistryListQuery', () => {
  it('reads boolean and year filters and treats blank text as absent', async () => {
    const { value, failed } = await check(RegistryListQuery, {
      q: '  ',
      typeName: ' Tug ',
      hasMmsi: 'false',
      incomplete: 'true',
      builtFrom: '1990',
      sort: 'gt',
      order: 'desc',
    });
    expect(failed).toEqual([]);
    expect(value).toMatchObject({
      typeName: 'Tug',
      hasMmsi: false,
      incomplete: true,
      builtFrom: 1990,
      sort: 'gt',
    });
    expect(value.q).toBeUndefined();
  });

  it('refuses values outside the allow-lists', async () => {
    const { failed } = await check(RegistryListQuery, {
      hasMmsi: 'yes',
      sort: 'raw',
      order: 'up',
      builtTo: '20x',
      match: 'fuzzy',
    });
    expect(failed).toEqual(['builtTo', 'hasMmsi', 'match', 'order', 'sort']);
  });
});
