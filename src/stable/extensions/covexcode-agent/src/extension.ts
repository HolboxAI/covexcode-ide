/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	DEFAULT_HASH_SIZE_CAP_BYTES,
	hashFileOnDisk,
	shouldCloseTab,
	type AcceptedSnapshot,
} from './reviewChangesState';
import {
	ReviewController,
	type GitBaselineResult,
	type PublishedReviewEntry,
	type PublishedReviewState,
} from './reviewController';
import { InlineDiffManager } from './inlineDiffManager';
import { PreEditSnapshotStore } from './preEditSnapshotStore';
import {
	PERMISSION_STORE_RELATIVE_PATH,
	PermissionStore,
	parsePermissionStore,
	serializePermissionStore,
} from './permissionStore';
import * as vscode from 'vscode';
import {
	AcpClient,
	agentSupportsImages,
	BrowserInteraction,
	ChangeEntry,
	CheckInBrowserOutcome,
	CheckInBrowserRequest,
	covexcodeVersion,
	DiffHunk,
	fetchProviders,
	InteractInBrowserOutcome,
	InteractInBrowserRequest,
	probeAcpSupported,
	probeBinaryExists,
	ProviderDescriptor,
	PromptContentBlock,
	RequestPermissionOutcome,
	RequestPermissionRequest,
	SessionNotification,
	SessionUpdate,
	ToolCallContent,
	ToolCallStatus,
	multiAgentCapabilities,
	type MultiAgentCapabilities,
	type TeammateView,
} from './acpClient';
import { agentsMarkdown, inboxMarkdown, tasksMarkdown, teammateActions, teammatesMarkdown } from './agentPanels';
import {
	diagnosticsSummary,
	markdownCodeFence,
	parseLspDiagnostics,
	parseLspLocations,
	parseLspSymbols,
	unwrapHoverMarkdown,
	type LspDiagnostic,
	type LspLocation,
} from './lspDiagnostics';
import { AgentActivityTracker, type AgentActivityEvent } from './agentActivity';
import { registerManagerView } from './managerView';
import { registerPlatformView } from './platformView';
import { CdpClient } from './cdpClient';
import { serializeAxTree, AxNode } from './axTree';
import { agentLaunchCandidates, bundledAgentPath, type AgentCandidate } from './agent/launch';
import { readBundledAgentManifest } from './agent/manifest';
import {
	currentAgentStateDir,
	currentAgentStateSource,
	ensureAgentStateDir,
	resolveAgentStateDir,
	setCurrentAgentState,
} from './agent/stateDir';
import {
	parsePermissionCommandArgs,
	parseReviewCommandArgs,
	permissionCommandUri,
	permissionOutcomeFromGate,
	PermissionGate,
	PERMISSION_COMMAND,
	REVIEW_COMMAND,
} from './chatPermission';
import {
	parseAlwaysCommandArgs,
	PERMISSION_ALWAYS_COMMAND,
	ruleForChoice,
	type PromptChoice,
} from './permissionOptions';
import { isDestructiveAlwaysAllow, permissionPromptLinks } from './permissionPrompt';
import { shouldStartFreshSession } from './freshChat';
import { applyHunkSelection, computeDiffCardData, ensureDiffHunks, renderCollapsibleDiffMarkdown, summarizeHunk, TurnDiffTracker, type DiffCardData } from './diffReview';
import { describeBrowserPreview, stripOversizedDataUris } from './chatMarkdown';
import { ImageCache } from './imageCache';
import { formatChatHistoryForModel } from './chatHistoryReplay';
import { detectWorkspaceFramework, FRAMEWORK_LABELS, type Framework } from './frameworkDetector';
import {
	missingRecommendedExtensions,
	recommendationPrompt,
	recommendationSkipKey,
} from './frameworkRecommendations';
import { findLocalhostUrl, findReusableBrowserTab, localhostOrigin } from './localhostUrl';
import { agentSupportsMcp, loadMcpConfig, mcpServersForSession } from './mcpLoader';
import { referenceContextSection } from './referenceContent';
import { describeError, describeStartupFailure, AcpUnsupportedError } from './startupFailure';
import { createTurnUsage, TurnUsage } from './turnUsage';
import { createSessionUsage, sessionUsageFootnote, SessionUsage } from './sessionUsage';
import { stopReasonNote } from './stopReason';
import {
	approvalEnvValue,
	cyclePermissionMode,
	permissionModeDescription,
	permissionModeFromSetting,
	permissionModeMarkdown,
	resolveEffectiveApproval,
	type PermissionMode,
} from './permissionMode';
import { doctorMarkdown, helpMarkdown, type DoctorFacts } from './slashCommands';
import { eventErrorMarkdown, eventStatusMarkdown, eventUrl, type EventStatus } from './eventAllowance';
import {
	describeRestrictedMode,
	folderTrustKey,
	shouldPromptForWorkspaceTrust,
	TRUST_COMMAND,
	TRUST_TOAST_ACTION,
	TRUST_TOAST_MESSAGE,
} from './workspaceTrust';
import {
	prependWorkspacePrefix,
	resolvePathAgainstCwd,
	resolveWorkspaceCwd,
	workspacePromptPrefix,
	type WorkspaceContext,
} from './workspaceContext';
import {
	DeviceLoginError,
	heartbeatOnce,
	logoutLocal,
	readAccountStatus,
	saveAccountCredentials,
	type AccountCredentials,
} from './accountLogin';
import {
	AUTH_PROVIDER_ID,
	registerCovexcodeAuthProvider,
	runBrowserDeviceLogin,
} from './covexcodeAuthProvider';
import {
	collectSourceSnapshot,
	detectSourceInstalls,
	hasImportableContent,
	mergeKeybindings,
	mergeSettings,
	type ImportSnapshot,
	type SnippetFile,
	type SourceInstall,
} from './vscodeImport';
import { registerInlineCompletion } from './inlineCompletionProvider';
import { detectDeicticReferent } from './deictic';
import { formatFocusedSurface } from './focusedSurface';
import {
	COVEXCODE_MODELS,
	missingApiKeyMarkdown,
	resolveEffectiveModelName,
	resolveModelDescriptor,
	secretKeyForProvider,
} from './models';
import {
	buildFeedbackPayload,
	DEFAULT_FEEDBACK_ENDPOINT,
	FEEDBACK_STATUS_BAR_DURATION_MS,
	FEEDBACK_STATUS_BAR_MESSAGE,
	FeedbackService,
	feedbackOs,
	postFeedbackJson,
	type FeedbackStorage,
} from './feedbackService';
import { showFeedbackWindow, showRejectFeedback } from './feedbackUi';

const PARTICIPANT_ID = 'covexcode.agent';
const COVEXCODE_COMMAND = 'covexcode';
const SHOW_AGENTS_COMMAND = 'covexcode.showAgents';
const MANAGE_TEAMMATES_COMMAND = 'covexcode.manageTeammates';
const SECRET_API_KEY = 'covexcode.apiKey';
const DIFF_SCHEME = 'covexcode-diff';
const SIGN_IN_WITH_COVEXCODE = 'Sign in with covexcode.com (browser)…';

/**
 * The per-hunk review state for an in-flight permission request, keyed by the
 * gate id `askPermission` handed the review link. Lives at module scope (not
 * inside `activate`) because both `askPermission` and the `REVIEW_COMMAND`
 * handler -- one inside `activate`, one outside -- reach it, and a permission
 * request can only ever be answered once, so entries are short-lived and
 * cleared on the answer (or, defensively, on `discardSession`).
 */
const pendingReviews = new Map<string, { newText: string; hunks: DiffHunk[] }>();

/** The configured `covexcode.path` setting if set, otherwise the bare command
 * name plus the locations `install.sh` writes to -- an escape hatch for a
 * binary installed somewhere a GUI-launched app's inherited PATH doesn't
 * reach (e.g. `~/.local/bin` on macOS, invisible to a Finder-launched app
 * even though a login shell sees it fine). */
function configuredCovexcodePath(): string {
	return vscode.workspace.getConfiguration('covexcode').get<string>('path', '').trim();
}

let extensionContext: vscode.ExtensionContext | undefined;

/**
 * Resolve and create the directory the agent (and the IDE's own account and
 * inline-completion code) should use. Kept in one place so a settings change
 * cannot leave the extension and the child process pointing at different
 * state.
 */
function applyAgentState(context: vscode.ExtensionContext): void {
	const location = ensureAgentStateDir(
		resolveAgentStateDir({
			setting: vscode.workspace.getConfiguration('covexcode').get<string>('agent.configDir', ''),
			env: process.env,
			globalStorage: context.globalStorageUri.fsPath,
			home: os.homedir(),
		}),
	);
	setCurrentAgentState(location);
}

/** The bundled runtime is opt-in until the packaging path has shipped and
 * been verified on every platform. COVEXCODE_USE_BUNDLED_AGENT is the
 * per-window escape hatch for testers. */
function bundledAgentEnabled(): boolean {
	const override = process.env.COVEXCODE_USE_BUNDLED_AGENT?.trim().toLowerCase();
	if (override === '1' || override === 'true') {
		return true;
	}
	if (override === '0' || override === 'false') {
		return false;
	}
	return vscode.workspace.getConfiguration('covexcode').get<boolean>('agent.useBundled', false);
}

function bundledAgentCommandPath(): string | undefined {
	return extensionContext ? bundledAgentPath(extensionContext.extensionPath, process.platform) : undefined;
}

function expectsBundledAgent(): boolean {
	return bundledAgentEnabled() && configuredCovexcodePath().length === 0;
}

function launchCandidates() {
	return agentLaunchCandidates({
		configuredPath: configuredCovexcodePath(),
		bundledPath: bundledAgentCommandPath(),
		useBundled: bundledAgentEnabled(),
		home: os.homedir(),
		platform: process.platform,
	});
}

/** USD per 1M tokens for the cost half of the usage footer, or `undefined`
 * when the setting is <= 0 so the footer falls back to tokens-only rather
 * than fabricating a dollar figure. A blended estimate, not an invoice --
 * the authoritative per-model figure should come from covexcode itself (see
 * `docs/BACKLOG.md`, cost/usage meter). */
function sessionCostRate(): number | undefined {
	const value = vscode.workspace.getConfiguration('covexcode').get<number>('costPerMillionTokens', 0.35);
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return value;
}

/** Thrown by `ensureCredentials` when the user cancels the setup prompt -- distinguished from a real launch failure so the chat message shown for each reads correctly. */
class SetupCancelled extends Error {}

/**
 * A do-nothing `vscode.LanguageModelChat` provider, registered purely to
 * satisfy a check this extension never otherwise touches: VS Code core's
 * `$invokeAgent` (`extHostChatAgents2.ts`) resolves a default language model
 * for *every* chat participant request before calling that participant's
 * handler at all, regardless of whether the handler reads `request.model` --
 * this one never does, since it talks to the `covexcode` CLI directly over
 * ACP. Upstream's own default-resolution only ever picks a model whose
 * vendor is Copilot's (`languageModels.ts`'s `COPILOT_VENDOR_ID`), and
 * Copilot's extension is deleted from this fork, so without *some* model
 * registered under any vendor, every chat request fails before it starts
 * with "Language model unavailable" -- see this repo's own
 * `87-ext-language-model-default-fallback.patch`, which is the other half of
 * this fix: it makes VS Code fall back to the first available model of any
 * vendor when no Copilot one exists, which is what actually lets a request
 * carrying *this* stub through.
 *
 * `provideLanguageModelChatResponse`/`provideTokenCount` are never expected
 * to run -- if they do, some other code path started routing a real request
 * through `request.model` after all, which is worth knowing about loudly
 * rather than silently returning something plausible-looking.
 */
class CovexcodeLanguageModelProvider implements vscode.LanguageModelChatProvider {
	provideLanguageModelChatInformation(): vscode.LanguageModelChatInformation[] {
		return COVEXCODE_MODELS.map(m => ({
			id: m.id,
			name: m.name,
			family: m.family,
			detail: m.detail,
			version: m.version,
			maxInputTokens: m.maxInputTokens,
			maxOutputTokens: m.maxOutputTokens,
			isBYOK: m.isBYOK,
			isDefault: m.isDefault,
			isUserSelectable: m.isUserSelectable,
			capabilities: {
				toolCalling: m.capabilities.toolCalling,
				imageInput: m.capabilities.imageInput,
			},
		} as vscode.LanguageModelChatInformation));
	}

	provideLanguageModelChatResponse(): never {
		throw new Error('CovexcodeLanguageModelProvider was invoked for a real request -- covexcode.agent routes through ACP client.');
	}

	provideTokenCount(): never {
		throw new Error('CovexcodeLanguageModelProvider was invoked for a real request -- covexcode.agent routes through ACP client.');
	}
}

/**
 * The minimal-path wiring recorded in covexcode-ide's own `docs/BACKLOG.md`:
 * rather than implementing the full `IAgent` interface the real agentHost
 * backends (`ClaudeAgent`, `CodexAgent`) use -- 1000-2500 lines each,
 * session persistence and turn-history reconstruction included, and both
 * already deleted from this fork by `patches/52-ext-copilot-remove-it.json`
 * -- this registers `covexcode --acp` as an ordinary chat participant via the
 * stable `vscode.chat` API, the same extension surface any third-party AI
 * chat extension uses. `isDefault: true` in this extension's own
 * `package.json` (gated by the `defaultChatParticipant` proposed API,
 * enabled there) is what lets a plain, unmentioned prompt on the chat-first
 * landing page reach this participant at all -- with Copilot's own
 * `isDefault` contribution removed along with the rest of that extension,
 * nothing else claims that slot in this fork.
 *
 * One `AcpClient` (one subprocess, one ACP session) is shared across every
 * turn for the life of this extension host, not recreated per chat message
 * -- `HeadlessSession` on the other end already keeps its own conversation
 * history across `session/prompt` calls, so reusing one session here is
 * what lets that continuity actually work.
 *
 * Known limitation, stated rather than hidden: VS Code's own "New Chat"
 * action used to keep the same `covexcode` ACP session -- every turn in this
 * window shared the one session opened on the first message. An empty
 * `ChatContext.history` now disposes that session before `ensureReady`, so
 * "New Chat" actually starts fresh. Follow-up turns in the same thread keep
 * the session because their history is non-empty.
 *
 * First-run configuration: a fresh install has no `config.toml` in the
 * agent state directory and no `covexcode.endpoint`/`covexcode.model`
 * settings, so the very first message would otherwise fail with a raw
 * connection error (`headless.rs` now fails fast on a missing API key
 * specifically, but has no equivalent for a missing endpoint/model, and no
 * way to *collect* any of the three from inside a headless subprocess
 * either way). `ensureCredentials` below prompts once, storing the
 * endpoint/model as ordinary settings and the API key in `SecretStorage`
 * (never plain settings.json), and is skipped entirely when the state
 * directory already has a `config.toml` -- someone who's already configured
 * `covexcode`, from the CLI or a previous IDE run, must not be nagged to
 * repeat that.
 */
interface RollbackPickItem extends vscode.QuickPickItem {
	/** What picking this item means, so the command never has to guess
	 * between "undo everything" (no filter) and a blocked file (no undo). */
	scope: RollbackScope;
}

type RollbackScope =
	| { kind: 'all' }
	| { kind: 'turn'; turn: number }
	| { kind: 'files'; files: string[] }
	| { kind: 'blocked'; reason?: string };

function rollbackActionVerb(action: ChangeEntry['action']): string {
	switch (action) {
		case 'restore': return 'restore pre-session text';
		case 'delete': return 'delete (new file)';
		case 'blocked': return 'blocked (shell only)';
	}
}

/**
 * Turns a `session/list_changes` result into the one-shot `showQuickPick`
 * that makes per-file/per-turn undo work: an "undo everything" item, one
 * per-turn grouping, then the individual files. Blocked entries (covexcode
 * only ran a shell command against the path, so there is no before-state to
 * restore) stay listed so the "why" is visible, but map to a `blocked` scope
 * the caller turns into a no-op. Returns the selection's scope, or
 * `undefined` when the picker is dismissed.
 */
async function pickRollbackScope(changes: ChangeEntry[]): Promise<RollbackScope | undefined> {
	const undoable = changes.filter(c => c.action !== 'blocked');
	const items: RollbackPickItem[] = [];

	items.push({
		label: '$(undo) Undo everything covexcode wrote',
		description: `${undoable.length} file${undoable.length === 1 ? '' : 's'}`,
		scope: { kind: 'all' },
	});

	const turns = [...new Set(changes.map(c => c.turn))].sort((a, b) => a - b);
	for (const turn of turns) {
		const count = changes.filter(c => c.turn === turn && c.action !== 'blocked').length;
		if (count > 0) {
			items.push({
				label: `Undo turn ${turn}`,
				description: `${count} file${count === 1 ? '' : 's'}`,
				scope: { kind: 'turn', turn },
			});
		}
	}

	for (const entry of changes) {
		if (entry.action === 'blocked') {
			items.push({
				label: entry.path,
				description: `turn ${entry.turn} · ${rollbackActionVerb(entry.action)}`,
				detail: entry.reason,
				scope: { kind: 'blocked', reason: entry.reason },
			});
		} else {
			items.push({
				label: entry.path,
				description: `turn ${entry.turn} · ${rollbackActionVerb(entry.action)}`,
				scope: { kind: 'files', files: [entry.path] },
			});
		}
	}

	const picked = await vscode.window.showQuickPick(items, {
		title: 'covexcode: choose what to undo',
		ignoreFocusOut: true,
		matchOnDescription: true,
	});
	return picked?.scope;
}

export function activate(context: vscode.ExtensionContext): void {
	extensionContext = context;
	applyAgentState(context);
	let client: AcpClient | undefined;
	let sessionId: string | undefined;

	const reviewDiffProvider = createReviewDiffContentProvider();
	const inlineDiffManager = new InlineDiffManager();
	const preEditSnapshotStore = new PreEditSnapshotStore({
		getWorkspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath),
		getWorkspaceState: <T>(key: string) => context.workspaceState.get<T>(key),
		updateWorkspaceState: async (key: string, value: unknown) => {
			await context.workspaceState.update(key, value);
		},
	});
	context.subscriptions.push(
		inlineDiffManager,
		reviewDiffProvider,
		vscode.workspace.registerTextDocumentContentProvider('covexcode-review', reviewDiffProvider),
	);
	const reviewController = new ReviewController({
		getWorkspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath),
		getClientForSession: (requestedSid) => {
			const res = vscode.window.activeChatPanelSessionResource?.toString();
			if (requestedSid && sessionId && requestedSid !== sessionId) {
				return { sessionId: requestedSid, sessionResource: res };
			}
			return { client, sessionId, sessionResource: res };
		},
		getWorkspaceState: <T>(key: string) => context.workspaceState.get<T>(key),
		updateWorkspaceState: async (key: string, value: unknown) => {
			await context.workspaceState.update(key, value);
		},
		hashFile: (fsPath, capBytes) => hashFileOnDisk(fsPath, capBytes ?? DEFAULT_HASH_SIZE_CAP_BYTES),
		readFileSnapshot: async (fsPath, capBytes): Promise<AcceptedSnapshot | undefined> => {
			try {
				const stat = await fs.promises.stat(fsPath);
				if (!stat.isFile()) {
					return undefined;
				}
				if (stat.size > (capBytes ?? DEFAULT_HASH_SIZE_CAP_BYTES)) {
					return { oversized: true };
				}
				const buf = await fs.promises.readFile(fsPath);
				return { contentBase64: buf.toString('base64') };
			} catch {
				return undefined;
			}
		},
		readTextFile: async (fsPath) => {
			try {
				return await fs.promises.readFile(fsPath, 'utf8');
			} catch {
				return undefined;
			}
		},
		writeFileSnapshot: async (fsPath, contentBase64) => {
			await fs.promises.mkdir(path.dirname(fsPath), { recursive: true });
			await fs.promises.writeFile(fsPath, Buffer.from(contentBase64, 'base64'));
		},
		deleteFileAndCloseTabs: async (fsPath) => {
			await deletePathsAndCloseTabs([fsPath], vscode.workspace.workspaceFolders?.[0]?.uri);
		},
		isFileDirty: (fsPath) => {
			const normTarget = process.platform === 'win32' || process.platform === 'darwin'
				? path.resolve(fsPath).toLowerCase()
				: path.resolve(fsPath);
			return vscode.workspace.textDocuments.some(doc => {
				if (!doc.isDirty || doc.uri.scheme !== 'file') {
					return false;
				}
				const docPath = process.platform === 'win32' || process.platform === 'darwin'
					? path.resolve(doc.uri.fsPath).toLowerCase()
					: path.resolve(doc.uri.fsPath);
				return docPath === normTarget;
			});
		},
		confirmOverwrite: async (filePath, reason) => {
			const detail = reason === 'dirty'
				? `${filePath} has unsaved changes in an open editor. Rejecting will overwrite them.`
				: `${filePath} was modified after the agent turn ended. Rejecting will overwrite those edits.`;
			const choice = await vscode.window.showWarningMessage(
				detail,
				{ modal: true },
				'Overwrite',
			);
			return choice === 'Overwrite';
		},
		confirmBulkReject: async (displayPaths) => {
			const preview = displayPaths.slice(0, 12).join('\n');
			const extra = displayPaths.length > 12 ? `\n...and ${displayPaths.length - 12} more` : '';
			const choice = await vscode.window.showWarningMessage(
				`Reject agent changes to ${displayPaths.length} files?`,
				{ modal: true, detail: `${preview}${extra}` },
				'Reject Files',
			);
			return choice === 'Reject Files';
		},
		notifyInfo: (message) => {
			void vscode.window.showInformationMessage(message);
		},
		notifyWarning: (message) => {
			void vscode.window.showWarningMessage(message);
		},
		gitBaseline: (rootPath, fsPath) => readGitHeadBaseline(rootPath, fsPath),
		getDiffStat: (fsPath) => computeFileDiffStat(fsPath),
		openDiffEditor: async ({ beforeContent, afterContent, afterFsPath, title, readOnlySingle }) => {
			if (readOnlySingle || !afterFsPath) {
				const name = path.basename(afterFsPath ?? title);
				const beforeUri = reviewDiffProvider.set(`before/${Date.now()}/${name}`, beforeContent);
				if (readOnlySingle) {
					const doc = await vscode.workspace.openTextDocument(beforeUri);
					await vscode.window.showTextDocument(doc, { preview: true });
					return;
				}
				const afterUri = afterContent !== undefined
					? reviewDiffProvider.set(`after/${Date.now()}/${name}`, afterContent)
					: vscode.Uri.file(afterFsPath!);
				await vscode.commands.executeCommand('vscode.diff', beforeUri, afterUri, title);
				return;
			}
			const fileUri = vscode.Uri.file(afterFsPath);
			await inlineDiffManager.showDiff(fileUri, beforeContent, afterContent);
		},
		openPlainFile: async (fsPath) => {
			const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fsPath));
			await vscode.window.showTextDocument(doc, { preview: true });
		},
		publishState: (state: PublishedReviewState) => {
			void vscode.commands.executeCommand('_covexcode.review.pushState', state).then(undefined, () => undefined);
		},
		getPreEditSnapshot: (sessionResource: string, relativePath: string) => {
			const snap = preEditSnapshotStore.getSnapshot(sessionResource, relativePath);
			if (!snap) {
				return undefined;
			}
			return { contentBase64: snap.contentBase64, existedBefore: snap.existedBefore };
		},
	});
	inlineDiffManager.setReviewController(reviewController);
	context.subscriptions.push(reviewController);
	let ready: Promise<void> | undefined;
	// Last cwd, model, and approval posture handed to `session/new`.
	// Compared at the start of each turn so changes restart the ACP session
	// cleanly while replaying conversation history.
	let sessionCwd: string | undefined;
	let sessionModel: string | undefined;
	let sessionApproval: string | undefined;
	// Tracks live permission picker changes from the chat input so switching to
	// Bypass Approvals or Autopilot mid-turn immediately unblocks pending and
	// subsequent tool calls in the same turn.
	const livePermissionLevelBySession = new Map<string, string>();
	let activeTurnSessionResource: string | undefined;
	// A checkpoint restore removes the later chat requests, which can leave
	// `chatContext.history` empty on the next prompt even though the user is
	// continuing the same conversation. Remember that restore so the next
	// prompt reuses the ACP session instead of treating it as a New Chat and
	// losing the model's (already truncated) history.
	let restoredCheckpoint = false;
	// Whether the active ACP session advertised image prompt support. Set from
	// `initialize()`; image references are omitted rather than sent to a
	// text-only model that would reject or garble them.
	let agentImagesSupported = false;
	// The custom multi-agent surface (teammates/tasks/mailbox/agent picker).
	// Older sidecars advertise none of it; every panel gates on these flags
	// rather than calling a method that would answer "method not found".
	let agentMultiAgent: MultiAgentCapabilities = multiAgentCapabilities(undefined);
	// Running token total for the current ACP session -- the cumulative half
	// of the end-of-turn usage footer, reset alongside the session in
	// `discardSession()` (see sessionUsage.ts for why it outlives one turn).
	const sessionUsage = createSessionUsage();
	const imageCache = new ImageCache(5);
	let pendingHistoryReplay = false;
	const permissionGate = new PermissionGate();
	const promptedTrustFolders = new Set<string>();
	// Persists for the life of the extension host, not just one turn -- a
	// dev server started earlier in the conversation is still running, and
	// re-popping the browser open every time its URL appears again in later
	// command output (e.g. a second `curl` check) would be exactly the kind
	// of over-eager behavior the auto-open feature needs to avoid. See
	// renderUpdate's own doc comment on this whole mechanism.
	const openedDevServerUrls = new Set<string>();
	// Background teammates outlive the prompt that started them, so their
	// updates keep arriving on the session-lifetime channel after the per-turn
	// listener has been removed. This tracker is the persistent half: it feeds
	// a status-bar badge, an output channel, and a completion notification.
	const agentActivity = new AgentActivityTracker();
	const agentsOutput = vscode.window.createOutputChannel('covexcode agents');
	const performanceOutput = vscode.window.createOutputChannel('covexcode performance');
	const agentsStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
	agentsStatus.command = SHOW_AGENTS_COMMAND;
	context.subscriptions.push(
		agentsOutput,
		performanceOutput,
		agentsStatus,
		vscode.commands.registerCommand(SHOW_AGENTS_COMMAND, () => agentsOutput.show(true)),
		vscode.commands.registerCommand(MANAGE_TEAMMATES_COMMAND, () => {
			void manageTeammates();
		}),
	);
	// The sidebar Manager surfaces the same registries `/agents`, `/teammates`
	// and `/tasks` read, but browsable and actionable. It reuses this
	// extension's ACP connection rather than spawning a second agent process,
	// so it stays empty with a hint until the first turn connects.
	const manager = registerManagerView(context, {
		getClient: () => client,
		getCwd: () => currentWorkspace().cwd,
		getCapabilities: () => agentMultiAgent,
		getTracker: () => agentActivity,
	});
	// The Platform view reads the agent's local deploy/publish registries, so
	// its history populates without a connection. Its actions use the ACP
	// bridge, which only exists once a chat has started the agent.
	registerPlatformView(context, {
		getClient: () => client,
		getCwd: () => currentWorkspace().cwd,
		getCapabilities: () => agentMultiAgent,
	});
	const refreshAgentBadge = (): void => {
		const running = agentActivity.runningCount();
		if (running === 0) {
			agentsStatus.hide();
			return;
		}
		agentsStatus.text = `$(loading~spin) ${running} agent${running === 1 ? '' : 's'}`;
		agentsStatus.tooltip = `covexcode: ${running} background agent${running === 1 ? '' : 's'} running`;
		agentsStatus.show();
	};
	const noteAgentEvent = (event: AgentActivityEvent): void => {
		const agent = event.agent;
		switch (event.kind) {
			case 'started':
				agentsOutput.appendLine(`[started] ${agent.title} (${agent.id})`);
				break;
			case 'progress':
				agentsOutput.appendLine(`[progress] ${agent.title}: ${agent.lastStep ?? ''}`);
				break;
			case 'finished': {
				const line = `[${agent.state}] ${agent.title}${agent.outcome ? ` — ${agent.outcome}` : ''} (${agent.id})`;
				agentsOutput.appendLine(line);
				const label = agent.state === 'failed' ? 'Background agent failed' : 'Background agent finished';
				void vscode.window.showInformationMessage(`${label}: ${agent.title}`);
				break;
			}
		}
		refreshAgentBadge();
		manager.refresh();
	};
	const onAgentUpdate = (notification: SessionNotification): void => {
		// One process can own one session at a time in this extension; events
		// for a session that was just replaced must not repopulate the badge.
		if (notification.sessionId !== sessionId) {
			return;
		}
		const event = agentActivity.apply(notification.update);
		if (event) {
			noteAgentEvent(event);
		}
	};
	// Feedback goes to covexcode.com by default; clearing
	// `covexcode.feedback.endpoint` falls back to a local queue.
	// `activeTurnId` is only known once the ACP turn completes, so the feedback
	// window reads it lazily at submit time rather than at reject time.
	let activeTurnId = '';
	let turnScopeCounter = 0;
	const feedbackStorage: FeedbackStorage = {
		get: <T>(key: string): T | undefined => context.globalState.get<T>(key),
		update: (key, value) => context.globalState.update(key, value),
	};
	const feedbackService = new FeedbackService(
		feedbackStorage,
		{
			async send(payload) {
				const endpoint = vscode.workspace.getConfiguration('covexcode').get<string>('feedback.endpoint', DEFAULT_FEEDBACK_ENDPOINT).trim();
				if (!endpoint) {
					throw new Error('covexcode.feedback.endpoint is empty');
				}
				await postFeedbackJson(endpoint, payload);
			},
		},
	);
	const feedbackEnabled = (): boolean => {
		const covexcodeConfig = vscode.workspace.getConfiguration('covexcode');
		return covexcodeConfig.get<boolean>('feedback.enabled', true);
	};
	const showRejectFeedbackFor = (request: RequestPermissionRequest, toolCallId: string, files: string[]): void => {
		if (!feedbackEnabled()) {
			return;
		}
		const model = sessionModel ?? '';
		const knownModel = COVEXCODE_MODELS.find(candidate => candidate.id === model);
		const provider = (knownModel?.provider ?? vscode.workspace.getConfiguration('covexcode').get<string>('provider', '')).trim();
		showRejectFeedback(
			{
				sessionId: request.sessionId,
				toolCallId,
				files,
				model,
				provider,
				turnId: () => activeTurnId,
			},
			feedback => {
				if (!feedbackEnabled()) {
					return;
				}
				void feedbackService.submit(buildFeedbackPayload({
					type: 'reject',
					feedback,
					sessionId: request.sessionId,
					turnId: activeTurnId,
					files,
					model,
					provider,
					ideVersion: vscode.version,
				})).catch(() => {});
				vscode.window.setStatusBarMessage(FEEDBACK_STATUS_BAR_MESSAGE, FEEDBACK_STATUS_BAR_DURATION_MS);
			},
		);
	};
	// General feedback opened by the `/feedback` slash command. Shares the same
	// window, queue, and sender as reject feedback (see feedbackUi.ts).
	const openGeneralFeedback = (prefill: string): void => {
		const model = sessionModel ?? '';
		const knownModel = COVEXCODE_MODELS.find(candidate => candidate.id === model);
		const provider = (knownModel?.provider ?? vscode.workspace.getConfiguration('covexcode').get<string>('provider', '')).trim();
		showFeedbackWindow({
			mode: 'general',
			heading: 'Tell us what you think about Covexcode',
			placeholder: 'Tell us what you think about Covexcode',
			prefill,
			onSubmit: feedback => {
				if (!feedbackEnabled()) {
					return;
				}
				void feedbackService.submit(buildFeedbackPayload({
					type: 'general',
					feedback,
					model,
					provider,
					ideVersion: vscode.version,
					os: feedbackOs(),
				})).catch(() => {});
				// Brief, non-modal confirmation. A queued/failed send never shows
				// an error -- the queue retries silently.
				vscode.window.setStatusBarMessage(FEEDBACK_STATUS_BAR_MESSAGE, FEEDBACK_STATUS_BAR_DURATION_MS);
			},
		});
	};
	if (feedbackEnabled()) {
		void feedbackService.flush().catch(() => {});
	}

	const diffContentProvider = new DiffContentProvider();
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffContentProvider),
	);
	context.subscriptions.push(
		vscode.lm.registerLanguageModelChatProvider('covexcode', new CovexcodeLanguageModelProvider()),
	);
	// Warm the language models cache so the chat input model picker populates immediately:
	void Promise.resolve(vscode.lm.selectChatModels({ vendor: 'covexcode' })).catch(() => {});
	// Tab-style multi-line completion: registers a `file`-scheme inline
	// completion provider that predicts the continuation at the cursor. The
	// fork already ships the whole ghost-text/accept layer in
	// `src/vs/editor/contrib/inlineCompletions/` with no provider, and
	// `editor.inlineSuggest.enabled` defaults true -- so this is the only
	// piece that was missing.
	context.subscriptions.push(registerInlineCompletion(context));

	// Detected once per cwd and reused by both the status-bar badge and the
	// agent's hidden context, so the two can't disagree about what framework
	// the workspace is and we don't re-read package.json every turn.
	// Invalidated when package.json changes -- a cache that never expires
	// would keep showing React after the user added `next`.
	const frameworkCache = new Map<string, Framework | undefined>();
	const frameworkFor = async (cwd: string): Promise<Framework | undefined> => {
		if (!frameworkCache.has(cwd)) {
			frameworkCache.set(cwd, await detectWorkspaceFramework(cwd));
		}
		return frameworkCache.get(cwd);
	};

	const frameworkIndicator = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
	frameworkIndicator.name = 'covexcode: framework';
	context.subscriptions.push(frameworkIndicator);
	const updateFrameworkIndicator = async (workspace: WorkspaceContext): Promise<void> => {
		const framework = workspace.hasFolder ? await frameworkFor(workspace.cwd) : undefined;
		if (framework) {
			const label = FRAMEWORK_LABELS[framework];
			frameworkIndicator.text = `$(package) ${label}`;
			frameworkIndicator.tooltip = `covexcode detected ${label}`;
			frameworkIndicator.show();
		} else {
			frameworkIndicator.hide();
		}
	};

	const usageIndicator = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
	usageIndicator.name = 'covexcode: usage';
	context.subscriptions.push(usageIndicator);
	const updateUsageIndicator = (): void => {
		const fallbackLimit = sessionModel ? resolveModelDescriptor(sessionModel).maxInputTokens : 128_000;
		const circle = sessionUsage.circleMeter(fallbackLimit);
		if (circle) {
			usageIndicator.text = circle.text;
			usageIndicator.tooltip = circle.tooltip;
			usageIndicator.color = circle.colorTheme === 'red'
				? new vscode.ThemeColor('errorForeground')
				: new vscode.ThemeColor('charts.blue');
			usageIndicator.show();
		} else {
			usageIndicator.hide();
		}
	};

	const accountIndicator = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	accountIndicator.name = 'covexcode: account';
	context.subscriptions.push(accountIndicator);
	const updateAccountIndicator = (): void => {
		const status = readAccountStatus();
		if (status.signedIn) {
			const who = status.email || 'covexcode.com';
			accountIndicator.text = `$(account) ${who}`;
			accountIndicator.tooltip = `Signed in to covexcode.com as ${who}. Click for account.`;
			accountIndicator.command = 'covexcode.showAccount';
		} else {
			accountIndicator.text = '$(account) Sign in';
			accountIndicator.tooltip = 'Sign in to covexcode.com (Settings → Accounts → covexcode.com)';
			accountIndicator.command = 'covexcode.signIn';
		}
		accountIndicator.show();
	};

	const applyAccountCredentials = async (creds: AccountCredentials): Promise<void> => {
		await persistSetupResult(context, {
			provider: creds.provider,
			endpoint: creds.endpoint,
			model: creds.model,
			apiKey: creds.apiKey,
		});
		discardSession();
		updateAccountIndicator();
	};

	const clearAccountCredentials = async (): Promise<void> => {
		await context.secrets.delete(SECRET_API_KEY);
		const config = vscode.workspace.getConfiguration('covexcode');
		const endpoint = (config.get<string>('endpoint', '') || '').toLowerCase();
		if (endpoint.includes('llm.covexcode.com')) {
			await config.update('endpoint', '', vscode.ConfigurationTarget.Global);
			await config.update('model', '', vscode.ConfigurationTarget.Global);
			await config.update('provider', '', vscode.ConfigurationTarget.Global);
		}
		discardSession();
		updateAccountIndicator();
	};

	const authProvider = registerCovexcodeAuthProvider(context, {
		onCredentialsSaved: applyAccountCredentials,
		onLoggedOut: clearAccountCredentials,
	});
	updateAccountIndicator();
	void heartbeatOnce();
	const heartbeatTimer = setInterval(() => {
		void heartbeatOnce();
	}, 5 * 60 * 1000);
	context.subscriptions.push({ dispose: () => clearInterval(heartbeatTimer) });

	const RECS_SKIP_STATE = 'covexcode.frameworkRecommendationSkips';
	const INSTALL_RECS_ACTION = 'Install';
	const LATER_RECS_ACTION = 'Later';

	async function promptFrameworkRecommendations(workspace: WorkspaceContext): Promise<void> {
		if (!workspace.hasFolder) {
			return;
		}
		const framework = await frameworkFor(workspace.cwd);
		if (!framework) {
			return;
		}
		const skipKey = recommendationSkipKey(workspace.cwd, framework);
		const skipped = context.workspaceState.get<string[]>(RECS_SKIP_STATE, []);
		if (skipped.includes(skipKey)) {
			return;
		}
		const installed = vscode.extensions.all.map(ext => ext.id);
		const missing = missingRecommendedExtensions(installed, framework);
		if (missing.length === 0) {
			return;
		}
		const choice = await vscode.window.showInformationMessage(
			recommendationPrompt(framework, missing),
			INSTALL_RECS_ACTION,
			LATER_RECS_ACTION,
		);
		if (choice !== INSTALL_RECS_ACTION) {
			await context.workspaceState.update(RECS_SKIP_STATE, [...skipped, skipKey]);
			return;
		}
		for (const id of missing) {
			try {
				await vscode.commands.executeCommand('workbench.extensions.installExtension', id);
			} catch {
				// Gallery miss or the user cancelled one id -- keep going.
			}
		}
		await context.workspaceState.update(RECS_SKIP_STATE, [...skipped, skipKey]);
	}

	async function refreshFrameworkSurfaces(invalidate = false): Promise<void> {
		const workspace = currentWorkspace();
		if (invalidate && workspace.hasFolder) {
			frameworkCache.delete(workspace.cwd);
		}
		await updateFrameworkIndicator(workspace);
		await promptFrameworkRecommendations(workspace);
	}

	let packageJsonWatchers: vscode.Disposable[] = [];
	function watchPackageJsonFiles(): void {
		for (const watcher of packageJsonWatchers) {
			watcher.dispose();
		}
		packageJsonWatchers = [];
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(folder, 'package.json'),
			);
			const onPackageJson = () => {
				frameworkCache.delete(folder.uri.fsPath);
				void refreshFrameworkSurfaces();
			};
			watcher.onDidChange(onPackageJson);
			watcher.onDidCreate(onPackageJson);
			watcher.onDidDelete(onPackageJson);
			packageJsonWatchers.push(watcher);
		}
	}

	function currentWorkspace(): WorkspaceContext {
		const folders = vscode.workspace.workspaceFolders?.map(folder => ({ fsPath: folder.uri.fsPath }));
		const activeUri = vscode.window.activeTextEditor?.document.uri;
		const activeFilePath = activeUri?.scheme === 'file' ? activeUri.fsPath : undefined;
		return resolveWorkspaceCwd(folders, activeFilePath, os.homedir());
	}

	function discardSession(): void {
		permissionGate.cancelAll();
		const cwd = sessionCwd;
		if (cwd) {
			clearSessionGrants(cwd);
		}
		pendingReviews.clear();
		client?.dispose();
		client = undefined;
		sessionId = undefined;
		agentActivity.clear();
		refreshAgentBadge();
		ready = undefined;
		sessionCwd = undefined;
		sessionModel = undefined;
		sessionApproval = undefined;
		agentImagesSupported = false;
		agentMultiAgent = multiAgentCapabilities(undefined);
		manager.refresh();
		sessionUsage.reset();
		updateUsageIndicator();
		pendingHistoryReplay = true;
	}

	/** The palette surface for background jobs: pick one, then act on it. */
	async function manageTeammates(): Promise<void> {
		const workspace = currentWorkspace();
		const model = vscode.workspace.getConfiguration('covexcode').get<string>('model', '');
		try {
			await ensureReady(workspace, model);
		} catch (error) {
			void vscode.window.showErrorMessage(`covexcode: ${describeError(error)}`);
			return;
		}
		const activeClient = client;
		if (!activeClient || !agentMultiAgent.teammates) {
			void vscode.window.showInformationMessage(
				'This covexcode agent build predates the teammate registry. Update the agent and try again.',
			);
			return;
		}
		let jobs: TeammateView[];
		try {
			jobs = await activeClient.listTeammates(workspace.cwd);
		} catch (error) {
			void vscode.window.showErrorMessage(`Could not read teammates: ${describeError(error)}`);
			return;
		}
		if (jobs.length === 0) {
			void vscode.window.showInformationMessage('No teammate jobs recorded for this workspace yet.');
			return;
		}
		const picked = await vscode.window.showQuickPick(
			jobs.map(job => ({
				label: `${job.interrupted ? '$(warning)' : job.running ? '$(loading~spin)' : '$(check)'} ${job.name}`,
				description: `${job.interrupted ? 'interrupted' : job.running ? 'running' : 'finished'} · ${job.elapsed_secs}s`,
				detail: job.task,
				job,
			})),
			{ title: 'covexcode teammates', matchOnDescription: true, matchOnDetail: true },
		);
		if (!picked) {
			return;
		}
		const actions = teammateActions(picked.job);
		if (actions.length === 0) {
			void vscode.window.showInformationMessage('No report or action is available for this job.');
			return;
		}
		const chosen = await vscode.window.showQuickPick(
			actions.map(action => ({ label: action.label, action: action.action })),
			{ title: picked.job.name },
		);
		if (!chosen) {
			return;
		}
		try {
			switch (chosen.action) {
				case 'report': {
					const report = await activeClient.teammateReport(workspace.cwd, picked.job.id);
					const document = await vscode.workspace.openTextDocument({ content: report, language: 'markdown' });
					await vscode.window.showTextDocument(document, { preview: true });
					break;
				}
				case 'stop':
					void vscode.window.showInformationMessage(
						await activeClient.stopTeammate(workspace.cwd, picked.job.id),
					);
					break;
				case 'retry': {
					const started = await activeClient.retryTeammate(workspace.cwd, picked.job.id);
					void vscode.window.showInformationMessage(`Started ${started.name} (${started.id}).`);
					break;
				}
			}
		} catch (error) {
			void vscode.window.showErrorMessage(`covexcode: ${describeError(error)}`);
		}
	}

	// The directory is baked into the child's environment at spawn, so a
	// change only takes effect after relaunching the session.
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('covexcode.permissionMode')) {
				const newMode = currentPermissionMode();
				void vscode.window.showInformationMessage(
					`covexcode: permission mode set to ${newMode.toUpperCase()} (${permissionModeDescription(newMode)}). Active session will apply it cleanly.`,
				);
				return;
			}
			if (!event.affectsConfiguration('covexcode.agent.configDir')) {
				return;
			}
			try {
				applyAgentState(context);
			} catch (error) {
				void vscode.window.showErrorMessage(
					`covexcode: could not use the configured agent state directory: ${describeError(error)}`,
				);
				return;
			}
			discardSession();
		}),
	);

	/**
	 * Errors that mean the ACP session itself is gone, not just that one turn
	 * failed. A model/API error (out of credit, bad request) is reported for
	 * the turn but must not throw away a healthy session and its context.
	 */
	function isFatalSessionError(error: unknown): boolean {
		const message = describeError(error).toLowerCase();
		return message.includes('session actor gone')
			|| message.includes('-32002')
			|| message.includes('--acp exited')
			|| message.includes('is not running');
	}

	async function togglePermissionMode(): Promise<PermissionMode> {
		const next = cyclePermissionMode(currentPermissionMode());
		await vscode.workspace
			.getConfiguration('covexcode')
			.update('permissionMode', next, vscode.ConfigurationTarget.Global);
		// The approval posture is baked into the ACP subprocess's environment at
		// spawn, so a change only takes effect once the session is relaunched.
		discardSession();
		return next;
	}

	async function doctorReadoutMarkdown(): Promise<string> {
		const config = vscode.workspace.getConfiguration('covexcode');
		const candidates = launchCandidates();
		let command: string | undefined;
		let agentSource: DoctorFacts['agentSource'] = 'missing';
		for (const candidate of candidates) {
			if (await probeBinaryExists(candidate.command)) {
				command = candidate.command;
				agentSource = candidate.source;
				break;
			}
		}
		const version = command ? await covexcodeVersion(command) : 'not installed';
		const apiKey = (await context.secrets.get(SECRET_API_KEY)) ?? '';
		const workspace = currentWorkspace();
		const cwd = workspace.hasFolder ? workspace.cwd : '';
		const facts: DoctorFacts = {
			version,
			agentSource,
			agentPath: command,
			platform: process.platform,
			arch: process.arch,
			configPath: path.join(currentAgentStateDir(), 'config.toml'),
			configFound: configTomlExists(),
			configSource: currentAgentStateSource(),
			provider: config.get('provider', ''),
			model: config.get('model', ''),
			endpoint: config.get('endpoint', ''),
			apiKeySet: apiKey.length > 0,
			workspace: cwd,
			workspaceIsGit: cwd ? fs.existsSync(path.join(cwd, '.git')) : false,
			stateDirFound: fs.existsSync(currentAgentStateDir()),
		};
		return doctorMarkdown(facts);
	}

	async function eventCommand(prompt: string): Promise<string> {
		const config = vscode.workspace.getConfiguration('covexcode');
		const configured = String(config.get('endpoint', '') || '').trim();
		// The agent also honors config.toml when the IDE setting is empty.
		const endpoint = (configured || readAccountStatus().endpoint || process.env.COVEXCODE_ENDPOINT || '').trim();
		const apiKey = (await context.secrets.get(SECRET_API_KEY)) ?? '';
		if (!endpoint) {
			return 'Set `covexcode.endpoint` to your event endpoint (for example `https://llm.covexcode.com/event/v1`) to use `/event`.';
		}
		if (!apiKey) {
			return 'Set an event API key first (`/provider` or **Covexcode: Set API Key**) to use `/event`.';
		}
		const wantsMore = /request|more/i.test(prompt);
		try {
			const res = await fetch(eventUrl(endpoint, wantsMore ? 'request-more' : 'status'), {
				method: wantsMore ? 'POST' : 'GET',
				headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
			});
			const text = await res.text();
			let body: Record<string, unknown> = {};
			try {
				body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
			} catch {
				body = { raw: text };
			}
			if (!res.ok) {
				const error = body.error as { message?: string } | undefined;
				return eventErrorMarkdown(
					res.status,
					String(error?.message || body.raw || res.statusText),
				);
			}
			if (wantsMore) {
				return String(body.message || 'Request sent. Support has your key prefix.');
			}
			return eventStatusMarkdown(body as EventStatus);
		} catch (e) {
			return `**Event request failed**\n\n${e instanceof Error ? e.message : String(e)}`;
		}
	}

	async function requestFolderTrust(): Promise<void> {
		const requestTrust = (vscode.workspace as { requestWorkspaceTrust?: (options?: { message?: string }) => Thenable<boolean | undefined> }).requestWorkspaceTrust;
		if (typeof requestTrust === 'function') {
			await requestTrust({
				message: 'covexcode needs trust to read, write, and run commands in this folder.',
			});
			return;
		}
		await vscode.commands.executeCommand('workbench.trust.manage');
	}

	/**
	 * Chat-first is a trusted empty window. Opening a folder does not
	 * always show VS Code's own startup trust prompt, so Restricted Mode
	 * used to arrive silently and disable the agent. Ask immediately,
	 * with a non-modal toast -- not a center-screen system dialog -- and
	 * only once per folder set.
	 */
	async function promptTrustIfNeeded(): Promise<void> {
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (!shouldPromptForWorkspaceTrust(vscode.workspace.isTrusted, folders.length)) {
			return;
		}
		const key = folderTrustKey(folders.map(folder => folder.uri.toString()));
		if (promptedTrustFolders.has(key)) {
			return;
		}
		promptedTrustFolders.add(key);
		const choice = await vscode.window.showInformationMessage(TRUST_TOAST_MESSAGE, TRUST_TOAST_ACTION);
		if (choice === TRUST_TOAST_ACTION) {
			await requestFolderTrust();
		}
	}

	function ensureReady(workspace: WorkspaceContext, targetModel: string, targetApproval?: string): Promise<void> {
		if (!ready) {
			ready = (async () => {
				const candidates = launchCandidates();
				let selected: AgentCandidate | undefined;
				for (const candidate of candidates) {
					if (await probeBinaryExists(candidate.command)) {
						selected = candidate;
						break;
					}
				}
				// Checked before ensureCredentials() runs at all -- a fresh
				// install with no `covexcode` CLI used to walk through three
				// credential prompts before ever learning the binary itself
				// was missing. Thrown with `code: 'ENOENT'` so it lands on
				// the exact branch `describeStartupFailure` already handles.
				if (!selected) {
					const notFound = new Error(`spawn ${candidates[0]?.command ?? COVEXCODE_COMMAND} ENOENT`) as NodeJS.ErrnoException;
					notFound.code = 'ENOENT';
					throw notFound;
				}
				const covexcodeCommand = selected.command;
				if (!(await probeAcpSupported(covexcodeCommand))) {
					throw new AcpUnsupportedError();
				}
				const compatibility: { protocolVersion: number; agentVersion?: string } = { protocolVersion: 1 };
				if (selected.source === 'bundled') {
					const manifest = readBundledAgentManifest(context.extensionPath, process.platform, process.arch);
					if (manifest) {
						compatibility.protocolVersion = manifest.protocolVersion;
						compatibility.agentVersion = manifest.agentVersion;
					}
				}
				const cwd = workspace.cwd;
				const envOverrides = await ensureCredentials(context, covexcodeCommand, targetModel, targetApproval);
				// Keep the child on the same state directory the IDE reads for
				// doctor, account status, and inline completions. The CLI honors
				// this since 1.11.93; older external binaries simply ignore it.
				envOverrides.COVEXCODE_CONFIG_DIR = currentAgentStateDir();
				const acp = new AcpClient(covexcodeCommand, cwd, envOverrides, ['--acp'], compatibility);
				client = acp;
				// A crash mid-session must not leave the participant dead until
				// the window reloads. AcpClient already emits 'exit' when the
				// subprocess dies; tear the session down so the next message
				// re-launches (ensureReady re-runs because `ready` is cleared).
				acp.on('exit', () => discardSession());
				const initResult = await acp.initialize();
				agentImagesSupported = agentSupportsImages(initResult);
				agentMultiAgent = multiAgentCapabilities(initResult);
				manager.refresh();
				const mcpLoaded = loadMcpConfig({
					readFile: (file) => {
						try {
							return fs.readFileSync(file, 'utf8');
						} catch {
							return undefined;
						}
					},
					workspaceFolder: cwd,
					home: os.homedir(),
					env: process.env,
					// A workspace-scope server launches a command from the repository
					// under the user's own account, so it is only allowed in a folder
					// the user has already trusted. Reusing the editor's trust state
					// keeps that decision visible and revocable, where a separate
					// approval store could silently disagree with it.
					approve: (_server, scope) =>
						scope !== 'workspace' || vscode.workspace.isTrusted,
				});
				sessionId = await acp.newSession(
					cwd,
					mcpServersForSession(mcpLoaded, agentSupportsMcp(initResult)),
				);
				// Persistent, unlike the per-turn listener in requestHandler:
				// background teammates keep reporting after `prompt()` returns.
				acp.on('update', onAgentUpdate);
				sessionCwd = cwd;
				sessionModel = targetModel;
				sessionApproval = targetApproval;
			})().catch(error => {
				// A failed launch must not wedge every later message behind
				// the same rejected promise forever -- clear the memoized
				// attempt so the next chat message gets a fresh try, not a
				// permanently broken participant until the window reloads.
				ready = undefined;
				// `client` was assigned *before* the step that can fail
				// (`acp.initialize()` / `acp.newSession()`), so by the time we
				// get here the subprocess is running with no owner. Dispose it
				// rather than orphan it: its later `exit` fires
				// `discardSession()`, which would tear down whatever *healthy*
				// session a later message establishes, and a second process
				// would be spawned next turn.
				client?.dispose();
				client = undefined;
				sessionCwd = undefined;
				sessionModel = undefined;
				sessionApproval = undefined;
				throw error;
			});
		}
		return ready;
	}

	context.subscriptions.push(
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			discardSession();
			watchPackageJsonFiles();
			void promptTrustIfNeeded();
			void refreshFrameworkSurfaces(true);
		}),
		vscode.commands.registerCommand(PERMISSION_COMMAND, (...args: unknown[]) => {
			const parsed = parsePermissionCommandArgs(args);
			if (!parsed) {
				return;
			}
			if (permissionGate.respond(parsed.id, parsed.choice)) {
				if (parsed.choice === 'allow' || parsed.choice === 'reject') {
					rememberPermissionChoice(parsed.id, parsed.choice);
				}
			}
		}),
		vscode.commands.registerCommand(PERMISSION_ALWAYS_COMMAND, async (...args: unknown[]) => {
			const parsed = parseAlwaysCommandArgs(args);
			if (!parsed) {
				return;
			}
			const context = pendingPermissionContext.get(parsed.id);
			if (!context) {
				return;
			}
			if (parsed.choice === 'allow-always') {
				const action = context.request.toolCall.title ?? 'run this action';
				const kind = context.request.toolCall.kind ?? '';
				if (isDestructiveAlwaysAllow(kind, action)) {
					pendingPermissionContext.delete(parsed.id);
					permissionGate.respond(parsed.id, 'allow');
					return;
				}
				const confirmed = await confirmAlwaysAllow(kind, action);
				if (!confirmed) {
					pendingPermissionContext.delete(parsed.id);
					permissionGate.respond(parsed.id, 'allow');
					return;
				}
			}
			rememberPermissionChoice(parsed.id, parsed.choice);
			permissionGate.respond(parsed.id, parsed.choice === 'reject-always' ? 'reject' : 'allow');
		}),
		vscode.commands.registerCommand(REVIEW_COMMAND, async (...args: unknown[]) => {
			const id = parseReviewCommandArgs(args);
			if (id === undefined) {
				return;
			}
			const review = pendingReviews.get(id);
			if (!review) {
				return;
			}
			pendingReviews.delete(id);
			const merged = await pickHunks(review.newText, review.hunks);
			if (merged === undefined) {
				// QuickPick dismissed (Escape) -- the Allow/Reject links are
				// still live, so re-register in case they open the picker again.
				pendingReviews.set(id, review);
				return;
			}
			permissionGate.respond(id, 'partial', merged);
		}),
		vscode.commands.registerCommand(TRUST_COMMAND, async () => {
			await requestFolderTrust();
		}),
		vscode.workspace.onDidGrantWorkspaceTrust(() => {
			void vscode.commands.executeCommand('workbench.action.chat.open');
			void vscode.window.showInformationMessage('This folder is trusted. Chat can read, write, and run here now.');
		}),
		{ dispose: () => {
			for (const watcher of packageJsonWatchers) {
				watcher.dispose();
			}
		} },
	);
	watchPackageJsonFiles();
	void promptTrustIfNeeded();
	// The badge used to refresh only on folder change, so a window that
	// launched already inside a project never showed it.
	void refreshFrameworkSurfaces();

	const requestHandler: vscode.ChatRequestHandler = async (request, chatContext, stream, token) => {
		activeTurnId = '';
		const turnScopeId = String(++turnScopeCounter);
		if (!vscode.workspace.isTrusted) {
			stream.markdown(restrictedModeMarkdown());
			return;
		}

		// Slash commands (`/provider`, `/model`) are local UI flows -- they must
		// not be forwarded to ACP as ordinary chat prompts.
		if (request.command === 'provider') {
			const outcome = await changeProviderFlow(context, discardSession);
			stream.markdown(providerCommandMarkdown(outcome, expectsBundledAgent()));
			return;
		}
		if (request.command === 'model') {
			const outcome = await changeModelFlow(context, discardSession);
			stream.markdown(modelCommandMarkdown(outcome, expectsBundledAgent()));
			return;
		}
		if (request.command === 'help') {
			stream.markdown(helpMarkdown());
			return;
		}
		if (request.command === 'doctor') {
			stream.markdown(await doctorReadoutMarkdown());
			return;
		}
		if (request.command === 'event') {
			stream.markdown(await eventCommand(request.prompt));
			return;
		}
		if (request.command === 'mode') {
			const next = await togglePermissionMode();
			stream.markdown(permissionModeMarkdown(next));
			return;
		}
		if (request.command === 'feedback') {
			if (!feedbackEnabled()) {
				stream.markdown('Feedback is turned off in settings.');
				return;
			}
			openGeneralFeedback(request.prompt);
			return;
		}

		// Inline chat (Ctrl+I in an editor) is a propose-only flow: the selected
		// editor buffer is the source of truth, covexcode runs in `edit` mode, and
		// its write/edit diffs are rendered as an in-editor accept/reject session
		// rather than applied to disk. Detected via `chatParticipantPrivate`'s
		// `location2`, which is a `ChatRequestEditorData` only at the editor
		// location (the panel, terminal and notebook locations all lack `.document`).
		const inlineEditorData = (request as vscode.ChatRequest & { location2?: vscode.ChatRequestEditorData }).location2;
		const isInline = inlineEditorData?.document !== undefined;
		// Inline chat has its own empty history and must not discard the shared
		// panel session (which "New Chat" reuse is guarding against below). A
		// checkpoint restore also empties history without starting a new chat,
		// so it must not discard the session the restore just rewound.
		if (shouldStartFreshSession(chatContext.history.length, isInline, restoredCheckpoint) && client) {
			// VS Code's "New Chat" reuses this extension host, so without
			// this the next empty-history request would keep talking to the
			// previous HeadlessSession -- every "new chat" was the same
			// conversation on the daemon side.
			discardSession();
			pendingHistoryReplay = false;
		}
		restoredCheckpoint = false;
		const workspace = currentWorkspace();
		// Attach the detected framework so workspacePromptPrefix() hides the
		// stack in the model's own context (see that function's comment on the
		// framework line). Memoized per cwd by frameworkFor() above, so this is
		// one package.json read per workspace, not per turn.
		const workspaceWithFramework = { ...workspace, framework: await frameworkFor(workspace.cwd) };
		const hasImageAttachment = request.references.some(r => r.value instanceof vscode.ChatReferenceBinaryData);
		const requestedModelId = request.model?.id;
		const effectiveModel = resolveEffectiveModelName(
			requestedModelId,
			vscode.workspace.getConfiguration('covexcode').get<string>('model'),
			hasImageAttachment,
		);

		// If user selected a BYOK model, verify that credentials exist
		const modelDesc = resolveModelDescriptor(requestedModelId ?? effectiveModel);
		if (modelDesc.isBYOK) {
			const providerKey = await context.secrets.get(secretKeyForProvider(modelDesc.provider));
			const envKey = modelDesc.envVar ? process.env[modelDesc.envVar] : undefined;
			if (!providerKey && !envKey) {
				stream.markdown(missingApiKeyMarkdown(modelDesc));
				return;
			}
		}

		// Resolve approval posture from the chat input's permission picker
		// (`Default Approvals`, `Bypass Approvals`, `Autopilot`) and `covexcode.permissionMode`.
		const requestSessionResource = (request as vscode.ChatRequest & { sessionResource?: vscode.Uri }).sessionResource?.toString()
			?? vscode.window.activeChatPanelSessionResource?.toString();
		const requestPermissionLevel = (request as vscode.ChatRequest & { permissionLevel?: string }).permissionLevel;
		if (requestSessionResource && requestPermissionLevel) {
			livePermissionLevelBySession.set(requestSessionResource, requestPermissionLevel);
		}
		const effectiveApproval = resolveEffectiveApproval(
			requestPermissionLevel,
			vscode.workspace.getConfiguration('covexcode').get<string>('permissionMode'),
		);

		if (sessionCwd !== undefined && sessionCwd !== workspace.cwd) {
			discardSession();
		}
		if (sessionModel !== undefined && sessionModel !== effectiveModel) {
			discardSession();
		}
		if (sessionApproval !== undefined && sessionApproval !== effectiveApproval.envValue) {
			discardSession();
		}
		try {
			await ensureReady(workspace, effectiveModel, effectiveApproval.envValue);
		} catch (error) {
			if (error instanceof SetupCancelled) {
				stream.markdown('Configuration needed -- send another message when you\'re ready to set covexcode up.');
			} else {
				stream.markdown(describeStartupFailure(error, process.platform, { bundled: expectsBundledAgent() }));
			}
			return;
		}
		if (!client || !sessionId) {
			stream.markdown("covexcode isn't ready yet -- try again in a moment.");
			return;
		}
		if (!workspace.hasFolder) {
			stream.markdown(
				'No folder is open in this window, so I don\'t have a project working directory. ' +
					'Use **File > Open Folder**, then send your message again if you want me to work in a project.\n\n',
			);
		}
		const activeClient = client;
		const activeSessionId = sessionId;

		// Registry-backed panels. Handled after `ensureReady` so a first
		// `/teammates` or `/tasks` can establish the session; each gates on
		// the capability the agent advertised, so an older sidecar degrades
		// to the observed-only view instead of showing "method not found".
		if (request.command === 'agents') {
			const running = agentActivity.list().filter(agent => agent.state === 'running');
			if (!agentMultiAgent.subagents) {
				stream.markdown(agentActivity.markdown());
				return;
			}
			try {
				stream.markdown(agentsMarkdown(await activeClient.listAgents(workspace.cwd), running));
			} catch (error) {
				stream.markdown(`Could not read the agent definitions: ${describeError(error)}`);
			}
			return;
		}
		if (request.command === 'teammates') {
			if (!agentMultiAgent.teammates) {
				stream.markdown(`${agentActivity.markdown()}\n\n_This agent build predates the persisted teammate registry; showing only teammates observed in this window._`);
				return;
			}
			try {
				stream.markdown(teammatesMarkdown(await activeClient.listTeammates(workspace.cwd)));
			} catch (error) {
				stream.markdown(`Could not read teammates: ${describeError(error)}`);
			}
			return;
		}
		if (request.command === 'tasks') {
			if (!agentMultiAgent.tasks) {
				stream.markdown('This agent build predates the task registry. Update covexcode to use `/tasks`.');
				return;
			}
			try {
				stream.markdown(tasksMarkdown(await activeClient.listTasks(workspace.cwd)));
			} catch (error) {
				stream.markdown(`Could not read tasks: ${describeError(error)}`);
			}
			return;
		}
		if (request.command === 'inbox') {
			if (!agentMultiAgent.mailbox) {
				stream.markdown('This agent build predates the mailbox registry. Update covexcode to use `/inbox`.');
				return;
			}
			const owner = request.prompt.trim().split(/\s+/)[0] || 'lead';
			try {
				stream.markdown(inboxMarkdown(owner, await activeClient.inbox(workspace.cwd, owner)));
			} catch (error) {
				stream.markdown(`Could not read the inbox: ${describeError(error)}`);
			}
			return;
		}
		// `tool_call_update`'s own `title` is usually absent (headless.rs
		// only sets it on the initial `tool_call`) -- without remembering
		// it here, the completion/failure line renderUpdate shows would
		// have no label at all. Scoped to one turn, not the whole session:
		// a fresh Map per requestHandler call, same lifetime as `stream`.
		const toolCallTitles = new Map<string, string>();
		const toolCallDiffs = new Map<string, Extract<ToolCallContent, { type: 'diff' }>>();
		const diffTracker = new TurnDiffTracker(workspace.cwd);
		const shownBrowserPreviews = new Set<string>();
		const turnAllowedFiles = new Set<string>();
		const turnUsage = createTurnUsage();
		// Inline edit carries the editor buffer and the paths whose diffs were
		// already emitted, so renderUpdate can convert each `diff` into a
		// `stream.textEdit` and the end of the turn can finalize them.
		const inlineEdit: InlineEditContext | undefined = isInline && inlineEditorData
			? { cwd: workspace.cwd, primaryDocument: inlineEditorData.document, touched: new Set<string>() }
			: undefined;
		// `lsp` results arrive as plain text on the completed tool call; this
		// context lets renderUpdate turn them into linked diagnostics once per
		// call. The getter reads the capability after `initialize` has landed.
		const diagnostics: DiagnosticsRenderContext = {
			lspEnabled: () => agentMultiAgent.lsp,
			cwd: workspace.cwd,
			shown: new Set<string>(),
		};

		// Per-turn timing, collected only when `covexcode.trace.performance`
		// is on. The output channel is local; nothing is sent anywhere.
		let turnStartedAt = 0;
		let firstTextAt: number | undefined;
		const toolStarts = new Map<string, number>();
		let toolCount = 0;
		let toolTotalMs = 0;
		let promptTokens = 0;
		let cachedTokens = 0;
		const onUpdate = (notification: SessionNotification) => {
			if (notification.sessionId === activeSessionId && !token.isCancellationRequested) {
				const update = notification.update;
				if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && firstTextAt === undefined) {
					firstTextAt = performance.now();
				}
				if (update.sessionUpdate === 'usage_update') {
					if (typeof update.prompt_tokens === 'number') {
						promptTokens += update.prompt_tokens;
					}
					if (typeof update.cached_tokens === 'number') {
						cachedTokens += update.cached_tokens;
					}
				}
				if (update.sessionUpdate === 'tool_call' && update.toolCallId) {
					toolStarts.set(update.toolCallId, performance.now());
				}
				if (update.sessionUpdate === 'tool_call_update' && update.toolCallId && (update.status === 'completed' || update.status === 'failed')) {
					const began = toolStarts.get(update.toolCallId);
					if (began !== undefined) {
						toolStarts.delete(update.toolCallId);
						toolTotalMs += performance.now() - began;
						toolCount += 1;
					}
				}
				renderUpdate(notification.update, stream, toolCallTitles, toolCallDiffs, openedDevServerUrls, shownBrowserPreviews, turnUsage, sessionUsage, inlineEdit, diagnostics, diffTracker);
				updateUsageIndicator();
			}
		};
		const onPermissionRequest = (
			permissionRequest: RequestPermissionRequest,
			respond: (outcome: RequestPermissionOutcome) => void,
		) => {
			if (token.isCancellationRequested) {
				respond({ outcome: 'cancelled' });
				return;
			}
			if (permissionRequest.sessionId === activeSessionId) {
				const liveLevel = (requestSessionResource ? livePermissionLevelBySession.get(requestSessionResource) : undefined) ?? requestPermissionLevel;
				const currentEffectiveApproval = resolveEffectiveApproval(
					liveLevel,
					vscode.workspace.getConfiguration('covexcode').get<string>('permissionMode'),
				);
				void askPermission(permissionRequest, diffContentProvider, stream, permissionGate, workspace.cwd, showRejectFeedbackFor, turnScopeId, currentEffectiveApproval.bypassPrompt, preEditSnapshotStore, requestSessionResource, turnAllowedFiles, toolCallDiffs, diffTracker)
					.then(respond)
					.catch(() => respond({ outcome: 'cancelled' }));
			} else {
				respond({ outcome: 'cancelled' });
			}
		};
		const onBrowserCheckRequest = (
			browserRequest: CheckInBrowserRequest,
			respond: (outcome: CheckInBrowserOutcome) => void,
		) => {
			if (browserRequest.sessionId === activeSessionId) {
				void checkInBrowser(browserRequest.url).then(respond);
			} else {
				respond({ outcome: 'failed', reason: 'browser check arrived for a different session' });
			}
		};
		const onBrowserInteractRequest = (
			interactRequest: InteractInBrowserRequest,
			respond: (outcome: InteractInBrowserOutcome) => void,
		) => {
			if (interactRequest.sessionId === activeSessionId) {
				void interactInBrowser(interactRequest.url, interactRequest.interaction).then(respond);
			} else {
				respond({ outcome: 'failed', reason: 'browser interaction arrived for a different session' });
			}
		};

		const effectiveModelSupportsImages = agentImagesSupported && (modelDesc.capabilities.imageInput ?? true);
		if (hasImageAttachment && !effectiveModelSupportsImages) {
			stream.markdown(
				`⚠️ **${modelDesc.name}** does not support image analysis.\n\n` +
				`To analyze images or screenshots, please switch to a vision-capable model:\n` +
				`- **Auto** *(Recommended — automatically routes images to vision)*\n` +
				`- **DeepSeek Flash** *(Included with Covexcode)*\n` +
				`- **GPT-4o** or **GPT-4o mini** *(OpenAI BYOK)*\n\n` +
				`You can switch anytime using the model picker at the bottom of the chat or by typing \`/model\`.\n`
			);
			return;
		}

		// History replay across session resets/model switches/cold start
		let historyContextText: string | undefined;
		let historyRetainedImages: PromptContentBlock[] = [];
		const needsHistoryReplay = (pendingHistoryReplay || !client) && chatContext.history.length > 0 && !isInline;
		if (needsHistoryReplay) {
			const targetModelSpec = {
				maxInputTokens: modelDesc.maxInputTokens || 128_000,
				maxOutputTokens: modelDesc.maxOutputTokens || 4096,
				capabilities: { imageInput: effectiveModelSupportsImages },
			};
			const formatted = formatChatHistoryForModel(
				chatContext.history,
				targetModelSpec,
				imageCache,
				request.prompt.length,
			);
			historyContextText = formatted.contextText;
			historyRetainedImages = [...formatted.retainedImages];
		}

		const content = isInline && inlineEditorData
			? inlineEditPrompt(request, inlineEditorData, workspaceWithFramework)
			: await attachReferencesToPrompt(
				request,
				workspaceWithFramework,
				effectiveModelSupportsImages,
				chatContext.history.length,
				imageCache,
				historyContextText,
				historyRetainedImages,
			);
		// Registered *after* the `await` above so a throw while reading an
		// attachment (e.g. a binary reference whose bytes can't be loaded)
		// can't leak these: they were previously added before any `try`, so
		// that failure path skipped the `finally` that removes them, and each
		// such turn piled another four listeners + `onCancel` onto the shared,
		// long-lived `activeClient`.
		activeTurnSessionResource = requestSessionResource;
		activeClient.on('update', onUpdate);
		activeClient.on('permissionRequest', onPermissionRequest);
		activeClient.on('browserCheckRequest', onBrowserCheckRequest);
		activeClient.on('browserInteractRequest', onBrowserInteractRequest);
		// v1 has no cancellation plumbing into HeadlessSession yet -- see
		// covexcode's own transport.rs docs on `session/cancel`. A cancelled
		// request here still waits for the in-flight turn to finish rather
		// than abandoning it silently.
		const onCancel = token.onCancellationRequested(() => {
			permissionGate.cancelAll();
			if (!isInline) {
				void reviewController.onTurnEnded(activeSessionId, requestSessionResource);
			}
		});
		if (!isInline) {
			void reviewController.bindSession(activeSessionId, requestSessionResource);
		}
		try {
			// `request.mode` only exists once the fork's `chatParticipantPrivate`
			// proposal is on (see `patches/109-...`); read it defensively so the
			// extension still builds against the stable `vscode.ChatRequest`.
			const mode = (request as vscode.ChatRequest & { mode?: string }).mode;
			// Inline edit forces covexcode's propose-only `edit` mode. A plain
			// panel turn sends `normal` explicitly so a prior `plan`/`edit` turn
			// can't leave the shared session in a stale mode (`mode` is per-turn,
			// but covexcode keeps the last value when the field is omitted).
			turnStartedAt = performance.now();
			const promptPromise = activeClient.prompt(activeSessionId, content, isInline ? 'edit' : mode === 'plan' ? 'plan' : 'normal');
			pendingHistoryReplay = false;
			const turnResult = await promptPromise;
			activeTurnId = String(turnResult.turn);
			if (vscode.workspace.getConfiguration('covexcode').get<boolean>('trace.performance', false)) {
				const turnMs = performance.now() - turnStartedAt;
				const ttft = firstTextAt === undefined ? 'n/a' : `${(firstTextAt - turnStartedAt).toFixed(1)}ms`;
				const tools = toolCount === 0 ? '0' : `${toolCount} (avg ${(toolTotalMs / toolCount).toFixed(1)}ms)`;
				const cache = promptTokens > 0 && cachedTokens > 0
					? ` · cache ${((cachedTokens / promptTokens) * 100).toFixed(1)}%`
					: '';
				performanceOutput.appendLine(
					`turn ${turnResult.turn}: ttft ${ttft} · turn ${turnMs.toFixed(1)}ms · tools ${tools}${cache} · stop ${turnResult.stopReason}`,
				);
			}
			// A turn stopped by the tool-step limit or the output cap used to
			// look like the agent simply stopped after its last step. Say which
			// limit was hit and how to continue.
			const stopNote = stopReasonNote(turnResult.stopReason);
			if (stopNote && !token.isCancellationRequested) {
				stream.markdown(`\n\n*${stopNote}*\n`);
			}
			// Finalize every resource that received a proposed diff so VS Code's
			// inline editing session knows no more edits are coming and can offer
			// accept/reject. No-op in the panel (inlineEdit is undefined there).
			if (inlineEdit) {
				for (const fsPath of inlineEdit.touched) {
					stream.textEdit(vscode.Uri.file(fsPath), true);
				}
			}
			// Rendered only on a clean turn end, never after an error -- a
			// failed turn's partial usage would be a misleading number. One
			// line regardless of how many `usage_update`s arrived, since a
			// multi-response turn emits one per LLM response. The session
			// total is cumulative and includes partial spend from an earlier
			// failed turn, which is the honest number for cost.
			const footnote = [turnUsage.footnote(), sessionUsageFootnote(sessionUsage.total(), sessionCostRate())]
				.filter((line): line is string => line !== undefined)
				.join(' · ');
			if (footnote && !token.isCancellationRequested) {
				stream.markdown(`\n\n*${footnote}*\n`);
			}
		} catch (error) {
			if (!token.isCancellationRequested) {
				stream.markdown(`covexcode stopped responding: ${describeError(error)}`);
			}
			// Only tear down the session when the failure is actually fatal.
			// Discarding on every prompt error would also throw away a healthy
			// session (and the model's context) for a normal API/model error.
			if (!activeClient.isAlive || isFatalSessionError(error)) {
				discardSession();
			}
		} finally {
			activeTurnSessionResource = undefined;
			clearTurnGrants(workspace.cwd, turnScopeId);
			activeClient.off('update', onUpdate);
			activeClient.off('permissionRequest', onPermissionRequest);
			activeClient.off('browserCheckRequest', onBrowserCheckRequest);
			activeClient.off('browserInteractRequest', onBrowserInteractRequest);
			onCancel.dispose();
			if (!isInline) {
				await reviewController.onTurnEnded(activeSessionId, requestSessionResource);
			}
		}
	};

	const participant = vscode.chat.createChatParticipant(PARTICIPANT_ID, requestHandler);
	context.subscriptions.push(participant);
	context.subscriptions.push({ dispose: () => discardSession() });

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.onPermissionLevelChanged', (sessionUri: unknown, level: unknown) => {
			if (typeof level !== 'string') {
				return;
			}
			const key = typeof sessionUri === 'string' && sessionUri.length > 0
				? sessionUri
				: vscode.window.activeChatPanelSessionResource?.toString();
			if (key) {
				livePermissionLevelBySession.set(key, level);
			}
			const resolved = resolveEffectiveApproval(
				level,
				vscode.workspace.getConfiguration('covexcode').get<string>('permissionMode'),
			);
			if (resolved.bypassPrompt && (!key || !activeTurnSessionResource || key === activeTurnSessionResource)) {
				permissionGate.allowAll();
			}
		}),
		vscode.commands.registerCommand('covexcode.togglePermissionMode', async () => {
			const next = await togglePermissionMode();
			void vscode.window.showInformationMessage(
				`covexcode: permission mode is now ${next.toUpperCase()} — ${permissionModeDescription(next)}.`,
			);
		}),
	);

	// Target of the diagnostics card's `path:line:column` links. Arguments
	// arrive from a command URI, so treat them as untrusted JSON, not as
	// already-typed values.
	context.subscriptions.push(
		vscode.commands.registerCommand(
			OPEN_DIAGNOSTIC_COMMAND,
			async (fsPath: unknown, line: unknown, column: unknown) => {
				if (typeof fsPath !== 'string') {
					return;
				}
				const document = await vscode.workspace.openTextDocument(vscode.Uri.file(fsPath));
				const editor = await vscode.window.showTextDocument(document);
				const lineNumber = Math.max(0, (typeof line === 'number' ? line : 1) - 1);
				const columnNumber = Math.max(0, (typeof column === 'number' ? column : 1) - 1);
				const position = new vscode.Position(
					Math.min(lineNumber, Math.max(0, document.lineCount - 1)),
					columnNumber,
				);
				editor.selection = new vscode.Selection(position, position);
				editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
			},
		),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.rollback', async () => {
			// Reads client/sessionId fresh on each invocation, not a value
			// captured at registration time -- both are only set once the
			// first chat message actually establishes a session.
			if (!client || !sessionId) {
				void vscode.window.showInformationMessage("covexcode: no session yet -- send a message first.");
				return;
			}
			const activeClient = client;
			const activeSessionId = sessionId;
			try {
				// Peek at the journal first so the picker reflects exactly what
				// an undo would touch, then confirm by *choosing* the scope --
				// same posture as the TUI's own /rollback: decide before
				// touching disk, not after.
				const { changes, shellWarning } = await activeClient.listChanges(activeSessionId);
				if (!changes.some(c => c.action !== 'blocked')) {
					const hint = shellWarning ? ` ${shellWarning}` : '';
					void vscode.window.showInformationMessage(`covexcode: nothing to undo.${hint}`);
					return;
				}
				const scope = await pickRollbackScope(changes);
				if (!scope) {
					return;
				}
				if (scope.kind === 'blocked') {
					const why = scope.reason ? ` ${scope.reason}` : '';
					void vscode.window.showInformationMessage(`covexcode: can't undo that file.${why}`);
					return;
				}
				const options = scope.kind === 'all'
					? undefined
					: scope.kind === 'turn'
						? { turn: scope.turn }
						: { files: scope.files };
				const summary = await activeClient.rollback(activeSessionId, options);
				void vscode.window.showInformationMessage(`covexcode: ${summary}`);
				const cleared = scope.kind === 'files' ? scope.files : undefined;
				await reviewController.onExternalRollback(
					activeSessionId,
					cleared,
					vscode.window.activeChatPanelSessionResource?.toString(),
				);
			} catch (error) {
				void vscode.window.showErrorMessage(`covexcode: couldn't roll back (${describeError(error)})`);
			}
		}),
	);

	context.subscriptions.push(
		// Invoked by the native "Restore Checkpoint" button rendered above each
		// user message (MenuId.ChatMessageCheckpoint). VS Code's own restore path
		// is a no-op for covexcode chat -- there's no IChatEditingSession -- so the
		// core patch 108-chat-restore-checkpoint-covexcode.patch detects a covexcode
		// request and delegates here with its 1-based turn number.
		//
		// "Restore to before `turn`" = put every file touched at this turn or
		// later back to the state it held just before this turn began, so an
		// edit in turn 2 is undone while turn 1's edit survives. covexcode's
		// journal keeps the per-turn before-state for exactly this; the request
		// uses `restoreBeforeTurn`, not the first-touch `turn` filter.
		vscode.commands.registerCommand('covexcode.restoreCheckpoint', async (turn?: number, knownChanges?: any[]) => {
			const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
			const toDeletePaths = (knownChanges || [])
				.map(c => typeof c === 'string' ? c : (c.action === 'delete' ? c.path : undefined))
				.filter((p): p is string => Boolean(p));

			const deleteKnownFilesAndCloseTabs = () => deletePathsAndCloseTabs(toDeletePaths, wsFolder);

			if (!client || !sessionId) {
				await deleteKnownFilesAndCloseTabs();
				void vscode.window.showInformationMessage("covexcode: rolled back turn files.");
				return;
			}
			// No turn argument (e.g. invoked from the command palette) means
			// there's no checkpoint to scope to -- defer to the full picker.
			if (turn === undefined) {
				await vscode.commands.executeCommand('covexcode.rollback');
				return;
			}
			const activeClient = client;
			const activeSessionId = sessionId;
			try {
				await deleteKnownFilesAndCloseTabs();
				// covexcode's rollback restores the files and truncates the
				// model's conversation history to the same turn, so the next
				// prompt continues from the restored checkpoint rather than
				// remembering work the user just undid.
				const summary = await activeClient.rollback(activeSessionId, { restoreBeforeTurn: turn });
				// The core patch removes the later chat requests after this
				// command returns; keep the ACP session alive for the next
				// prompt even if that leaves its history array empty.
				restoredCheckpoint = true;

				await deleteKnownFilesAndCloseTabs();

				if (!summary.startsWith("Rolled back nothing")) {
					void vscode.window.showInformationMessage(`covexcode: [turn ${turn}] ${summary}`);
					return;
				}
				// A "nothing" here is ambiguous: the turn made no file edits, or it
				// changed files through a shell command (`run_command`), which the
				// journal tracks by name but cannot undo. Surface that context so
				// the message explains itself instead of leaving the user guessing.
				try {
					const { shellWarning } = await activeClient.listChanges(activeSessionId);
					void vscode.window.showWarningMessage(`covexcode: [turn ${turn}] ${summary}${shellWarning ? ` ${shellWarning}` : ''}`);
				} catch {
					void vscode.window.showWarningMessage(`covexcode: [turn ${turn}] ${summary}`);
				}
			} catch (error) {
				await deleteKnownFilesAndCloseTabs();
				void vscode.window.showErrorMessage(`covexcode: couldn't restore checkpoint (${describeError(error)})`);
			} finally {
				await reviewController.onExternalRollback(
					activeSessionId,
					undefined,
					vscode.window.activeChatPanelSessionResource?.toString(),
				);
			}
		}),
	);

	// Helper to let command palette callers pick a pending review item when invoked without arguments.
	const pickReviewEntryFromPalette = async (
		sessionResource: string | undefined,
		source: 'undoable' | 'blocked',
		placeHolder: string,
	): Promise<PublishedReviewEntry | undefined> => {
		const state = await reviewController.getState(sessionResource);
		const items = source === 'undoable' ? state.undoable : state.blocked;
		if (items.length === 0) {
			void vscode.window.showInformationMessage(
				source === 'undoable' ? 'covexcode: no pending changes to review.' : 'covexcode: no un-undoable notices to dismiss.',
			);
			return undefined;
		}
		const picked = await vscode.window.showQuickPick(
			items.map(entry => ({
				label: entry.displayPath,
				description: entry.kind,
				detail: entry.reason,
				entry,
			})),
			{ placeHolder },
		);
		return picked?.entry;
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.inlineDiff.accept', async (uriStr: string, hunkIndex: number) => {
			await inlineDiffManager.acceptHunk(uriStr, hunkIndex);
		}),
		vscode.commands.registerCommand('covexcode.inlineDiff.reject', async (uriStr: string, hunkIndex: number) => {
			await inlineDiffManager.rejectHunk(uriStr, hunkIndex);
		}),
		vscode.commands.registerCommand('covexcode.inlineDiff.acceptAll', async (targetPath?: string) => {
			await inlineDiffManager.acceptAll(targetPath);
		}),
		vscode.commands.registerCommand('covexcode.inlineDiff.rejectAll', async (targetPath?: string) => {
			await inlineDiffManager.rejectAll(targetPath);
		}),
		vscode.commands.registerCommand('covexcode.review.accept', async (targetPath?: string, sessionResource?: string) => {
			if (targetPath) {
				await inlineDiffManager.acceptAll(targetPath);
				return reviewController.accept([targetPath], sessionResource);
			}
			const picked = await pickReviewEntryFromPalette(sessionResource, 'undoable', 'Select an agent change to accept');
			if (!picked) {
				return undefined;
			}
			await inlineDiffManager.acceptAll(picked.path);
			return reviewController.accept([picked.path], sessionResource);
		}),
		vscode.commands.registerCommand('covexcode.review.acceptAll', async (sessionResource?: string) => {
			await inlineDiffManager.acceptAll();
			return reviewController.acceptAll(sessionResource);
		}),
		vscode.commands.registerCommand('covexcode.review.reject', async (targetPath?: string, sessionResource?: string) => {
			if (targetPath) {
				await inlineDiffManager.rejectAll(targetPath);
				return reviewController.reject([targetPath], sessionResource);
			}
			const picked = await pickReviewEntryFromPalette(sessionResource, 'undoable', 'Select an agent change to reject');
			if (!picked) {
				return undefined;
			}
			await inlineDiffManager.rejectAll(picked.path);
			return reviewController.reject([picked.path], sessionResource);
		}),
		vscode.commands.registerCommand('covexcode.review.rejectAll', async (sessionResource?: string) => {
			await inlineDiffManager.rejectAll();
			return reviewController.rejectAll(sessionResource);
		}),
		vscode.commands.registerCommand('covexcode.review.openDiff', async (targetPath?: string, sessionResource?: string) => {
			if (targetPath) {
				return reviewController.openDiff(targetPath, sessionResource);
			}
			const picked = await pickReviewEntryFromPalette(sessionResource, 'undoable', 'Select a changed file to inspect diff');
			if (!picked) {
				return undefined;
			}
			return reviewController.openDiff(picked.path, sessionResource);
		}),
		vscode.commands.registerCommand('covexcode.review.dismissBlocked', async (targetPath?: string, sessionResource?: string) => {
			if (targetPath) {
				return reviewController.dismissBlocked([targetPath], sessionResource);
			}
			const picked = await pickReviewEntryFromPalette(sessionResource, 'blocked', 'Select a notice to dismiss');
			if (!picked) {
				return undefined;
			}
			return reviewController.dismissBlocked([picked.path], sessionResource);
		}),
		vscode.commands.registerCommand('covexcode.review.getState', async (sessionResource?: string) => {
			return reviewController.getState(sessionResource);
		}),
		vscode.window.onDidChangeActiveChatPanelSessionResource(resource => {
			void reviewController.onSessionSwitched(resource?.toString());
		}),
	);

	void reviewController.rehydrate();

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.getTurnChanges', async (turn?: number) => {
			if (!client || !sessionId) {
				return [];
			}
			try {
				const { changes } = await client.listChanges(sessionId);
				if (turn === undefined || turn <= 1) {
					return changes.filter(c => c.action !== 'blocked');
				}
				return changes.filter(c => c.turn >= turn && c.action !== 'blocked');
			} catch {
				return [];
			}
		}),
	);

	context.subscriptions.push(
		// Closes a real gap: before this, a mistyped API key (or a switch to
		// a different provider) had no in-product fix -- `ensureCredentials`
		// only re-prompts when a value is *missing*, never when it's wrong,
		// so the only recovery was hand-editing settings.json and clearing
		// SecretStorage by hand. Runs the setup wizard immediately (same as
		// chat `/provider`) rather than asking the user to send another
		// message -- and forces a prompt even when `~/.covexcode/config.toml`
		// already exists, because clearing IDE settings alone would otherwise
		// silently fall through to that file.
		vscode.commands.registerCommand('covexcode.changeProvider', async () => {
			const outcome = await changeProviderFlow(context, discardSession);
			if (outcome.kind === 'ok') {
				void vscode.window.showInformationMessage(
					`covexcode: using ${outcome.summary}. Send a chat message to start a session with the new credentials.`,
				);
			} else if (outcome.kind === 'cancelled') {
				void vscode.window.showInformationMessage('covexcode: provider change cancelled.');
			} else if (outcome.kind === 'no-binary') {
				void vscode.window.showErrorMessage(
					expectsBundledAgent()
						? "covexcode: couldn't find its bundled agent runtime. Reinstall or update Covexcode IDE."
						: "covexcode: couldn't find the `covexcode` CLI. Install it first, or set `covexcode.path` in Settings.",
				);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.setApiKey', async (targetProvider?: string | [string]) => {
			const provider = Array.isArray(targetProvider) ? targetProvider[0] : targetProvider;
			const outcome = await setApiKeyFlow(context, discardSession, provider);
			if (outcome === 'ok') {
				void vscode.window.showInformationMessage(
					'covexcode: API key saved securely. Send a chat message to use it.',
				);
			} else if (outcome === 'cancelled') {
				void vscode.window.showInformationMessage('covexcode: API key change cancelled.');
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.signIn', async () => {
			try {
				const session = await vscode.authentication.getSession(AUTH_PROVIDER_ID, [], {
					createIfNone: true,
				});
				authProvider.refreshFromDisk();
				updateAccountIndicator();
				const who = session.account.label;
				void vscode.window.showInformationMessage(
					`covexcode: signed in as ${who}. Credentials saved to ${currentAgentStateDir()}.`,
				);
			} catch (err) {
				if (err instanceof DeviceLoginError && /cancelled/i.test(err.message)) {
					void vscode.window.showInformationMessage('covexcode: sign-in cancelled.');
					return;
				}
				const message = err instanceof Error ? err.message : String(err);
				void vscode.window.showErrorMessage(`covexcode: sign-in failed — ${message}`);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.signOut', async () => {
			logoutLocal();
			await clearAccountCredentials();
			authProvider.refreshFromDisk();
			void vscode.window.showInformationMessage('covexcode: signed out of covexcode.com.');
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.showAccount', async () => {
			const status = readAccountStatus();
			if (!status.signedIn) {
				const choice = await vscode.window.showInformationMessage(
					'Not signed in to covexcode.com. Sign in opens the browser (Settings → Accounts → covexcode.com).',
					'Sign In',
				);
				if (choice === 'Sign In') {
					await vscode.commands.executeCommand('covexcode.signIn');
				}
				return;
			}
			const who = status.email || 'covexcode.com account';
			const detail = [
				`Account:  ${who}`,
				status.endpoint ? `Endpoint: ${status.endpoint}` : undefined,
				status.model ? `Model:    ${status.model}` : undefined,
				'',
				'Manage from Accounts (profile icon) → covexcode.com, or Sign Out below.',
			]
				.filter(line => line !== undefined)
				.join('\n');
			const choice = await vscode.window.showInformationMessage(detail, 'Sign Out', 'Open Account Page');
			if (choice === 'Sign Out') {
				await vscode.commands.executeCommand('covexcode.signOut');
			} else if (choice === 'Open Account Page') {
				await vscode.env.openExternal(vscode.Uri.parse('https://covexcode.com/account'));
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('covexcode.importFromVSCode', () => runImportFromVSCode(context)),
		vscode.commands.registerCommand('covexcode.chat.copyAll', async () => {
			try {
				await vscode.commands.executeCommand('workbench.action.chat.copyAll');
				void vscode.window.showInformationMessage('✓ Conversation copied to clipboard');
			} catch (error) {
				void vscode.window.showErrorMessage('Unable to copy conversation: ' + String(error));
			}
		}),
	);

	// One-shot, on first launch: if a VS Code-family install is present with
	// anything to import, offer once via a non-modal toast. The command above
	// stays available regardless, so "Not now" closes the nag but not the door.
	void maybePromptVSCodeImport(context);
}

const IMPORT_PROMPTED_STATE = 'covexcode.vscodeImportPrompted';

type ImportCategory = 'settings' | 'keybindings' | 'snippets' | 'extensions';

interface ImportCategoryItem extends vscode.QuickPickItem {
	category: ImportCategory;
}

/**
 * covexcode-ide's user-data directory, derived from `context.globalStorageUri`
 * (`<userData>/User/globalStorage/<publisher>.<name>`) rather than hardcoding
 * the product name -- so this survives a fork rename without a code change.
 */
function destinationUserDir(context: vscode.ExtensionContext): string {
	const storage = context.globalStorageUri.fsPath;
	return path.join(path.dirname(path.dirname(path.dirname(storage))), 'User');
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

function readJsonArray(filePath: string): unknown[] {
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 4));
}

// The merge rules live in vscodeImport.ts (pure + tested); these three write
// helpers are the only disk-touching glue, and they all go through the
// user-data directory VS Code itself watches -- so settings/keybindings/
// snippets hot-reload without a window restart.

function importSettings(context: vscode.ExtensionContext, src: Record<string, unknown>): number {
	const filePath = path.join(destinationUserDir(context), 'settings.json');
	writeJson(filePath, mergeSettings(readJsonObject(filePath) ?? {}, src));
	return Object.keys(src).length;
}

function importKeybindings(context: vscode.ExtensionContext, src: unknown[]): number {
	const filePath = path.join(destinationUserDir(context), 'keybindings.json');
	writeJson(filePath, mergeKeybindings(readJsonArray(filePath), src));
	return src.length;
}

function importSnippets(context: vscode.ExtensionContext, snippets: SnippetFile[]): number {
	const dir = path.join(destinationUserDir(context), 'snippets');
	for (const snippet of snippets) {
		writeJson(path.join(dir, snippet.name), snippet.content);
	}
	return snippets.length;
}

async function importExtensions(ids: string[]): Promise<number> {
	const installed = new Set(vscode.extensions.all.map(ext => ext.id.toLowerCase()));
	let count = 0;
	for (const id of ids) {
		if (installed.has(id.toLowerCase())) {
			continue;
		}
		try {
			await vscode.commands.executeCommand('workbench.extensions.installExtension', id);
			count++;
		} catch {
			// Gallery miss or the user cancelled this one id -- keep going.
		}
	}
	return count;
}

async function pickSourceInstall(installs: SourceInstall[]): Promise<SourceInstall | undefined> {
	if (installs.length === 1) {
		return installs[0];
	}
	const picked = await vscode.window.showQuickPick(
		installs.map(install => ({
			label: install.label,
			description: install.userDataDir,
			install,
		})),
		{ placeHolder: 'Import from which install?' },
	);
	return (picked as { install?: SourceInstall } | undefined)?.install;
}

async function pickImportCategories(snapshot: ImportSnapshot): Promise<ImportCategoryItem[] | undefined> {
	const items: ImportCategoryItem[] = [];
	if (snapshot.settings && Object.keys(snapshot.settings).length > 0) {
		items.push({ label: 'Settings', description: `${Object.keys(snapshot.settings).length} keys`, picked: true, category: 'settings' });
	}
	if (snapshot.keybindings && snapshot.keybindings.length > 0) {
		items.push({ label: 'Keybindings', description: `${snapshot.keybindings.length} bindings`, picked: true, category: 'keybindings' });
	}
	if (snapshot.snippets.length > 0) {
		items.push({ label: 'Snippets', description: `${snapshot.snippets.length} files`, picked: true, category: 'snippets' });
	}
	if (snapshot.extensionIds.length > 0) {
		items.push({ label: 'Extensions', description: `${snapshot.extensionIds.length} installed`, picked: true, category: 'extensions' });
	}
	if (items.length === 0) {
		void vscode.window.showInformationMessage(
			`${snapshot.install.label} has nothing to import (no settings, keybindings, snippets, or extensions).`,
		);
		return undefined;
	}
	const picked = await vscode.window.showQuickPick(items, {
		canPickMany: true,
		placeHolder: `Choose what to import from ${snapshot.install.label}`,
	});
	return picked;
}

async function runImportFromVSCode(context: vscode.ExtensionContext): Promise<void> {
	const installs = detectSourceInstalls(os.homedir(), process.platform, process.env);
	if (installs.length === 0) {
		void vscode.window.showInformationMessage('No VS Code installation found to import from.');
		return;
	}
	const install = await pickSourceInstall(installs);
	if (!install) {
		return;
	}
	const snapshot = collectSourceSnapshot(install);
	const chosen = await pickImportCategories(snapshot);
	if (!chosen || chosen.length === 0) {
		return;
	}

	const wanted = new Set(chosen.map(item => item.category));
	const parts: string[] = [];
	if (wanted.has('settings') && snapshot.settings) {
		parts.push(`${importSettings(context, snapshot.settings)} settings`);
	}
	if (wanted.has('keybindings') && snapshot.keybindings) {
		parts.push(`${importKeybindings(context, snapshot.keybindings)} keybindings`);
	}
	if (wanted.has('snippets') && snapshot.snippets.length > 0) {
		parts.push(`${importSnippets(context, snapshot.snippets)} snippets`);
	}
	if (wanted.has('extensions') && snapshot.extensionIds.length > 0) {
		const installed = await importExtensions(snapshot.extensionIds);
		if (installed > 0) {
			parts.push(`${installed} extensions`);
		}
	}

	void vscode.window.showInformationMessage(
		parts.length > 0
			? `covexcode: imported ${parts.join(', ')} from ${snapshot.install.label}.`
			: 'covexcode: import finished — nothing new to import.',
	);
}

async function maybePromptVSCodeImport(context: vscode.ExtensionContext): Promise<void> {
	if (context.globalState.get<boolean>(IMPORT_PROMPTED_STATE, false)) {
		return;
	}
	const importable = detectSourceInstalls(os.homedir(), process.platform, process.env)
		.map(collectSourceSnapshot)
		.filter(hasImportableContent);
	if (importable.length === 0) {
		// Nothing to import yet -- don't set the flag, so an install that
		// appears later still gets offered once.
		return;
	}
	await context.globalState.update(IMPORT_PROMPTED_STATE, true);
	const label = importable.length === 1
		? `Import settings, keybindings, and extensions from ${importable[0].install.label}?`
		: 'Import settings, keybindings, and extensions from a VS Code install?';
	const choice = await vscode.window.showInformationMessage(label, 'Import', 'Not now');
	if (choice === 'Import') {
		await runImportFromVSCode(context);
	}
}

/**
 * Builds the prompt for an editor inline-chat turn (Ctrl+I). The selected
 * editor buffer -- including unsaved changes -- is the source of truth, so it
 * is embedded in full rather than read back from disk; covexcode runs this turn
 * in `edit` mode (propose-only) and its write/edit diffs come back as
 * reviewable inline edits rather than on-disk writes.
 */
function inlineEditPrompt(
	request: vscode.ChatRequest,
	editorData: vscode.ChatRequestEditorData,
	workspace: WorkspaceContext,
): PromptContentBlock[] {
	const document = editorData.document;
	const relativePath = document.uri.scheme === 'file'
		? (path.relative(workspace.cwd, document.uri.fsPath) || path.basename(document.uri.fsPath))
		: document.uri.toString();
	const selection = editorData.selection;
	const selectionLine = selection.isEmpty
		? 'No text is selected (the cursor is the only anchor).'
		: `The user selected lines ${selection.start.line + 1} through ${selection.end.line + 1}.`;
	const languageId = document.languageId || 'text';

	const body = [
		`File: ${relativePath}`,
		selectionLine,
		'',
		`Instruction: ${request.prompt}`,
		'',
		'Current editor buffer (source of truth -- may include unsaved changes):',
		'```' + languageId,
		document.getText(),
		'```',
	].join('\n');
	return [{ type: 'text', text: prependWorkspacePrefix(body, workspacePromptPrefix(workspace)) }];
}

/**
 * Folds `request.references` -- context the user attached via `@`-mentions
 * or the Integrated Browser's element-picker / console-log-to-chat /
 * screenshot features (`browserEditorChatFeatures.ts`, upstream and
 * unpatched in this fork) -- into the content blocks `AcpClient.prompt`
 * actually sends. covexcode never built any attachment UI: every one of these
 * arrives as an ordinary `ChatPromptReference`, the same mechanism any chat
 * participant gets once `covexcode.agent` is the active default agent.
 *
 * Two reference shapes carry real content and are read from disk here: a
 * `Uri` (a `#file`/`@`-mentioned file or doc) and a `Location` (a
 * `#sym`-attached symbol). Both become a structured markdown section --
 * path, language fence, and the file's text (or the symbol's line range) --
 * rather than the bare path string an earlier version emitted, which is what
 * makes `@file`/`@symbol` context actually useful to the model. Image
 * attachments are `ContentBlock::Image` blocks (`ChatReferenceBinaryData`
 * `.data()` is async, which is why this function is `async`); raw string
 * references (console logs, CSS selectors) pass through unchanged, and
 * anything `referenceContextSection` can't resolve is skipped rather than
 * injected as a "[unrecognized]" marker.
 */
async function attachReferencesToPrompt(
	request: vscode.ChatRequest,
	workspace: WorkspaceContext,
	supportsImages: boolean,
	historyLength = 0,
	imageCache?: ImageCache,
	historyContextText?: string,
	historyRetainedImages: readonly PromptContentBlock[] = [],
): Promise<PromptContentBlock[]> {
	const sections: string[] = [];
	const images: PromptContentBlock[] = [];
	let omittedImage = false;
	let imageIndex = 0;
	// Reads a workspace file's text for a `Uri`/`Location` reference. Only
	// `file:` references reach this -- `referenceContextSection` filters on
	// scheme before calling -- and an unreadable path (directory, deleted
	// file) throws, which `referenceContextSection` turns into a path-only
	// fallback rather than failing the whole prompt.
	const readTextFile = async (fsPath: string): Promise<string> => {
		const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath));
		return new TextDecoder().decode(bytes);
	};

	for (const reference of request.references) {
		if (reference.value instanceof vscode.ChatReferenceBinaryData) {
			if (!supportsImages) {
				// The daemon's initialize result is authoritative: a text-only
				// model must not be handed image bytes it would reject or read
				// as garbage. Tell the model once so it can point the user at
				// /model instead of silently ignoring the attachment.
				if (!omittedImage) {
					sections.push('The user attached an image, but the current model cannot read images. ' +
						'The image was omitted; switch to a vision model with /model to use screenshots.');
					omittedImage = true;
				}
				continue;
			}
			const mime = reference.value.mimeType;
			if (mime && !mime.startsWith('image/')) {
				continue;
			}
			const bytes = await reference.value.data();
			if (bytes.byteLength > 8 * 1024 * 1024) {
				sections.push('An attached image was omitted because it exceeds the 8 MB size limit.');
				continue;
			}
			const base64Data = Buffer.from(bytes).toString('base64');
			if (imageCache) {
				const turnKey = (request as { id?: string }).id || `turn-${Math.floor(historyLength / 2) + 1}`;
				imageCache.set(turnKey, imageIndex++, {
					data: base64Data,
					mimeType: mime || 'image/png',
					name: reference.name,
				});
			}
			images.push({
				type: 'image',
				data: base64Data,
				mimeType: mime || 'image/png',
			});
			continue;
		}
		const section = await referenceContextSection(reference, readTextFile);
		if (section) {
			sections.push(section);
		}
	}

	const referent = detectDeicticReferent(request.prompt);
	if (referent?.kind === 'ui') {
		const surface = formatFocusedSurface({
			editorLabel: vscode.window.activeTextEditor?.document.fileName,
			editorLanguageId: vscode.window.activeTextEditor?.document.languageId,
			terminalName: vscode.window.activeTerminal?.name,
		});
		sections.push('The user is pointing at something on screen ("this option", "the leftmost pane", "the button at the very bottom"). '
			+ 'If the running app is not already open in the browser preview, open it and use the page text accessibility tree to resolve the target instead of guessing a file path.'
			+ (surface ? `\nCurrently focused: ${surface}` : ''));
	}

	const promptText = historyContextText
		? `${historyContextText}\n\n${request.prompt}`
		: request.prompt;
	const userText = sections.length > 0 ? `${sections.join('\n\n')}\n\n${promptText}` : promptText;
	const text = prependWorkspacePrefix(userText, workspacePromptPrefix(workspace));
	return [{ type: 'text', text }, ...historyRetainedImages, ...images];
}

function restrictedModeMarkdown(): vscode.MarkdownString {
	const line = new vscode.MarkdownString(undefined, true);
	line.isTrusted = { enabledCommands: [TRUST_COMMAND] };
	line.appendMarkdown(`${describeRestrictedMode()}\n\n`);
	line.appendMarkdown(`[$(shield) Trust this folder](command:${TRUST_COMMAND})\n\n`);
	return line;
}

/**
 * A codicon per `ToolCallStatus`, matching the pattern VS Code's own
 * built-in chat participants already use for tool-call rendering (a
 * spinning icon that becomes a check or an error, not plain text) --
 * `stream.markdown` renders `$(name)` codicon syntax natively as long as
 * the `MarkdownString` passed to it has `supportThemeIcons` set, which
 * `stream.markdown(someString)` alone does not (see the call site below).
 */
function toolCallStatusIcon(status: ToolCallStatus | undefined): string {
	switch (status) {
		case 'pending':
			return '$(circle-outline)';
		case 'in_progress':
			return '$(loading~spin)';
		case 'completed':
			return '$(check)';
		case 'failed':
			return '$(error)';
		default:
			return '$(circle-outline)';
	}
}

/**
 * Appends a tool-call title, working around a real gap in `appendText()`'s
 * own escaping rather than a hypothetical one -- confirmed live in a built
 * dmg, not just reasoned about, and confirmed again here against the real
 * bundled `marked` + KaTeX extension (`src/vs/base/common/marked/marked.js`,
 * `markedKatexExtension.ts`), not just by re-reading the code a second time.
 *
 * A command's title starts with a literal "$ " (`tools.rs`'s
 * `Action::label`); `appendText()`'s escaping calls `escapeIcons()`, which
 * only escapes text shaped like `$(word)` (protecting prose that happens to
 * mention a real icon), never a bare "$" with no parens after it. That "$ "
 * sails through unescaped, lands right after this icon's own "$(...)"
 * syntax, and the chat renderer's KaTeX math support reads everything
 * between the two "$"s as inline math -- silently swallowing the icon and
 * however much of the title comes before the next "$", which is exactly the
 * "$ " itself.
 *
 * A first attempt at fixing this wrapped a `$`-containing title in an inline
 * code span instead, on the theory that code spans are tokenized before any
 * later inline rule gets to look inside them -- verified false by actually
 * running the real tokenizer: `marked`'s inline-token loop tries registered
 * extensions (including the KaTeX one) *before* its own code-span rule, so
 * the backtick fence is just an ordinary character to the math regex, and
 * the span never exists. It also leaked a stray backtick into the next
 * markdown link. Left as a cautionary comment, not a second version to
 * maintain: the actual fix is to escape the character `appendText()` misses,
 * not to route around its escaping with a different construct.
 *
 * `escapeMarkdownSyntaxTokens`'s own character class (`\`*_{}[]()#+!~`, see
 * `htmlContent.ts`) never included `$` -- there was never a supported way to
 * ask `appendText()` to do this for us. This runs the real `appendText()`
 * first (for everything it already escapes correctly) via a throwaway
 * `MarkdownString`, then escapes the one remaining gap by hand.
 */
function appendTitleSafely(line: vscode.MarkdownString, title: string): void {
	const escaped = new vscode.MarkdownString(undefined, true);
	escaped.appendText(title);
	line.appendMarkdown(escaped.value.replace(/\$/g, '\\$&'));
}

/**
 * Renders one tool call as a native `ChatToolInvocationPart` instead of a
 * markdown line. This is the fix for the spinner/check duplication:
 * `stream.markdown` only ever *appends* a new part, so the in-progress
 * `$(loading~spin)` line stayed visible underneath the `$(check)` line once
 * the tool completed. A tool-invocation part carrying `enablePartialUpdate`
 * is matched by `toolCallId` on the model side
 * (`ChatModel._handleExternalToolInvocationUpdate`), which flips the *same*
 * row from its running spinner to a check in place rather than pushing a
 * second row.
 *
 * The spinner/check icons are drawn by the chat renderer itself (see
 * `BaseChatToolInvocationSubPart.getIcon`), so the message is just the title
 * -- no manual `$(...)` codicon, unlike the old markdown path. `toolName` is
 * only used to key/name the invocation and is not shown for a generic
 * (non-terminal, non-MCP) tool; `toolCallId` is the field that correlates the
 * completion update back to this row.
 */
type ChatToolInvocationPartWithDiffCard = vscode.ChatToolInvocationPart & {
	toolSpecificData?: { kind: 'diffCard'; data: DiffCardData };
};

/** Attaches typed diff card payload to ChatToolInvocationPart without raw casts. */
function attachDiffCardPayload(part: vscode.ChatToolInvocationPart, data: DiffCardData): void {
	(part as ChatToolInvocationPartWithDiffCard).toolSpecificData = { kind: 'diffCard', data };
}

function pushToolInvocation(
	toolCallId: string,
	title: string,
	kind: string | undefined,
	status: ToolCallStatus | undefined,
	stream: vscode.ChatResponseStream,
	diff?: Extract<ToolCallContent, { type: 'diff' }>,
	permissionRequestId?: string,
	detail?: string,
	streamingDiffTarget?: { filePath: string; isNewFile: boolean },
): void {
	const message = new vscode.MarkdownString(undefined, true);
	message.supportHtml = true;

	const part = new vscode.ChatToolInvocationPart(kind ?? (diff || streamingDiffTarget ? 'edit' : 'covexcode'), toolCallId);
	part.enablePartialUpdate = true;
	part.isComplete = status === 'completed' || status === 'failed';

	if (diff) {
		const cardStatus = permissionRequestId ? 'awaiting-permission' : (status === 'completed' ? 'applied' : (status === 'failed' ? 'failed' : 'streaming'));
		const effectiveHunks = ensureDiffHunks(diff.hunks, diff.oldText, diff.newText);
		const diffData = computeDiffCardData(toolCallId, diff.path, effectiveHunks, cardStatus, permissionRequestId, diff.oldText === undefined ? true : undefined);
		attachDiffCardPayload(part, diffData);
	} else if (streamingDiffTarget) {
		const diffData = computeDiffCardData(toolCallId, streamingDiffTarget.filePath, undefined, 'streaming', undefined, streamingDiffTarget.isNewFile);
		attachDiffCardPayload(part, diffData);
	} else {
		appendTitleSafely(message, title);
		if (detail) {
			// The update line is data (a subagent's label and round), not authored
			// markdown; appendText keeps a command's `$` or a path's `_` literal.
			message.appendMarkdown('\n\n');
			message.appendText(detail);
		}
	}

	part.invocationMessage = message;
	if (part.isComplete) {
		part.pastTenseMessage = message;
	}
	stream.push(part);
}

function renderToolCallInvocation(
	update: SessionUpdate,
	title: string,
	stream: vscode.ChatResponseStream,
	diff?: Extract<ToolCallContent, { type: 'diff' }>,
	streamingDiffTarget?: { filePath: string; isNewFile: boolean },
): void {
	// A foreground subagent's `tool_call_update` carries its latest step as
	// plain text (see headless.rs's run_agent_batch). Showing it under the
	// parent `agent` row is what makes a multi-round child look alive instead
	// of a spinner with no progress.
	const detail = update.status === 'in_progress' && update.content?.type === 'content'
		? update.content.text
		: undefined;
	pushToolInvocation(update.toolCallId!, title, update.kind, update.status, stream, diff, undefined, detail, streamingDiffTarget);
}

/**
 * Auto-opens the Integrated Browser the moment a shell command's own output
 * mentions a dev server it just started (a "Local: http://localhost:5173/"
 * line, the same shape `npm run dev`/`vite`/`python3 -m http.server` all
 * print) -- without the model needing to decide to call `check_in_browser`
 * first. VS Code's own equivalent (`autoOpenLocalhostUrls`) does the same
 * thing for exactly the same reason: a human watching an agent scaffold a
 * project expects to *see* it the moment it's running, not only once the
 * model separately decides that's worth doing.
 *
 * Scoped deliberately narrow to avoid the false-positive class this could
 * otherwise cause:
 * - Only from a shell command's (`run_command`, title `"$ ..."`) own
 *   *plain-text* output (`ToolCallContent`'s `content` variant) -- never
 *   from a file read/write, whose content could just as easily be a URL
 *   *string* the code happens to contain (a comment, a config value)
 *   rather than a server this session actually started.
 * - `findLocalhostUrl` itself only ever matches `localhost`/`127.0.0.1`/
 *   `0.0.0.0` (see that module's own doc comment) -- never a real,
 *   non-local URL a command's output might mention (a deploy target, a
 *   README link, a curl target).
 * - Each URL only triggers this once per extension-host lifetime
 *   (`openedDevServerUrls`), not once per line of matching output -- a dev
 *   server's own log output often repeats its own "Local:" URL, and
 *   `ensureBrowserTab` reuses the Integrated Browser pane rather than
 *   opening a second one, but there's no reason to redo that work every
 *   time the server reprints its Local: line.
 * - Fire-and-forget, failure swallowed: this is a convenience layered on
 *   top of whatever the command's own result already is, never something
 *   that should turn a successful command into a failed turn.
 */
function autoOpenDevServerUrl(update: SessionUpdate, title: string | undefined, openedDevServerUrls: Set<string>): void {
	if (update.content?.type !== 'content' || !title?.startsWith('$ ')) {
		return;
	}
	const url = findLocalhostUrl(update.content.text);
	if (!url || openedDevServerUrls.has(url)) {
		return;
	}
	openedDevServerUrls.add(url);
	// Reveal only. `checkInBrowser` used to run here too, which opened a
	// second editor group beside the one `LocalhostLinkOpenerContribution`
	// already created from the same terminal "Local:" line.
	// The `.catch` is the whole point of "failure swallowed" in the doc
	// comment above: `ensureBrowserTab` rejects with `Browser tab did not
	// open.`, and the bare `void` left that rejection unhandled in the
	// extension host.
	void ensureBrowserTab(url).catch(() => {});
}

interface InlineEditContext {
	/** The workspace cwd, used to resolve a `diff.path` to a filesystem path. */
	cwd: string;
	/** The editor the user invoked Ctrl+I on -- preferred when a diff targets it. */
	primaryDocument: vscode.TextDocument;
	/** Filesystem paths already emitted as `textEdit`s, finalized at turn end. */
	touched: Set<string>;
}

/** The `lsp` capability and per-turn state the diagnostics card needs. */
interface DiagnosticsRenderContext {
	/** Read through a getter: the capability is learned during `initialize`. */
	readonly lspEnabled: () => boolean;
	readonly cwd: string;
	/** Tool calls already rendered, so a repeated completion cannot duplicate. */
	readonly shown: Set<string>;
}

const OPEN_DIAGNOSTIC_COMMAND = 'covexcode.openDiagnostic';

function diagnosticSeverityIcon(severity: LspDiagnostic['severity']): string {
	switch (severity) {
		case 'error':
			return '$(error)';
		case 'warning':
			return '$(warning)';
		case 'info':
			return '$(info)';
		default:
			return '$(lightbulb)';
	}
}

/** Link labels are paths and numbers; escape the two characters that could end one. */
function escapeLinkLabel(text: string): string {
	return text.replace(/[\\[\]]/g, '\\$&');
}

/** One clickable `path:line:column` link, resolved against the workspace cwd. */
function locationLink(location: LspLocation, cwd: string): string {
	const absolute = path.isAbsolute(location.path)
		? location.path
		: path.join(cwd, location.path);
	const args = encodeURIComponent(JSON.stringify([absolute, location.line, location.column]));
	const label = escapeLinkLabel(`${location.path}:${location.line}:${location.column}`);
	return `[${label}](command:${OPEN_DIAGNOSTIC_COMMAND}?${args})`;
}

/**
 * Turns a completed `lsp` diagnostics tool call into a compact list of
 * clickable `path:line:column` links. Gated on the `lsp` capability, and the
 * message is appended with `appendText` -- it comes from a language server,
 * not from this extension, so it must never be parsed as Markdown.
 */
function renderLspDiagnostics(
	update: SessionUpdate,
	title: string | undefined,
	stream: vscode.ChatResponseStream,
	context: DiagnosticsRenderContext,
): void {
	if (!context.lspEnabled() || !title?.startsWith('diagnostics ')) {
		return;
	}
	if (update.sessionUpdate !== 'tool_call_update' || update.status !== 'completed') {
		return;
	}
	if (update.content?.type !== 'text') {
		return;
	}
	const key = update.toolCallId ?? title;
	if (context.shown.has(key)) {
		return;
	}
	const diagnostics = parseLspDiagnostics(update.content.text);
	if (diagnostics.length === 0) {
		return;
	}
	context.shown.add(key);

	const markdown = new vscode.MarkdownString(undefined, true);
	markdown.isTrusted = { enabledCommands: [OPEN_DIAGNOSTIC_COMMAND] };
	markdown.appendMarkdown(`$(warning) ${diagnosticsSummary(diagnostics)}\n\n`);
	for (const diagnostic of diagnostics.slice(0, 10)) {
		markdown.appendMarkdown(
			`${diagnosticSeverityIcon(diagnostic.severity)} ${locationLink(diagnostic, context.cwd)} `,
		);
		markdown.appendText(diagnostic.message);
		markdown.appendMarkdown('\n\n');
	}
	if (diagnostics.length > 10) {
		markdown.appendMarkdown(`…and ${diagnostics.length - 10} more.\n\n`);
	}
	stream.markdown(markdown);
}

/**
 * Definition and references results are bare `path:line:column` rows; the
 * same link treatment applies, without a severity or message. Hover text is
 * deliberately left in the tool row: it is arbitrary markup from the server,
 * and there is no safe compact rendering for it.
 */
function renderLspLocations(
	update: SessionUpdate,
	title: string,
	stream: vscode.ChatResponseStream,
	context: DiagnosticsRenderContext,
): void {
	if (update.sessionUpdate !== 'tool_call_update' || update.status !== 'completed') {
		return;
	}
	if (update.content?.type !== 'text') {
		return;
	}
	const key = update.toolCallId ?? title;
	if (context.shown.has(key)) {
		return;
	}
	const locations = parseLspLocations(update.content.text);
	if (locations.length === 0) {
		return;
	}
	context.shown.add(key);

	const markdown = new vscode.MarkdownString(undefined, true);
	markdown.isTrusted = { enabledCommands: [OPEN_DIAGNOSTIC_COMMAND] };
	if (title.startsWith('definition ')) {
		markdown.appendMarkdown('$(go-to-file) Definition\n\n');
	} else {
		markdown.appendMarkdown(
			`$(references) ${locations.length} reference${locations.length === 1 ? '' : 's'}\n\n`,
		);
	}
	for (const location of locations.slice(0, 10)) {
		markdown.appendMarkdown(`${locationLink(location, context.cwd)}\n\n`);
	}
	if (locations.length > 10) {
		markdown.appendMarkdown(`…and ${locations.length - 10} more.\n\n`);
	}
	stream.markdown(markdown);
}

/** Route a completed `lsp` call to the renderer for its action. */
function renderLspToolResult(
	update: SessionUpdate,
	title: string | undefined,
	stream: vscode.ChatResponseStream,
	context: DiagnosticsRenderContext,
): void {
	if (!context.lspEnabled() || !title) {
		return;
	}
	if (title.startsWith('diagnostics ')) {
		renderLspDiagnostics(update, title, stream, context);
	} else if (title.startsWith('definition ') || title.startsWith('references ')) {
		renderLspLocations(update, title, stream, context);
	} else if (title.startsWith('hover ')) {
		renderLspHover(update, title, stream, context);
	} else if (title.startsWith('symbols ')) {
		renderLspSymbols(update, title, stream, context);
	}
}

/**
 * A completed `symbols` call becomes a compact outline. Names are shown in a
 * dynamically sized code fence, like hover, so server-supplied text cannot
 * become Markdown; the file's name comes from the agent's own label.
 */
function renderLspSymbols(
	update: SessionUpdate,
	title: string,
	stream: vscode.ChatResponseStream,
	context: DiagnosticsRenderContext,
): void {
	if (update.sessionUpdate !== 'tool_call_update' || update.status !== 'completed') {
		return;
	}
	if (update.content?.type !== 'text') {
		return;
	}
	const key = update.toolCallId ?? title;
	if (context.shown.has(key)) {
		return;
	}
	const symbols = parseLspSymbols(update.content.text);
	if (symbols.length === 0) {
		return;
	}
	context.shown.add(key);

	const markdown = new vscode.MarkdownString(undefined, true);
	markdown.appendMarkdown(
		`$(symbol-class) ${symbols.length} symbol${symbols.length === 1 ? '' : 's'}`,
	);
	const subject = title.slice('symbols '.length).trim();
	if (subject) {
		markdown.appendMarkdown(' in ');
		markdown.appendText(subject);
	}
	markdown.appendMarkdown('\n\n');
	markdown.appendMarkdown(markdownCodeFence(symbols.join('\n')));
	stream.markdown(markdown);
}

const HOVER_TEXT_LIMIT = 4_000;

/**
 * Hover text is arbitrary Markdown from the language server. It is shown in a
 * dynamically sized code fence (never parsed as Markdown), capped, and with
 * the common single outer fence unwrapped. That keeps a hover that happens to
 * contain a link or command inert.
 */
function renderLspHover(
	update: SessionUpdate,
	title: string,
	stream: vscode.ChatResponseStream,
	context: DiagnosticsRenderContext,
): void {
	if (update.sessionUpdate !== 'tool_call_update' || update.status !== 'completed') {
		return;
	}
	if (update.content?.type !== 'text') {
		return;
	}
	const key = update.toolCallId ?? title;
	if (context.shown.has(key)) {
		return;
	}
	const hover = unwrapHoverMarkdown(update.content.text);
	if (!hover) {
		return;
	}
	context.shown.add(key);
	const clipped = hover.length > HOVER_TEXT_LIMIT
		? `${hover.slice(0, HOVER_TEXT_LIMIT)}\n… (${hover.length - HOVER_TEXT_LIMIT} characters clipped)`
		: hover;
	const markdown = new vscode.MarkdownString(undefined, true);
	markdown.appendMarkdown('$(info) Hover\n\n');
	markdown.appendMarkdown(markdownCodeFence(clipped));
	stream.markdown(markdown);
}

function renderUpdate(
	update: SessionUpdate,
	stream: vscode.ChatResponseStream,
	toolCallTitles: Map<string, string>,
	toolCallDiffs: Map<string, Extract<ToolCallContent, { type: 'diff' }>>,
	openedDevServerUrls: Set<string>,
	shownBrowserPreviews: Set<string>,
	turnUsage: TurnUsage,
	sessionUsage: SessionUsage,
	inlineEdit: InlineEditContext | undefined,
	diagnostics: DiagnosticsRenderContext | undefined,
	diffTracker?: TurnDiffTracker,
): void {
	switch (update.sessionUpdate) {
		case 'agent_message_chunk': {
			const content = update.content;
			if (content?.type === 'text') {
				stream.markdown(stripOversizedDataUris(content.text));
			}
			break;
		}
		case 'tool_call':
		case 'tool_call_update': {
			// Inline edit converts covexcode's proposed `diff` straight into an
			// in-editor edit rather than a tool-call card in the panel.
			if (inlineEdit && update.content?.type === 'diff') {
				const diff = update.content;
				const fsPath = resolvePathAgainstCwd(inlineEdit.cwd, diff.path);
				const document = inlineEdit.primaryDocument.uri.fsPath === fsPath
					? inlineEdit.primaryDocument
					: vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && d.uri.fsPath === fsPath);
				if (document) {
					const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
					stream.textEdit(document.uri, [new vscode.TextEdit(fullRange, diff.newText)]);
					inlineEdit.touched.add(document.uri.fsPath);
				} else {
					const line = new vscode.MarkdownString(undefined, true);
					line.appendMarkdown(`$(edit) Proposed a change to \`${diff.path}\` (not open in the editor -- open it to review).\n\n`);
					stream.markdown(line);
				}
				break;
			}
			if (update.toolCallId && update.title) {
				toolCallTitles.set(update.toolCallId, update.title);
			}
			if (update.toolCallId && update.content?.type === 'diff') {
				toolCallDiffs.set(update.toolCallId, update.content);
				diffTracker?.recordKnownDiff(update.content);
			}
			let diff = update.content?.type === 'diff'
				? update.content
				: (update.toolCallId ? toolCallDiffs.get(update.toolCallId) : undefined);
			const title = update.title ?? (update.toolCallId ? toolCallTitles.get(update.toolCallId) : undefined) ?? (diff ? diff.path : undefined);
			let streamingDiffTarget: { filePath: string; isNewFile: boolean } | undefined;
			if (!diff && update.toolCallId && diffTracker) {
				if (update.status === 'completed') {
					diff = diffTracker.finalize(update.toolCallId);
					if (diff) {
						toolCallDiffs.set(update.toolCallId, diff);
					}
				} else if (update.status === 'failed') {
					diffTracker.cancel(update.toolCallId);
				} else if (title) {
					diffTracker.observeToolTitle(title);
					streamingDiffTarget = diffTracker.getPending(update.toolCallId) ?? diffTracker.captureBefore(update.toolCallId, title);
				}
			}
			if (title && update.toolCallId) {
				renderToolCallInvocation(update, title, stream, diff, streamingDiffTarget);
			} else if (title) {
				// Fallback for a tool call that arrived without a toolCallId
				// (nothing to correlate a completion against): the old
				// markdown line, which still renders a status icon but cannot
				// replace itself in place.
				const line = new vscode.MarkdownString(undefined, true);
				line.appendMarkdown(`${toolCallStatusIcon(update.status)} `);
				appendTitleSafely(line, title);
				line.appendMarkdown('\n\n');
				stream.markdown(line);
			}
			if (diagnostics) {
				renderLspToolResult(update, title, stream, diagnostics);
			}
			// check_in_browser's screenshot is for the model (ACP image
			// block). Putting it in chat as a data URI used to flood the
			// panel with raw base64 -- the renderer does not treat a
			// hundreds-of-KB data URI as an image. The live page is already
			// in the Integrated Browser; tell the human that once per tool.
			if (update.content?.type === 'image') {
				const previewKey = update.toolCallId ?? 'browser-preview';
				if (!shownBrowserPreviews.has(previewKey)) {
					shownBrowserPreviews.add(previewKey);
					const line = new vscode.MarkdownString(undefined, true);
					line.appendMarkdown(`$(globe) ${describeBrowserPreview()}\n\n`);
					stream.markdown(line);
				}
			}
			autoOpenDevServerUrl(update, title, openedDevServerUrls);
			break;
		}
		case 'usage_update':
			// Consumed, not rendered: one footnote at end of turn (see
			// createTurnUsage / sessionUsage) rather than a line per update,
			// because a multi-response turn would otherwise print several
			// counts mid-stream.
			turnUsage.record(update);
			sessionUsage.record(update);
			break;
		default:
			// Every other legal ACP v1 variant covexcode doesn't emit yet --
			// see protocol.rs's own doc comment on SessionUpdate. Nothing to
			// render, not an error.
			break;
	}
}

interface SetupResult {
	/** Registry id from `providers.rs` (e.g. "deepseek"), or '' for a
	 * manually-entered custom endpoint -- same meaning as `LlmConfig.provider`
	 * on the Rust side, see that field's own doc comment on why it matters
	 * (it's what makes a provider's `default_temperature()` apply). */
	provider: string;
	endpoint: string;
	model: string;
	apiKey: string;
}

type ProviderFlowOutcome =
	| { kind: 'ok'; summary: string }
	| { kind: 'cancelled' }
	| { kind: 'no-binary' };

type ModelFlowOutcome =
	| { kind: 'ok'; summary: string }
	| { kind: 'cancelled' }
	| { kind: 'no-binary' }
	| { kind: 'no-provider' };

/** Resolve the `covexcode` binary the same way `ensureReady` does, without
 * spawning an ACP session -- needed by `/provider` and `/model`, which only
 * need `--providers-json`. */
async function resolveCovexcodeBinary(): Promise<string | undefined> {
	const candidates = launchCandidates();
	for (const candidate of candidates) {
		if (await probeBinaryExists(candidate.command)) {
			return candidate.command;
		}
	}
	return undefined;
}

async function persistSetupResult(context: vscode.ExtensionContext, entered: SetupResult): Promise<void> {
	const config = vscode.workspace.getConfiguration('covexcode');
	await config.update('provider', entered.provider, vscode.ConfigurationTarget.Global);
	await config.update('endpoint', entered.endpoint, vscode.ConfigurationTarget.Global);
	await config.update('model', entered.model, vscode.ConfigurationTarget.Global);
	await context.secrets.store(SECRET_API_KEY, entered.apiKey);
}

function setupSummary(entered: SetupResult): string {
	const providerLabel = entered.provider || 'custom endpoint';
	return `${providerLabel} / ${entered.model}`;
}

/**
 * Full provider → model → API key wizard, then persist + discard any live
 * ACP session. Used by chat `/provider` and `covexcode.changeProvider`.
 */
async function changeProviderFlow(
	context: vscode.ExtensionContext,
	discardSession: () => void,
): Promise<ProviderFlowOutcome> {
	const covexcodeCommand = await resolveCovexcodeBinary();
	if (!covexcodeCommand) {
		return { kind: 'no-binary' };
	}
	const entered = await runSetupFlow(covexcodeCommand);
	if (!entered) {
		return { kind: 'cancelled' };
	}
	await persistSetupResult(context, entered);
	discardSession();
	return { kind: 'ok', summary: setupSummary(entered) };
}

/**
 * Model-only switch for the currently configured provider. Keeps the stored
 * API key; updates `covexcode.model` (and endpoint if the registry entry
 * differs). Falls back to the full provider flow when no provider is set.
 */
async function changeModelFlow(
	context: vscode.ExtensionContext,
	discardSession: () => void,
): Promise<ModelFlowOutcome> {
	const covexcodeCommand = await resolveCovexcodeBinary();
	if (!covexcodeCommand) {
		return { kind: 'no-binary' };
	}
	const config = vscode.workspace.getConfiguration('covexcode');
	const providerId = config.get<string>('provider', '').trim();
	if (!providerId) {
		// Custom endpoint or unset -- can't list registry models; offer the
		// full provider flow instead of a dead-end QuickPick.
		const entered = await runSetupFlow(covexcodeCommand);
		if (!entered) {
			return { kind: 'cancelled' };
		}
		await persistSetupResult(context, entered);
		discardSession();
		return { kind: 'ok', summary: setupSummary(entered) };
	}

	let providers: ProviderDescriptor[];
	try {
		providers = await fetchProviders(covexcodeCommand);
	} catch {
		return { kind: 'no-provider' };
	}
	const provider = providers.find(p => p.id === providerId);
	if (!provider || provider.models.length === 0) {
		return { kind: 'no-provider' };
	}

	const currentModel = config.get<string>('model', '');
	const model = await vscode.window.showQuickPick(provider.models, {
		title: `covexcode -- pick a model for ${provider.label}`,
		placeHolder: currentModel || undefined,
		ignoreFocusOut: true,
	});
	if (!model) {
		return { kind: 'cancelled' };
	}

	// Model-only: do not rewrite endpoint. Overwriting with the registry
	// host (e.g. api.deepseek.com) breaks covexcode.com proxy logins that keep
	// provider=deepseek from older builds while pointing at llm.covexcode.com.
	await config.update('model', model, vscode.ConfigurationTarget.Global);
	discardSession();
	return { kind: 'ok', summary: `${provider.id} / ${model}` };
}

/** Prompt for an API key only and store it in SecretStorage. */
async function setApiKeyFlow(
	context: vscode.ExtensionContext,
	discardSession: () => void,
	targetProvider?: string,
): Promise<'ok' | 'cancelled'> {
	const config = vscode.workspace.getConfiguration('covexcode');
	let providerId = targetProvider || config.get<string>('provider', '').trim();
	if (!providerId) {
		const pick = await vscode.window.showQuickPick(
			[
				{ label: 'OpenAI', description: 'For GPT-4o, GPT-4o mini, o1, o3-mini', id: 'openai' },
				{ label: 'DeepSeek', description: 'For DeepSeek API key (when $5 credits run out)', id: 'deepseek' },
				{ label: 'Covexcode', description: 'Custom proxy key', id: 'covexcode' },
			],
			{ title: 'covexcode -- select provider for API key', ignoreFocusOut: true },
		);
		if (!pick) {
			return 'cancelled';
		}
		providerId = pick.id;
	}
	const envHint = providerId ? ` (or export ${providerEnvVarName(providerId)})` : '';
	const apiKey = await vscode.window.showInputBox({
		title: `covexcode -- set ${providerId} API key`,
		prompt: `API key stored securely, never written to settings.json${envHint}`,
		password: true,
		ignoreFocusOut: true,
		validateInput: value => (value.trim() ? undefined : 'An API key is required.'),
	});
	if (!apiKey) {
		return 'cancelled';
	}
	const secretKey = secretKeyForProvider(providerId);
	await context.secrets.store(secretKey, apiKey.trim());
	if (providerId === 'covexcode' || !config.get<string>('provider')) {
		await context.secrets.store(SECRET_API_KEY, apiKey.trim());
	}
	discardSession();
	return 'ok';
}

function providerCommandMarkdown(outcome: ProviderFlowOutcome, bundled = false): string {
	switch (outcome.kind) {
		case 'ok':
			return `Provider updated to **${outcome.summary}**. Send a normal chat message to use it.\n\n` +
				`You can also change this later with \`/provider\`, \`/model\`, or in **Settings → covexcode**.`;
		case 'cancelled':
			return 'Provider change cancelled -- existing credentials are unchanged.';
		case 'no-binary':
			return bundled
				? "Covexcode IDE couldn't find its bundled agent runtime. Reinstall or update Covexcode IDE, then run `/provider` again."
				: "Couldn't find the `covexcode` CLI. Install it, or set `covexcode.path` in Settings, then run `/provider` again.";
	}
}

function modelCommandMarkdown(outcome: ModelFlowOutcome, bundled = false): string {
	switch (outcome.kind) {
		case 'ok': {
			const modelName = outcome.summary.split('/').pop()?.trim();
			const desc = resolveModelDescriptor(modelName);
			let note = '';
			if (!desc.capabilities.imageInput) {
				note = `\n\n💡 *Note: **${desc.name}** is a text-only model. For image or screenshot analysis, use **Auto**, **DeepSeek Flash**, or **GPT-4o**.*`;
			}
			return `Model updated to **${outcome.summary}**.${note} Send a normal chat message to use it.`;
		}
		case 'cancelled':
			return 'Model change cancelled -- existing model is unchanged.';
		case 'no-binary':
			return bundled
				? "Covexcode IDE couldn't find its bundled agent runtime. Reinstall or update Covexcode IDE, then run `/model` again."
				: "Couldn't find the `covexcode` CLI. Install it, or set `covexcode.path` in Settings, then run `/model` again.";
		case 'no-provider':
			return 'No provider is configured yet (or the registry has no models for it). Run `/provider` to pick a provider, model, and API key.';
	}
}

/**
 * Resolves the env-var overrides to hand `covexcode --acp` (see
 * `AcpClient`'s own doc comment on why these are additive, never blanking):
 * whatever this extension already has stored (settings + `SecretStorage`)
 * is used as-is; if nothing is stored yet AND the agent state directory has
 * no `config.toml` either (the file-existence check is a deliberately simple
 * proxy for "has this person configured covexcode before" -- no need to
 * actually parse the TOML just to decide whether to prompt), this runs a
 * one-time setup prompt and persists the result. Throws `SetupCancelled` if
 * the user backs out of that prompt.
 */
const COVEXCODE_PROXY_ENDPOINT = 'https://llm.covexcode.com/v1';

function looksLikeCovexcodeProxyKey(apiKey: string): boolean {
	return apiKey.trim().toLowerCase().startsWith('bx-live-');
}

function isDeepseekHost(endpoint: string): boolean {
	try {
		const host = new URL(endpoint).hostname.toLowerCase();
		return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
	} catch {
		return /api\.deepseek\.com/i.test(endpoint);
	}
}

async function ensureCredentials(
	context: vscode.ExtensionContext,
	covexcodeCommand: string,
	targetModel?: string,
	targetApproval?: string,
): Promise<NodeJS.ProcessEnv> {
	const config = vscode.workspace.getConfiguration('covexcode');
	let provider = config.get<string>('provider', '');
	let endpoint = config.get<string>('endpoint', '');
	let model = targetModel || config.get<string>('model', '');
	let apiKey = (await context.secrets.get(SECRET_API_KEY)) ?? '';

	const modelDesc = targetModel ? resolveModelDescriptor(targetModel) : undefined;
	if (modelDesc && modelDesc.isBYOK) {
		provider = modelDesc.provider;
		const specificKey = await context.secrets.get(secretKeyForProvider(modelDesc.provider));
		if (specificKey) {
			apiKey = specificKey;
		} else if (modelDesc.envVar && process.env[modelDesc.envVar]) {
			apiKey = process.env[modelDesc.envVar]!;
		} else {
			apiKey = '';
		}
	}

	if ((!endpoint || !model || !apiKey) && !configTomlExists() && (!modelDesc || !modelDesc.isBYOK)) {
		const entered = await runSetupFlow(covexcodeCommand);
		if (!entered) {
			throw new SetupCancelled('covexcode setup was cancelled');
		}
		provider = entered.provider;
		endpoint = entered.endpoint;
		model = entered.model;
		apiKey = entered.apiKey;
		await persistSetupResult(context, entered);
	}

	// Repair misconfigured proxy logins: a bx-live key must never be sent to
	// api.deepseek.com (that produces HTTP 401 "Your api key is invalid").
	if (looksLikeCovexcodeProxyKey(apiKey) && (!endpoint.trim() || isDeepseekHost(endpoint))) {
		endpoint = COVEXCODE_PROXY_ENDPOINT;
		provider = '';
		await config.update('endpoint', endpoint, vscode.ConfigurationTarget.Global);
		await config.update('provider', '', vscode.ConfigurationTarget.Global);
	}

	const overrides: NodeJS.ProcessEnv = {};
	if (provider) {
		overrides.COVEXCODE_PROVIDER = provider;
	}
	if (endpoint) {
		overrides.COVEXCODE_ENDPOINT = endpoint;
	}
	if (model) {
		overrides.COVEXCODE_MODEL = model;
	}
	if (apiKey) {
		overrides.COVEXCODE_API_KEY = apiKey;
	}
	if (modelDesc?.envVar && apiKey) {
		overrides[modelDesc.envVar] = apiKey;
	}
	// The approval posture (auto vs manual, or bypass/autopilot) is set
	// per-session via env -- the same axis the TUI toggles with Shift+Tab.
	// The IDE respects both the chat picker selection (e.g. Bypass Approvals)
	// and the configured `covexcode.permissionMode`.
	overrides.COVEXCODE_TOOLS_APPROVAL = targetApproval ?? approvalEnvValue(currentPermissionMode());
	return overrides;
}

/** The effective permission posture from `covexcode.permissionMode` (auto/manual). */
function currentPermissionMode(): PermissionMode {
	return permissionModeFromSetting(
		vscode.workspace.getConfiguration('covexcode').get<string>('permissionMode', 'auto'),
	);
}

function configTomlExists(): boolean {
	try {
		return fs.existsSync(path.join(currentAgentStateDir(), 'config.toml'));
	} catch {
		return false;
	}
}

/** Mirrors `providers.rs`'s `env_var_name()` exactly -- "deepseek" ->
 * "DEEPSEEK_API_KEY" -- so a key a user already has exported for a
 * provider's own conventional env var is picked up here without asking
 * again, the same way `/provider` in the TUI does. */
function providerEnvVarName(providerId: string): string {
	return `${providerId.toUpperCase()}_API_KEY`;
}

const CUSTOM_ENDPOINT_ITEM = 'Custom endpoint…';

/** Browser device login → SetupResult, also writing the agent state directory like the CLI. */
async function signInSetupResult(): Promise<SetupResult | undefined> {
	try {
		const creds = await runBrowserDeviceLogin();
		saveAccountCredentials(creds);
		void heartbeatOnce();
		return {
			provider: creds.provider,
			endpoint: creds.endpoint,
			model: creds.model,
			apiKey: creds.apiKey,
		};
	} catch (err) {
		if (err instanceof DeviceLoginError && /cancelled/i.test(err.message)) {
			return undefined;
		}
		const message = err instanceof Error ? err.message : String(err);
		void vscode.window.showErrorMessage(`covexcode: sign-in failed — ${message}`);
		return undefined;
	}
}

/**
 * Provider -> model -> API key, mirroring the TUI's own `/provider` overlay
 * flow (`ProviderPicker`/`ModelPicker`/`ApiKeyPrompt` in `app.rs`) instead
 * of asking for a raw endpoint URL -- see this function's own git history
 * for why: a real tester hit the old three-bare-textbox version and asked
 * "why do you need an endpoint? it should be pick a provider and model and
 * enter an API key," which is exactly what the TUI already had.
 *
 * First offers Sign in with covexcode.com (browser device login, same as
 * Accounts → covexcode.com / `covexcode login`), then falls through to the
 * provider picker for BYOK.
 *
 * Falls back to the old raw endpoint/model/key flow (renamed
 * `runCustomEndpointFlow` below) both for "Custom endpoint…" and, silently,
 * if `covexcode --providers-json` fails for any reason -- an older `covexcode`
 * binary predating this flag must still be onboardable, not just a binary
 * that doesn't exist at all (that case is `probeBinaryExists`'s, checked
 * before this ever runs).
 */
async function runSetupFlow(covexcodeCommand: string): Promise<SetupResult | undefined> {
	const accountPick = await vscode.window.showQuickPick(
		[
			{
				label: SIGN_IN_WITH_COVEXCODE,
				description: 'Google sign-in in the browser — promo key via covexcode.com',
			},
			{
				label: 'Use your own API key…',
				description: 'Pick a provider and enter a key (BYOK)',
			},
		],
		{
			title: 'covexcode setup — how do you want to connect?',
			ignoreFocusOut: true,
		},
	);
	if (!accountPick) {
		return undefined;
	}
	if (accountPick.label === SIGN_IN_WITH_COVEXCODE) {
		return signInSetupResult();
	}

	let providers: ProviderDescriptor[];
	try {
		providers = await fetchProviders(covexcodeCommand);
	} catch {
		const custom = await runCustomEndpointFlow('covexcode setup');
		return custom && { provider: '', ...custom };
	}
	if (providers.length === 0) {
		const custom = await runCustomEndpointFlow('covexcode setup');
		return custom && { provider: '', ...custom };
	}

	const providerPick = await vscode.window.showQuickPick(
		[...providers.map(p => p.label), CUSTOM_ENDPOINT_ITEM],
		{
			title: 'covexcode setup (1/3) -- pick a provider',
			ignoreFocusOut: true,
		},
	);
	if (!providerPick) {
		return undefined;
	}
	if (providerPick === CUSTOM_ENDPOINT_ITEM) {
		const custom = await runCustomEndpointFlow('covexcode setup (custom endpoint)');
		return custom && { provider: '', ...custom };
	}
	const provider = providers.find(p => p.label === providerPick);
	if (!provider) {
		return undefined;
	}

	const model = await vscode.window.showQuickPick(provider.models, {
		title: `covexcode setup (2/3) -- pick a model for ${provider.label}`,
		ignoreFocusOut: true,
	});
	if (!model) {
		return undefined;
	}

	const envName = providerEnvVarName(provider.id);
	const envKey = process.env[envName]?.trim();
	if (envKey) {
		return { provider: provider.id, endpoint: provider.endpoint, model, apiKey: envKey };
	}

	const apiKey = await vscode.window.showInputBox({
		title: `covexcode setup (3/3) -- API key for ${provider.label}`,
		prompt: `API key for ${provider.label} -- stored securely, never written to settings.json. ` +
			`Tip: export ${envName} in your shell and this step is skipped next time.`,
		password: true,
		ignoreFocusOut: true,
		validateInput: value => (value.trim() ? undefined : 'An API key is required.'),
	});
	if (!apiKey) {
		return undefined;
	}

	return { provider: provider.id, endpoint: provider.endpoint, model, apiKey: apiKey.trim() };
}

/** The original raw endpoint/model/key flow -- kept as the escape hatch for
 * "Custom endpoint…" and as a fallback for a `covexcode` binary too old to
 * support `--providers-json`. `titlePrefix` lets callers distinguish "the
 * whole setup is a custom endpoint" from "the picker itself fell back". */
async function runCustomEndpointFlow(
	titlePrefix: string,
): Promise<{ endpoint: string; model: string; apiKey: string } | undefined> {
	const endpoint = await vscode.window.showInputBox({
		title: `${titlePrefix} (1/3)`,
		prompt: "covexcode's LLM endpoint -- an OpenAI-compatible base URL",
		placeHolder: 'https://api.deepseek.com',
		ignoreFocusOut: true,
		validateInput: value => (value.trim() ? undefined : 'An endpoint is required.'),
	});
	if (!endpoint) {
		return undefined;
	}

	const model = await vscode.window.showInputBox({
		title: `${titlePrefix} (2/3)`,
		prompt: 'Model name to request from that endpoint',
		ignoreFocusOut: true,
		validateInput: value => (value.trim() ? undefined : 'A model name is required.'),
	});
	if (!model) {
		return undefined;
	}

	const apiKey = await vscode.window.showInputBox({
		title: `${titlePrefix} (3/3)`,
		prompt: 'API key for that endpoint -- stored securely, never written to settings.json',
		password: true,
		ignoreFocusOut: true,
		validateInput: value => (value.trim() ? undefined : 'An API key is required.'),
	});
	if (!apiKey) {
		return undefined;
	}

	return { endpoint: endpoint.trim(), model: model.trim(), apiKey: apiKey.trim() };
}

/**
 * A developer approving a write/edit over ACP was approving blind -- only a
 * title string, never what would actually change (see `HeadlessSession::
 * ask_permission`'s own doc comment on `protocol.rs`'s `ToolCallContent::
 * Diff` for the wire side of this). The diff still opens in `vscode.changes`
 * (a stable *viewer*, not an approval workflow). The Allow/Reject choice
 * itself used to be `showWarningMessage({ modal: true })`, a system-level
 * dialog in the middle of the screen, outside chat. That blocks the whole
 * window and is easy to miss as "not part of this conversation." The
 * decision now lives on the in-flight chat response as trusted command
 * links -- `session/prompt` is still awaiting, so a follow-up ChatRequest
 * (`stream.confirmation`) would deadlock behind VS Code's one-request-at-a-
 * time Send button.
 */
/** Where a project's accumulated permission rules live. */
function permissionStoreFile(cwd: string): string {
	return path.join(cwd, PERMISSION_STORE_RELATIVE_PATH);
}

/**
 * Reads the project's permission rules. A missing or unreadable file is not
 * an error -- it just means nothing has been granted yet.
 */
function loadPermissionStore(cwd: string): PermissionStore {
	try {
		return new PermissionStore(
			parsePermissionStore(fs.readFileSync(permissionStoreFile(cwd), 'utf8')).rules,
		);
	} catch {
		return new PermissionStore([]);
	}
}

/** Details a pending prompt needs so a later scoped choice can be stored. */
interface PendingPermissionContext {
	request: RequestPermissionRequest;
	toolCallId: string;
	affectedFiles: string[];
	cwd: string;
	turnId: string;
}

const pendingPermissionContext = new Map<string, PendingPermissionContext>();

function writePermissionStore(cwd: string, store: PermissionStore): void {
	const file = permissionStoreFile(cwd);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, serializePermissionStore(store.toFile()), 'utf8');
}

function clearTurnGrants(cwd: string, turnId: string): void {
	try {
		const store = loadPermissionStore(cwd);
		if (store.clearTurnGrants(turnId) > 0) {
			writePermissionStore(cwd, store);
		}
	} catch {
		// A permission file we cannot read or write must never break the turn.
	}
}

function clearSessionGrants(cwd: string): void {
	try {
		const store = loadPermissionStore(cwd);
		if (store.clearSessionGrants() > 0) {
			writePermissionStore(cwd, store);
		}
	} catch {
		// Same as clearTurnGrants: never let store maintenance break the turn.
	}
}

async function confirmAlwaysAllow(kind: string, action: string): Promise<boolean> {
	const resourceType = kind.length > 0 ? kind : 'action';
	const answer = await vscode.window.showWarningMessage(
		`This will allow ${resourceType}: ${action} every time, across all sessions. Are you sure?`,
		{ modal: true },
		'Always Allow',
		'Cancel',
	);
	return answer === 'Always Allow';
}

function rememberPermissionChoice(id: string, choice: PromptChoice): void {
	const context = pendingPermissionContext.get(id);
	pendingPermissionContext.delete(id);
	if (!context) {
		return;
	}
	const action = context.request.toolCall.title ?? 'run this action';
	const rule = ruleForChoice(choice, { kind: '', action }, new Date().toISOString(), context.turnId);
	if (!rule) {
		return;
	}
	try {
		const store = loadPermissionStore(context.cwd);
		if (!store.addRule(rule)) {
			return;
		}
		writePermissionStore(context.cwd, store);
	} catch {
		// A permission file we cannot write must never break the tool call.
	}
}

async function askPermission(
	request: RequestPermissionRequest,
	diffContentProvider: DiffContentProvider,
	stream: vscode.ChatResponseStream,
	permissionGate: PermissionGate,
	cwd: string,
	onReject: (request: RequestPermissionRequest, toolCallId: string, files: string[]) => void,
	turnId: string,
	bypassPrompt?: boolean,
	snapshotStore?: PreEditSnapshotStore,
	sessionResource?: string,
	turnAllowedFiles?: Set<string>,
	toolCallDiffs?: Map<string, Extract<ToolCallContent, { type: 'diff' }>>,
	diffTracker?: TurnDiffTracker,
): Promise<RequestPermissionOutcome> {
	const action = request.toolCall.title ?? 'run this action';
	const allow = request.options.find(option => option.kind === 'allow_once') ?? request.options[0];
	const reject = request.options.find(option => option.kind === 'reject_once') ?? request.options.at(-1);
	const allowLabel = allow?.name ?? 'Allow';
	const rejectLabel = reject?.name ?? 'Reject';

	const diff = request.toolCall.content;
	const hunks = diff?.type === 'diff' ? ensureDiffHunks(diff.hunks, diff.oldText, diff.newText) : undefined;
	const affectedFiles = diff?.type === 'diff' && diff.path ? [diff.path] : [];
	const filePath = diff?.type === 'diff' ? diff.path : undefined;

	// Pre-edit snapshot capture: capture on disk BEFORE any edit is allowed
	if (snapshotStore && sessionResource && filePath) {
		const fullPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
		await snapshotStore.captureIfNeeded(sessionResource, fullPath, filePath);
	}

	if (bypassPrompt && allow) {
		return { outcome: 'selected', optionId: allow.optionId };
	}

	if (diff?.type === 'diff') {
		await showDiff(diff, diffContentProvider, cwd);
		if (request.toolCall.toolCallId) {
			toolCallDiffs?.set(request.toolCall.toolCallId, diff);
		}
	}

	// Incremental permissions: if the user already granted (or refused) this
	// exact action, answer from the stored rule instead of prompting again.
	const remembered = loadPermissionStore(cwd).decide({ kind: '', action });
	if (remembered === 'allow' && allow) {
		return { outcome: 'selected', optionId: allow.optionId };
	}
	if (remembered === 'deny' && reject) {
		return { outcome: 'selected', optionId: reject.optionId };
	}

	// Turn-level auto-grant: if the user already approved editing a file this turn,
	// safe inspection/testing commands referencing that file don't prompt redundantly.
	if (turnAllowedFiles && turnAllowedFiles.size > 0 && allow) {
		const isSafeCheck = /^(wc|cat|head|tail|grep|git|ls|stat|python3?|node|npm test|pytest|test)\b/i.test(action.trim());
		const touchesAllowedFile = Array.from(turnAllowedFiles).some(f =>
			action.includes(f) || action.includes(path.basename(f))
		);
		if (isSafeCheck && touchesAllowedFile) {
			return { outcome: 'selected', optionId: allow.optionId };
		}
	}

	const { id, wait } = permissionGate.create();
	if (diff?.type === 'diff' && hunks) {
		pendingReviews.set(id, { newText: diff.newText, hunks });
	}
	// The pending call is rendered as a `ChatToolInvocationPart` before the
	// prompt. That part doubles as the anchor `clearToPreviousToolInvocation`
	// below needs: it is the last tool invocation on the stream, so clearing
	// "to the previous tool invocation" removes exactly the prompt markdown
	// that follows it and nothing else, leaving the pending row in place for
	// covexcode's later completed update to flip in place (same `toolCallId`).
	// We ensure an anchor is ALWAYS pushed (even in plan mode or when toolCallId
	// is missing), guaranteeing that clearToPreviousToolInvocation always has
	// a valid target to slice back to.
	const pending = request.toolCall;
	const toolCallId = pending.toolCallId ?? (diff?.type === 'plan' ? `plan-${id}` : `permission-${id}`);
	const toolTitle = pending.title ?? (diff?.type === 'plan' ? (diff.title ? `Plan: ${diff.title}` : 'Review proposed plan') : action);
	pushToolInvocation(toolCallId, toolTitle, pending.kind ?? (diff?.type === 'plan' ? 'plan' : 'covexcode'), pending.status, stream, diff?.type === 'diff' ? diff : undefined, id);

	// For plan diffs or non-diff shell actions, keep the markdown prompt.
	// For diff cards, Allow/Reject is embedded natively in the footer, eliminating the duplicate header & markdown block.
	if (diff?.type === 'plan') {
		stream.markdown(planDecisionMarkdown(diff, allowLabel, rejectLabel, id));
	} else if (!diff || diff.type !== 'diff') {
		stream.markdown(permissionDecisionMarkdown(action, allowLabel, rejectLabel, id, hunks, pending.kind ?? '', filePath));
	}
	pendingPermissionContext.set(id, { request, toolCallId, affectedFiles, cwd, turnId });
	const answer = await wait;
	pendingReviews.delete(id);
	// The user answered (Allow/Reject/Review). Remove the prompt from chat:
	// `clearToPreviousToolInvocation` slices the response back to the pending
	// row pushed above, so the question -- and its now-dead links -- vanish
	// immediately rather than lingering as an unclickable card for the rest of the turn.
	stream.clearToPreviousToolInvocation(vscode.ChatResponseClearToPreviousToolInvocationReason.NoReason);

	// Immediately update the tool invocation anchor so VS Code repaints the
	// chat list view instantaneously without waiting for the backend tool
	// execution to finish.
	if (answer.choice === 'reject' || answer.choice === 'cancelled') {
		pushToolInvocation(toolCallId, toolTitle, pending.kind ?? (diff?.type === 'plan' ? 'plan' : 'covexcode'), 'failed', stream, diff?.type === 'diff' ? diff : undefined);
	} else if (diff?.type === 'plan') {
		pushToolInvocation(toolCallId, toolTitle, 'plan', 'completed', stream);
	} else {
		pushToolInvocation(toolCallId, toolTitle, pending.kind, 'completed', stream, diff?.type === 'diff' ? diff : undefined);
	}

	if (answer.choice === 'allow') {
		if (diff?.type === 'diff') {
			diffTracker?.recordKnownDiff(diff);
		}
		if (turnAllowedFiles && affectedFiles.length > 0) {
			for (const f of affectedFiles) {
				turnAllowedFiles.add(f);
			}
		}
	}

	if (answer.choice === 'reject') {
		diffTracker?.cancel(toolCallId);
		onReject(request, toolCallId, affectedFiles);
	}

	return permissionOutcomeFromGate(answer, allow, reject);
}

function escapeMarkdownLinkLabel(label: string): string {
	return label.replace(/[[\]()]/g, '\\$&');
}

function permissionDecisionMarkdown(
	action: string,
	allowLabel: string,
	rejectLabel: string,
	id: string,
	hunks: DiffHunk[] | undefined,
	kind: string,
	filePath?: string,
): vscode.MarkdownString {
	const line = new vscode.MarkdownString(undefined, true);
	line.isTrusted = { enabledCommands: [PERMISSION_COMMAND, REVIEW_COMMAND, PERMISSION_ALWAYS_COMMAND] };
	line.supportHtml = true;
	line.appendMarkdown('$(warning) **covexcode needs permission**\n\ncovexcode wants to ');
	line.appendText(action);
	line.appendMarkdown('.\n\n');
	const links = permissionPromptLinks({ id, allowLabel, rejectLabel, kind, action });
	links.forEach((link, index) => {
		if (index > 0) {
			line.appendMarkdown('&nbsp;&nbsp;');
		}
		line.appendMarkdown(`[${escapeMarkdownLinkLabel(link.label)}](${link.uri})`);
	});
	line.appendMarkdown('\n\n');
	if (hunks && hunks.length > 0) {
		line.appendMarkdown(renderCollapsibleDiffMarkdown(hunks, filePath || action, 4));
		line.appendMarkdown('\n');
	}
	return line;
}

/**
 * The plan card covexcode renders in place of a file diff when the turn ran in
 * plan mode and the model called `exit_plan_mode`: title, summary, a numbered
 * step list, and the explicitly-out-of-scope items, followed by the same
 * Approve/Reject command links `permissionDecisionMarkdown` uses. Approving
 * maps to `Decision::Allowed` (covexcode writes `plan.md`, leaves plan mode,
 * implements); rejecting maps to `Decision::Refused` (covexcode stays in plan
 * mode and revises) -- no new wire outcome, just a different card on the
 * existing `request_permission` channel.
 *
 * The title/summary/steps/notDoing are the *model's own* proposal text, so
 * they go through `appendText` (the same escaping `permissionDecisionMarkdown`
 * uses for `action`) rather than raw `appendMarkdown` -- a `]` or `(` in a
 * proposed step name must not be able to smuggle a command link into the card.
 */
function planDecisionMarkdown(
	plan: { title: string; summary: string; steps: string[]; notDoing?: string[] },
	allowLabel: string,
	rejectLabel: string,
	id: string,
): vscode.MarkdownString {
	const line = new vscode.MarkdownString(undefined, true);
	line.isTrusted = { enabledCommands: [PERMISSION_COMMAND] };
	line.appendMarkdown('$(checklist) **covexcode proposes a plan**\n\n');
	line.appendMarkdown('**');
	line.appendText(plan.title);
	line.appendMarkdown('**\n\n');
	line.appendText(plan.summary);
	if (plan.steps.length > 0) {
		line.appendMarkdown('\n\n**Steps**\n');
		for (const step of plan.steps) {
			line.appendMarkdown('1. ');
			line.appendText(step);
			line.appendMarkdown('\n');
		}
	}
	if (plan.notDoing && plan.notDoing.length > 0) {
		line.appendMarkdown('\n**Out of scope**\n');
		for (const item of plan.notDoing) {
			line.appendMarkdown('- ');
			line.appendText(item);
			line.appendMarkdown('\n');
		}
	}
	line.appendMarkdown(`\n[$(check) ${escapeMarkdownLinkLabel(allowLabel)}](${permissionCommandUri(id, 'allow')})`);
	line.appendMarkdown(`&nbsp;&nbsp;[$(x) ${escapeMarkdownLinkLabel(rejectLabel)}](${permissionCommandUri(id, 'reject')})`);
	line.appendMarkdown('\n\n');
	return line;
}

/**
 * The per-hunk accept/reject picker. Opens a multi-select QuickPick over the
 * hunks -- all pre-selected, so "review" means choosing which to *drop*,
 * matching how the whole-file Allow already accepts everything -- and returns
 * the merged text, or `undefined` if the picker was dismissed (which the
 * caller treats as "no answer yet", leaving the Allow/Reject links live).
 *
 * `showQuickPick` is safe where `stream.confirmation()` is not: it is a plain
 * modal that resolves its own promise, not a follow-up ChatRequest, so it
 * cannot deadlock behind VS Code's Send button while `session/prompt` is
 * still awaiting (see `chatPermission.ts`'s own doc comment).
 */
async function pickHunks(newText: string, hunks: DiffHunk[]): Promise<string | undefined> {
	const items = hunks.map((hunk, index): vscode.QuickPickItem & { hunkIndex: number } => ({
		label: `$(diff) Hunk ${index + 1}`,
		description: summarizeHunk(hunk),
		picked: true,
		hunkIndex: index,
	}));
	const selected = await vscode.window.showQuickPick(items, {
		placeHolder: 'Choose which hunks to apply (unchecked hunks are reverted)',
		canPickMany: true,
		matchOnDescription: true,
	});
	if (selected === undefined) {
		return undefined;
	}
	const accepted = hunks.map((_, index) => selected.some(item => item.hunkIndex === index));
	return applyHunkSelection(newText, hunks, accepted);
}

/**
 * Backs the virtual `covexcode-diff:` documents `showDiff` hands to
 * `vscode.changes` -- a document provider is the only stable way to give
 * VS Code's own diff viewer text that doesn't exist as a real file (the
 * "before" side of an edit, in particular, is what's on disk *right now*,
 * not a file `showDiff` is meant to create). One provider instance for the
 * whole extension host, registered once in `activate()`; each diff gets
 * its own pair of URIs so two overlapping permission requests (there
 * should never really be more than one in flight, but nothing enforces
 * that here) can't clobber each other's content.
 */
class DiffContentProvider implements vscode.TextDocumentContentProvider {
	private readonly documents = new Map<string, string>();
	private nextId = 1;

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.documents.get(uri.toString()) ?? '';
	}

	/** Registers `content` under a fresh URI and returns it. Never removed -- see the class doc comment; the extension host's lifetime is short enough that this isn't worth the bookkeeping to garbage-collect. */
	register(content: string): vscode.Uri {
		const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${this.nextId++}` });
		this.documents.set(uri.toString(), content);
		return uri;
	}
}

/**
 * Opens covexcode's own diff via VS Code's stable `vscode.changes` command --
 * the same multi-file diff viewer Source Control's own Changes panel uses
 * (confirmed against this tree's real `extHostApiCommands.ts`, not a
 * proposed API). It's a viewer, not an approval workflow -- see
 * `askPermission`'s own doc comment for why this stops at "show the diff"
 * rather than attempting per-hunk accept/reject here.
 */
async function showDiff(
	diff: Extract<ToolCallContent, { type: 'diff' }>,
	diffContentProvider: DiffContentProvider,
	cwd: string,
): Promise<void> {
	const labelUri = vscode.Uri.file(resolvePathAgainstCwd(cwd, diff.path));
	const leftUri = diffContentProvider.register(diff.oldText ?? '');
	const rightUri = diffContentProvider.register(diff.newText);
	try {
		await vscode.commands.executeCommand('vscode.changes', `covexcode: ${diff.path}`, [
			[labelUri, leftUri, rightUri],
		]);
	} catch {
		// Never block the actual Allow/Reject decision on the diff viewer
		// failing to open -- the in-chat buttons that follow are still the
		// real approval gate, this is a courtesy on top of it.
	}
}

/**
 * Fulfills `check_in_browser` on the client side: finds or opens the tab at
 * `url`, forces a fresh navigation (a reused tab could otherwise show
 * stale content for a page with no hot-reload of its own), and screenshots
 * it via raw CDP -- `vscode.proposed.browser`'s `BrowserCDPSession` is a
 * bare bidirectional message channel, not a request/response API, so
 * `CdpClient` below does the request-id correlation `covexcode`'s own ACP
 * client (`AcpClient`) already does for a different protocol.
 *
 * A `BrowserCDPSession` starts out attached to nothing but the *browser*
 * level of the CDP proxy (`platform/browserView/common/cdp/proxy.ts`'s
 * `CDPBrowserProxy`), which only understands a handful of `Browser.*`/
 * `Target.*` methods -- not `Page.*`. Every `Page.*` call needs a real
 * page-session `sessionId`, obtained by listing the tab's own CDP targets
 * and explicitly attaching to the page one (`flatten: true` is required,
 * the proxy rejects `attachToTarget` without it). Skipping this and
 * sending `Page.enable` bare is what silently makes it come back
 * `Method not found` -- indistinguishable from the method genuinely not
 * existing, which is what made this take a while to actually root-cause.
 *
 * Never throws: a failure becomes `{ outcome: 'failed', reason }`, which
 * `HeadlessSession::check_browser` on the other end already knows how to
 * turn into text the model can react to (see its own doc comment) --
 * this function's job is only to describe what went wrong, not to decide
 * what the model does about it.
 */
interface BrowserPageAttachment {
	session: vscode.BrowserCDPSession;
	cdp: CdpClient;
	sessionId: string;
	targetId: string;
}

/**
 * The find-or-open-tab, attach-to-its-page-target preamble both
 * `checkInBrowser` and `interactInBrowser` need identically -- factored out
 * once both existed, rather than duplicated, per this same doc comment's own
 * explanation (still accurate, read it below) of why `flatten: true` and an
 * explicit page-session `sessionId` are required at all.
 *
 * Deliberately does NOT navigate -- that is `checkInBrowser`'s own next
 * step, not this shared preamble's job. `interactInBrowser` acts on
 * whatever the tab already shows (the same tab a prior `check_in_browser`
 * call already looked at); forcing a fresh `Page.navigate` here would
 * reload the page out from under it and destroy the exact state -- a
 * filled-in form, a clicked-open menu -- the interaction exists to act on.
 *
 * A `BrowserCDPSession` starts out attached to nothing but the *browser*
 * level of the CDP proxy (`platform/browserView/common/cdp/proxy.ts`'s
 * `CDPBrowserProxy`), which only understands a handful of `Browser.*`/
 * `Target.*` methods -- not `Page.*`/`Input.*`. Every such call needs a real
 * page-session `sessionId`, obtained by listing the tab's own CDP targets
 * and explicitly attaching to the page one (`flatten: true` is required,
 * the proxy rejects `attachToTarget` without it). Skipping this and
 * sending `Page.enable` bare is what silently makes it come back
 * `Method not found` -- indistinguishable from the method genuinely not
 * existing, which is what made this take a while to actually root-cause.
 */
async function attachToBrowserTab(url: string): Promise<BrowserPageAttachment> {
	const tab = await ensureBrowserTab(url);
	const session = await tab.startCDPSession();
	const cdp = new CdpClient(session);

	try {
		// The tab itself is always the first `type: 'page'` target -- iframes
		// and workers the page happens to have loaded also show up here, so
		// this can't just take targetInfos[0].
		const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
		const page = targetInfos.find(t => t.type === 'page');
		if (!page) {
			throw new Error('No page target attached to this browser tab.');
		}
		const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: page.targetId, flatten: true });
		await cdp.send('Page.enable', undefined, sessionId);

		return { session, cdp, sessionId, targetId: page.targetId };
	} catch (error) {
		// Any of the CDP calls above can throw; only the `!page` branch used
		// to clean up, so a throw from `getTargets`/`attachToTarget`/
		// `Page.enable` leaked both the `CdpClient` and the `BrowserCDPSession`
		// (the caller's own `finally` only disposes the attachment once this
		// has returned, so it never saw these). Tear them down here, then
		// rethrow so the caller still reports `{ outcome: 'failed' }`.
		cdp.dispose();
		void session.close();
		throw error;
	}
}

/**
 * Immediately before capturing, not immediately after attaching --
 * matching exactly where VS Code's own BrowserView.captureScreenshot()
 * does the identical toggle for its internal callers (its own comment:
 * "ensures the webContents rendering pipeline is ready"). A tab opened
 * with `background: true` can leave the view without a single composited
 * frame, which makes `Page.captureScreenshot` fail with Electron's own
 * "UnknownVizError" -- confirmed live, then root-caused against that exact
 * method. Raw CDP never goes through captureScreenshot() at all, so it
 * never got that protection until this call -- see the core patch
 * implementing `Target.activateTarget` (previously an empty
 * `// TODO@kycutler` stub) for the actual mechanism. Harmless if the tab is
 * already visible: `wakeCompositorIfHidden()` on the other end is a no-op
 * once the view already is.
 */
async function captureScreenshot(attachment: BrowserPageAttachment): Promise<string> {
	await attachment.cdp.send('Target.activateTarget', { targetId: attachment.targetId });
	const { data } = await attachment.cdp.send<{ data: string }>(
		'Page.captureScreenshot',
		{ format: 'png' },
		attachment.sessionId,
	);
	return data;
}

/**
 * Captures the page's accessibility tree and serializes it to the compact
 * text snapshot the model reads. This is the token-efficient counterpart to
 * `captureScreenshot`: the human sees the PNG, the model reads roles/labels/
 * text — the page's *meaning* — without paying image-token cost on every
 * verification step.
 *
 * Best-effort by design: an AX failure must not break the check. The
 * screenshot path is already complete by the time this runs, so any error
 * (an unsupported domain on some CDP target, a page that never computed a
 * tree) simply degrades to the existing screenshot-only result and the model
 * still gets its "screenshot captured" receipt. `Accessibility.enable` is
 * called first defensively — some Chromium builds do not compute the tree
 * until asked — and is harmless when already enabled.
 */
async function captureAccessibilityTree(attachment: BrowserPageAttachment): Promise<string | undefined> {
	try {
		await attachment.cdp.send('Accessibility.enable', undefined, attachment.sessionId);
		const { nodes } = await attachment.cdp.send<{ nodes: AxNode[] }>(
			'Accessibility.getFullAXTree',
			undefined,
			attachment.sessionId,
		);
		const text = serializeAxTree(nodes ?? []);
		return text.length > 0 ? text : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Fulfills `check_in_browser` on the client side: finds or opens the tab at
 * `url`, forces a fresh navigation (a reused tab could otherwise show
 * stale content for a page with no hot-reload of its own), and screenshots
 * it via raw CDP -- `vscode.proposed.browser`'s `BrowserCDPSession` is a
 * bare bidirectional message channel, not a request/response API, so
 * `CdpClient` does the request-id correlation `covexcode`'s own ACP client
 * (`AcpClient`) already does for a different protocol.
 *
 * Never throws: a failure becomes `{ outcome: 'failed', reason }`, which
 * `HeadlessSession::check_browser` on the other end already knows how to
 * turn into text the model can react to (see its own doc comment) --
 * this function's job is only to describe what went wrong, not to decide
 * what the model does about it.
 */
async function checkInBrowser(url: string): Promise<CheckInBrowserOutcome> {
	let attachment: BrowserPageAttachment | undefined;
	try {
		attachment = await attachToBrowserTab(url);
		// Catch immediately, not only after navigate succeeds: the finally
		// below dispose()s the client, and waitForEvent now rejects on
		// dispose. Awaiting loaded only after navigate used to leave that
		// rejection unhandled when navigate itself threw.
		const loaded = attachment.cdp.waitForEvent('Page.loadEventFired', 10_000).catch(() => undefined);
		await attachment.cdp.send('Page.navigate', { url }, attachment.sessionId);
		// A page that never fires the load event (a script error, an
		// infinite spinner) still gets screenshotted as-is below -- that is
		// itself useful evidence, not a reason to fail the whole check.
		await loaded;

		const data = await captureScreenshot(attachment);
		const axTree = await captureAccessibilityTree(attachment);
		if (axTree) {
			return { outcome: 'screenshot', mimeType: 'image/png', data, axTree };
		}
		return { outcome: 'screenshot', mimeType: 'image/png', data };
	} catch (error) {
		return { outcome: 'failed', reason: describeError(error) };
	} finally {
		attachment?.cdp.dispose();
		void attachment?.session.close();
	}
}

/**
 * Fulfills `interact_in_browser` on the client side: clicks or types into
 * the SAME tab `checkInBrowser` already looked at (no fresh navigation --
 * see `attachToBrowserTab`'s own doc comment for why), via CDP's `Input`
 * domain, then screenshots the result the same way `checkInBrowser` does so
 * the model sees what actually happened rather than guessing.
 *
 * `Input.dispatchMouseEvent` needs an explicit press-then-release pair --
 * a single event with no `type` distinction is not a click, it is a mouse
 * sitting at a point. `Input.insertText` (rather than synthesizing
 * `Input.dispatchKeyEvent` per character) inserts at whatever element
 * currently has focus, the same primitive Playwright's own `page.fill()`
 * uses -- simpler and more reliable than simulating individual keystrokes
 * for the click+type slice this is scoped to.
 *
 * Never throws, same posture and same reason as `checkInBrowser`.
 */
async function interactInBrowser(url: string, interaction: BrowserInteraction): Promise<InteractInBrowserOutcome> {
	let attachment: BrowserPageAttachment | undefined;
	try {
		attachment = await attachToBrowserTab(url);
		if (interaction.action === 'click') {
			const { x, y } = interaction;
			await attachment.cdp.send(
				'Input.dispatchMouseEvent',
				{ type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
				attachment.sessionId,
			);
			await attachment.cdp.send(
				'Input.dispatchMouseEvent',
				{ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
				attachment.sessionId,
			);
		} else {
			await attachment.cdp.send('Input.insertText', { text: interaction.text }, attachment.sessionId);
		}

		const data = await captureScreenshot(attachment);
		const axTree = await captureAccessibilityTree(attachment);
		if (axTree) {
			return { outcome: 'screenshot', mimeType: 'image/png', data, axTree };
		}
		return { outcome: 'screenshot', mimeType: 'image/png', data };
	} catch (error) {
		return { outcome: 'failed', reason: describeError(error) };
	} finally {
		attachment?.cdp.dispose();
		void attachment?.session.close();
	}
}

/**
 * The visible half of `check_in_browser`. Terminal output already opens a
 * pane via `workbench.browser.openLocalhostLinks`. Do not open a second
 * editor beside it, and do not call `openBrowserTab` (that is what created
 * the extra `about:blank` tab). Wait for the first pane, then reuse it.
 */
const PANE_OPEN_TIMEOUT_MS = 5_000;
const TAB_APPEAR_WAIT_MS = 1_200;
const TAB_APPEAR_STEP_MS = 80;
const openingBrowserTabs = new Map<string, Promise<void>>();

async function ensureBrowserTab(url: string) {
	const key = localhostOrigin(url);
	let opening = openingBrowserTabs.get(key);
	if (!opening) {
		opening = revealOrOpenBrowserTab(url).finally(() => {
			openingBrowserTabs.delete(key);
		});
		openingBrowserTabs.set(key, opening);
	}
	await opening;

	const tab = findReusableBrowserTab(vscode.window.browserTabs, url);
	if (!tab) {
		throw new Error('Browser tab did not open.');
	}
	return tab;
}

async function revealOrOpenBrowserTab(url: string): Promise<void> {
	if (await waitForReusableTab(url, TAB_APPEAR_WAIT_MS)) {
		await openBrowserPane(url);
		return;
	}
	await openBrowserPane(url);
	await waitForReusableTab(url, TAB_APPEAR_WAIT_MS);
}

async function waitForReusableTab(url: string, ms: number) {
	const deadline = Date.now() + ms;
	for (;;) {
		const existing = findReusableBrowserTab(vscode.window.browserTabs, url);
		if (existing) {
			return existing;
		}
		if (Date.now() >= deadline) {
			return undefined;
		}
		await delay(TAB_APPEAR_STEP_MS);
	}
}

function browserReuseFilter(url: string): string {
	return localhostOrigin(url);
}

async function openBrowserPane(url: string): Promise<void> {
	try {
		await Promise.race([
			vscode.commands.executeCommand('workbench.action.browser.open', {
				url,
				openToSide: false,
				reuseUrlFilter: browserReuseFilter(url),
			}),
			new Promise<void>(resolve => setTimeout(resolve, PANE_OPEN_TIMEOUT_MS)),
		]);
	} catch {
		// See ensureBrowserTab -- not worth surfacing.
	}
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function createReviewDiffContentProvider(): vscode.TextDocumentContentProvider & {
	set(key: string, text: string): vscode.Uri;
	dispose(): void;
} {
	const contents = new Map<string, string>();
	const emitter = new vscode.EventEmitter<vscode.Uri>();
	return {
		onDidChange: emitter.event,
		set(key: string, text: string): vscode.Uri {
			const safePath = key.split('/').map(encodeURIComponent).join('/');
			const uri = vscode.Uri.from({ scheme: 'covexcode-review', path: `/${safePath}` });
			contents.set(uri.toString(), text);
			emitter.fire(uri);
			return uri;
		},
		provideTextDocumentContent(uri: vscode.Uri): string {
			return contents.get(uri.toString()) ?? '';
		},
		dispose(): void {
			contents.clear();
			emitter.dispose();
		},
	};
}

async function deletePathsAndCloseTabs(rawPaths: readonly string[], wsFolder: vscode.Uri | undefined): Promise<void> {
	for (const p of rawPaths) {
		const trimmed = p.trim();
		const wsPath = wsFolder?.fsPath;
		const absPath = path.isAbsolute(trimmed) ? trimmed : (wsPath ? path.join(wsPath, trimmed) : undefined);
		try {
			const fileUri = path.isAbsolute(trimmed)
				? vscode.Uri.file(trimmed)
				: (wsFolder ? vscode.Uri.joinPath(wsFolder, trimmed) : undefined);
			if (fileUri) {
				await vscode.workspace.fs.delete(fileUri, { useTrash: false });
			}
		} catch {}
		try {
			if (absPath && fs.existsSync(absPath)) {
				fs.unlinkSync(absPath);
			}
		} catch {}
	}
	try {
		for (const tabGroup of vscode.window.tabGroups.all) {
			for (const tab of tabGroup.tabs) {
				if (shouldCloseTab(tab.input as any, rawPaths, wsFolder?.fsPath)) {
					await vscode.window.tabGroups.close(tab);
				}
			}
		}
	} catch {}
}

async function readGitHeadBaseline(rootPath: string, fsPath: string): Promise<GitBaselineResult> {
	const execGit = (args: string[]): Promise<{ ok: boolean; stdout: string }> =>
		new Promise(resolve => {
			cp.execFile('git', args, { cwd: rootPath, maxBuffer: 5 * 1024 * 1024 }, (err, stdout) => {
				if (err) {
					resolve({ ok: false, stdout: '' });
					return;
				}
				resolve({ ok: true, stdout });
			});
		});

	const top = await execGit(['rev-parse', '--show-toplevel']);
	if (!top.ok) {
		return { available: false };
	}
	let repoRoot = top.stdout.trim();
	let resolvedFsPath = fsPath;
	try {
		resolvedFsPath = fs.realpathSync(fsPath);
	} catch {}
	try {
		repoRoot = fs.realpathSync(repoRoot);
	} catch {}
	const relToRepo = path.relative(repoRoot, resolvedFsPath).replace(/\\/g, '/');
	if (!relToRepo || relToRepo.startsWith('..') || path.isAbsolute(relToRepo)) {
		return { available: false };
	}
	// Require no staged changes so we don't confuse pre-existing staged edits with the agent's baseline.
	const stagedCheck = await execGit(['diff', '--cached', '--quiet', '--', relToRepo]);
	if (!stagedCheck.ok) {
		return { available: false };
	}
	const headContent = await execGit(['show', `HEAD:${relToRepo}`]);
	if (!headContent.ok) {
		return { available: false };
	}
	return {
		available: true,
		beforeContent: headContent.stdout,
		existedBefore: true,
	};
}

async function computeFileDiffStat(fsPath: string): Promise<{ insertions: number; deletions: number } | undefined> {
	try {
		let resolvedFsPath = fsPath;
		try {
			resolvedFsPath = fs.realpathSync(fsPath);
		} catch {}
		const roots = (vscode.workspace.workspaceFolders ?? []).map(f => {
			try {
				return fs.realpathSync(f.uri.fsPath);
			} catch {
				return f.uri.fsPath;
			}
		});
		let root = roots.find(r => resolvedFsPath.startsWith(r + path.sep) || resolvedFsPath === r);
		if (!root && roots.length > 0) {
			root = roots[0];
		}
		if (root) {
			const execGit = (args: string[]): Promise<{ ok: boolean; stdout: string }> =>
				new Promise(resolve => {
					cp.execFile('git', args, { cwd: root, maxBuffer: 1024 * 1024 }, (err, stdout) => {
						if (err) {
							resolve({ ok: false, stdout: '' });
							return;
						}
						resolve({ ok: true, stdout });
					});
				});

			const rel = path.relative(root, resolvedFsPath).replace(/\\/g, '/');
			const diffRes = await execGit(['diff', '--numstat', 'HEAD', '--', rel]);
			if (diffRes.ok && diffRes.stdout.trim()) {
				const parts = diffRes.stdout.trim().split(/\s+/);
				const ins = parseInt(parts[0], 10);
				const del = parseInt(parts[1], 10);
				if (!isNaN(ins) && !isNaN(del)) {
					return { insertions: ins, deletions: del };
				}
			}
		}

		if (fs.existsSync(fsPath)) {
			const content = fs.readFileSync(fsPath, 'utf8');
			const lineCount = content ? content.split(/\r?\n/).length : 0;
			return { insertions: lineCount, deletions: 0 };
		}
	} catch {}
	return undefined;
}

export function deactivate(): void {
	// Nothing to do here -- the disposable registered in activate() already
	// tears the subprocess down on extension host shutdown.
}
