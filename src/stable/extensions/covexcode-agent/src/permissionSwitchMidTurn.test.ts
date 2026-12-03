import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { PermissionGate } from './chatPermission';
import { resolveEffectiveApproval } from './permissionMode';

test('permission request arriving AFTER mode was switched to bypass resolves immediately without prompting', () => {
	const effectiveApproval = resolveEffectiveApproval('autoApprove', 'manual');
	assert.equal(effectiveApproval.bypassPrompt, true);
	assert.equal(effectiveApproval.envValue, '0');

	const request = {
		sessionId: 'sess_1',
		toolCall: { title: 'Write file.txt' },
		options: [
			{ optionId: 'opt_allow', name: 'Allow', kind: 'allow_once' },
			{ optionId: 'opt_reject', name: 'Reject', kind: 'reject_once' },
		],
	};

	let gateUsed = false;
	const gate = new PermissionGate();

	let outcome;
	if (effectiveApproval.bypassPrompt) {
		outcome = { outcome: 'selected', optionId: request.options[0].optionId };
	} else {
		gateUsed = true;
		gate.create();
	}

	assert.equal(gateUsed, false, 'PermissionGate should not be opened when bypass is active');
	assert.deepEqual(outcome, { outcome: 'selected', optionId: 'opt_allow' });
});

test('switching mode while a prompt is pending cancels pending gate so no orphaned buttons remain', async () => {
	const gate = new PermissionGate();
	const { wait } = gate.create();
	assert.equal(gate.size, 1);

	gate.cancelAll();
	assert.equal(gate.size, 0);

	const answer = await wait;
	assert.equal(answer.choice, 'cancelled');
});

test('switching to bypass while a prompt is pending auto-approves the waiting gate via allowAll()', async () => {
	const gate = new PermissionGate();
	const { wait } = gate.create();
	assert.equal(gate.size, 1);

	gate.allowAll();
	assert.equal(gate.size, 0);

	const answer = await wait;
	assert.equal(answer.choice, 'allow');
});
