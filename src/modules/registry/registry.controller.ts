import type { Paginated } from '@darmawanweb/ais-its-contracts/api';
import {
  CurrentPrincipal,
  type Principal,
  RequirePermissions,
} from '@darmawanweb/ais-its-nest/auth';
import { ApiPageResponse, UuidParam } from '@darmawanweb/ais-its-nest/http';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';

import { PHOTO_MAX_BYTES } from '../../domain/photo.js';
import { REGISTRY_EDITABLE_FIELDS } from '../../domain/registry.js';
import { readPhotoUpload } from '../vessels/photo-upload.js';
import {
  RegistryEntryDto,
  RegistryFacetsDto,
  RegistryIdentitiesQuery,
  RegistryIdentityDto,
  RegistryListQuery,
  RegistryParticularsDto,
  RegistrySearchQuery,
  UpdateRegistryEntryDto,
} from './dto/registry.dto.js';
import {
  RegistryEntriesService,
  type RegistryFacets,
} from './registry-entries.service.js';
import { RegistryService } from './registry.service.js';

/**
 * Registry particulars (legacy secondary ship data): `/api/v2/registry`
 * (spec §13.3). Reads need `vessel:read`; hand edits and photos need
 * `reference:write` (platform administrators).
 */
@ApiTags('registry')
@Controller('registry')
export class RegistryController {
  constructor(
    private readonly registry: RegistryService,
    private readonly entries: RegistryEntriesService,
  ) {}

  @Get()
  @RequirePermissions('vessel:read')
  @ApiOperation({
    summary: 'Browse the registry',
    description:
      'Filters combine with AND; `q` matches as `GET /registry/search`. Default order: name; with `q` and no `sort`, best match first. `fleetVesselMmsi` names the vessel of your organization that is the same ship.',
  })
  @ApiPageResponse(RegistryEntryDto)
  async list(
    @Query() query: RegistryListQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<Paginated<RegistryEntryDto>> {
    const page = await this.entries.list(query, principal);
    return {
      ...page,
      data: page.data.map((view) => new RegistryEntryDto(view)),
    };
  }

  @Get('facets')
  @RequirePermissions('vessel:read')
  @ApiOperation({
    summary: 'Type and flag names of the registry with their entry counts',
    description:
      'Most frequent first (at most 1000 each), case variants counted together; cached for 60 s.',
  })
  @ApiOkResponse({ type: RegistryFacetsDto })
  facets(): Promise<RegistryFacets> {
    return this.entries.facets();
  }

  @Get('entries/:id')
  @RequirePermissions('vessel:read')
  @ApiOperation({ summary: 'A registry entry' })
  @ApiOkResponse({ type: RegistryEntryDto })
  async getEntry(
    @UuidParam() id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<RegistryEntryDto> {
    return new RegistryEntryDto(await this.entries.get(id, principal));
  }

  @Patch('entries/:id')
  @RequirePermissions('reference:write')
  @ApiOperation({
    summary: 'Complete or correct a registry entry by hand',
    description: `Members: ${REGISTRY_EDITABLE_FIELDS.join(', ')} (\`null\` clears, except \`name\`). Members that change the stored value are applied and listed in \`editedFields\`; registry imports keep them. 409 MMSI_ALREADY_EXISTS / IMO_ALREADY_EXISTS when another entry has the MMSI or IMO number (\`entryId\`).`,
  })
  @ApiOkResponse({ type: RegistryEntryDto })
  async updateEntry(
    @UuidParam() id: string,
    @Body() body: UpdateRegistryEntryDto,
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
  ): Promise<RegistryEntryDto> {
    return new RegistryEntryDto(
      await this.entries.update(id, body, principal, request),
    );
  }

  @Post('entries/:id/photo')
  @RequirePermissions('reference:write')
  @ApiOperation({
    summary: 'Upload the photo of a registry entry',
    description: `JPEG, PNG or WebP (recognized by content), at most ${PHOTO_MAX_BYTES} bytes; replaces the previous photo. Registry imports keep it.`,
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiCreatedResponse({ type: RegistryEntryDto })
  async uploadEntryPhoto(
    @UuidParam() id: string,
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
  ): Promise<RegistryEntryDto> {
    const bytes = await readPhotoUpload(request);
    return new RegistryEntryDto(
      await this.entries.uploadPhoto(id, bytes, principal, request),
    );
  }

  @Delete('entries/:id/photo')
  @RequirePermissions('reference:write')
  @ApiOperation({
    summary: 'Delete the photo of a registry entry (removes the stored object)',
  })
  @ApiOkResponse({ type: RegistryEntryDto })
  async removeEntryPhoto(
    @UuidParam() id: string,
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
  ): Promise<RegistryEntryDto> {
    return new RegistryEntryDto(
      await this.entries.removePhoto(id, principal, request),
    );
  }

  @Get('search')
  @RequirePermissions('vessel:read')
  @ApiOperation({
    summary: 'Search registry particulars by name, IMO number or MMSI',
  })
  @ApiPageResponse(RegistryParticularsDto)
  async search(
    @Query() query: RegistrySearchQuery,
  ): Promise<Paginated<RegistryParticularsDto>> {
    const page = await this.registry.search(query);
    return {
      ...page,
      data: page.data.map((entry) => new RegistryParticularsDto(entry)),
    };
  }

  @Get('identities')
  @RequirePermissions('vessel:read')
  @ApiOperation({
    summary: 'Registry identities of a batch of MMSIs',
    description:
      'Name, IMO number, type and flag of the registry entries with these MMSIs: the live map names and colours vessels outside the fleet with them. Unknown MMSIs are absent.',
  })
  @ApiOkResponse({ type: [RegistryIdentityDto] })
  async identities(
    @Query() query: RegistryIdentitiesQuery,
  ): Promise<RegistryIdentityDto[]> {
    const rows = await this.registry.identities(query.mmsi);
    return rows.map((row) => new RegistryIdentityDto(row));
  }

  @Get(':imoOrMmsi')
  @RequirePermissions('vessel:read')
  @ApiOperation({ summary: 'Registry particulars of an MMSI or IMO number' })
  @ApiParam({
    name: 'imoOrMmsi',
    example: '525005223',
    description:
      'MMSI (9 digits) or IMO number (7 digits, optionally prefixed with IMO)',
  })
  @ApiOkResponse({ type: RegistryParticularsDto })
  async get(
    @Param('imoOrMmsi') imoOrMmsi: string,
  ): Promise<RegistryParticularsDto> {
    return new RegistryParticularsDto(await this.registry.get(imoOrMmsi));
  }
}
