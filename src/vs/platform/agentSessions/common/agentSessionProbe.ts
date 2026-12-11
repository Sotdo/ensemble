/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../instantiation/common/instantiation.js';

export const AGENT_SESSION_PROBE_CHANNEL = 'agentSessionProbe';

export const IAgentSessionProbeService = createDecorator<IAgentSessionProbeService>('agentSessionProbeService');

export interface IAgentSessionProbeService {

	readonly _serviceBrand: undefined;

	/**
	 * Runs `claude agents --json` and resolves its stdout, or `''` when the CLI
	 * or its answer is unavailable. The registry files Claude writes do not say
	 * whether a session waits on the user (permission prompt or question); this
	 * query does.
	 */
	runAgentsJson(): Promise<string>;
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
