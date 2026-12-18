import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	claimSession,
	dismissInterrupted,
	encodeSessionDirName,
	filterCandidates,
	isPidAlive,
	loadInterruptedSessions,
	parseArgs,
	parseSessionJsonlSummary,
	readActiveClaims,
	reconcileLiveSessions,
	scanRecentSessions,
	shouldAutoOpenPicker,
} from "../lib/zed-pi-picker.mjs";
import {
	removeBashrcGuard,
	removeZedSettingsCommand,
	removeZshrcGuard,
	runSetup,
	updateZedSettings,
	updateZshrc,
} from "../lib/zed-pi-setup-core.mjs";
import zedTerminalSync, {
	copyToClipboard,
	extractPromptPreview,
	finalizeShutdownState,
	formatSessionWidgetLine,
	formatZedTerminalTitle,
	isZedTrackingEnabled,
	recordInterruptedState,
	shortSessionId,
	writeLiveState,
} from "../extensions/zed-terminal-sync.ts";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("zed-terminal-sync helpers", () => {
	let tempRoot;

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(tmpdir(), "zed-pi-sync-"));
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("formats terminal titles with 13-char id and optional name", () => {
		const id = "01a285ac-9b5e-726f-ab5f-9d7493f5c742";
		assert.equal(shortSessionId(id), "01a285ac-9b5e");
		assert.equal(
			formatZedTerminalTitle({ sessionId: id, cwd: "/home/u/git/instrumentl" }),
			"π - 01a285ac-9b5e · instrumentl",
		);
		assert.equal(
			formatZedTerminalTitle({
				sessionId: id,
				sessionName: "fix Zed + Pi",
				cwd: "/home/u/git/instrumentl",
			}),
			"π - fix Zed + Pi · 01a285ac-9b5e - instrumentl",
		);
	});

	it("formats widget lines and filters slash commands from prompt previews", () => {
		const id = "01a285ac-9b5e-726f-ab5f-9d7493f5c742";
		assert.equal(
			formatSessionWidgetLine({ sessionId: id }),
			"id: 01a285ac-9b5e-726f-ab5f-9d7493f5c742 · unnamed (/name to set)",
		);
		assert.equal(
			formatSessionWidgetLine({ sessionId: id, sessionName: "DTI-1981" }),
			"id: 01a285ac-9b5e-726f-ab5f-9d7493f5c742 · name: DTI-1981",
		);
		assert.equal(extractPromptPreview("/name foo"), undefined);
		assert.equal(extractPromptPreview("  fix   this\nbug  "), "fix this bug");
	});

	it("tracks live -> interrupted on signal and closed on clean quit", () => {
		const sessionId = "01a285ac-9b5e-726f-ab5f-9d7493f5c742";
		const rec = {
			pid: 424242,
			sessionId,
			shortId: shortSessionId(sessionId),
			sessionFile: "/tmp/fake.jsonl",
			cwd: "/repo/a",
			name: "fix bug",
			state: "active",
			startedAt: "2026-12-17T20:00:00.000Z",
			updatedAt: "2026-12-17T20:00:00.000Z",
		};

		writeLiveState(tempRoot, rec);
		assert.equal(existsSync(path.join(tempRoot, "live", "424242.json")), true);

		recordInterruptedState(tempRoot, rec);
		assert.equal(existsSync(path.join(tempRoot, "live", "424242.json")), false);
		const recent = JSON.parse(readFileSync(path.join(tempRoot, "recent", `${sessionId}.json`), "utf8"));
		assert.equal(recent.state, "interrupted");

		writeLiveState(tempRoot, rec);
		assert.equal(existsSync(path.join(tempRoot, "recent", `${sessionId}.json`)), false);

		finalizeShutdownState(tempRoot, rec, "quit", false);
		const closed = JSON.parse(readFileSync(path.join(tempRoot, "recent", `${sessionId}.json`), "utf8"));
		assert.equal(closed.state, "closed");
	});
});

describe("zed-pi-picker", () => {
	let tempRoot;
	let stateDir;
	let sessionsDir;

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(tmpdir(), "zed-pi-picker-"));
		stateDir = path.join(tempRoot, "state");
		sessionsDir = path.join(tempRoot, "sessions");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	function createFakeSession({ cwd, id, name, prompt }) {
		const dir = path.join(sessionsDir, encodeSessionDirName(cwd));
		mkdirSync(dir, { recursive: true });
		const file = path.join(dir, `2026-12-17T20-00-00-000Z_${id}.jsonl`);
		const lines = [
			JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-17T20:00:00.000Z", cwd }),
		];
		if (name) {
			lines.push(JSON.stringify({ type: "session_info", id: "si1", parentId: null, name }));
		}
		if (prompt) {
			lines.push(JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: prompt } }));
		}
		writeFileSync(file, `${lines.join("\n")}\n`);
		return file;
	}

	it("encodes session directory names identically to Pi", () => {
		assert.equal(
			encodeSessionDirName("/home/lugana707/git/instrumentl/instrumentl"),
			"--home-lugana707-git-instrumentl-instrumentl--",
		);
		assert.equal(
			encodeSessionDirName("/home/lugana707/.pi/agent"),
			"--home-lugana707-.pi-agent--",
		);
	});

	it("promotes dead live PIDs to interrupted and excludes alive PIDs", () => {
		const deadId = "01a285ac-1111-7000-8000-000000000001";
		const liveId = "01a285ac-2222-7000-8000-000000000002";
		const cwd = "/work/repo-a";
		const deadFile = createFakeSession({ cwd, id: deadId, name: "crashed", prompt: "fix crash" });
		const liveFile = createFakeSession({ cwd, id: liveId, name: "running", prompt: "keep going" });

		mkdirSync(path.join(stateDir, "live"), { recursive: true });
		writeFileSync(
			path.join(stateDir, "live", "111.json"),
			JSON.stringify({ pid: 111, sessionId: deadId, shortId: deadId.slice(0, 13), sessionFile: deadFile, cwd }),
		);
		writeFileSync(
			path.join(stateDir, "live", "222.json"),
			JSON.stringify({ pid: 222, sessionId: liveId, shortId: liveId.slice(0, 13), sessionFile: liveFile, cwd }),
		);

		const liveIds = reconcileLiveSessions(stateDir, (pid) => pid === 222);
		assert.deepEqual([...liveIds], [liveId]);

		const { scoped } = loadInterruptedSessions({ stateDir, cwd, liveIds });
		assert.equal(scoped.length, 1);
		assert.equal(scoped[0].sessionId, deadId);
		assert.equal(scoped[0].name, "crashed");
		assert.equal(scoped[0].lastPrompt, "fix crash");
	});

	it("scopes recent sessions to cwd and child repos, and dismisses interrupted entries", () => {
		const idA = "01a285ac-aaaa-7000-8000-000000000001";
		const idB = "01a285ac-bbbb-7000-8000-000000000002";
		const fileA = createFakeSession({ cwd: "/work/parent/repo-a", id: idA, name: "task A", prompt: "prompt A" });
		const fileB = createFakeSession({ cwd: "/work/parent/repo-b", id: idB, prompt: "prompt B" });

		mkdirSync(path.join(stateDir, "recent"), { recursive: true });
		writeFileSync(
			path.join(stateDir, "recent", `${idA}.json`),
			JSON.stringify({
				sessionId: idA,
				shortId: idA.slice(0, 13),
				sessionFile: fileA,
				cwd: "/work/parent/repo-a",
				state: "interrupted",
				endedAt: "2026-12-17T20:05:00.000Z",
			}),
		);

		const parsedB = parseSessionJsonlSummary(fileB);
		assert.equal(parsedB?.shortId, idB.slice(0, 13));
		assert.equal(parsedB?.lastPrompt, "prompt B");

		const parentRecent = scanRecentSessions({
			sessionsDir,
			stateDir,
			cwd: "/work/parent",
			allRepos: false,
		});
		assert.equal(parentRecent.length, 2);

		const filtered = filterCandidates(parentRecent, "task a");
		assert.equal(filtered.length, 1);
		assert.equal(filtered[0].sessionId, idA);

		dismissInterrupted(stateDir, [idA]);
		const afterDismiss = loadInterruptedSessions({ stateDir, cwd: "/work/parent/repo-a", liveIds: new Set() });
		assert.equal(afterDismiss.scoped.length, 0);
	});

	it("parses CLI options cleanly", () => {
		const parsed = parseArgs(["--all", "--cwd", "/tmp/x", "--json"]);
		assert.equal(parsed.pick, true);
		assert.equal(parsed.all, true);
		assert.equal(parsed.cwd, "/tmp/x");
		assert.equal(parsed.json, true);
	});

	it("runs full extension lifecycle for titles, widgets, commands, and state tracking", async () => {
		const prevStateDir = process.env.PI_ZED_STATE_DIR;
		process.env.PI_ZED_STATE_DIR = stateDir;
		try {
			const handlers = new Map();
			const commands = new Map();
			let currentName;
			const titles = [];
			const widgets = [];
			const notices = [];

			const mockPi = {
				on(event, fn) {
					handlers.set(event, fn);
				},
				registerCommand(name, def) {
					commands.set(name, def);
				},
				getSessionName() {
					return currentName;
				},
			};

			const sessionId = "01a285ac-9999-7000-8000-000000000099";
			const sessionFile = createFakeSession({ cwd: "/work/repo-x", id: sessionId });
			const mockCtx = {
				hasUI: true,
				cwd: "/work/repo-x",
				sessionManager: {
					getSessionId: () => sessionId,
					getSessionFile: () => sessionFile,
					getBranch: () => [],
				},
				ui: {
					setTitle: (t) => titles.push(t),
					setWidget: (key, factory, opts) => widgets.push({ key, factory, opts }),
					notify: (msg, kind) => notices.push({ msg, kind }),
					confirm: async () => true,
				},
			};

			zedTerminalSync(mockPi);
			await handlers.get("session_start")({ reason: "startup" }, mockCtx);
			await handlers.get("input")({ text: "investigate zed restore bug" }, mockCtx);
			currentName = "fix zed sync";
			await handlers.get("session_info_changed")({ name: "fix zed sync" }, mockCtx);

			await new Promise((resolve) => setTimeout(resolve, 90));
			assert.equal(titles.at(-1), "π - fix zed sync · 01a285ac-9999 - repo-x");
			assert.equal(widgets.at(-1)?.key, "zed-session-meta");
			assert.equal(widgets.at(-1)?.opts?.placement, "belowEditor");

			const liveFile = path.join(stateDir, "live", `${process.pid}.json`);
			assert.equal(existsSync(liveFile), true);
			const liveData = JSON.parse(readFileSync(liveFile, "utf8"));
			assert.equal(liveData.name, "fix zed sync");
			assert.equal(liveData.lastPrompt, "investigate zed restore bug");

			await commands.get("session-id").handler("", mockCtx);
			assert.equal(notices.length, 1);
			assert.equal(notices[0].msg.includes(`pi --session '${sessionFile}'`), true);
			assert.equal(commands.has("zed-setup"), true);

			await handlers.get("session_shutdown")({ reason: "quit" }, mockCtx);
			assert.equal(existsSync(liveFile), false);
			const recentData = JSON.parse(readFileSync(path.join(stateDir, "recent", `${sessionId}.json`), "utf8"));
			assert.equal(recentData.state, "closed");
		} finally {
			if (prevStateDir === undefined) delete process.env.PI_ZED_STATE_DIR;
			else process.env.PI_ZED_STATE_DIR = prevStateDir;
		}
	});

	it("gates Zed tracking on ZED_TERM and falls back in async copyToClipboard", async () => {
		const prevZed = process.env.ZED_TERM;
		const prevState = process.env.PI_ZED_STATE_DIR;
		delete process.env.ZED_TERM;
		delete process.env.PI_ZED_STATE_DIR;
		assert.equal(isZedTrackingEnabled(), false);

		process.env.ZED_TERM = "true";
		assert.equal(isZedTrackingEnabled(), true);

		const ok = await copyToClipboard("test-copy", [
			["definitely-missing-clipboard-bin-xyz", []],
			[process.execPath, ["-e", "process.exit(0)"]],
		]);
		assert.equal(ok, true);

		const fail = await copyToClipboard("test-copy", [["definitely-missing-clipboard-bin-xyz", []]]);
		assert.equal(fail, false);

		if (prevZed !== undefined) process.env.ZED_TERM = prevZed;
		else delete process.env.ZED_TERM;
		if (prevState !== undefined) process.env.PI_ZED_STATE_DIR = prevState;
	});

	it("handles atomic claims, PID start-time reuse, cleared names, and multi-root fallback", () => {
		const sid = "01a285ac-7777-7000-8000-000000000077";
		assert.equal(claimSession(stateDir, sid, process.pid), true);
		assert.equal(claimSession(stateDir, sid, process.pid), false);
		assert.equal(readActiveClaims(stateDir).has(sid), true);

		// Mismatched start time detects PID reuse as dead.
		assert.equal(isPidAlive(process.pid, "999999999999"), false);

		const file = createFakeSession({ cwd: "/work/other-repo", id: sid, name: "initial", prompt: "hello" });
		const clearedContent = `${readFileSync(file, "utf8")}${JSON.stringify({ type: "session_info", id: "si2", name: "   " })}\nnull\n`;
		writeFileSync(file, clearedContent);
		const summary = parseSessionJsonlSummary(file);
		assert.equal(summary?.name, undefined);
		assert.equal(summary?.lastPrompt, "hello");

		mkdirSync(path.join(stateDir, "recent"), { recursive: true });
		writeFileSync(
			path.join(stateDir, "recent", `${sid}.json`),
			JSON.stringify({ sessionId: sid, shortId: sid.slice(0, 13), sessionFile: file, cwd: "", state: "interrupted" }),
		);
		const loaded = loadInterruptedSessions({ stateDir, cwd: "/work/current-repo", liveIds: new Set() });
		assert.equal(loaded.scoped.length, 0);
		assert.equal(loaded.all.length, 1);
		assert.equal(shouldAutoOpenPicker({ pick: false }, loaded), true);
	});

	it("handles missing agent block, zshrc, and clean uninstall in setup", () => {
		const settings = path.join(tempRoot, "zed", "settings.json");
		const bashrc = path.join(tempRoot, "bashrc");
		const zshrc = path.join(tempRoot, "zshrc");
		const initCmd = path.join(PKG_ROOT, "bin", "zed-pi-thread.sh");

		// Creates missing Zed settings cleanly when absent.
		const created = runSetup({ mode: "apply", initCmd, settingsPath: settings, bashrcPath: bashrc, zshrcPath: zshrc });
		assert.equal(created.exitCode, 0);
		assert.equal(existsSync(settings), true);

		// Adds agent block to minimal settings without touching comments or other keys.
		const addedAgent = updateZedSettings(`{\n  "theme": "One Dark"\n}\n`, initCmd);
		assert.equal(addedAgent.status, "changed");
		assert.equal(addedAgent.next.includes(`"terminal_init_command": ${JSON.stringify(initCmd)}`), true);

		// Handles empty agent block.
		const emptyAgent = updateZedSettings(`{\n  "agent": {}\n}\n`, initCmd);
		assert.equal(emptyAgent.status, "changed");
		assert.equal(emptyAgent.next.includes(`"terminal_init_command": ${JSON.stringify(initCmd)}`), true);

		// Guards Oh-My-Zsh auto-title and removes cleanly.
		const zshGuarded = updateZshrc(`source $ZSH/oh-my-zsh.sh\n`);
		assert.equal(zshGuarded.status, "changed");
		assert.equal(zshGuarded.next.includes('DISABLE_AUTO_TITLE="true"'), true);
		const zshRemoved = removeZshrcGuard(zshGuarded.next);
		assert.equal(zshRemoved.status, "changed");
		assert.equal(zshRemoved.next.includes("DISABLE_AUTO_TITLE"), false);

		// Cleanly removes settings command and bashrc guard.
		writeFileSync(
			settings,
			`{\n  // "terminal_init_command": "stale",\n  "other": { "terminal_init_command": "keep-me" },\n  "agent": {\n    "terminal_init_command": null,\n    "dock": "right"\n  }\n}\n`,
		);
		writeFileSync(bashrc, `# comment ZED_TERM\nPS1="\\[\\e]0;\\u@\\h: \\w\\a\\]$PS1"\n`);

		const env = { ...process.env, ZED_SETTINGS_PATH: settings, BASHRC_PATH: bashrc, ZSHRC_PATH: zshrc };
		const dry = spawnSync("bash", [path.join(PKG_ROOT, "bin", "zed-pi-setup.sh"), "--dry-run"], { env, encoding: "utf8" });
		assert.equal(dry.status, 0);
		assert.equal(dry.stdout.includes("--- a/settings.json"), true);
		assert.equal(dry.stdout.includes("--- a/bashrc"), true);

		const apply = spawnSync("bash", [path.join(PKG_ROOT, "bin", "zed-pi-setup.sh"), "--apply"], { env, encoding: "utf8" });
		assert.equal(apply.status, 0);
		assert.equal(existsSync(`${settings}.bak`), false);
		assert.equal(readFileSync(settings, "utf8").includes('"keep-me"'), true);

		const check = spawnSync("bash", [path.join(PKG_ROOT, "bin", "zed-pi-setup.sh"), "--check"], { env, encoding: "utf8" });
		assert.equal(check.status, 0);

		const uninstall = spawnSync("bash", [path.join(PKG_ROOT, "bin", "zed-pi-setup.sh"), "--uninstall"], { env, encoding: "utf8" });
		assert.equal(uninstall.status, 0);
		assert.equal(removeZedSettingsCommand(readFileSync(settings, "utf8"), initCmd).status, "ok");
		assert.equal(removeBashrcGuard(readFileSync(bashrc, "utf8")).status, "ok");
	});
});
