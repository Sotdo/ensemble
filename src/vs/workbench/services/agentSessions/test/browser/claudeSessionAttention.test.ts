/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { classifyTransition, IClaudeLiveSnapshot } from '../../browser/claudeSessionAttention.js';

suite('ClaudeSessionAttention', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('classifies live-state transitions', () => {
		const cases: [string, IClaudeLiveSnapshot | undefined, IClaudeLiveSnapshot][] = [
			['a new session is not announced', undefined, { status: 'busy' }],
			['a finished turn is announced', { status: 'busy' }, { status: 'idle' }],
			['still working is silent', { status: 'busy' }, { status: 'busy' }],
			['a new turn is silent', { status: 'idle' }, { status: 'busy' }],
			['waiting without a reason is announced', { status: 'busy' }, { status: 'waiting' }],
			['the same waiting reason is not repeated', { status: 'waiting', waitingFor: 'permission' }, { status: 'waiting', waitingFor: 'permission' }],
			['a new waiting reason is announced', { status: 'waiting', waitingFor: 'permission' }, { status: 'waiting', waitingFor: 'question' }],
		];

		assert.deepStrictEqual(cases.map(([, previous, state]) => classifyTransition(previous, state)), [
			undefined,
			'finished',
			undefined,
			undefined,
			'needsInput',
			undefined,
			'needsInput',
		]);
	});
});
