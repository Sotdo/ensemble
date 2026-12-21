/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { homedir } from 'os';
import { AGY_QUERY, IAgySession, IAgentSessionProbeService, IOpencodeSession, ISessionProcess, OPENCODE_QUERY, mergeAgySessions, parseAgyPresenceLocks, parseAgyProcesses, parseAgySessions, parseOpencodeProcesses, parseOpencodeSessions } from '../common/agentSessionProbe.js';

const CACHE_TTL_MS = 10_000;
// the sessions view polls live state, so a read must not outlive the poll interval
const OPENCODE_CACHE_TTL_MS = 2_000;
const TIMEOUT_MS = 3_000;
const MAX_BUFFER = 2 * 1024 * 1024;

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
		if (this.opencodeCache && Date.now() - this.opencodeCache.at < OPENCODE_CACHE_TTL_MS) {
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

	readOpencodeProcesses(): Promise<readonly ISessionProcess[]> {
		return new Promise(resolve => {
			// shortcut: assumes a POSIX `ps`; Windows reports no live sessions
			execFile('ps', ['-axww', '-o', 'pid=,command='], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(parseOpencodeProcesses(String(stdout))));
		});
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

	private agyCache: { at: number; sessions: IAgySession[] } | undefined;
	private agyInFlight: Promise<IAgySession[]> | undefined;

	async readAgySessions(): Promise<readonly IAgySession[]> {
		if (this.agyCache && Date.now() - this.agyCache.at < OPENCODE_CACHE_TTL_MS) {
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

	private async readAgy(): Promise<IAgySession[]> {
		let sqlite3;
		try {
			sqlite3 = await import('@vscode/sqlite3');
		} catch {
			return [];
		}
		const groups = await Promise.all(agyDatabasePaths().map(async ({ path: dbPath, appDataDir }) => {
			const rows = await queryAgy(sqlite3.default, dbPath, sqlite3.default.OPEN_READONLY)
				// WAL databases without a `-shm` file fail plain read-only opens; fall back to immutable URI mode
				?? await queryAgy(sqlite3.default, `file:${dbPath}?mode=ro&immutable=1`, sqlite3.default.OPEN_READONLY | sqlite3.default.OPEN_URI);
			return parseAgySessions(rows, appDataDir);
		}));
		return mergeAgySessions(groups);
	}
}

function execLines<T>(file: string, args: readonly string[], parse: (stdout: string) => T[]): Promise<T[]> {
	return new Promise(resolve => {
		execFile(file, args, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (_error, stdout) => resolve(parse(String(stdout))));
	});
}

function queryAgy(sqlite3: Pick<typeof import('@vscode/sqlite3'), 'Database'>, filename: string, mode: number): Promise<unknown[] | undefined> {
	return new Promise(resolve => {
		const db = new sqlite3.Database(filename, mode, (error: Error | null) => {
			if (error) {
				resolve(undefined);
				return;
			}
			db.all(AGY_QUERY, (queryError: Error | null, rows: unknown[]) => {
				db.close();
				resolve(queryError ? undefined : rows);
			});
		});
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
