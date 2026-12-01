import type { Paginated } from '@darmawanweb/ais-its-contracts/api';
import { newId } from '@darmawanweb/ais-its-contracts/domain';
import { ServiceUnavailableError } from '@darmawanweb/ais-its-nest';
import {
  type AuditRequest,
  AuditService,
} from '@darmawanweb/ais-its-nest/audit';
import type { Principal } from '@darmawanweb/ais-its-nest/auth';
import {
  InjectDb,
  InjectPool,
  isUniqueViolation,
  type Pool,
} from '@darmawanweb/ais-its-nest/db';
import { pageOffsetOf, paginate } from '@darmawanweb/ais-its-nest/http';
import { Injectable } from '@nestjs/common';

import { type FleetDb, inTransaction } from '../../db/database.js';
import {
  detectPhotoMediaType,
  PHOTO_MAX_BYTES,
  registryPhotoObjectKey,
} from '../../domain/photo.js';
import {
  changedRegistryFields,
  normalizeEditedFields,
  planRegistrySearch,
  type RegistryEditableField,
  type RegistryEdits,
  type RegistryFilter,
  type RegistryMatchMode,
  registryMissingFields,
  type RegistrySortKey,
  substringArmNeeded,
} from '../../domain/registry.js';
import type { SortOrder } from '../../domain/vessel-list.js';
import {
  invalidField,
  PhotoNotFoundError,
  PhotoTooLargeError,
  RegistryEntryNotFoundError,
  RegistryIdentityTakenError,
  UnsupportedPhotoError,
} from '../../errors.js';
import { definedChanges } from '../common/reference-writes.js';
import { FleetMetrics } from '../snapshots/fleet-metrics.js';
import { PhotoStorage } from '../storage/photo-storage.js';
import {
  type RegistryEntry,
  type RegistryEntryView,
  type RegistryFacet,
  registryFilterSql,
  RegistryRepository,
} from './registry.repository.js';

/** How long `GET /registry/facets` answers from memory (per replica). */
export const REGISTRY_FACETS_TTL_MS = 60_000;

/** Query of `GET /registry` as the service reads it. */
export interface RegistryListParams extends RegistryFilter {
  readonly q?: string | undefined;
  readonly match?: RegistryMatchMode | undefined;
  readonly sort?: RegistrySortKey | undefined;
  readonly order?: SortOrder | undefined;
  readonly page: number;
  readonly pageSize: number;
}

/** Type and flag names with their entry counts. */
export interface RegistryFacets {
  readonly types: RegistryFacet[];
  readonly flags: RegistryFacet[];
}

/** The identity an edit leaves an entry with. */
interface Identity {
  readonly mmsi: number | null;
  readonly imo: string | null;
}

/**
 * Browsing and hand-editing the registry (`/registry`, `/registry/facets`,
 * `/registry/entries/:id`): public reference data, readable with
 * `vessel:read`, edited with `reference:write`. Edited fields are kept by
 * later imports; photos live in the vessel photo bucket under `registry/`.
 */
@Injectable()
export class RegistryEntriesService {
  private facetsCache:
    | { readonly expiresAt: number; readonly value: Promise<RegistryFacets> }
    | undefined;

  constructor(
    @InjectPool() private readonly pool: Pool,
    @InjectDb() private readonly db: FleetDb,
    private readonly repository: RegistryRepository,
    private readonly storage: PhotoStorage,
    private readonly metrics: FleetMetrics,
    private readonly audit: AuditService,
  ) {}

  /**
   * A page of entries meeting the filters: by `sort` (default name), or
   * with `q` and no `sort` best match first, matched as `GET
   * /registry/search` (the substring arm per `match`).
   */
  async list(
    query: RegistryListParams,
    principal: Principal,
  ): Promise<Paginated<RegistryEntryView>> {
    const where = registryFilterSql(query);
    const page = { offset: pageOffsetOf(query), limit: query.pageSize };
    const order = query.order ?? 'asc';
    let result: { rows: RegistryEntry[]; total: number };
    if (query.q === undefined) {
      result = await this.repository.browse(
        this.db,
        where,
        { key: query.sort ?? 'name', order },
        page,
      );
    } else {
      const plan = planRegistrySearch(query.q, query.match);
      const browse = {
        where,
        sort: query.sort === undefined ? undefined : { key: query.sort, order },
      };
      result = await this.repository.search(
        this.db,
        plan,
        { substring: plan.substring === 'always' },
        page,
        browse,
      );
      if (
        plan.substring === 'when_sparse' &&
        substringArmNeeded(plan, result.total, query.pageSize)
      ) {
        result = await this.repository.search(
          this.db,
          plan,
          { substring: true },
          page,
          browse,
        );
      }
    }
    return paginate(
      await this.views(result.rows, principal),
      query,
      result.total,
    );
  }

  /** Type and flag names with counts, cached {@link REGISTRY_FACETS_TTL_MS}. */
  facets(): Promise<RegistryFacets> {
    const now = Date.now();
    if (this.facetsCache === undefined || this.facetsCache.expiresAt <= now) {
      const value = this.repository.facets(this.db);
      this.facetsCache = { expiresAt: now + REGISTRY_FACETS_TTL_MS, value };
      void value.catch(() => {
        if (this.facetsCache?.value === value) this.facetsCache = undefined;
      });
    }
    return this.facetsCache.value;
  }

  async get(id: string, principal: Principal): Promise<RegistryEntryView> {
    const entry = await this.repository.findById(this.db, id);
    if (entry === undefined) throw new RegistryEntryNotFoundError(id);
    return this.view(entry, principal);
  }

  /**
   * Applies the members of a PATCH that change a value and marks them as
   * edited: `409` when the new MMSI or IMO number belongs to another entry,
   * `400` when the entry would have neither.
   */
  async update(
    id: string,
    body: RegistryEdits,
    principal: Principal,
    request?: AuditRequest,
  ): Promise<RegistryEntryView> {
    const edits: RegistryEdits = definedChanges<RegistryEdits>(body);
    let identity: Identity | undefined;
    let outcome: {
      entry: RegistryEntry;
      fields: RegistryEditableField[];
    };
    try {
      outcome = await inTransaction(this.pool, async ({ db }) => {
        const current = await this.repository.findById(db, id, true);
        if (current === undefined) throw new RegistryEntryNotFoundError(id);
        const { changes, fields } = changedRegistryFields(current, edits);
        if (fields.length === 0) return { entry: current, fields };
        const next: Identity = {
          mmsi: changes.mmsi === undefined ? current.mmsi : changes.mmsi,
          imo: changes.imo === undefined ? current.imo : changes.imo,
        };
        identity = next;
        if (next.mmsi === null && next.imo === null) {
          throw invalidField(
            changes.mmsi === null ? 'mmsi' : 'imo',
            'A registry entry needs an MMSI or an IMO number',
            'hasIdentity',
          );
        }
        if (next.mmsi !== null && changes.mmsi !== undefined) {
          const owner = await this.repository.findOwner(
            db,
            { mmsi: next.mmsi },
            id,
          );
          if (owner !== undefined) {
            throw new RegistryIdentityTakenError({ mmsi: next.mmsi }, owner);
          }
        }
        // A new IMO number, or one that becomes the identity of an IMO-only entry.
        if (
          next.imo !== null &&
          (changes.imo !== undefined ||
            (next.mmsi === null && current.mmsi !== null))
        ) {
          const owner = await this.repository.findOwner(
            db,
            { imo: next.imo },
            id,
          );
          if (owner !== undefined) {
            throw new RegistryIdentityTakenError({ imo: next.imo }, owner);
          }
        }
        const entry = await this.repository.applyEdits(
          db,
          id,
          changes,
          normalizeEditedFields([...current.editedFields, ...fields]),
          principal.id,
        );
        if (entry === undefined) throw new RegistryEntryNotFoundError(id);
        return { entry, fields };
      });
    } catch (error) {
      throw await this.identityConflict(error, id, identity);
    }
    if (outcome.fields.length > 0) {
      this.facetsCache = undefined;
      await this.audit.record(
        {
          action: 'registry_entry.update',
          targetType: 'registry_entry',
          targetId: id,
          meta: { fields: outcome.fields },
          labels: { targetLabel: outcome.entry.name },
        },
        principal,
        request,
      );
    }
    return this.view(outcome.entry, principal);
  }

  /**
   * Stores a new photo of an entry (JPEG, PNG or WebP up to 5 MB, as vessel
   * photos) and deletes the previous object after the commit.
   */
  async uploadPhoto(
    id: string,
    bytes: Uint8Array,
    principal: Principal,
    request?: AuditRequest,
  ): Promise<RegistryEntryView> {
    if (bytes.length > PHOTO_MAX_BYTES) {
      this.metrics.photoOperation('upload', 'rejected');
      throw new PhotoTooLargeError(PHOTO_MAX_BYTES);
    }
    const mediaType = detectPhotoMediaType(bytes);
    if (mediaType === undefined) {
      this.metrics.photoOperation('upload', 'rejected');
      throw new UnsupportedPhotoError(
        'The file is not a JPEG, PNG or WebP image (checked by its content)',
      );
    }
    if ((await this.repository.findById(this.db, id)) === undefined) {
      throw new RegistryEntryNotFoundError(id);
    }
    const key = registryPhotoObjectKey(id, newId(), mediaType);
    try {
      await this.storage.put(key, bytes, mediaType);
    } catch (error) {
      this.metrics.photoOperation('upload', 'failed');
      throw new ServiceUnavailableError('The photo storage is not available', {
        cause: error,
      });
    }
    let stored: { previous: string | null; entry: RegistryEntry };
    try {
      stored = await inTransaction(this.pool, async ({ db }) => {
        const current = await this.repository.findById(db, id, true);
        if (current === undefined) throw new RegistryEntryNotFoundError(id);
        const entry = await this.repository.setPhoto(db, id, key, principal.id);
        if (entry === undefined) throw new RegistryEntryNotFoundError(id);
        return { previous: current.photoKey, entry };
      });
    } catch (error) {
      await this.storage.deleteQuietly(key);
      throw error;
    }
    this.metrics.photoOperation('upload', 'stored');
    if (stored.previous !== null) {
      await this.storage.deleteQuietly(stored.previous);
    }
    await this.audit.record(
      {
        action: 'registry_entry.photo.update',
        targetType: 'registry_entry',
        targetId: id,
        meta: { mediaType, bytes: bytes.length },
        labels: { targetLabel: stored.entry.name },
      },
      principal,
      request,
    );
    return this.view(stored.entry, principal);
  }

  /** Removes the photo of an entry (`404 PHOTO_NOT_FOUND` without one). */
  async removePhoto(
    id: string,
    principal: Principal,
    request?: AuditRequest,
  ): Promise<RegistryEntryView> {
    const { key, entry } = await inTransaction(this.pool, async ({ db }) => {
      const current = await this.repository.findById(db, id, true);
      if (current === undefined) throw new RegistryEntryNotFoundError(id);
      if (current.photoKey === null) {
        throw new PhotoNotFoundError(id, 'registry_entry');
      }
      const updated = await this.repository.setPhoto(
        db,
        id,
        null,
        principal.id,
      );
      if (updated === undefined) throw new RegistryEntryNotFoundError(id);
      return { key: current.photoKey, entry: updated };
    });
    const deleted = await this.storage.deleteQuietly(key);
    this.metrics.photoOperation('delete', deleted ? 'deleted' : 'failed');
    await this.audit.record(
      {
        action: 'registry_entry.photo.delete',
        targetType: 'registry_entry',
        targetId: id,
        meta: {},
        labels: { targetLabel: entry.name },
      },
      principal,
      request,
    );
    return this.view(entry, principal);
  }

  /**
   * A unique violation of an identity (an edit racing another one) as `409`
   * naming the entry that has the MMSI or IMO number; other errors unchanged.
   */
  private async identityConflict(
    error: unknown,
    id: string,
    identity: Identity | undefined,
  ): Promise<unknown> {
    if (identity === undefined) return error;
    if (
      identity.mmsi !== null &&
      isUniqueViolation(error, 'registry_particulars_mmsi_key')
    ) {
      const key = { mmsi: identity.mmsi };
      const owner = await this.repository.findOwner(this.db, key, id);
      return new RegistryIdentityTakenError(key, owner ?? 'unknown', error);
    }
    if (
      identity.imo !== null &&
      isUniqueViolation(error, 'registry_particulars_imo_only_key')
    ) {
      const key = { imo: identity.imo };
      const owner = await this.repository.findOwner(this.db, key, id);
      return new RegistryIdentityTakenError(key, owner ?? 'unknown', error);
    }
    return error;
  }

  private async view(
    entry: RegistryEntry,
    principal: Principal,
  ): Promise<RegistryEntryView> {
    const [view] = await this.views([entry], principal);
    if (view === undefined) throw new RegistryEntryNotFoundError(entry.id);
    return view;
  }

  /**
   * The views of entries for a principal: missing and edited fields, the
   * presigned photo URL (no network call) and the MMSI of the vessel of the
   * principal's organization that is the same ship (same MMSI, else same IMO
   * number; platform-owned vessels for platform administrators without an
   * organization).
   */
  private async views(
    entries: readonly RegistryEntry[],
    principal: Principal,
  ): Promise<RegistryEntryView[]> {
    const fleet =
      principal.orgId === null && !principal.isPlatformAdmin
        ? []
        : await this.repository.fleetVessels(this.db, principal.orgId, entries);
    const byMmsi = new Map(fleet.map((vessel) => [vessel.mmsi, vessel.mmsi]));
    const byImo = new Map(
      fleet.flatMap((vessel) =>
        vessel.imo === null ? [] : [[vessel.imo, vessel.mmsi] as const],
      ),
    );
    return Promise.all(
      entries.map(async (entry) => ({
        entry,
        missingFields: registryMissingFields(entry),
        editedFields: normalizeEditedFields(entry.editedFields),
        photoUrl:
          entry.photoKey === null
            ? null
            : await this.storage.presignedUrl(entry.photoKey),
        fleetVesselMmsi:
          (entry.mmsi === null ? undefined : byMmsi.get(entry.mmsi)) ??
          (entry.imo === null ? undefined : byImo.get(entry.imo)) ??
          null,
      })),
    );
  }
}
