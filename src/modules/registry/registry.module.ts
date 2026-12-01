import { Module } from '@nestjs/common';

import { SnapshotsModule } from '../snapshots/snapshots.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { RegistryEntriesService } from './registry-entries.service.js';
import { RegistryController } from './registry.controller.js';
import { RegistryRepository } from './registry.repository.js';
import { RegistryService } from './registry.service.js';

/** Registry particulars (legacy `SecondaryShip`): search, browsing, hand edits and photos. */
@Module({
  imports: [SnapshotsModule, StorageModule],
  controllers: [RegistryController],
  providers: [RegistryService, RegistryEntriesService, RegistryRepository],
})
export class RegistryModule {}
