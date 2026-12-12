/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { homedir } from 'os';
import { IAgentSessionProbeService, IOpencodeSession, OPENCODE_QUERY, parseOpencodeProcessSessionIds, parseOpencodeSessions } from '../common/agentSessionProbe.js';

// the sessions view polls live state, so a read must not outlive the poll interval
const CACHE_TTL_MS = 2_000;
const TIMEOUT_MS = 3_000;
const MAX_BUFFER = 2 * 1024 * 1024;

// `sqlite3` prints one JSON array, so the query nests the shared projection
const OPENCODE_JSON_QUERY = `SELECT json_group_array(json_object('id', id, 'title', title, 'directory', directory, 'time_updated', time_updated, 'time_busy', time_busy, 'time_idle', time_idle)) FROM (${OPENCODE_QUERY})`;

/**
 * Serves agent store reads for remote windows from the remote host. The prebuilt
 * SQLite native module does not load on every remote OS, so opencode's database
 * is queried through the `sqlite3` CLI instead.
 */
export class AgentSessionProbeServerService implements IAgentSessionProbeService {

	declare readonly _serviceBrand: undefined;

	runAgentsJson(): Promise<string> {
		return new Promise(resolve => {
			execFile('claude', ['agents', '--json'], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(error ? '' : String(stdout)));
		});
	}

	private cache: { at: number; sessions: IOpencodeSession[] } | undefined;
	private inFlight: Promise<IOpencodeSession[]> | undefined;

	async readOpencodeSessions(): Promise<readonly IOpencodeSession[]> {
		if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
			return this.cache.sessions;
		}
		this.inFlight ??= this.readOpencode().then(sessions => {
			this.cache = { at: Date.now(), sessions };
			return sessions;
		}).finally(() => {
			this.inFlight = undefined;
		});
		return this.inFlight;
	}

	private readOpencode(): Promise<IOpencodeSession[]> {
		return new Promise(resolve => {
			// shortcut: expects the `sqlite3` CLI on the remote PATH; JSON1 is compiled into common distro builds
			execFile('sqlite3', ['-readonly', opencodeDatabasePath(), OPENCODE_JSON_QUERY], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => {
				let rows: unknown;
				try {
					rows = JSON.parse(String(stdout));
				} catch {
					rows = undefined; // missing CLI or database: no rows
				}
				resolve(parseOpencodeSessions(rows));
			});
		});
	}

	readOpencodeProcessSessionIds(): Promise<readonly string[]> {
		return new Promise(resolve => {
			// shortcut: assumes a POSIX `ps`; a Windows remote reports no live sessions
			execFile('ps', ['-axww', '-o', 'command='], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(parseOpencodeProcessSessionIds(String(stdout))));
		});
	}
}

/** opencode keeps its database in the XDG data home. */
function opencodeDatabasePath(): string {
	// shortcut: assumes the XDG location on every OS; opencode's Windows location is untested
	const dataHome = process.env['XDG_DATA_HOME'] || `${homedir()}/.local/share`;
	return `${dataHome}/opencode/opencode.db`;
}
