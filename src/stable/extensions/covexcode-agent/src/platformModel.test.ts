/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import test from 'node:test';
import {
	ARTIFACT_EXPIRY_SECS,
	baseName,
	buildPlatformSections,
	formatAge,
	parseArtifacts,
	parseDeployments,
} from './platformModel';

const NOW = 1_800_000_000;

function deployment(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		date: '2026-11-30',
		at: NOW - 3600,
		project: 'portfolio',
		path: '/Users/dev/portfolio',
		provider: 'vercel',
		target: 'Production',
		status: 'success',
		url: 'https://portfolio.example.com',
		env_keys: ['API_URL'],
		...overrides,
	});
}

test('deployments parse newest first and skip malformed lines', () => {
	const text = [
		deployment({ at: NOW - 7200, project: 'older' }),
		'not json',
		'',
		deployment({ at: NOW - 60, project: 'newest' }),
		JSON.stringify({ project: 'missing-fields' }),
	].join('\n');
	const rows = parseDeployments(text);
	assert.deepEqual(rows.map(r => r.project), ['newest', 'older']);
	assert.equal(rows[0].url, 'https://portfolio.example.com');
	assert.deepEqual(rows[0].env_keys, ['API_URL']);
});

test('deployments are capped', () => {
	const text = Array.from({ length: 60 }, (_, i) => deployment({ at: NOW - i, project: `p${i}` })).join('\n');
	assert.equal(parseDeployments(text).length, 50);
	assert.equal(parseDeployments(text, 5).length, 5);
});

test('artifacts mark links past the 48-hour window as expired', () => {
	const text = JSON.stringify({
		'/a/live.html': { id: 'live1', published_at: NOW - 60 },
		'/a/old.html': { id: 'old1', published_at: NOW - ARTIFACT_EXPIRY_SECS - 1 },
	});
	const rows = parseArtifacts(text, NOW);
	const byId = new Map(rows.map(r => [r.id, r]));
	assert.equal(byId.get('live1')?.live, true);
	assert.equal(byId.get('old1')?.live, false);
});

test('invalid artifacts JSON throws, empty text does not', () => {
	assert.throws(() => parseArtifacts('{oops', NOW), /not valid JSON/);
	assert.deepEqual(parseArtifacts('', NOW), []);
});

test('sections render deployments and artifacts with status and age', () => {
	const deployments = parseDeployments(deployment());
	const artifacts = parseArtifacts(JSON.stringify({ '/a/live.html': { id: 'abc', published_at: NOW - 7200 } }), NOW);
	const sections = buildPlatformSections({ deployments, artifacts }, NOW);
	const deploymentSection = sections.find(s => s.id === 'deployments');
	assert.ok(deploymentSection);
	const row = deploymentSection.children?.[0];
	assert.equal(row?.kind, 'deployment');
	assert.equal(row?.label, 'portfolio');
	assert.equal(row?.description, 'success · vercel Production · 1h ago');
	assert.equal(row?.url, 'https://portfolio.example.com');
	assert.equal(row?.status, 'success');

	const published = sections.find(s => s.id === 'published');
	assert.equal(published?.children?.[0].label, 'live.html');
	assert.equal(published?.children?.[0].description, 'live · published 2h ago');
	assert.equal(published?.children?.[0].artifactId, 'abc');
	assert.equal(published?.children?.[0].live, true);
});

test('empty registries get hints', () => {
	const sections = buildPlatformSections({ deployments: [], artifacts: [] }, NOW);
	assert.equal(sections.find(s => s.id === 'deployments')?.children?.[0].label, 'No deployments yet');
	assert.equal(sections.find(s => s.id === 'published')?.children?.[0].label, 'Nothing published yet');
});

test('a read error is surfaced above the rest', () => {
	const sections = buildPlatformSections({ deployments: [], artifacts: [], error: 'permission denied' }, NOW);
	assert.equal(sections[0].id, 'problem');
	assert.equal(sections[0].children?.[0].description, 'permission denied');
	assert.ok(sections.some(s => s.id === 'deployments'));
});

test('age formatting covers the ranges the panel uses', () => {
	assert.equal(formatAge(10), 'just now');
	assert.equal(formatAge(90), '1m ago');
	assert.equal(formatAge(3 * 3600), '3h ago');
	assert.equal(formatAge(3 * 86400), '3d ago');
});

test('base name handles posix and windows paths', () => {
	assert.equal(baseName('/Users/dev/portfolio'), 'portfolio');
	assert.equal(baseName('C:\\Users\\dev\\portfolio\\'), 'portfolio');
});
