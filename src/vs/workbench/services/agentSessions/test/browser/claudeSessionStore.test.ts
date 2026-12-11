/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { parseClaudeTranscript } from '../../browser/claudeSessionStore.js';

suite('ClaudeSessionStore', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('reads title, worktree branch and the last exchange', () => {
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
});
