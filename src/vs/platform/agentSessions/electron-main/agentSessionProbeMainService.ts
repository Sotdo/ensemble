/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { homedir } from 'os';
import { AGY_QUERY, IAgySession, IAgentSessionProbeService, IOpencodeSession, OPENCODE_QUERY, mergeAgySessions, parseAgyPresenceLockOutput, parseAgyProcessSessionIds, parseAgySessions, parseOpencodeProcessSessionIds, parseOpencodeSessions } from '../common/agentSessionProbe.js';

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

	readOpencodeProcessSessionIds(): Promise<readonly string[]> {
		return new Promise(resolve => {
			// shortcut: assumes a POSIX `ps`; Windows reports no live sessions
			execFile('ps', ['-axww', '-o', 'command='], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(parseOpencodeProcessSessionIds(String(stdout))));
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

	async readAgyLiveSessionIds(): Promise<readonly string[]> {
		const home = homedir();
		const [processIds, cliLockIds, appLockIds] = await Promise.all([
			execLines('ps', ['-axww', '-o', 'command='], parseAgyProcessSessionIds),
			execLines('lsof', ['-Fn', '+d', `${home}/.gemini/antigravity-cli/presence`], parseAgyPresenceLockOutput),
			execLines('lsof', ['-Fn', '+d', `${home}/.gemini/antigravity/presence`], parseAgyPresenceLockOutput),
		]);
		return [...new Set([...processIds, ...cliLockIds, ...appLockIds])];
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

function execLines(file: string, args: readonly string[], parse: (stdout: string) => string[]): Promise<string[]> {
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
