/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const ISessionWorkspaceMountService = createDecorator<ISessionWorkspaceMountService>('sessionWorkspaceMountService');

/**
 * Points the window's workspace at a session's worktree without reloading the window.
 */
export interface ISessionWorkspaceMountService {
	readonly _serviceBrand: undefined;

	mountWorkspace(folder: URI): Promise<void>;
}
