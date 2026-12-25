import type { StoreDatabase } from '../run-ledger.ts';
import type { MigrationStep } from './baseline-schema.ts';

export function applyCandidateRevisionSchema(database: StoreDatabase): void {
	database.exec(`
		CREATE TABLE implementation_candidate_revisions (
			run_id TEXT NOT NULL,
			attempt_id TEXT NOT NULL,
			sequence INTEGER NOT NULL CHECK(sequence >= 0),
			scope_digest TEXT NOT NULL,
			tree_sha TEXT NOT NULL,
			prior_tree_sha TEXT,
			edit_path TEXT,
			preimage TEXT,
			postimage TEXT,
			PRIMARY KEY(run_id, attempt_id, sequence),
			FOREIGN KEY(run_id, attempt_id) REFERENCES implementation_attempts(run_id, attempt_id) ON DELETE CASCADE,
			CHECK(
				(sequence = 0 AND prior_tree_sha IS NULL AND edit_path IS NULL AND preimage IS NULL AND postimage IS NULL)
				OR (sequence > 0 AND prior_tree_sha IS NOT NULL AND prior_tree_sha != tree_sha
					AND edit_path IS NOT NULL AND postimage IS NOT NULL AND postimage IS NOT preimage)
			)
		);
	`);
}

export const upgradesFromV18: readonly MigrationStep[] = [{ version: 18, up: applyCandidateRevisionSchema }];
