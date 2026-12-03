/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { PermissionStore, type PermissionRule } from './permissionStore';

export interface SerializedPermissionRule {
	readonly id: string;
	readonly kind: string;
	readonly match: string;
	readonly pattern: string;
	readonly decision: string;
	readonly createdAt: string;
}

/**
 * Masks an API key, showing only the last 4 characters when long enough.
 */
export function maskApiKey(apiKey: string | undefined): string {
	const trimmed = (apiKey ?? '').trim();
	if (!trimmed) {
		return '';
	}
	if (trimmed.length <= 4) {
		return '••••';
	}
	return `••••${trimmed.slice(-4)}`;
}

/**
 * Returns only rules with `scope === 'always'`.
 */
export function filterAlwaysRules(rules: readonly PermissionRule[]): PermissionRule[] {
	return rules.filter(rule => rule.scope === 'always');
}

function ruleIdFor(rule: PermissionRule): string {
	return `${rule.kind}\0${rule.match}\0${rule.pattern}\0${rule.decision}`;
}

/**
 * Converts a PermissionRule into a plain JSON-safe object for the settings webview.
 */
export function serializeRule(rule: PermissionRule): SerializedPermissionRule {
	return {
		id: ruleIdFor(rule),
		kind: rule.kind || 'any',
		match: rule.match,
		pattern: rule.pattern,
		decision: rule.decision,
		createdAt: rule.createdAt,
	};
}

/**
 * Extracts and serializes only `always`-scoped rules from a PermissionStore.
 */
export function getAlwaysPermissionRules(store: PermissionStore): SerializedPermissionRule[] {
	return filterAlwaysRules(store.list()).map(serializeRule);
}

/**
 * Removes the rule matching `ruleId` from `store`. Returns true if removed.
 */
export function revokePermissionRuleById(store: PermissionStore, ruleId: string): boolean {
	const rules = store.list();
	const index = rules.findIndex(rule => ruleIdFor(rule) === ruleId);
	if (index < 0) {
		return false;
	}
	return store.removeAt(index) !== undefined;
}
