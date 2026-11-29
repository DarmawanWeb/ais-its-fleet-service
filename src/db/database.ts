import {
  type Database,
  type Pool,
  type PoolClient,
  type TransactionRetry,
  withTransaction,
} from '@darmawanweb/ais-its-nest/db';
import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';

import * as schema from './schema.js';

/** Drizzle over the pool (`@InjectDb()`) or over the client of a transaction. */
export type FleetDb = Database<typeof schema>;

/** An open transaction: drizzle for queries, the raw client for kit helpers (`enqueueEvent`). */
export interface FleetTransaction {
  readonly db: FleetDb;
  readonly client: PoolClient;
}

/**
 * Deadlocks and serialization failures are retried this often: a vessel
 * write locks the vessel row and then shares the reference rows it embeds,
 * a reference-data cascade does the opposite (see `SnapshotOutbox`), so two
 * such transactions racing on the same rows may deadlock and are re-run.
 */
export const TRANSACTION_RETRIES = 3;

const logger = new Logger('Transaction');

/**
 * Logs a re-run (kit `withTransaction({ onRetry })`, after the rollback):
 * deadlocks are expected but rare, and their frequency tells whether writes
 * and cascades contend. `error` is sanitized by the kit (no bound values).
 */
function logRetry({ retry, retries, sqlState, error }: TransactionRetry): void {
  logger.warn({
    msg: `Transaction re-run after SQLSTATE ${sqlState} (retry ${retry} of ${retries})`,
    err: error,
    retry,
    retries,
    sqlState,
  });
}

/**
 * Runs `work` in one transaction (`COMMIT` on success, `ROLLBACK` on error)
 * with drizzle bound to its client. A deadlock (`40P01`) or serialization
 * failure (`40001`) re-runs it up to {@link TRANSACTION_RETRIES} times —
 * the kit's `withTransaction({ retries })` finds the SQLSTATE behind
 * drizzle's `DrizzleQueryError`, waits its default 10–50 ms on a released
 * client between attempts and reports each re-run to `onRetry` (logged with
 * the SQLSTATE, never the bound values). `work` may therefore run more than once: keep side
 * effects outside the database (S3, audit, metrics, relay wake-ups) after
 * this call.
 */
export function inTransaction<T>(
  pool: Pool,
  work: (transaction: FleetTransaction) => Promise<T>,
): Promise<T> {
  return withTransaction(
    pool,
    (client) => work({ client, db: drizzle({ client, schema }) }),
    { retries: TRANSACTION_RETRIES, onRetry: logRetry },
  );
}
