/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';
import { ColorDefaults, registerColor } from '../../../../platform/theme/common/colorRegistry.js';

/**
 * Colors that tell projects apart in the Agent Sessions view. Each hue has a
 * light and a dark variant so it stays readable on either background.
 */
const PROJECT_COLOR_DEFAULTS: readonly ColorDefaults[] = [
	{ dark: '#E8A15C', light: '#B56A16', hcDark: '#F2B878', hcLight: '#8A4B00' }, // amber
	{ dark: '#6FB3F2', light: '#1F6FBF', hcDark: '#8CC8FF', hcLight: '#0F4C8A' }, // blue
	{ dark: '#6FD39B', light: '#1E7F4F', hcDark: '#8CE8B4', hcLight: '#0F5C37' }, // green
	{ dark: '#C79BF2', light: '#7A3FB0', hcDark: '#D9B8FF', hcLight: '#5A2A8A' }, // purple
	{ dark: '#F29BB5', light: '#B23B63', hcDark: '#FFB8CC', hcLight: '#8A2547' }, // pink
	{ dark: '#5CCFD6', light: '#127C82', hcDark: '#7FE8EE', hcLight: '#0A5A5E' }, // teal
	{ dark: '#E88A82', light: '#B33A30', hcDark: '#FFA69E', hcLight: '#8A211A' }, // red
	{ dark: '#D6C95C', light: '#7A6A00', hcDark: '#EDE180', hcLight: '#5C4F00' }, // yellow
];

export const PROJECT_COLORS: readonly string[] = PROJECT_COLOR_DEFAULTS.map((defaults, index) =>
	registerColor(`agentSessions.projectColor.${index}`, defaults, localize('agentSessions.projectColorDescription', "Color used for project icons in the Agent Sessions view ({0}).", index + 1)));

/**
 * Picks the color of a newly added project. An unused color wins; once every
 * color is taken, pick one that differs from both adjacent projects.
 */
export function nextProjectColor(usedColors: readonly number[], neighborColors: readonly number[], start: number): number {
	const used = new Set(usedColors);
	for (let offset = 0; offset < PROJECT_COLORS.length; offset++) {
		const candidate = (start + offset) % PROJECT_COLORS.length;
		if (!used.has(candidate)) {
			return candidate;
		}
	}
	const neighbors = new Set(neighborColors);
	for (let offset = 0; offset < PROJECT_COLORS.length; offset++) {
		const candidate = (start + offset) % PROJECT_COLORS.length;
		if (!neighbors.has(candidate)) {
			return candidate;
		}
	}
	return start % PROJECT_COLORS.length;
}
