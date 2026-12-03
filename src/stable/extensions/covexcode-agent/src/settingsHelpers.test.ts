/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionStore, type PermissionRule } from './permissionStore';
import {
	filterAlwaysRules,
	getAlwaysPermissionRules,
	maskApiKey,
	revokePermissionRuleById,
	serializeRule,
} from './settingsHelpers';

function makeRule(overrides: Partial<PermissionRule> = {}): PermissionRule {
	return {
		kind: 'execute',
		match: 'exact',
		pattern: 'npm test',
		decision: 'allow',
		createdAt: '2026-12-03T10:00:00.000Z',
		source: 'user',
		scope: 'always',
		...overrides,
	};
}

test('getAlwaysPermissionRules returns only always-scoped rules', () => {
	const store = new PermissionStore([
		makeRule({ pattern: 'npm test', scope: 'always' }),
		makeRule({ pattern: 'git status', scope: 'session' }),
		makeRule({ pattern: 'ls -la', scope: 'turn', turnId: 't1' }),
		makeRule({ pattern: 'cat README.md', scope: 'once' }),
		makeRule({ pattern: 'echo hi', scope: undefined }),
	]);

	const filtered = filterAlwaysRules(store.list());
	assert.equal(filtered.length, 1);
	assert.equal(filtered[0].pattern, 'npm test');

	const serialized = getAlwaysPermissionRules(store);
	assert.equal(serialized.length, 1);
	assert.equal(serialized[0].pattern, 'npm test');
	assert.equal(serialized[0].kind, 'execute');
});

test('serializeRule preserves Windows backslash patterns intact', () => {
	const rule = makeRule({ kind: 'edit', pattern: 'C:\\Users\\krish\\repo\\file.ts' });
	const serialized = serializeRule(rule);
	assert.equal(serialized.pattern, 'C:\\Users\\krish\\repo\\file.ts');
});

test('revokePermissionRuleById removes matching always rule from store', () => {
	const alwaysRule = makeRule({ pattern: 'npm run build', scope: 'always' });
	const sessionRule = makeRule({ pattern: 'git diff', scope: 'session' });
	const store = new PermissionStore([alwaysRule, sessionRule]);

	const id = serializeRule(alwaysRule).id;
	assert.equal(revokePermissionRuleById(store, id), true);
	assert.equal(getAlwaysPermissionRules(store).length, 0);
	assert.equal(store.list().length, 1);
	assert.equal(revokePermissionRuleById(store, id), false);
});

test('maskApiKey shows only last 4 characters', () => {
	assert.equal(maskApiKey(undefined), '');
	assert.equal(maskApiKey(''), '');
	assert.equal(maskApiKey('abc'), '••••');
	assert.equal(maskApiKey('sk-1234567890abcd'), '••••abcd');
});
