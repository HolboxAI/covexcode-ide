import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PreEditSnapshotStore } from './preEditSnapshotStore';

function fakeHost() {
	const state = new Map<string, unknown>();
	return {
		state,
		getWorkspaceRoots: () => [],
		getWorkspaceState: <T>(key: string) => state.get(key) as T | undefined,
		updateWorkspaceState: async (key: string, value: unknown) => {
			if (value === undefined) state.delete(key);
			else state.set(key, value);
		},
	};
}

test('captures a file once and restores the content from persisted state', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'covex-snap-'));
	const file = join(dir, 'a.txt');
	writeFileSync(file, 'hello');

	const host = fakeHost();
	const store = new PreEditSnapshotStore(host);
	assert.equal(await store.captureIfNeeded('res1', file, 'a.txt'), true);
	assert.equal(await store.captureIfNeeded('res1', file, 'a.txt'), false);

	const snap = store.getSnapshot('res1', 'a.txt');
	assert.equal(snap?.existedBefore, true);
	assert.equal(Buffer.from(snap?.contentBase64 ?? '', 'base64').toString('utf8'), 'hello');

	// A fresh store over the same workspace state sees the persisted snapshot.
	const reopened = new PreEditSnapshotStore(host);
	assert.equal(reopened.getSnapshot('res1', 'a.txt')?.existedBefore, true);

	await reopened.clear('res1');
	assert.equal(reopened.getSnapshot('res1', 'a.txt'), undefined);
	rmSync(dir, { recursive: true, force: true });
});

test('oversized files are recorded without content', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'covex-snap-'));
	const file = join(dir, 'big.bin');
	writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 97));

	const store = new PreEditSnapshotStore(fakeHost());
	assert.equal(await store.captureIfNeeded('res1', file, 'big.bin'), true);
	const snap = store.getSnapshot('res1', 'big.bin');
	assert.equal(snap?.existedBefore, true);
	assert.equal(snap?.contentBase64, undefined);
	rmSync(dir, { recursive: true, force: true });
});

test('a missing file is recorded as not existing', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'covex-snap-'));
	const store = new PreEditSnapshotStore(fakeHost());
	assert.equal(await store.captureIfNeeded('res1', join(dir, 'missing.txt'), 'missing.txt'), true);
	assert.equal(store.getSnapshot('res1', 'missing.txt')?.existedBefore, false);
	rmSync(dir, { recursive: true, force: true });
});
