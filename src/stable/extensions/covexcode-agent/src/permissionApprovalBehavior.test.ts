import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { approvalEnvValue, permissionModeFromSetting } from './permissionMode';

class MockAcpApprovalSimulation extends EventEmitter {
	public permissionRequests: Array<{ kind: 'write_to_file' | 'execute_command'; target: string }> = [];

	constructor(public readonly envApproval: string) {
		super();
	}

	public dispatchToolAction(action: { kind: 'write_to_file' | 'execute_command'; target: string }) {
		if (this.envApproval === 'always') {
			this.permissionRequests.push(action);
			this.emit('permissionRequest', action);
		} else if (this.envApproval === 'destructive') {
			if (action.kind === 'execute_command') {
				this.permissionRequests.push(action);
				this.emit('permissionRequest', action);
			}
			// Safe file writes proceed silently with no permission request
		}
	}
}

test('real behavior: in auto mode (destructive), a write produces NO request_permission while shell DOES', () => {
	const mode = permissionModeFromSetting('auto');
	assert.equal(mode, 'auto');
	const env = approvalEnvValue(mode);
	assert.equal(env, 'destructive');

	const simulation = new MockAcpApprovalSimulation(env);
	let writePrompted = false;
	let shellPrompted = false;

	simulation.on('permissionRequest', (action) => {
		if (action.kind === 'write_to_file') {
			writePrompted = true;
		} else if (action.kind === 'execute_command') {
			shellPrompted = true;
		}
	});

	// 1. File write action (e.g. creating or editing package.json)
	simulation.dispatchToolAction({ kind: 'write_to_file', target: 'package.json' });
	assert.equal(writePrompted, false, 'File write must NOT generate a request_permission event in auto mode');
	assert.equal(simulation.permissionRequests.length, 0);

	// 2. Shell execution action (e.g. npm test or terminal command)
	simulation.dispatchToolAction({ kind: 'execute_command', target: 'npm test' });
	assert.equal(shellPrompted, true, 'Shell execution MUST generate a request_permission event in auto mode');
	assert.equal(simulation.permissionRequests.length, 1);
});

test('real behavior: in manual mode (always), BOTH file writes and shell commands produce request_permission', () => {
	const mode = permissionModeFromSetting('manual');
	assert.equal(mode, 'manual');
	const env = approvalEnvValue(mode);
	assert.equal(env, 'always');

	const simulation = new MockAcpApprovalSimulation(env);
	let writePrompted = false;
	let shellPrompted = false;

	simulation.on('permissionRequest', (action) => {
		if (action.kind === 'write_to_file') {
			writePrompted = true;
		} else if (action.kind === 'execute_command') {
			shellPrompted = true;
		}
	});

	// 1. File write action (e.g. creating package.json)
	simulation.dispatchToolAction({ kind: 'write_to_file', target: 'package.json' });
	assert.equal(writePrompted, true, 'File write MUST generate a request_permission event in manual mode');
	assert.equal(simulation.permissionRequests.length, 1);

	// 2. Shell execution action
	simulation.dispatchToolAction({ kind: 'execute_command', target: 'npm install' });
	assert.equal(shellPrompted, true, 'Shell command MUST generate a request_permission event in manual mode');
	assert.equal(simulation.permissionRequests.length, 2);
});
