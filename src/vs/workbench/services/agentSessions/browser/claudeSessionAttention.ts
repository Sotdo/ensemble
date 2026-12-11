/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IHostService } from '../../host/browser/host.js';
import { ClaudeSessionStore } from './claudeSessionStore.js';

export interface IClaudeLiveSnapshot {
	readonly name?: string;
	readonly status: string;
	readonly waitingFor?: string;
}

export type ClaudeSessionNotification = 'needsInput' | 'finished';

/**
 * The notification a live-state transition calls for, if any. A session that
 * newly appears is not a transition; a repeat of the same waiting reason is
 * not new either.
 */
export function classifyTransition(previous: IClaudeLiveSnapshot | undefined, state: IClaudeLiveSnapshot): ClaudeSessionNotification | undefined {
	if (!previous) {
		return undefined;
	}
	const needsInput = state.waitingFor || state.status === 'waiting';
	if (needsInput) {
		const wasWaiting = previous.status === 'waiting' || previous.waitingFor;
		return !wasWaiting || previous.waitingFor !== state.waitingFor ? 'needsInput' : undefined;
	}
	return previous.status === 'busy' && state.status !== 'busy' ? 'finished' : undefined;
}

interface IPendingNotification {
	readonly id: string;
	readonly message: string;
}

/**
 * Announces when a Claude session finishes a turn or starts waiting for the
 * user. The first check only primes the previous states, so starting the
 * window does not replay old notifications.
 */
export class ClaudeSessionAttention {

	private previous: Map<string, IClaudeLiveSnapshot> | undefined;

	constructor(
		private readonly store: ClaudeSessionStore,
		@INotificationService private readonly notificationService: INotificationService,
		@IHostService private readonly hostService: IHostService,
		@ICommandService private readonly commandService: ICommandService,
	) { }

	async check(): Promise<void> {
		const live = await this.store.getLiveSessions();
		const pending: IPendingNotification[] = [];
		for (const [id, state] of live) {
			const name = state.name ?? id.slice(0, 8);
			switch (classifyTransition(this.previous?.get(id), state)) {
				case 'needsInput':
					// rare and important enough to announce even while the window is focused
					pending.push({
						id,
						message: state.waitingFor
							? localize('agentSessions.needsInputWithReason', "{0} needs your input: {1}", name, state.waitingFor)
							: localize('agentSessions.needsInput', "{0} needs your input", name),
					});
					break;
				case 'finished':
					// a finished turn is only worth a toast when the window is in the background
					if (!this.hostService.hasFocus) {
						pending.push({ id, message: localize('agentSessions.finished', "{0} finished", name) });
					}
					break;
			}
		}
		this.previous = new Map(live);
		if (!pending.length) {
			return;
		}

		const sessions = new Map((await this.store.scan()).map(session => [session.id, session]));
		for (const { id, message } of pending) {
			const session = sessions.get(id);
			this.notificationService.notify({
				severity: Severity.Info,
				message,
				actions: session ? {
					primary: [{
						id: 'agentSessions.openSession',
						label: localize('agentSessions.open', "Open"),
						tooltip: '',
						class: undefined,
						enabled: true,
						run: () => void this.commandService.executeCommand('agentSessions.openSession', session),
					}],
				} : undefined,
			});
		}
	}
}
