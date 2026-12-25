import type { StoreDatabase } from '../run-ledger.ts';
import type { MigrationStep } from './baseline-schema.ts';

export function applyImplementationAttemptSchema(database: StoreDatabase): void {
	database.exec(`
		CREATE TABLE implementation_attempts (
			run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
			attempt_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			phase TEXT NOT NULL CHECK(phase IN ('task', 'semantic')),
			charged INTEGER NOT NULL CHECK(charged IN (0, 1)),
			input_json TEXT NOT NULL,
			claimed_at TEXT NOT NULL,
			PRIMARY KEY(run_id, attempt_id),
			CHECK(phase != 'semantic' OR charged = 1)
		);
		CREATE INDEX idx_implementation_attempts_scope ON implementation_attempts(run_id, phase, task_id);
	`);
}

export const upgradesFromV16: readonly MigrationStep[] = [
	{ version: 16, up: applyImplementationAttemptSchema },
];
