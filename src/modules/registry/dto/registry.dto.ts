import {
  IsOptionalNotNull,
  PageQueryDto,
} from '@darmawanweb/ais-its-nest/http';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';

import {
  MAX_REGISTRY_IDENTITY_LOOKUP,
  REGISTRY_COMPLETENESS_FIELDS,
  REGISTRY_EDITABLE_FIELDS,
  REGISTRY_MATCH_MODES,
  REGISTRY_SORT_KEYS,
  type RegistryCompletenessField,
  type RegistryEditableField,
  type RegistryMatchMode,
  type RegistrySortKey,
} from '../../../domain/registry.js';
import { SORT_ORDERS, type SortOrder } from '../../../domain/vessel-list.js';
import {
  booleanQuery,
  imoText,
  IsImoNumber,
  IsMmsiList,
  optionalQueryText,
  splitList,
  trimString,
  upperTrimString,
} from '../../common/validation.js';
import type {
  RegistryEntry,
  RegistryEntryView,
  RegistryIdentity,
} from '../registry.repository.js';

/** Query of `GET /registry/search`. */
export class RegistrySearchQuery extends PageQueryDto {
  @ApiProperty({
    example: 'dharma',
    minLength: 1,
    maxLength: 100,
    description:
      'Name, IMO number or MMSI. Names match by prefix (and by substring from 3 characters, see `match`); 1–9 digits (optionally `IMO…`) match IMO numbers and MMSIs starting with them. Exact matches rank first, then prefix, then substring matches.',
  })
  @Transform(trimString)
  @IsString()
  @Length(1, 100)
  readonly q!: string;

  @ApiPropertyOptional({
    enum: REGISTRY_MATCH_MODES,
    default: 'auto',
    description:
      'Name matching: `prefix` (indexed only), `contains` (adds substring matches, scans the table), `auto` (adds substring matches only when the prefix matches do not fill one page). Numeric queries never match substrings.',
  })
  @IsOptional()
  @IsIn(REGISTRY_MATCH_MODES)
  readonly match?: RegistryMatchMode;
}

/** Registry particulars of a ship on the wire (legacy `SecondaryShip`). */
export class RegistryParticularsDto {
  @ApiProperty({ format: 'uuid' })
  readonly id: string;

  @ApiProperty({ type: String, nullable: true, example: '9037941' })
  readonly imo: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 525005223,
    description:
      'MMSI; `null` for a ship known only by its IMO number (no radio identity in the source)',
  })
  readonly mmsi: number | null;

  @ApiProperty({ example: 'DHARMA FERRY VIII' })
  readonly name: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 1990,
    description: 'Year built',
  })
  readonly built: number | null;

  @ApiProperty({ type: String, nullable: true, example: 'ID' })
  readonly flag: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Indonesia' })
  readonly flagName: string | null;

  @ApiProperty({ type: String, nullable: true })
  readonly type: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Passenger/Ro-Ro Cargo Ship',
  })
  readonly typeName: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Gross tonnage' })
  readonly gt: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Deadweight, t' })
  readonly dwt: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Length overall, m',
  })
  readonly loaM: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Breadth, m' })
  readonly beamM: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Draught, m' })
  readonly draughtM: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Classification society',
  })
  readonly class: string | null;

  @ApiProperty({ type: String, nullable: true })
  readonly classCode: string | null;

  @ApiProperty({ format: 'date-time' })
  readonly updatedAt: string;

  constructor(entry: RegistryEntry) {
    this.id = entry.id;
    this.imo = entry.imo;
    this.mmsi = entry.mmsi;
    this.name = entry.name;
    this.built = entry.built;
    this.flag = entry.flag;
    this.flagName = entry.flagName;
    this.type = entry.type;
    this.typeName = entry.typeName;
    this.gt = entry.gt;
    this.dwt = entry.dwt;
    this.loaM = entry.loa;
    this.beamM = entry.beam;
    this.draughtM = entry.draught;
    this.class = entry.class;
    this.classCode = entry.classCode;
    this.updatedAt = entry.updatedAt.toISOString();
  }
}

/** Query of `GET /registry` (browse the registry). */
export class RegistryListQuery extends PageQueryDto {
  @ApiPropertyOptional({
    example: 'dharma',
    minLength: 1,
    maxLength: 100,
    description:
      'Name, IMO number or MMSI, matched as by `GET /registry/search` (a blank value means no search). Without `sort`, the best matches come first.',
  })
  @IsOptional()
  @Transform(optionalQueryText)
  @IsString()
  @Length(1, 100)
  readonly q?: string;

  @ApiPropertyOptional({
    enum: REGISTRY_MATCH_MODES,
    default: 'auto',
    description: 'Name matching of `q`, as in `GET /registry/search`',
  })
  @IsOptional()
  @IsIn(REGISTRY_MATCH_MODES)
  readonly match?: RegistryMatchMode;

  @ApiPropertyOptional({
    example: 'Passenger/Ro-Ro Cargo Ship',
    maxLength: 120,
    description:
      'Exact type name, case-insensitive (values: `GET /registry/facets`)',
  })
  @IsOptional()
  @Transform(optionalQueryText)
  @IsString()
  @Length(1, 120)
  readonly typeName?: string;

  @ApiPropertyOptional({
    example: 'Indonesia',
    maxLength: 120,
    description:
      'Exact flag name, case-insensitive (values: `GET /registry/facets`)',
  })
  @IsOptional()
  @Transform(optionalQueryText)
  @IsString()
  @Length(1, 120)
  readonly flagName?: string;

  @ApiPropertyOptional({
    type: String,
    enum: ['true', 'false'],
    description: '`true`: entries with an MMSI; `false`: IMO-only entries',
  })
  @IsOptional()
  @Transform(booleanQuery)
  @IsBoolean()
  readonly hasMmsi?: boolean;

  @ApiPropertyOptional({
    type: String,
    enum: ['true', 'false'],
    description: `\`true\`: entries missing any of ${REGISTRY_COMPLETENESS_FIELDS.join(', ')} (\`missingFields\` not empty); \`false\`: complete entries`,
  })
  @IsOptional()
  @Transform(booleanQuery)
  @IsBoolean()
  readonly incomplete?: boolean;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1800,
    maximum: 2200,
    description: 'Built in or after this year',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1800)
  @Max(2200)
  readonly builtFrom?: number;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1800,
    maximum: 2200,
    description: 'Built in or before this year',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1800)
  @Max(2200)
  readonly builtTo?: number;

  @ApiPropertyOptional({
    enum: REGISTRY_SORT_KEYS,
    default: 'name',
    description:
      'Sort key; ties by name, then id. Default `name`, but with `q` and no `sort` the best matches come first (as `GET /registry/search`).',
  })
  @IsOptional()
  @IsIn(REGISTRY_SORT_KEYS)
  readonly sort?: RegistrySortKey;

  @ApiPropertyOptional({
    enum: SORT_ORDERS,
    default: 'asc',
    description: 'Direction of `sort`; entries without a value come last',
  })
  @IsOptional()
  @IsIn(SORT_ORDERS)
  readonly order?: SortOrder;
}

/** A registry entry with its completeness, manual edits, photo and fleet membership. */
export class RegistryEntryDto extends RegistryParticularsDto {
  @ApiProperty({
    type: [String],
    enum: REGISTRY_COMPLETENESS_FIELDS,
    example: ['dwt', 'beam'],
    description: `Absent values among ${REGISTRY_COMPLETENESS_FIELDS.join(', ')}, in this order`,
  })
  readonly missingFields: RegistryCompletenessField[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Presigned GET URL of the photo, valid 1 h',
  })
  readonly photoUrl: string | null;

  @ApiProperty({
    type: [String],
    enum: REGISTRY_EDITABLE_FIELDS,
    example: ['typeName', 'gt'],
    description:
      'Fields changed by hand (`PATCH /registry/entries/:id`); registry imports keep their values',
  })
  readonly editedFields: RegistryEditableField[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Last hand edit (fields or photo); `null` when never edited',
  })
  readonly editedAt: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 525005223,
    description:
      "MMSI of the vessel of the caller's organization that is this ship (same MMSI or IMO number), `null` when the organization has none",
  })
  readonly fleetVesselMmsi: number | null;

  constructor(view: RegistryEntryView) {
    super(view.entry);
    this.missingFields = view.missingFields;
    this.photoUrl = view.photoUrl;
    this.editedFields = view.editedFields;
    this.editedAt = view.entry.editedAt?.toISOString() ?? null;
    this.fleetVesselMmsi = view.fleetVesselMmsi;
  }
}

/** One value of a facet and how many entries have it. */
export class RegistryFacetDto {
  @ApiProperty({ example: 'Indonesia' })
  readonly name!: string;

  @ApiProperty({ example: 1523 })
  readonly count!: number;
}

/** `GET /registry/facets`. */
export class RegistryFacetsDto {
  @ApiProperty({
    type: [RegistryFacetDto],
    description:
      'Type names, most frequent first (case variants counted together)',
  })
  readonly types!: RegistryFacetDto[];

  @ApiProperty({
    type: [RegistryFacetDto],
    description:
      'Flag names, most frequent first (case variants counted together)',
  })
  readonly flags!: RegistryFacetDto[];
}

/**
 * `PATCH /registry/entries/:id`: absent members keep their value, `null`
 * clears (except `name`). Only members that change the stored value are
 * applied and marked as edited.
 */
export class UpdateRegistryEntryDto {
  @ApiPropertyOptional({ example: 'DHARMA FERRY VIII', maxLength: 200 })
  @IsOptionalNotNull()
  @Transform(trimString)
  @IsString()
  @Length(1, 200)
  readonly name?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '9037941',
    description:
      '7 digits with a valid check digit (an `IMO` prefix is stripped); unique among registry entries (else `409 IMO_ALREADY_EXISTS`)',
  })
  @IsOptional()
  @Transform(imoText)
  @IsImoNumber()
  readonly imo?: string | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    example: 525005223,
    minimum: 100_000_000,
    maximum: 999_999_999,
    description:
      'Unique among registry entries (else `409 MMSI_ALREADY_EXISTS`); an entry keeps an MMSI or an IMO number',
  })
  @IsOptional()
  @IsInt()
  @Min(100_000_000)
  @Max(999_999_999)
  readonly mmsi?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    example: 1990,
    minimum: 1800,
    maximum: 2200,
    description: 'Year built',
  })
  @IsOptional()
  @IsInt()
  @Min(1800)
  @Max(2200)
  readonly built?: number | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'ID',
    maxLength: 8,
    description: 'Flag code (upper-cased)',
  })
  @IsOptional()
  @Transform(upperTrimString)
  @IsString()
  @Length(1, 8)
  readonly flag?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'Indonesia',
    maxLength: 120,
  })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(1, 120)
  readonly flagName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 120 })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(1, 120)
  readonly type?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'Passenger/Ro-Ro Cargo Ship',
    maxLength: 120,
  })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(1, 120)
  readonly typeName?: string | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: 1_000_000,
    description: 'Gross tonnage',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(1_000_000)
  readonly gt?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: 1_000_000,
    description: 'Deadweight, t',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(1_000_000)
  readonly dwt?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: 600,
    description: 'Length overall, m (`loaM` in responses)',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(600)
  readonly loa?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: 100,
    description: 'Breadth, m (`beamM` in responses)',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  readonly beam?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: 50,
    description: 'Draught, m (`draughtM` in responses)',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(50)
  readonly draught?: number | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: 120,
    description: 'Classification society',
  })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(1, 120)
  readonly class?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 64 })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(1, 64)
  readonly classCode?: string | null;
}

/** Query of `GET /registry/identities`. */
export class RegistryIdentitiesQuery {
  @ApiProperty({
    type: String,
    example: '525005223,373172000',
    pattern: `^[0-9]{9}(,[0-9]{9}){0,${MAX_REGISTRY_IDENTITY_LOOKUP - 1}}$`,
    description: `MMSIs to identify (comma-separated, 1–${MAX_REGISTRY_IDENTITY_LOOKUP}); unknown ones are simply absent from the answer.`,
  })
  @Transform(splitList)
  @IsMmsiList(MAX_REGISTRY_IDENTITY_LOOKUP)
  readonly mmsi!: string[];
}

/** The identity of a ship in the registry: what the live map shows of a vessel outside the fleet. */
export class RegistryIdentityDto {
  @ApiProperty({ example: 373172000 })
  readonly mmsi: number;

  @ApiProperty({
    format: 'uuid',
    description: 'Registry entry (`GET /registry/entries/:id`)',
  })
  readonly id: string;

  @ApiProperty({ example: 'ARMONIA' })
  readonly name: string;

  @ApiProperty({ type: String, nullable: true, example: '9017628' })
  readonly imo: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'A31A' })
  readonly type: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'General Cargo Ship' })
  readonly typeName: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'PA' })
  readonly flag: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Panama' })
  readonly flagName: string | null;

  constructor(entry: RegistryIdentity) {
    this.mmsi = entry.mmsi;
    this.id = entry.id;
    this.name = entry.name;
    this.imo = entry.imo;
    this.type = entry.type;
    this.typeName = entry.typeName;
    this.flag = entry.flag;
    this.flagName = entry.flagName;
  }
}
