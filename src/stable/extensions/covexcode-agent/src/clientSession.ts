/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Site-issued client-session JWTs for direct proxy calls (inline completion).
 *
 * Chat goes through the agent, which fetches this header itself; the
 * tab-completion provider speaks to the proxy directly, so it needs the same
 * `X-Covexcode-Session` JWT. The token exchange is best-effort: no device
 * session, an older site, or an unreachable site yields no header and the
 * request goes out key-only exactly as before.
 */

import * as fs from 'node:fs';
import { accountTokenPath, authBaseUrl } from './accountLogin';

export const CLIENT_SESSION_HEADER = 'X-Covexcode-Session';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 4 * 1000;

interface SessionState {
	session?: string;
	expiresAt: number;
	attemptedAt: number;
	failed: boolean;
}

let state: SessionState = { expiresAt: 0, attemptedAt: 0, failed: false };

export interface ClientSessionOptions {
	configDir?: string;
	authBase?: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

/** True only for the Covexcode LLM proxy hosts; never send the account credential elsewhere. */
export function isProxyEndpoint(endpoint: string): boolean {
	const lower = (endpoint ?? '').toLowerCase();
	return lower.includes('llm.covexcode.com') || lower.includes('llm.boxcode.sh');
}

/** Test hook: forget the cached JWT and any failure backoff. */
export function resetClientSessionCache(): void {
	state = { expiresAt: 0, attemptedAt: 0, failed: false };
}

/** The cached JWT when it is still comfortably valid; never performs I/O. */
export function cachedClientSession(endpoint: string, now: number = Date.now()): string | undefined {
	if (!isProxyEndpoint(endpoint)) {
		return undefined;
	}
	if (state.session && state.expiresAt > now + REFRESH_MARGIN_MS) {
		return state.session;
	}
	return undefined;
}

/**
 * Start refreshing the session in the background. Inline completion must not
 * wait on the site, so the caller reads `cachedClientSession` now and this
 * fills the cache for the next keystroke.
 */
export function warmClientSession(endpoint: string, options: ClientSessionOptions = {}): void {
	if (!isProxyEndpoint(endpoint)) {
		return;
	}
	void clientSessionFor(endpoint, options);
}

/** Exchange the device session token for a JWT, refreshing shortly before expiry. */
export async function clientSessionFor(
	endpoint: string,
	options: ClientSessionOptions = {},
): Promise<string | undefined> {
	if (!isProxyEndpoint(endpoint)) {
		return undefined;
	}
	const now = options.now ? options.now() : Date.now();
	if (state.session && state.expiresAt > now + REFRESH_MARGIN_MS) {
		return state.session;
	}
	if (state.failed && state.attemptedAt + FAILURE_BACKOFF_MS > now) {
		return undefined;
	}

	let token = '';
	try {
		token = fs.readFileSync(accountTokenPath(options.configDir), 'utf8').trim();
	} catch {
		return undefined;
	}
	if (!token) {
		return undefined;
	}

	const fetchImpl = options.fetchImpl ?? fetch;
	const authBase = (options.authBase ?? authBaseUrl()).replace(/\/+$/, '');
	const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
		? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		: undefined;
	try {
		const res = await fetchImpl(`${authBase}/api/auth/device/token`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
			},
			body: '{}',
			signal,
		});
		if (!res.ok) {
			throw new Error(`site answered ${res.status}`);
		}
		const body = await res.json() as { session?: string; expires_at?: number; expires_in?: number };
		const session = String(body.session ?? '').trim();
		if (!session) {
			throw new Error('site did not return a session');
		}
		const expiresAt = typeof body.expires_at === 'number'
			? body.expires_at * 1000
			: now + (typeof body.expires_in === 'number' ? body.expires_in * 1000 : 30 * 60 * 1000);
		state = { session, expiresAt, attemptedAt: now, failed: false };
		return session;
	} catch (error) {
		state = { expiresAt: 0, attemptedAt: now, failed: true };
		console.warn('covexcode: could not get a client session', error);
		return undefined;
	}
}
