/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../instantiation/common/instantiation.js';

export const AGENT_SESSION_PROBE_CHANNEL = 'agentSessionProbe';

export const IAgentSessionProbeService = createDecorator<IAgentSessionProbeService>('agentSessionProbeService');

// opencode scopes `session list` to the current project, so read its store directly for every project on the machine
export const OPENCODE_QUERY = `SELECT id, COALESCE(NULLIF(title, ''), slug) AS title, directory, time_updated, time_busy, time_idle FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 200`;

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
	 * Session ids of opencode TUIs running on the window's machine, read from
	 * the process list. Empty where listing processes is unavailable.
	 */
	readOpencodeProcessSessionIds(): Promise<readonly string[]>;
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

/**
 * Session ids of opencode TUIs found in `ps` output: a TUI is launched as
 * `opencode --session <id>`, so the id lives in the process command line.
 */
export function parseOpencodeProcessSessionIds(processList: string): string[] {
	const ids = new Set<string>();
	for (const line of processList.split('\n')) {
		if (!/(?:^|[\s/])opencode(?:\.exe)?\s/.test(line)) {
			continue;
		}
		const match = /--session[=\s]+(ses_[A-Za-z0-9]+)/.exec(line);
		if (match) {
			ids.add(match[1]);
		}
	}
	return [...ids];
}
