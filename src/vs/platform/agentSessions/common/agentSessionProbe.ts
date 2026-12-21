/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../base/common/uri.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export const AGENT_SESSION_PROBE_CHANNEL = 'agentSessionProbe';

export const IAgentSessionProbeService = createDecorator<IAgentSessionProbeService>('agentSessionProbeService');

// opencode scopes `session list` to the current project, so read its store directly for every project on the machine
export const OPENCODE_QUERY = `SELECT id, COALESCE(NULLIF(title, ''), slug) AS title, directory, time_updated, time_busy, time_idle FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 200`;

// agy indexes every workspace's conversations in one SQLite database under ~/.gemini/antigravity-cli
export const AGY_QUERY = `SELECT conversation_id, title, preview, workspace_uris, last_modified_time, status, not_fully_idle, app_data_dir FROM conversation_summaries WHERE step_count > 0 AND parent_conversation_id = '' AND nesting_depth = 0 AND killed = 0 ORDER BY last_modified_time DESC LIMIT 200`;

export interface IAgentSessionProbeService {

	readonly _serviceBrand: undefined;

	/**
	 * Runs `claude agents --json` and resolves its stdout, or `''` when the CLI
	 * or its answer is unavailable. The registry files Claude writes do not say
	 * whether a session waits on the user (permission prompt or question); this
	 * query does.
	 */
	runAgentsJson(): Promise<string>;

	/**
	 * Top-level opencode sessions read from its SQLite database in the main
	 * process, newest first. Empty when opencode or its database is missing.
	 */
	readOpencodeSessions(): Promise<readonly IOpencodeSession[]>;

	/**
	 * opencode TUIs running on the window's machine, read from the process
	 * list. Empty where listing processes is unavailable.
	 */
	readOpencodeProcesses(): Promise<readonly ISessionProcess[]>;

	/**
	 * Top-level Antigravity sessions read from its SQLite summary database.
	 * Empty when Antigravity or its database is missing.
	 */
	readAgySessions(): Promise<readonly IAgySession[]>;

	/**
	 * Live Antigravity conversations on the window's machine, combined from
	 * the process list and open presence lock files.
	 */
	readAgyLiveProcesses(): Promise<readonly ISessionProcess[]>;

	/**
	 * Sends SIGTERM to a process on the machine this service runs on, returning
	 * whether the process was signalled or already gone.
	 */
	terminateProcess(pid: number): Promise<boolean>;
}

export interface IAgySession {

	readonly id: string;

	readonly title: string;

	readonly preview: string | undefined;

	/** The session's working directory, an absolute path on the window's machine. */
	readonly cwd: string;

	/** Epoch milliseconds of the session's last update. */
	readonly updated: number;

	/** Whether Antigravity reports the conversation as currently running. */
	readonly busy: boolean;

	/** Antigravity app data directory owning the conversation (`antigravity-cli` or `antigravity`). */
	readonly appDataDir?: string;
}

export interface IOpencodeSession {

	readonly id: string;

	readonly title: string;

	/** The session's working directory, an absolute path on the window's machine. */
	readonly cwd: string;

	/** Epoch milliseconds of the session's last update. */
	readonly updated: number;

	/** Whether opencode's last recorded transition started a turn that has not finished. */
	readonly busy: boolean;
}

/** A running agent process: the session id its command line carries and its OS pid. */
export interface ISessionProcess {

	readonly id: string;

	readonly pid: number;
}

export interface IClaudeWaitingSession {

	readonly id: string;

	readonly waitingFor: string | undefined;
}

interface IRawClaudeAgent {
	sessionId?: unknown;
	status?: unknown;
	waitingFor?: unknown;
}

/** Waiting sessions as reported by `claude agents --json`, keyed by session id. */
export function parseWaitingSessions(stdout: string): Map<string, IClaudeWaitingSession> {
	const waiting = new Map<string, IClaudeWaitingSession>();
	let records: IRawClaudeAgent[];
	try {
		records = JSON.parse(stdout);
	} catch {
		return waiting;
	}
	if (!Array.isArray(records)) {
		return waiting;
	}
	for (const record of records) {
		if (!record || typeof record !== 'object' || typeof record.sessionId !== 'string' || !record.sessionId) {
			continue;
		}
		const waitingFor = typeof record.waitingFor === 'string' && record.waitingFor.trim() ? record.waitingFor.trim() : undefined;
		if (record.status !== 'waiting' && !waitingFor) {
			continue;
		}
		waiting.set(record.sessionId, { id: record.sessionId, waitingFor });
	}
	return waiting;
}

interface IRawOpencodeSession {
	id?: unknown;
	title?: unknown;
	directory?: unknown;
	time_updated?: unknown;
	time_busy?: unknown;
	time_idle?: unknown;
}

/** Rows of opencode's `session_v2` table, as read by the main process. */
export function parseOpencodeSessions(rows: unknown): IOpencodeSession[] {
	if (!Array.isArray(rows)) {
		return [];
	}
	const sessions: IOpencodeSession[] = [];
	for (const row of rows as IRawOpencodeSession[]) {
		if (!row || typeof row !== 'object') {
			continue;
		}
		const { id, title, directory, time_updated, time_busy, time_idle } = row;
		if (typeof id !== 'string' || !id || typeof directory !== 'string' || !directory || typeof time_updated !== 'number') {
			continue;
		}
		// shortcut: a turn interrupted before opencode records its idle transition stays busy until the next turn
		const busy = typeof time_busy === 'number' && (typeof time_idle !== 'number' || time_busy > time_idle);
		sessions.push({ id, title: typeof title === 'string' && title ? title : id, cwd: directory, updated: time_updated, busy });
	}
	return sessions;
}

interface IProcessListEntry {
	readonly pid: number;
	readonly command: string;
}

/** Rows of `ps -axww -o pid=,command=` output. */
function parseProcessList(processList: string): IProcessListEntry[] {
	const entries: IProcessListEntry[] = [];
	for (const line of processList.split('\n')) {
		const match = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (match) {
			entries.push({ pid: Number(match[1]), command: match[2] });
		}
	}
	return entries;
}

/**
 * opencode TUIs found in `ps -axww -o pid=,command=` output: a TUI is launched
 * as `opencode --session <id>`, so the id lives in the process command line.
 */
export function parseOpencodeProcesses(processList: string): ISessionProcess[] {
	const sessions: ISessionProcess[] = [];
	const seen = new Set<string>();
	for (const { pid, command } of parseProcessList(processList)) {
		if (!/(?:^|[\s/])opencode(?:\.exe)?\s/.test(command)) {
			continue;
		}
		const match = /--session[=\s]+(ses_[A-Za-z0-9]+)/.exec(command);
		if (match && !seen.has(match[1])) {
			seen.add(match[1]);
			sessions.push({ id: match[1], pid });
		}
	}
	return sessions;
}

interface IRawAgySession {
	conversation_id?: unknown;
	title?: unknown;
	preview?: unknown;
	workspace_uris?: unknown;
	last_modified_time?: unknown;
	status?: unknown;
	not_fully_idle?: unknown;
	app_data_dir?: unknown;
}

function parseAgyAppDataDir(raw: unknown, fallback: string | undefined): string | undefined {
	const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback?.trim();
	return candidate && /^[A-Za-z0-9._-]+$/.test(candidate) ? candidate : undefined;
}

function normalizeText(value: unknown, max: number): string {
	if (typeof value !== 'string') {
		return '';
	}
	const oneLine = value.replace(/\s+/g, ' ').trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function parseAgyWorkspaceCwd(rawWorkspaceUris: unknown): string | undefined {
	if (typeof rawWorkspaceUris !== 'string' || !rawWorkspaceUris) {
		return undefined;
	}
	let uris: unknown;
	try {
		uris = JSON.parse(rawWorkspaceUris);
	} catch {
		return undefined;
	}
	if (!Array.isArray(uris)) {
		return undefined;
	}
	for (const entry of uris) {
		if (typeof entry !== 'string' || !entry) {
			continue;
		}
		try {
			const uri = URI.parse(entry);
			if (uri.scheme === 'file' && uri.path.length > 1) {
				return uri.path;
			}
		} catch {
			// skip malformed workspace URIs
		}
	}
	return undefined;
}

function parseAgyTimestamp(raw: unknown): number | undefined {
	if (typeof raw === 'number') {
		return raw > 0 ? raw : undefined;
	}
	if (typeof raw !== 'string' || !raw.trim()) {
		return undefined;
	}
	const parsed = Date.parse(raw.trim().replace(' ', 'T'));
	return Number.isNaN(parsed) || parsed <= 0 ? undefined : parsed;
}

/** Rows of Antigravity's `conversation_summaries` table. */
export function parseAgySessions(rows: unknown, defaultAppDataDir?: string): IAgySession[] {
	if (!Array.isArray(rows)) {
		return [];
	}
	const sessions: IAgySession[] = [];
	for (const row of rows as IRawAgySession[]) {
		if (!row || typeof row !== 'object') {
			continue;
		}
		const { conversation_id, title, preview, workspace_uris, last_modified_time, status, not_fully_idle, app_data_dir } = row;
		if (typeof conversation_id !== 'string' || !conversation_id) {
			continue;
		}
		const cwd = parseAgyWorkspaceCwd(workspace_uris);
		if (!cwd) {
			continue;
		}
		const updated = parseAgyTimestamp(last_modified_time);
		if (updated === undefined) {
			continue;
		}
		const normalizedTitle = normalizeText(title, 80);
		const normalizedPreviewTitle = normalizeText(preview, 80);
		const resolvedPreview = normalizeText(preview, 500) || undefined;
		const resolvedTitle = normalizedTitle || normalizedPreviewTitle || normalizeText(conversation_id, 80);
		const busy = status === 'CASCADE_RUN_STATUS_RUNNING' || not_fully_idle === 1 || not_fully_idle === true;
		const appDataDir = parseAgyAppDataDir(app_data_dir, defaultAppDataDir);
		sessions.push({ id: conversation_id, title: resolvedTitle, preview: resolvedPreview, cwd, updated, busy, appDataDir });
	}
	return sessions;
}

/**
 * Merges Antigravity sessions from multiple summary databases, deduplicating by
 * conversation id, keeping the freshest entry, preserving `busy` and `appDataDir`,
 * and sorting newest first.
 */
export function mergeAgySessions(groups: readonly (readonly IAgySession[])[]): IAgySession[] {
	const merged = new Map<string, IAgySession>();
	for (const group of groups) {
		for (const session of group) {
			const existing = merged.get(session.id);
			if (!existing) {
				merged.set(session.id, session);
				continue;
			}
			const busy = existing.busy || session.busy;
			if (session.updated > existing.updated) {
				merged.set(session.id, { ...session, busy, appDataDir: session.appDataDir ?? existing.appDataDir });
			} else if (session.updated === existing.updated && !existing.preview && session.preview) {
				merged.set(session.id, { ...session, busy, appDataDir: session.appDataDir ?? existing.appDataDir });
			} else {
				const appDataDir = existing.appDataDir ?? session.appDataDir;
				if (busy !== existing.busy || appDataDir !== existing.appDataDir) {
					merged.set(session.id, { ...existing, busy, appDataDir });
				}
			}
		}
	}
	return [...merged.values()].sort((a, b) => b.updated - a.updated);
}

/**
 * Antigravity CLI processes found in `ps -axww -o pid=,command=` output: a
 * resumed CLI carries `--conversation`, `--resume`, or `-r` with the conversation id.
 */
export function parseAgyProcesses(processList: string): ISessionProcess[] {
	const sessions: ISessionProcess[] = [];
	const seen = new Set<string>();
	for (const { pid, command } of parseProcessList(processList)) {
		if (!/^\s*(?:\S*[/\\])?agy(?:\.exe)?\s/.test(command)) {
			continue;
		}
		const match = /(?:--conversation|--resume|(?:^|\s)-r)[=\s]+([A-Za-z0-9_-]+)/.exec(command);
		if (match && !seen.has(match[1])) {
			seen.add(match[1]);
			sessions.push({ id: match[1], pid });
		}
	}
	return sessions;
}

/**
 * Live Antigravity conversations extracted from `lsof -Fn +d <presenceDir>`
 * output, matching open `<conversationId>.lock` files to the process holding them.
 */
export function parseAgyPresenceLocks(lsofOutput: string): ISessionProcess[] {
	const sessions: ISessionProcess[] = [];
	const seen = new Set<string>();
	let pid: number | undefined;
	for (const rawLine of lsofOutput.split('\n')) {
		const line = rawLine.trim();
		const pidMatch = /^p(\d+)$/.exec(line);
		if (pidMatch) {
			pid = Number(pidMatch[1]);
			continue;
		}
		const match = /^n.*[/\\]([A-Za-z0-9_-]+)\.lock$/.exec(line);
		if (match && pid !== undefined && !seen.has(match[1])) {
			seen.add(match[1]);
			sessions.push({ id: match[1], pid });
		}
	}
	return sessions;
}
