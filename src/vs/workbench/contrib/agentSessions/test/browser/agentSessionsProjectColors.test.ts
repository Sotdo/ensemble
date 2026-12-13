/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { nextProjectColor, PROJECT_COLORS } from '../../browser/agentSessionsProjectColors.js';

suite('AgentSessionsProjectColors', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('prefers an unused color', () => {
		assert.strictEqual(nextProjectColor([], [], 0), 0);
		assert.strictEqual(nextProjectColor([0, 1], [], 0), 2);
		assert.strictEqual(nextProjectColor([0, 1], [], 1), 2);
	});

	test('keeps adjacent projects apart once every color is used', () => {
		assert.ok(PROJECT_COLORS.length >= 3);
		const all = PROJECT_COLORS.map((_, index) => index);
		for (let start = 0; start < PROJECT_COLORS.length; start++) {
			for (let left = 0; left < PROJECT_COLORS.length; left++) {
				for (let right = 0; right < PROJECT_COLORS.length; right++) {
					const color = nextProjectColor(all, [left, right], start);
					assert.notStrictEqual(color, left);
					assert.notStrictEqual(color, right);
				}
			}
		}
	});
});
