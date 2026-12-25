import type { StoreDatabase } from '../run-ledger.ts';
import type { MigrationStep } from './baseline-schema.ts';

export function applyRouteApprovalSchema(database: StoreDatabase): void {
	database.exec(`
		CREATE TABLE implementation_route_approvals (
			run_id TEXT PRIMARY KEY NOT NULL REFERENCES run_authorizations(run_id) ON DELETE CASCADE,
			approval_json TEXT NOT NULL
		);
	`);
}

export const upgradesFromV17: readonly MigrationStep[] = [{ version: 17, up: applyRouteApprovalSchema }];
