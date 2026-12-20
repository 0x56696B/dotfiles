/**
 * mode-presets.ts. Global: loaded in every omp session.
 *
 * One key sets the main-agent model and a mode (none, plan, or vibe).
 * Keys: Cmd+Ctrl+0..6 (see PRESETS). Ghostty sends Cmd+Ctrl+N as CSI-u
 * `super+ctrl` (keybinds in ~/.config/ghostty/config). tmux turns super into
 * Alt, so omp receives `ctrl+alt+N`, and that is the key ID bound here.
 * Plain Ctrl+N cannot be used: Ghostty sends a plain digit. Verified with
 * `printf '\e[>4;2m'; cat -v` in tmux: Cmd+Ctrl+1 gives `^[[49;7u`.
 * The harness binds the keys through `pi.registerShortcut`.
 *
 * Mechanism: `ctx.sessionModes` (public extension API, TUI main agent only)
 * enters and exits the built-in modes directly, with no slash command and no
 * dialog. `set` returns `{ ok: false, code, message }` for `busy`, `conflict`,
 * `disabled`, `invalid_request`. Each failure is shown to the user.
 *
 * A preset does three things in order:
 *   1. Exit every active mode that is not the target (plan exit restores the
 *      model from before plan mode).
 *   2. Enter the target mode. The preset model is set first, because plan entry
 *      stores the current model and restores it on exit.
 *   3. Set the preset model last.
 *
 * Add a preset: one PRESETS row. Cmd+Ctrl+7..9 (`ctrl+alt+7`..`ctrl+alt+9`) are free.
 *
 * Limits: presets do not set the thinking level (`setModel` applies the model's
 * own default). Model changes are session-only; config.yml is not changed.
 * A running goal is dropped when a preset switches mode.
 * Only `import type` from the omp package works in the compiled binary.
 */

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type PresetMode = "none" | "plan" | "vibe";

interface Preset {
	key: string;
	label: string;
	model: string;
	mode: PresetMode;
}

// Key IDs are what omp receives: `ctrl+alt+N` is Cmd+Ctrl+N (see header).
const PRESETS: readonly Preset[] = [
	{ key: "ctrl+alt+0", label: "Default agent", model: "@default", mode: "none" },
	{ key: "ctrl+alt+1", label: "SLOW", model: "@slow", mode: "none" },
	{ key: "ctrl+alt+2", label: "SLOW + plan mode", model: "@slow", mode: "plan" },
	{ key: "ctrl+alt+3", label: "SLOW + vibe mode", model: "@slow", mode: "vibe" },
	{ key: "ctrl+alt+4", label: "DEFAULT", model: "@default", mode: "none" },
	{ key: "ctrl+alt+5", label: "DEFAULT + plan mode", model: "@default", mode: "plan" },
	{ key: "ctrl+alt+6", label: "DEFAULT + vibe mode", model: "@default", mode: "vibe" },
];

let busy = false;

async function applyModel(pi: ExtensionAPI, ctx: ExtensionContext, preset: Preset): Promise<boolean> {
	const model = ctx.models.resolve(preset.model);
	if (!model) {
		ctx.ui.notify(`${preset.label}: model ${preset.model} not found`, "error");
		return false;
	}
	if (!(await pi.setModel(model))) {
		ctx.ui.notify(`${preset.label}: no API key for ${preset.model}`, "error");
		return false;
	}
	return true;
}

async function runPreset(pi: ExtensionAPI, ctx: ExtensionContext, preset: Preset): Promise<void> {
	if (ctx.mode !== "tui") return;
	if (busy) return;
	busy = true;
	try {
		const modes = ctx.sessionModes;
		if (!modes) {
			ctx.ui.notify(`${preset.label}: mode control is not available in this session`, "error");
			return;
		}
		if (!ctx.isIdle()) {
			ctx.ui.notify(`${preset.label}: wait until the agent is idle`, "warning");
			return;
		}

		const state = modes.getState();
		const exits: Parameters<typeof modes.set>[0][] = [];
		if (preset.mode !== "plan" && state.plan.status === "active") exits.push({ mode: "plan", action: "exit" });
		if (preset.mode !== "vibe" && state.vibe.status === "active") exits.push({ mode: "vibe", action: "exit" });
		if (state.goal.status !== "inactive") exits.push({ mode: "goal", action: "drop" });
		for (const request of exits) {
			const result = await modes.set(request);
			if (!result.ok) {
				ctx.ui.notify(`${preset.label}: ${result.code}: ${result.message}`, "error");
				return;
			}
		}

		if (preset.mode !== "none") {
			if (!(await applyModel(pi, ctx, preset))) return;
			const result = await modes.set({ mode: preset.mode, action: "enter" });
			if (!result.ok) {
				ctx.ui.notify(`${preset.label}: ${result.code}: ${result.message}`, "error");
				return;
			}
		}

		// Plan exit restores the pre-plan model, so the final model is set last.
		if (await applyModel(pi, ctx, preset)) {
			ctx.ui.notify(`${preset.label}: ${preset.mode === "none" ? "no mode" : `${preset.mode} mode`}`, "info");
		}
	} finally {
		busy = false;
	}
}

export default function modePresets(pi: ExtensionAPI): void {
	pi.setLabel("Mode presets");
	const keys = new Set<string>();
	for (const preset of PRESETS) {
		if (keys.has(preset.key)) throw new Error(`mode-presets: duplicate key ${preset.key}`);
		keys.add(preset.key);
		pi.registerShortcut(preset.key as never, {
			description: `Preset: ${preset.label}`,
			handler: ctx => {
				void runPreset(pi, ctx, preset).catch(err =>
					ctx.ui.notify(`${preset.label}: ${err instanceof Error ? err.message : String(err)}`, "error"),
				);
			},
		});
	}
}
