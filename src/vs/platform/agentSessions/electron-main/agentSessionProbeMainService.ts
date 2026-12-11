/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { homedir } from 'os';
import { IAgentSessionProbeService, IOpencodeSession, parseOpencodeSessions } from '../common/agentSessionProbe.js';

const CACHE_TTL_MS = 10_000;
const TIMEOUT_MS = 3_000;
const MAX_BUFFER = 2 * 1024 * 1024;

// opencode scopes `session list` to the current project, so read its store directly for every project on the machine
const OPENCODE_QUERY = `SELECT id, COALESCE(NULLIF(title, ''), slug) AS title, directory, time_updated FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 200`;

export class AgentSessionProbeMainService implements IAgentSessionProbeService {

	declare readonly _serviceBrand: undefined;

	private cache: { at: number; stdout: string } | undefined;
	private inFlight: Promise<string> | undefined;

	async runAgentsJson(): Promise<string> {
		if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
			return this.cache.stdout;
		}
		this.inFlight ??= this.run().then(stdout => {
			this.cache = { at: Date.now(), stdout };
			return stdout;
		}).finally(() => {
			this.inFlight = undefined;
		});
		return this.inFlight;
	}

	private run(): Promise<string> {
		return new Promise(resolve => {
			// shortcut: `claude` comes from the app's PATH and runs without a shell; an npm `.cmd` shim on Windows is missed until launcher detection lands
			execFile('claude', ['agents', '--json'], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(error ? '' : String(stdout)));
		});
	}

	private opencodeCache: { at: number; sessions: IOpencodeSession[] } | undefined;
	private opencodeInFlight: Promise<IOpencodeSession[]> | undefined;

	async readOpencodeSessions(): Promise<readonly IOpencodeSession[]> {
		if (this.opencodeCache && Date.now() - this.opencodeCache.at < CACHE_TTL_MS) {
			return this.opencodeCache.sessions;
		}
		this.opencodeInFlight ??= this.readOpencode().then(sessions => {
			this.opencodeCache = { at: Date.now(), sessions };
			return sessions;
		}).finally(() => {
			this.opencodeInFlight = undefined;
		});
		return this.opencodeInFlight;
	}

	private readOpencode(): Promise<IOpencodeSession[]> {
		return new Promise(resolve => {
			import('@vscode/sqlite3').then(sqlite3 => {
				// read-only: opencode may be writing this database while the window reads it
				const db = new sqlite3.default.Database(opencodeDatabasePath(), sqlite3.default.OPEN_READONLY, (error: Error | null) => {
					if (error) {
						resolve([]);
						return;
					}
					db.all(OPENCODE_QUERY, (queryError: Error | null, rows: unknown[]) => {
						db.close();
						resolve(queryError ? [] : parseOpencodeSessions(rows));
					});
				});
			}, () => resolve([]));
		});
	}
}

/** opencode keeps its database in the XDG data home. */
function opencodeDatabasePath(): string {
	// shortcut: assumes the XDG location on every OS; opencode's Windows location is untested
	const dataHome = process.env['XDG_DATA_HOME'] || `${homedir()}/.local/share`;
	return `${dataHome}/opencode/opencode.db`;
}
