/**
 * The session's approval posture — the IDE counterpart to the CLI's Shift+Tab
 * toggle. The CLI reads `COVEXCODE_TOOLS_APPROVAL` from the environment when
 * an ACP client (this extension) spawns it (see covexcode's `config.rs`);
 * this module owns only the pure mapping between the `covexcode.permissionMode`
 * setting / chat picker permission level and that env value, so the toggle
 * stays unit-testable without a `vscode` import.
 */

export type PermissionMode = 'auto' | 'manual';

export type ChatPermissionLevel = 'default' | 'autoApprove' | 'autopilot';

/** Normalise a raw `covexcode.permissionMode` value onto a valid mode. */
export function permissionModeFromSetting(value: string | undefined): PermissionMode {
	return value === 'manual' ? 'manual' : 'auto';
}

/**
 * Resolves the effective ACP approval posture (`COVEXCODE_TOOLS_APPROVAL`).
 *
 * When the chat input dropdown is set to:
 * - `'autoApprove'` (Bypass Approvals) or `'autopilot'` (Autopilot):
 *   maps to `'0'`, which stops the CLI from asking before each write or command.
 * - `'default'` (Default Approvals) or `undefined`:
 *   falls back to configured `covexcode.permissionMode`:
 *   - `'auto'` -> `'destructive'` (auto-approve safe edits, prompt on shell/destructive commands)
 *   - `'manual'` -> `'always'` (prompt on every file edit and shell command)
 */
export function resolveEffectiveApproval(
	requestLevel: string | undefined,
	configuredModeSetting?: string | undefined,
): { mode: PermissionMode; envValue: 'destructive' | 'always' | '0'; bypassPrompt: boolean } {
	if (requestLevel === 'autoApprove' || requestLevel === 'autopilot') {
		return { mode: 'auto', envValue: '0', bypassPrompt: true };
	}
	const mode = permissionModeFromSetting(configuredModeSetting);
	return {
		mode,
		envValue: mode === 'manual' ? 'always' : 'destructive',
		bypassPrompt: false,
	};
}

/** The value `COVEXCODE_TOOLS_APPROVAL` must carry for a given mode. */
export function approvalEnvValue(mode: PermissionMode): string {
	return mode === 'manual' ? 'always' : 'destructive';
}

/** The next mode in the auto -> manual -> auto loop (Shift+Tab's cycle). */
export function cyclePermissionMode(mode: PermissionMode): PermissionMode {
	return mode === 'manual' ? 'auto' : 'manual';
}

/** One-line human description of what a mode stops for. */
export function permissionModeDescription(mode: PermissionMode): string {
	return mode === 'manual'
		? 'every write and command stops for approval'
		: 'only destructive actions stop for approval';
}

/** The chat readout shown after `/mode` toggles the posture. */
export function permissionModeMarkdown(mode: PermissionMode): string {
	return `**Permission mode: ${mode.toUpperCase()}** — ${permissionModeDescription(mode)}. Run \`/mode\` again to switch back.`;
}
