import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore: JS helper lives beside extension inside package.
import { runSetup } from "../lib/zed-pi-setup-core.mjs";

export type SessionRecordState = "active" | "interrupted" | "closed";

export interface SessionRecord {
	pid: number;
	pidStartTime?: string;
	sessionId: string;
	shortId: string;
	sessionFile: string;
	cwd: string;
	name?: string;
	lastPrompt?: string;
	state: SessionRecordState;
	startedAt: string;
	updatedAt: string;
	endedAt?: string;
}

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIDGET_KEY = "zed-session-meta";
const TITLE_DELAY_MS = 60;
const TITLE_RETRY_MS = 750;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_RECENT_FILES = 200;
const DEAD_TERMINAL_CODES = new Set(["EIO", "EPIPE", "ENOTTY", "ENOTCONN"]);

let activeStateRoot = defaultStateRoot();
let activeRecord: SessionRecord | null = null;
let interruptedBySignal = false;
let signalHooksInstalled = false;

export function defaultStateRoot(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
	return path.join(agentDir, "tmp", "zed-sessions");
}

function enabled(): boolean {
	return process.env.PI_ZED_TERMINAL_SYNC !== "0";
}

export function isZedTrackingEnabled(): boolean {
	return enabled() && Boolean(process.env.ZED_TERM || process.env.PI_ZED_STATE_DIR);
}

export function shortSessionId(sessionId: string): string {
	// 13 chars cover the 48-bit UUIDv7 millisecond timestamp without collisions.
	return sessionId.slice(0, 13);
}

export function readPidStartTime(pid = process.pid): string | undefined {
	try {
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const rparen = stat.lastIndexOf(")");
			if (rparen === -1) return undefined;
			const rest = stat.slice(rparen + 2).trim().split(/\s+/);
			// Field 22 is index 19 after the comm field.
			return rest[19] || undefined;
		}
		if (process.platform === "darwin" || process.platform === "freebsd") {
			const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			return out || undefined;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export function formatZedTerminalTitle(opts: {
	sessionId: string;
	sessionName?: string;
	cwd: string;
}): string {
	const base = path.basename(opts.cwd) || opts.cwd;
	const short = shortSessionId(opts.sessionId);
	const name = opts.sessionName?.trim();
	return name ? `π - ${name} · ${short} - ${base}` : `π - ${short} · ${base}`;
}

export function formatSessionWidgetLine(opts: {
	sessionId: string;
	sessionName?: string;
}): string {
	const name = opts.sessionName?.trim();
	return name
		? `id: ${opts.sessionId} · name: ${name}`
		: `id: ${opts.sessionId} · unnamed (/name to set)`;
}

export function extractPromptPreview(text: string): string | undefined {
	const cleaned = text.replace(/\s+/g, " ").trim();
	if (!cleaned || /^\/\S/.test(cleaned)) return undefined;
	return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
}

export function formatResumeCommand(sessionId: string, sessionFile?: string): string {
	if (!sessionFile) return `pi --session ${sessionId}`;
	const quoted = `'${sessionFile.replace(/'/g, `'\\''`)}'`;
	return `pi --session ${quoted}`;
}

function livePath(stateRoot: string, pid: number): string {
	return path.join(stateRoot, "live", `${pid}.json`);
}

function recentPath(stateRoot: string, sessionId: string): string {
	return path.join(stateRoot, "recent", `${sessionId}.json`);
}

function ensureStateDirs(stateRoot: string): void {
	mkdirSync(path.join(stateRoot, "live"), { recursive: true });
	mkdirSync(path.join(stateRoot, "recent"), { recursive: true });
}

function safeUnlink(filePath: string): void {
	try {
		rmSync(filePath, { force: true });
	} catch {
		/* best-effort cleanup */
	}
}

function writeJsonAtomic(filePath: string, data: unknown): void {
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data));
	renameSync(tmp, filePath);
}

export function writeLiveState(stateRoot: string, record: SessionRecord): void {
	try {
		ensureStateDirs(stateRoot);
		const liveRecord: SessionRecord = { ...record, state: "active" };
		writeJsonAtomic(livePath(stateRoot, record.pid), liveRecord);
		safeUnlink(recentPath(stateRoot, record.sessionId));
	} catch {
		/* never disrupt the session */
	}
}

export function recordInterruptedState(stateRoot: string, record: SessionRecord): void {
	try {
		ensureStateDirs(stateRoot);
		const now = new Date().toISOString();
		const next: SessionRecord = {
			...record,
			state: "interrupted",
			updatedAt: now,
			endedAt: now,
		};
		writeJsonAtomic(recentPath(stateRoot, record.sessionId), next);
		safeUnlink(livePath(stateRoot, record.pid));
	} catch {
		/* never block shutdown */
	}
}

export function pruneRecentStates(stateRoot: string, nowMs = Date.now()): void {
	try {
		const dir = path.join(stateRoot, "recent");
		if (!existsSync(dir)) return;
		const entries = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.map((name) => {
				const file = path.join(dir, name);
				try {
					return { file, mtimeMs: statSync(file).mtimeMs };
				} catch {
					return null;
				}
			})
			.filter((item): item is { file: string; mtimeMs: number } => item !== null)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);

		entries.forEach((entry, index) => {
			if (index >= MAX_RECENT_FILES || nowMs - entry.mtimeMs > RETENTION_MS) {
				safeUnlink(entry.file);
			}
		});
	} catch {
		/* best-effort prune */
	}
}

export function finalizeShutdownState(
	stateRoot: string,
	record: SessionRecord,
	reason: string | undefined,
	fromSignal: boolean,
): void {
	try {
		safeUnlink(livePath(stateRoot, record.pid));
		if (reason === "reload" && !fromSignal) return;
		ensureStateDirs(stateRoot);
		const now = new Date().toISOString();
		const next: SessionRecord = {
			...record,
			state: fromSignal ? "interrupted" : "closed",
			updatedAt: now,
			endedAt: now,
		};
		writeJsonAtomic(recentPath(stateRoot, record.sessionId), next);
		pruneRecentStates(stateRoot);
	} catch {
		/* never block shutdown */
	}
}

function findLastUserPrompt(ctx: ExtensionContext): string | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as {
				type?: string;
				message?: { role?: string; content?: unknown };
			};
			if (entry.type !== "message" || entry.message?.role !== "user") continue;
			const content = entry.message.content;
			if (typeof content === "string") {
				const preview = extractPromptPreview(content);
				if (preview) return preview;
			} else if (Array.isArray(content)) {
				for (const part of content) {
					const text = (part as { type?: string; text?: string })?.text;
					if (typeof text === "string") {
						const preview = extractPromptPreview(text);
						if (preview) return preview;
					}
				}
			}
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function installSignalHooks(): void {
	if (signalHooksInstalled) return;
	signalHooksInstalled = true;

	for (const sig of ["SIGHUP", "SIGTERM"] as const) {
		const hadOtherListeners = process.listenerCount(sig) > 0;
		const handleSignal = () => {
			interruptedBySignal = true;
			if (activeRecord) {
				recordInterruptedState(activeStateRoot, activeRecord);
			}
			if (!hadOtherListeners && process.listenerCount(sig) === 1) {
				process.off(sig, handleSignal);
				process.kill(process.pid, sig);
			}
		};
		process.on(sig, handleSignal);
	}

	const onStreamError = (err: NodeJS.ErrnoException) => {
		if (!err?.code || !DEAD_TERMINAL_CODES.has(err.code)) return;
		interruptedBySignal = true;
		if (activeRecord) {
			recordInterruptedState(activeStateRoot, activeRecord);
		}
	};
	process.stdin.on("error", onStreamError);
	process.stdout.on("error", onStreamError);
}

function clipboardAttempts(): Array<[string, string[]]> {
	if (process.platform === "darwin") return [["pbcopy", []]];
	if (process.platform === "win32") return [["clip.exe", []]];
	if (process.env.WAYLAND_DISPLAY) {
		return [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
	}
	return [["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
}

export async function copyToClipboard(
	text: string,
	attemptsOverride?: Array<[string, string[]]>,
): Promise<boolean> {
	const attempts = attemptsOverride ?? clipboardAttempts();

	for (const [cmd, args] of attempts) {
		const ok = await new Promise<boolean>((resolve) => {
			try {
				const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], detached: true });
				child.once("error", () => resolve(false));
				child.once("spawn", () => {
					child.stdin?.end(text);
					child.unref();
					resolve(true);
				});
			} catch {
				resolve(false);
			}
		});
		if (ok) return true;
	}
	return false;
}

export default function zedTerminalSync(pi: ExtensionAPI) {
	let titleTimer: ReturnType<typeof setTimeout> | null = null;
	let titleRetryTimer: ReturnType<typeof setTimeout> | null = null;

	function clearTitleTimers(): void {
		if (titleTimer) {
			clearTimeout(titleTimer);
			titleTimer = null;
		}
		if (titleRetryTimer) {
			clearTimeout(titleRetryTimer);
			titleRetryTimer = null;
		}
	}

	function applyTitleAndWidget(ctx: ExtensionContext, overrideName?: string, retry = false): void {
		if (!ctx.hasUI) return;
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionName = overrideName !== undefined ? overrideName : pi.getSessionName();
		const line = formatSessionWidgetLine({ sessionId, sessionName });

		ctx.ui.setWidget(
			WIDGET_KEY,
			(_tui, theme) => ({
				render: () => [theme.fg("dim", `  ${line}`)],
				invalidate() {},
			}),
			{ placement: "belowEditor" },
		);

		if (!isZedTrackingEnabled()) return;
		const title = formatZedTerminalTitle({ sessionId, sessionName, cwd: ctx.cwd });
		clearTitleTimers();
		// Delay slightly so this runs after Pi's built-in title update.
		titleTimer = setTimeout(() => {
			titleTimer = null;
			ctx.ui.setTitle(title);
		}, TITLE_DELAY_MS);
		if (retry) {
			// Second pass beats late startup title writes from extension init.
			titleRetryTimer = setTimeout(() => {
				titleRetryTimer = null;
				ctx.ui.setTitle(title);
			}, TITLE_RETRY_MS);
		}
	}

	function buildRecord(ctx: ExtensionContext, overrideName?: string): SessionRecord | null {
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (!sessionFile) return null;
		const sessionId = ctx.sessionManager.getSessionId();
		const now = new Date().toISOString();
		const name = (overrideName !== undefined ? overrideName : pi.getSessionName())?.trim() || undefined;
		const previous = activeRecord && activeRecord.sessionId === sessionId ? activeRecord : null;
		return {
			pid: process.pid,
			pidStartTime: previous?.pidStartTime ?? readPidStartTime(process.pid),
			sessionId,
			shortId: shortSessionId(sessionId),
			sessionFile,
			cwd: ctx.cwd,
			name,
			lastPrompt: previous?.lastPrompt ?? findLastUserPrompt(ctx),
			state: "active",
			startedAt: previous?.startedAt ?? now,
			updatedAt: now,
		};
	}

	pi.on("session_start", async (_event, ctx) => {
		if (!enabled() || !ctx.hasUI) return;
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			applyTitleAndWidget(ctx);
			return;
		}

		if (isZedTrackingEnabled()) {
			activeStateRoot = process.env.PI_ZED_STATE_DIR || defaultStateRoot();
			interruptedBySignal = false;
			installSignalHooks();
			const record = buildRecord(ctx);
			if (record) {
				activeRecord = record;
				writeLiveState(activeStateRoot, record);
			}
		}
		applyTitleAndWidget(ctx, undefined, true);
	});

	pi.on("input", async (event, ctx) => {
		if (!isZedTrackingEnabled() || !ctx.hasUI || !activeRecord) return;
		const preview = extractPromptPreview(event.text);
		if (preview) {
			activeRecord = {
				...activeRecord,
				lastPrompt: preview,
				updatedAt: new Date().toISOString(),
			};
			writeLiveState(activeStateRoot, activeRecord);
		}
	});

	pi.on("session_info_changed", async (event, ctx) => {
		if (!enabled() || !ctx.hasUI) return;
		const nextName = event.name?.trim() || "";
		if (isZedTrackingEnabled() && activeRecord) {
			activeRecord = {
				...activeRecord,
				name: nextName || undefined,
				updatedAt: new Date().toISOString(),
			};
			writeLiveState(activeStateRoot, activeRecord);
		}
		applyTitleAndWidget(ctx, nextName);
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (!isZedTrackingEnabled() || !ctx.hasUI) return;
		if (activeRecord) {
			activeRecord = { ...activeRecord, updatedAt: new Date().toISOString() };
			writeLiveState(activeStateRoot, activeRecord);
		}
		applyTitleAndWidget(ctx);
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (!isZedTrackingEnabled() || !ctx.hasUI) return;
		if (activeRecord) {
			activeRecord = { ...activeRecord, updatedAt: new Date().toISOString() };
			writeLiveState(activeStateRoot, activeRecord);
		}
		applyTitleAndWidget(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		clearTitleTimers();
		if (!isZedTrackingEnabled() || !ctx.hasUI) return;
		const ev = event as { reason?: string };
		const record = activeRecord ?? buildRecord(ctx);
		if (record) {
			finalizeShutdownState(activeStateRoot, record, ev.reason, interruptedBySignal);
		}
		if (ev.reason !== "reload") {
			activeRecord = null;
		}
	});

	pi.registerCommand("session-id", {
		description: "Show and copy the current session resume command",
		handler: async (_args, ctx) => {
			const id = ctx.sessionManager.getSessionId();
			const file = ctx.sessionManager.getSessionFile();
			const cmd = formatResumeCommand(id, file);
			const copied = await copyToClipboard(cmd);
			const name = pi.getSessionName()?.trim();
			const suffix = copied ? " (copied)" : "";
			ctx.ui.notify(
				`${name ? `${name} · ` : ""}${cmd}${suffix}\nID: ${id}\nFile: ${file ?? "(ephemeral)"}`,
				"info",
			);
		},
	});

	pi.registerCommand("zed-setup", {
		description: "Configure Zed Terminal Threads and shell title guard ([apply|check|dry-run|uninstall])",
		handler: async (args, ctx) => {
			const arg = (args.trim().toLowerCase() || "dry-run") as "apply" | "check" | "dry-run" | "uninstall";
			if (!["apply", "check", "dry-run", "uninstall"].includes(arg)) {
				ctx.ui.notify("Usage: /zed-setup [apply|check|dry-run|uninstall]", "warning");
				return;
			}
			const initCmd = path.join(PKG_ROOT, "bin", "zed-pi-thread.sh");
			let mode = arg;
			if (arg === "dry-run") {
				const preview = runSetup({ mode: "dry-run", initCmd });
				const hasChanges = preview.messages.some((m: string) => m.includes("--- a/"));
				if (!hasChanges) {
					ctx.ui.notify(preview.messages.join("\n"), "info");
					return;
				}
				const confirmApply = await ctx.ui.confirm(
					"Apply Zed Terminal Thread setup?",
					preview.messages.join("\n"),
				);
				if (!confirmApply) {
					ctx.ui.notify("No files modified.", "info");
					return;
				}
				mode = "apply";
			}
			const res = runSetup({ mode, initCmd });
			ctx.ui.notify(res.messages.join("\n"), res.exitCode === 0 ? "info" : "warning");
		},
	});
}
