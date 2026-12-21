/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { homedir } from 'os';
import { AGY_QUERY, IAgySession, IAgentSessionProbeService, IOpencodeSession, ISessionProcess, OPENCODE_QUERY, mergeAgySessions, parseAgyPresenceLocks, parseAgyProcesses, parseAgySessions, parseOpencodeProcesses, parseOpencodeSessions } from '../common/agentSessionProbe.js';

// the sessions view polls live state, so a read must not outlive the poll interval
const CACHE_TTL_MS = 2_000;
const TIMEOUT_MS = 3_000;
const MAX_BUFFER = 2 * 1024 * 1024;

// `sqlite3` prints one JSON array, so the query nests the shared projection
const OPENCODE_JSON_QUERY = `SELECT json_group_array(json_object('id', id, 'title', title, 'directory', directory, 'time_updated', time_updated, 'time_busy', time_busy, 'time_idle', time_idle)) FROM (${OPENCODE_QUERY})`;
const AGY_JSON_QUERY = `SELECT json_group_array(json_object('conversation_id', conversation_id, 'title', title, 'preview', preview, 'workspace_uris', workspace_uris, 'last_modified_time', last_modified_time, 'status', status, 'not_fully_idle', not_fully_idle, 'app_data_dir', app_data_dir)) FROM (${AGY_QUERY})`;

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

	readOpencodeProcesses(): Promise<readonly ISessionProcess[]> {
		return new Promise(resolve => {
			// shortcut: assumes a POSIX `ps`; a Windows remote reports no live sessions
			execFile('ps', ['-axww', '-o', 'pid=,command='], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(parseOpencodeProcesses(String(stdout))));
		});
	}

	private agyCache: { at: number; sessions: IAgySession[] } | undefined;
	private agyInFlight: Promise<IAgySession[]> | undefined;

	async readAgySessions(): Promise<readonly IAgySession[]> {
		if (this.agyCache && Date.now() - this.agyCache.at < CACHE_TTL_MS) {
			return this.agyCache.sessions;
		}
		this.agyInFlight ??= this.readAgy().then(sessions => {
			this.agyCache = { at: Date.now(), sessions };
			return sessions;
		}).finally(() => {
			this.agyInFlight = undefined;
		});
		return this.agyInFlight;
	}

	private async readAgy(): Promise<IAgySession[]> {
		const groups = await Promise.all(agyDatabasePaths().map(async ({ path: dbPath, appDataDir }) => {
			const first = await execSqliteJson(['-readonly', dbPath, AGY_JSON_QUERY]);
			// WAL databases without a `-shm` file fail plain read-only opens; fall back to immutable URI mode
			const result = first.error ? await execSqliteJson([`file:${dbPath}?mode=ro&immutable=1`, AGY_JSON_QUERY]) : first;
			let rows: unknown;
			try {
				rows = JSON.parse(result.stdout);
			} catch {
				rows = undefined;
			}
			return parseAgySessions(rows, appDataDir);
		}));
		return mergeAgySessions(groups);
	}

	async readAgyLiveProcesses(): Promise<readonly ISessionProcess[]> {
		const home = homedir();
		const [processes, cliLocks, appLocks] = await Promise.all([
			execLines('ps', ['-axww', '-o', 'pid=,command='], parseAgyProcesses),
			execLines('lsof', ['-Fn', '+d', `${home}/.gemini/antigravity-cli/presence`], parseAgyPresenceLocks),
			execLines('lsof', ['-Fn', '+d', `${home}/.gemini/antigravity/presence`], parseAgyPresenceLocks),
		]);
		const byId = new Map<string, ISessionProcess>();
		for (const process of [...processes, ...cliLocks, ...appLocks]) {
			if (!byId.has(process.id)) {
				byId.set(process.id, process);
			}
		}
		return [...byId.values()];
	}

	async terminateProcess(pid: number): Promise<boolean> {
		if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
			return false;
		}
		try {
			process.kill(pid, 'SIGTERM');
			return true;
		} catch (error) {
			// ESRCH: the process already exited
			return (error as NodeJS.ErrnoException).code === 'ESRCH';
		}
	}
}

function execSqliteJson(args: readonly string[]): Promise<{ error: Error | null; stdout: string }> {
	return new Promise(resolve => {
		// shortcut: expects the `sqlite3` CLI on the remote PATH; JSON1 is compiled into common distro builds
		execFile('sqlite3', args, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve({ error, stdout: String(stdout) }));
	});
}

function execLines<T>(file: string, args: readonly string[], parse: (stdout: string) => T[]): Promise<T[]> {
	return new Promise(resolve => {
		execFile(file, args, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (_error, stdout) => resolve(parse(String(stdout))));
	});
}

/** opencode keeps its database in the XDG data home. */
function opencodeDatabasePath(): string {
	// shortcut: assumes the XDG location on every OS; opencode's Windows location is untested
	const dataHome = process.env['XDG_DATA_HOME'] || `${homedir()}/.local/share`;
	return `${dataHome}/opencode/opencode.db`;
}

/** Antigravity keeps conversation summary databases under both `~/.gemini/antigravity-cli` and `~/.gemini/antigravity`. */
function agyDatabasePaths(): readonly { path: string; appDataDir: string }[] {
	const home = homedir();
	return [
		{ path: `${home}/.gemini/antigravity-cli/conversation_summaries.db`, appDataDir: 'antigravity-cli' },
		{ path: `${home}/.gemini/antigravity/conversation_summaries.db`, appDataDir: 'antigravity' },
	];
}
