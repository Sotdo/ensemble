/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { parseClaudeTranscript, parseCodexTranscript, parsePiTranscript } from '../../browser/agentSessionStore.js';

suite('AgentSessionStore', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('reads title, worktree branch and the last exchange from a Claude transcript', () => {
		const content = [
			{ type: 'user', cwd: '/repo/wt', gitBranch: 'feature/x', message: { content: 'first question' } },
			{ type: 'user', cwd: '/repo/wt', gitBranch: 'feature/x', isMeta: true, message: { content: 'internal prompt' } },
			{ type: 'assistant', cwd: '/repo/wt', gitBranch: 'feature/x', message: { content: [{ type: 'text', text: 'first answer' }] } },
			{ type: 'user', cwd: '/repo/wt', gitBranch: 'feature/x', message: { content: [{ type: 'tool_result', text: 'ignored' }, { type: 'text', text: 'second question' }] } },
			{ type: 'assistant', cwd: '/repo/wt', gitBranch: 'feature/x', message: { content: [{ type: 'text', text: 'second answer' }] } },
			{ type: 'ai-title', aiTitle: 'Named session' },
		].map(line => JSON.stringify(line)).join('\n');

		assert.deepStrictEqual(parseClaudeTranscript(content, 'abcd-1234'), {
			cwd: '/repo/wt',
			title: 'Named session',
			branch: 'feature/x',
			lastAsk: 'second question',
			lastReply: 'second answer',
		});
	});

	test('falls back to the first user prompt when there is no AI title', () => {
		const content = [
			{ type: 'user', cwd: '/repo/wt', isMeta: true, message: { content: 'internal prompt' } },
			{ type: 'user', cwd: '/repo/wt', message: { content: 'first question' } },
		].map(line => JSON.stringify(line)).join('\n');

		assert.deepStrictEqual(parseClaudeTranscript(content, 'abcd-1234'), {
			cwd: '/repo/wt',
			title: 'first question',
			branch: undefined,
			lastAsk: 'first question',
			lastReply: undefined,
		});
	});

	test('reads id, cwd and the last exchange from a Codex rollout', () => {
		const content = [
			{ type: 'session_meta', payload: { id: 'codex-session-id', cwd: '/repo/wt' } },
			{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>ignored' }] } },
			{ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first answer' }] } },
			{ type: 'event_msg', payload: { type: 'user_message', message: 'first question' } },
			{ type: 'event_msg', payload: { type: 'agent_message', message: 'first answer' } },
			{ type: 'event_msg', payload: { type: 'user_message', message: 'second question' } },
			{ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second answer' }] } },
		].map(line => JSON.stringify(line)).join('\n');

		assert.deepStrictEqual(parseCodexTranscript(content, 'rollout-2026-01-01-codex-session-id'), {
			sessionId: 'codex-session-id',
			cwd: '/repo/wt',
			title: 'first question',
			branch: undefined,
			lastAsk: 'second question',
			lastReply: 'second answer',
		});
	});

	test('reads id, cwd and the last exchange from a Pi session', () => {
		const content = [
			{ type: 'session', version: 3, id: 'pi-session-id', cwd: '/repo/wt' },
			{ type: 'message', message: { role: 'user', content: 'first question' } },
			{ type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'ignored' }, { type: 'text', text: 'first answer' }] } },
			{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'second question' }] } },
			{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] } },
		].map(line => JSON.stringify(line)).join('\n');

		assert.deepStrictEqual(parsePiTranscript(content, '2026-01-01T00-00-00_pi-session-id'), {
			sessionId: 'pi-session-id',
			cwd: '/repo/wt',
			title: 'first question',
			branch: undefined,
			lastAsk: 'second question',
			lastReply: 'second answer',
		});
	});
});
