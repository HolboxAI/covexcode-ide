/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, test } from 'node:test';
import {
	cachedClientSession,
	clientSessionFor,
	isProxyEndpoint,
	resetClientSessionCache,
} from './clientSession';

const NOW = 1_700_000_000_000;

function configDir(token?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'covexcode-session-'));
	if (token !== undefined) {
		fs.writeFileSync(path.join(dir, 'account.token'), token);
	}
	return dir;
}

interface Call {
	url: string;
	init: RequestInit;
}

function fakeFetch(
	calls: Call[],
	reply: () => { ok: boolean; status: number; json: () => Promise<unknown> },
): typeof fetch {
	return (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return reply();
	}) as unknown as typeof fetch;
}

beforeEach(() => resetClientSessionCache());

test('only the Covexcode proxy endpoints get a session', () => {
	assert.equal(isProxyEndpoint('https://llm.covexcode.com/v1'), true);
	assert.equal(isProxyEndpoint('https://LLM.COVEXCODE.COM/v1'), true);
	assert.equal(isProxyEndpoint('http://llm.boxcode.sh/v1'), true);
	assert.equal(isProxyEndpoint('https://api.deepseek.com'), false);
	assert.equal(isProxyEndpoint(''), false);
});

test('exchanges the device token once and serves the cached JWT', async () => {
	const dir = configDir('device-token');
	const calls: Call[] = [];
	const impl = fakeFetch(calls, () => ({
		ok: true,
		status: 200,
		json: async () => ({ session: 'jwt-1', expires_at: 1_800_000_000 }),
	}));
	const options = { configDir: dir, authBase: 'https://site.test', fetchImpl: impl, now: () => NOW };

	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', options), 'jwt-1');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, 'https://site.test/api/auth/device/token');
	const headers = calls[0].init.headers as Record<string, string>;
	assert.equal(headers.Authorization, 'Bearer device-token');

	assert.equal(cachedClientSession('https://llm.covexcode.com/v1', NOW), 'jwt-1');
	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', options), 'jwt-1');
	assert.equal(calls.length, 1);
});

test('refreshes shortly before expiry', async () => {
	const dir = configDir('device-token');
	const calls: Call[] = [];
	let n = 0;
	const impl = fakeFetch(calls, () => {
		n += 1;
		return {
			ok: true,
			status: 200,
			json: async () => ({ session: `jwt-${n}`, expires_at: 1_800_000_000 }),
		};
	});
	const options = { configDir: dir, authBase: 'https://site.test', fetchImpl: impl, now: () => NOW };

	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', options), 'jwt-1');
	// 60 seconds before the 1.8e12 ms expiry the cache is no longer fresh.
	const late = { ...options, now: () => 1_800_000_000_000 - 60_000 };
	assert.equal(cachedClientSession('https://llm.covexcode.com/v1', late.now()), undefined);
	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', late), 'jwt-2');
	assert.equal(calls.length, 2);
});

test('a failed exchange backs off instead of retrying every keystroke', async () => {
	const dir = configDir('device-token');
	const calls: Call[] = [];
	const impl = fakeFetch(calls, () => ({
		ok: false,
		status: 503,
		json: async () => ({ error: 'client sessions are disabled' }),
	}));
	const options = { configDir: dir, authBase: 'https://site.test', fetchImpl: impl, now: () => NOW };

	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', options), undefined);
	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', options), undefined);
	assert.equal(calls.length, 1);
});

test('no device token or a non-proxy endpoint means no request', async () => {
	const calls: Call[] = [];
	const impl = fakeFetch(calls, () => ({
		ok: true,
		status: 200,
		json: async () => ({ session: 'jwt' }),
	}));

	assert.equal(await clientSessionFor('https://llm.covexcode.com/v1', {
		configDir: configDir(),
		authBase: 'https://site.test',
		fetchImpl: impl,
		now: () => NOW,
	}), undefined);
	assert.equal(await clientSessionFor('https://api.deepseek.com', {
		configDir: configDir('device-token'),
		authBase: 'https://site.test',
		fetchImpl: impl,
		now: () => NOW,
	}), undefined);
	assert.equal(calls.length, 0);
});
