/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import test from 'node:test';
import type { TeammateView } from './acpClient';
import { buildManagerSections, teammateState, type ManagerInput } from './managerModel';

const CAPS = { subagents: true, teammates: true, tasks: true, mailbox: true };

function input(overrides: Partial<ManagerInput> = {}): ManagerInput {
	return {
		connected: true,
		capabilities: CAPS,
		running: [],
		teammates: [],
		tasks: [],
		agents: [],
		messages: [],
		...overrides,
	};
}

function job(overrides: Partial<TeammateView> = {}): TeammateView {
	return {
		id: 't1',
		name: 'researcher',
		task: 'find the callers',
		running: false,
		has_report: false,
		elapsed_secs: 12,
		pid: 1,
		remote: false,
		interrupted: false,
		...overrides,
	};
}

test('a disconnected manager names the missing prerequisite', () => {
	const sections = buildManagerSections(input({ connected: false, hint: 'Send a chat message.' }));
	assert.equal(sections.length, 1);
	assert.equal(sections[0].kind, 'section');
	assert.equal(sections[0].children?.[0].label, 'Not connected');
	assert.equal(sections[0].children?.[0].description, 'Send a chat message.');
});

test('teammate state is terminal-first', () => {
	assert.equal(teammateState(job({ interrupted: true, running: true, has_report: true })), 'interrupted');
	assert.equal(teammateState(job({ running: true, has_report: true })), 'running');
	assert.equal(teammateState(job({ has_report: true })), 'finished');
	assert.equal(teammateState(job()), 'stopped');
});

test('teammates group carries the job id, state and report flag', () => {
	const sections = buildManagerSections(input({
		teammates: [
			job({ id: 'a', name: 'worker', running: true, elapsed_secs: 5 }),
			job({ id: 'b', name: 'reviewer', has_report: true }),
			job({ id: 'c', name: 'old', interrupted: true }),
		],
	}));
	const teammates = sections.find(section => section.id === 'teammates');
	assert.ok(teammates);
	assert.equal(teammates.children?.length, 3);
	const [running, finished, interrupted] = teammates.children ?? [];
	assert.equal(running.kind, 'teammate');
	assert.equal(running.teammateId, 'a');
	assert.equal(running.teammateState, 'running');
	assert.equal(running.description, 'running · 5s');
	assert.equal(finished.hasReport, true);
	assert.equal(finished.teammateState, 'finished');
	assert.equal(interrupted.teammateState, 'interrupted');
});

test('tasks keep status, owner and dependencies', () => {
	const sections = buildManagerSections(input({
		tasks: [{
			id: '2', title: 'wire the panel', description: 'make it visible', paths: [],
			depends_on: ['1'], status: 'in_progress', owner: 'worker', note: 'half done',
		}],
	}));
	const tasks = sections.find(section => section.id === 'tasks');
	assert.ok(tasks);
	const task = tasks.children?.[0];
	assert.equal(task?.kind, 'task');
	assert.equal(task?.description, 'in progress · worker · after 1');
	assert.equal(task?.taskStatus, 'in_progress');
	assert.match(task?.tooltip ?? '', /make it visible/);
	assert.match(task?.tooltip ?? '', /half done/);
});

test('agent types show whether they write in a worktree', () => {
	const sections = buildManagerSections(input({
		agents: [
			{ name: 'explore', description: 'read', prompt: 'look', writes: false },
			{ name: 'worker', description: 'write', prompt: 'edit', writes: true, verify: 'cargo test' },
		],
	}));
	const agents = sections.find(section => section.id === 'agents');
	assert.ok(agents);
	assert.equal(agents.children?.[0].description, 'read-only');
	assert.equal(agents.children?.[1].description, 'writes · worktree');
	assert.match(agents.children?.[1].tooltip ?? '', /cargo test/);
});

test('empty registries still get a group with a hint', () => {
	const sections = buildManagerSections(input());
	const teammates = sections.find(section => section.id === 'teammates');
	assert.equal(teammates?.children?.[0].label, 'No teammate jobs');
});

test('a registry failure is surfaced without hiding the rest', () => {
	const sections = buildManagerSections(input({
		error: 'method not found',
		tasks: [{
			id: '1', title: 't', description: '', paths: [], depends_on: [],
			status: 'pending', owner: null, note: null,
		}],
	}));
	assert.equal(sections[0].id, 'problem');
	assert.equal(sections[0].children?.[0].description, 'method not found');
	assert.ok(sections.some(section => section.id === 'tasks'));
});

test('an agent without the registry says so instead of showing empty groups', () => {
	const sections = buildManagerSections(input({
		capabilities: { subagents: false, teammates: false, tasks: false, mailbox: false },
	}));
	assert.equal(sections.length, 1);
	assert.equal(sections[0].children?.[0].label, 'This covexcode build has no multi-agent registry');
});

test('mailbox rows use the first body line', () => {
	const sections = buildManagerSections(input({
		messages: [{ id: 7, from: 'worker', to: 'lead', body: 'first line\nsecond line', at: '2026-11-30T00:00:00Z', read_by: [] }],
	}));
	const inbox = sections.find(section => section.id === 'mailbox');
	assert.ok(inbox);
	assert.equal(inbox.children?.[0].label, 'worker: first line');
	assert.equal(inbox.children?.[0].tooltip, 'first line\nsecond line');
});

test('live running agents appear even without persisted capabilities', () => {
	const sections = buildManagerSections(input({
		capabilities: { subagents: false, teammates: false, tasks: false, mailbox: false },
		running: [{ id: 'teammate-1', title: 'scout', state: 'running', lastStep: 'grep (round 2)' }],
	}));
	const running = sections.find(section => section.id === 'running');
	assert.ok(running);
	assert.equal(running.children?.[0].description, 'grep (round 2)');
});
