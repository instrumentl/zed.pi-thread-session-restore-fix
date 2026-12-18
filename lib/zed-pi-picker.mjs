#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import tty from "node:tty";
import { pathToFileURL } from "node:url";

function defaultAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
}

function defaultStateDir() {
	return path.join(defaultAgentDir(), "tmp", "zed-sessions");
}

function defaultSessionsDir() {
	return path.join(defaultAgentDir(), "sessions");
}

const FULL_READ_MAX_BYTES = 2 * 1024 * 1024;
const HEAD_READ_BYTES = 256 * 1024;
const TAIL_READ_BYTES = 256 * 1024;
const MAX_RECENT_SCAN = 30;
const CLAIM_TTL_MS = 10_000;

export function encodeSessionDirName(cwd) {
	const resolved = path.resolve(cwd);
	return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function readPidStartTime(pid) {
	try {
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const rparen = stat.lastIndexOf(")");
			if (rparen === -1) return undefined;
			const rest = stat.slice(rparen + 2).trim().split(/\s+/);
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

export function isPidAlive(pid, expectedStartTime) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	let alive = false;
	try {
		process.kill(pid, 0);
		alive = true;
	} catch (err) {
		alive = Boolean(err && err.code === "EPERM");
	}
	if (!alive) return false;
	if (expectedStartTime) {
		const actual = readPidStartTime(pid);
		if (actual && actual !== expectedStartTime) return false;
	}
	return true;
}

export function matchesCwdScope(sessionCwd, currentCwd) {
	if (!sessionCwd) return false;
	const s = path.resolve(sessionCwd);
	const c = path.resolve(currentCwd);
	return s === c || s.startsWith(c + path.sep);
}

export function formatAge(isoOrMs, nowMs = Date.now()) {
	const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
	if (!Number.isFinite(ms)) return "";
	const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
	if (diffSec < 60) return `${diffSec}s ago`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 48) return `${diffHr}h ago`;
	return `${Math.floor(diffHr / 24)}d ago`;
}

function readJsonSafe(filePath) {
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8"));
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function ensureDir(dirPath) {
	mkdirSync(dirPath, { recursive: true });
}

function safeUnlink(filePath) {
	try {
		rmSync(filePath, { force: true });
	} catch {
		/* best-effort cleanup */
	}
}

function writeJsonAtomic(filePath, data) {
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data));
	renameSync(tmp, filePath);
}

export function claimSession(stateDir, sessionId, ownerPid = process.ppid || process.pid) {
	const claimsDir = path.join(stateDir, "claims");
	ensureDir(claimsDir);
	const claimFile = path.join(claimsDir, `${sessionId}.json`);
	const now = Date.now();
	const payload = JSON.stringify({
		sessionId,
		pid: ownerPid,
		pidStartTime: readPidStartTime(ownerPid),
		createdAtMs: now,
	});
	try {
		const fd = openSync(claimFile, "wx");
		try {
			writeFileSync(fd, payload);
		} finally {
			closeSync(fd);
		}
		return true;
	} catch (err) {
		if (err && err.code === "EEXIST") {
			const existing = readJsonSafe(claimFile);
			const expired = !existing || now - (existing.createdAtMs || 0) > CLAIM_TTL_MS;
			const ownerDead = existing?.pid && !isPidAlive(existing.pid, existing.pidStartTime);
			if (expired || ownerDead) {
				safeUnlink(claimFile);
				try {
					const fd = openSync(claimFile, "wx");
					try {
						writeFileSync(fd, payload);
					} finally {
						closeSync(fd);
					}
					return true;
				} catch {
					return false;
				}
			}
			return false;
		}
		return false;
	}
}

export function readActiveClaims(stateDir, nowMs = Date.now(), pidCheck = isPidAlive) {
	const claimsDir = path.join(stateDir, "claims");
	const claimed = new Set();
	if (!existsSync(claimsDir)) return claimed;
	for (const file of readdirSync(claimsDir)) {
		if (!file.endsWith(".json")) continue;
		const fullPath = path.join(claimsDir, file);
		const rec = readJsonSafe(fullPath);
		const expired = !rec || nowMs - (rec.createdAtMs || 0) > CLAIM_TTL_MS;
		const ownerDead = rec?.pid && !pidCheck(rec.pid, rec.pidStartTime);
		if (expired || ownerDead) {
			safeUnlink(fullPath);
			continue;
		}
		if (typeof rec.sessionId === "string") claimed.add(rec.sessionId);
	}
	return claimed;
}

export function reconcileLiveSessions(stateDir, pidCheck = isPidAlive) {
	const liveDir = path.join(stateDir, "live");
	const recentDir = path.join(stateDir, "recent");
	const liveIds = readActiveClaims(stateDir, Date.now(), pidCheck);
	if (!existsSync(liveDir)) return liveIds;

	for (const file of readdirSync(liveDir)) {
		if (!file.endsWith(".json")) continue;
		const fullPath = path.join(liveDir, file);
		const rec = readJsonSafe(fullPath);
		if (!rec || typeof rec.sessionId !== "string") {
			safeUnlink(fullPath);
			continue;
		}
		if (pidCheck(rec.pid, rec.pidStartTime)) {
			liveIds.add(rec.sessionId);
			safeUnlink(path.join(stateDir, "claims", `${rec.sessionId}.json`));
			continue;
		}
		// Promote dead-PID sessions so crashes still surface for resume.
		if (rec.sessionFile && existsSync(rec.sessionFile)) {
			ensureDir(recentDir);
			const now = new Date().toISOString();
			const next = {
				...rec,
				state: "interrupted",
				updatedAt: now,
				endedAt: rec.updatedAt || now,
			};
			writeJsonAtomic(path.join(recentDir, `${rec.sessionId}.json`), next);
		}
		safeUnlink(fullPath);
	}
	return liveIds;
}

function extractTextFromMessageContent(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		for (const part of content) {
			if (part && typeof part.text === "string" && part.text.trim()) {
				return part.text;
			}
		}
	}
	return undefined;
}

function cleanSnippet(text) {
	if (!text) return undefined;
	const single = text.replace(/\s+/g, " ").trim();
	if (!single || /^\/\S/.test(single)) return undefined;
	return single.length > 96 ? `${single.slice(0, 95)}…` : single;
}

export function parseSessionJsonlSummary(filePath, statsOverride) {
	let stats = statsOverride;
	if (!stats) {
		try {
			stats = statSync(filePath);
		} catch {
			return null;
		}
	}
	let raw;
	let fd = -1;
	try {
		if (stats.size <= FULL_READ_MAX_BYTES) {
			raw = readFileSync(filePath, "utf8");
		} else {
			fd = openSync(filePath, "r");
			const headBuf = Buffer.alloc(HEAD_READ_BYTES);
			const headBytes = readSync(fd, headBuf, 0, HEAD_READ_BYTES, 0);
			const tailBuf = Buffer.alloc(TAIL_READ_BYTES);
			const tailOffset = Math.max(0, stats.size - TAIL_READ_BYTES);
			const tailBytes = readSync(fd, tailBuf, 0, TAIL_READ_BYTES, tailOffset);
			raw = `${headBuf.toString("utf8", 0, headBytes)}\n${tailBuf.toString("utf8", 0, tailBytes)}`;
		}
	} catch {
		return null;
	} finally {
		if (fd !== -1) closeSync(fd);
	}

	const lines = raw.split("\n").filter(Boolean);
	let sessionId;
	let cwd;
	let timestamp;
	let name;
	let firstPrompt;
	let lastPrompt;

	for (const line of lines) {
		if (!line.includes('"session"') && !line.includes('"session_info"') && !line.includes('"user"')) {
			continue;
		}
		let obj;
		try {
			obj = JSON.parse(line);
		} catch {
			continue;
		}
		if (!obj || typeof obj !== "object") continue;

		if (obj.type === "session" && typeof obj.id === "string") {
			sessionId = obj.id;
			cwd = typeof obj.cwd === "string" ? obj.cwd : cwd;
			timestamp = typeof obj.timestamp === "string" ? obj.timestamp : timestamp;
		} else if (obj.type === "session_info") {
			if (typeof obj.name === "string") {
				const trimmed = obj.name.trim();
				name = trimmed || undefined;
			} else if (obj.name === null) {
				name = undefined;
			}
		} else if (obj.type === "message" && obj.message?.role === "user") {
			const snippet = cleanSnippet(extractTextFromMessageContent(obj.message.content));
			if (snippet) {
				if (!firstPrompt) firstPrompt = snippet;
				lastPrompt = snippet;
			}
		}
	}

	if (!sessionId) return null;
	return {
		sessionId,
		shortId: sessionId.slice(0, 13),
		sessionFile: filePath,
		cwd: cwd || "",
		name,
		lastPrompt: lastPrompt || firstPrompt,
		mtimeMs: stats.mtimeMs,
		updatedAt: new Date(stats.mtimeMs).toISOString(),
	};
}

function readTrackedMap(stateDir) {
	const recentDir = path.join(stateDir, "recent");
	const byId = new Map();
	if (!existsSync(recentDir)) return byId;

	for (const file of readdirSync(recentDir)) {
		if (!file.endsWith(".json")) continue;
		const fullPath = path.join(recentDir, file);
		const rec = readJsonSafe(fullPath);
		if (!rec || typeof rec.sessionId !== "string" || !rec.sessionFile || !existsSync(rec.sessionFile)) {
			safeUnlink(fullPath);
			continue;
		}
		byId.set(rec.sessionId, rec);
	}
	return byId;
}

export function loadInterruptedSessions({ stateDir, cwd, liveIds }) {
	const tracked = readTrackedMap(stateDir);
	const exact = [];
	const child = [];
	const other = [];
	const curCwd = path.resolve(cwd);

	for (const rec of tracked.values()) {
		if (rec.state !== "interrupted") continue;
		if (liveIds.has(rec.sessionId)) continue;
		let enriched = { ...rec };
		if (!enriched.name || !enriched.lastPrompt) {
			const parsed = parseSessionJsonlSummary(rec.sessionFile);
			if (parsed) {
				enriched = {
					...parsed,
					...enriched,
					name: enriched.name || parsed.name,
					lastPrompt: enriched.lastPrompt || parsed.lastPrompt,
				};
			}
		}
		if (!enriched.cwd) {
			other.push({ ...enriched, interrupted: true });
			continue;
		}
		const recCwd = path.resolve(enriched.cwd);
		if (recCwd === curCwd) {
			exact.push({ ...enriched, interrupted: true });
		} else if (matchesCwdScope(recCwd, curCwd)) {
			child.push({ ...enriched, interrupted: true });
		} else {
			other.push({ ...enriched, interrupted: true });
		}
	}

	const byRecent = (a, b) => Date.parse(b.endedAt || b.updatedAt || 0) - Date.parse(a.endedAt || a.updatedAt || 0);
	exact.sort(byRecent);
	child.sort(byRecent);
	other.sort(byRecent);

	return {
		scoped: [...exact, ...child],
		all: [...exact, ...child, ...other],
	};
}

export function scanRecentSessions({ sessionsDir, stateDir, cwd, allRepos = false, limit = MAX_RECENT_SCAN, liveIds = new Set() }) {
	const tracked = readTrackedMap(stateDir);
	const candidateFiles = [];

	if (!existsSync(sessionsDir)) return [];

	if (allRepos) {
		for (const entry of readdirSync(sessionsDir)) {
			const subDir = path.join(sessionsDir, entry);
			let dirStat;
			try {
				dirStat = statSync(subDir);
			} catch {
				continue;
			}
			if (!dirStat.isDirectory()) continue;
			for (const file of readdirSync(subDir)) {
				if (!file.endsWith(".jsonl")) continue;
				const full = path.join(subDir, file);
				try {
					candidateFiles.push({ path: full, stats: statSync(full) });
				} catch {
					/* skip unreadable entry */
				}
			}
		}
	} else {
		const encoded = encodeSessionDirName(cwd);
		const targetDirs = [path.join(sessionsDir, encoded)];
		// Include child repos when launched from a parent workspace root.
		const resolvedCwd = path.resolve(cwd);
		const prefix = encodeSessionDirName(resolvedCwd).replace(/--$/, "-");
		for (const entry of readdirSync(sessionsDir)) {
			if (entry !== encoded && entry.startsWith(prefix)) {
				targetDirs.push(path.join(sessionsDir, entry));
			}
		}
		for (const dir of targetDirs) {
			if (!existsSync(dir)) continue;
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".jsonl")) continue;
				const full = path.join(dir, file);
				try {
					candidateFiles.push({ path: full, stats: statSync(full) });
				} catch {
					/* skip unreadable entry */
				}
			}
		}
	}

	candidateFiles.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
	const results = [];

	for (const item of candidateFiles) {
		if (results.length >= limit) break;
		const parsed = parseSessionJsonlSummary(item.path, item.stats);
		if (!parsed) continue;
		if (!allRepos && !matchesCwdScope(parsed.cwd, cwd)) continue;
		const rec = tracked.get(parsed.sessionId);
		results.push({
			...parsed,
			name: rec?.name || parsed.name,
			lastPrompt: rec?.lastPrompt || parsed.lastPrompt,
			interrupted: rec?.state === "interrupted" && !liveIds.has(parsed.sessionId),
			live: liveIds.has(parsed.sessionId),
		});
	}
	return results;
}

export function dismissInterrupted(stateDir, sessionIds) {
	const recentDir = path.join(stateDir, "recent");
	for (const id of sessionIds) {
		const file = path.join(recentDir, `${id}.json`);
		const rec = readJsonSafe(file);
		if (rec) {
			writeJsonAtomic(file, { ...rec, state: "closed", updatedAt: new Date().toISOString() });
		}
	}
}

export function filterCandidates(items, query) {
	const q = query.trim().toLowerCase();
	if (!q) return items;
	return items.filter((item) => {
		const repo = path.basename(item.cwd || "").toLowerCase();
		const haystack = `${item.name || ""} ${item.shortId || ""} ${item.sessionId || ""} ${repo} ${item.lastPrompt || ""}`.toLowerCase();
		return haystack.includes(q);
	});
}

function truncate(text, maxLen) {
	if (maxLen <= 1) return text.slice(0, maxLen);
	return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function renderPicker({ ttyOut, mode, items, selectedIndex, filterMode, filterQuery, cwd, notice }) {
	const cols = ttyOut.columns || 80;
	const repo = path.basename(path.resolve(cwd)) || cwd;
	const headerTitle = mode === "interrupted"
		? `Interrupted Pi sessions (${repo})`
		: mode === "recent"
			? `Recent Pi sessions in ${repo}`
			: "Recent Pi sessions (all repos)";

	const lines = [];
	lines.push(`\x1b[2J\x1b[H`);
	lines.push(`\x1b[1;36m${headerTitle}\x1b[0m`);
	if (notice) {
		lines.push(`\x1b[33m${notice}\x1b[0m`);
	} else if (filterMode || filterQuery) {
		lines.push(`\x1b[33mFilter:\x1b[0m ${filterQuery}${filterMode ? "\x1b[7m \x1b[0m" : ""}`);
	} else {
		lines.push(`\x1b[2mPick a session to resume, or start fresh\x1b[0m`);
	}
	lines.push("");

	const maxShow = Math.max(3, Math.floor(((ttyOut.rows || 24) - 10) / 2));
	const start = Math.max(0, Math.min(selectedIndex - Math.floor(maxShow / 2), Math.max(0, items.length - maxShow)));
	const visible = items.slice(start, start + maxShow);

	if (visible.length === 0) {
		lines.push(`  \x1b[2m(no matching sessions)\x1b[0m`);
	} else {
		visible.forEach((item, offset) => {
			const idx = start + offset;
			const isSelected = idx === selectedIndex;
			const num = idx < 9 ? `${idx + 1}` : " ";
			const pointer = isSelected ? "\x1b[36m❯\x1b[0m" : " ";
			const statusTag = item.live ? " \x1b[32m(live)\x1b[0m" : item.interrupted ? " \x1b[33m⚡\x1b[0m" : "";
			const label = item.name ? `\x1b[1m${item.name}\x1b[0m` : `\x1b[2m(unnamed)\x1b[0m`;
			const itemRepo = path.basename(item.cwd || "");
			const age = formatAge(item.endedAt || item.updatedAt || item.mtimeMs);
			const meta = `\x1b[35m${item.shortId}\x1b[0m \x1b[2m· ${itemRepo} · ${age}\x1b[0m`;
			lines.push(`${pointer} [${num}] ${label}${statusTag}  ${meta}`);
			if (item.lastPrompt) {
				const snippet = truncate(item.lastPrompt, Math.max(20, cols - 10));
				lines.push(`       \x1b[2m"${snippet}"\x1b[0m`);
			}
		});
	}

	lines.push("");
	lines.push(`\x1b[2m${"─".repeat(Math.min(76, Math.max(20, cols - 2)))}\x1b[0m`);
	lines.push(`  \x1b[32m[n]\x1b[0m New Pi session    \x1b[36m[r]\x1b[0m This repo    \x1b[36m[a]\x1b[0m All repos    \x1b[33m[/]\x1b[0m Filter`);
	if (mode === "interrupted") {
		lines.push(`  \x1b[31m[x]\x1b[0m Dismiss selected  \x1b[31m[X]\x1b[0m Clear interrupted  \x1b[2m[s] Bash shell\x1b[0m`);
	} else {
		lines.push(`  \x1b[2m[s] Bash shell        [q] Cancel\x1b[0m`);
	}
	lines.push("");
	lines.push(`\x1b[2m↑/↓ move · Enter resume · 1-9 jump · n new · s shell\x1b[0m`);

	ttyOut.write(lines.join("\r\n"));
}

async function runInteractivePicker({ initialMode, stateDir, sessionsDir, cwd }) {
	let ttyInFd = -1;
	let ttyOutFd = -1;
	let ttyIn;
	let ttyOut;

	try {
		ttyInFd = openSync("/dev/tty", "r");
		ttyOutFd = openSync("/dev/tty", "w");
		ttyIn = new tty.ReadStream(ttyInFd);
		ttyOut = new tty.WriteStream(ttyOutFd);
	} catch {
		return "NEW";
	}

	let mode = initialMode;
	let filterMode = false;
	let filterQuery = "";
	let selectedIndex = 0;
	let notice = "";

	const loadModeItems = () => {
		const freshLiveIds = reconcileLiveSessions(stateDir);
		if (mode === "interrupted") {
			return loadInterruptedSessions({ stateDir, cwd, liveIds: freshLiveIds }).all;
		}
		return scanRecentSessions({
			sessionsDir,
			stateDir,
			cwd,
			allRepos: mode === "all",
			liveIds: freshLiveIds,
		});
	};

	let allItems = loadModeItems();
	let items = filterCandidates(allItems, filterQuery);

	const draw = () => {
		items = filterCandidates(allItems, filterQuery);
		if (selectedIndex >= items.length) selectedIndex = Math.max(0, items.length - 1);
		renderPicker({ ttyOut, mode, items, selectedIndex, filterMode, filterQuery, cwd, notice });
	};

	ttyIn.setRawMode(true);
	ttyIn.resume();
	draw();

	return await new Promise((resolve) => {
		const finish = (result) => {
			ttyIn.removeListener("data", onData);
			try {
				ttyIn.setRawMode(false);
			} catch {
				/* ignore */
			}
			ttyOut.write("\x1b[2J\x1b[H");
			ttyIn.destroy();
			ttyOut.destroy();
			resolve(result);
		};

		const tryResume = (chosen) => {
			if (!chosen) {
				finish("NEW");
				return;
			}
			const freshLiveIds = reconcileLiveSessions(stateDir);
			if (freshLiveIds.has(chosen.sessionId) || !claimSession(stateDir, chosen.sessionId)) {
				notice = `Session ${chosen.shortId} is already open in another tab.`;
				allItems = loadModeItems();
				draw();
				return;
			}
			finish(`RUN\t${chosen.sessionFile}`);
		};

		const onData = (buf) => {
			const key = buf.toString("utf8");
			notice = "";

			if (key === "\x03") {
				finish("SHELL");
				return;
			}

			if (filterMode) {
				if (key === "\r" || key === "\n") {
					filterMode = false;
					draw();
					return;
				}
				if (key === "\x1b") {
					filterMode = false;
					filterQuery = "";
					selectedIndex = 0;
					draw();
					return;
				}
				if (key === "\x7f" || key === "\b") {
					filterQuery = filterQuery.slice(0, -1);
					selectedIndex = 0;
					draw();
					return;
				}
				if (key.length === 1 && key >= " ") {
					filterQuery += key;
					selectedIndex = 0;
					draw();
					return;
				}
				return;
			}

			if (key === "\x1b[A" || key === "k") {
				if (items.length > 0) selectedIndex = (selectedIndex - 1 + items.length) % items.length;
				draw();
				return;
			}
			if (key === "\x1b[B" || key === "j") {
				if (items.length > 0) selectedIndex = (selectedIndex + 1) % items.length;
				draw();
				return;
			}
			if (key === "\r" || key === "\n") {
				tryResume(items[selectedIndex]);
				return;
			}
			if (/^[1-9]$/.test(key)) {
				const chosen = items[Number(key) - 1];
				if (chosen) tryResume(chosen);
				return;
			}
			if (key === "n" || key === "N") {
				finish("NEW");
				return;
			}
			if (key === "s" || key === "S" || key === "q" || key === "\x1b") {
				finish("SHELL");
				return;
			}
			if (key === "/") {
				filterMode = true;
				draw();
				return;
			}
			if (key === "r") {
				mode = "recent";
				filterQuery = "";
				selectedIndex = 0;
				allItems = loadModeItems();
				draw();
				return;
			}
			if (key === "a") {
				mode = "all";
				filterQuery = "";
				selectedIndex = 0;
				allItems = loadModeItems();
				draw();
				return;
			}
			if (key === "x" && mode === "interrupted" && items[selectedIndex]) {
				dismissInterrupted(stateDir, [items[selectedIndex].sessionId]);
				allItems = loadModeItems();
				if (allItems.length === 0) {
					mode = "recent";
					allItems = loadModeItems();
				}
				draw();
				return;
			}
			if (key === "X" && mode === "interrupted") {
				dismissInterrupted(stateDir, allItems.map((i) => i.sessionId));
				finish("NEW");
			}
		};

		ttyIn.on("data", onData);
	});
}

export function parseArgs(argv) {
	const opts = {
		pick: false,
		all: false,
		cwd: process.cwd(),
		stateDir: defaultStateDir(),
		sessionsDir: defaultSessionsDir(),
		json: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--pick") opts.pick = true;
		else if (a === "--all") {
			opts.pick = true;
			opts.all = true;
		} else if (a === "--json") opts.json = true;
		else if (a === "--cwd" && argv[i + 1]) opts.cwd = argv[++i];
		else if (a === "--state-dir" && argv[i + 1]) opts.stateDir = argv[++i];
		else if (a === "--sessions-dir" && argv[i + 1]) opts.sessionsDir = argv[++i];
	}
	return opts;
}

export function shouldAutoOpenPicker(opts, interrupted) {
	return Boolean(opts.pick || interrupted.all.length > 0);
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const liveIds = reconcileLiveSessions(opts.stateDir);
	const interrupted = loadInterruptedSessions({
		stateDir: opts.stateDir,
		cwd: opts.cwd,
		liveIds,
	});

	if (opts.json) {
		const recent = scanRecentSessions({
			sessionsDir: opts.sessionsDir,
			stateDir: opts.stateDir,
			cwd: opts.cwd,
			allRepos: opts.all,
			liveIds,
		});
		process.stdout.write(`${JSON.stringify({ interrupted: interrupted.all, recent }, null, 2)}\n`);
		return;
	}

	if (!shouldAutoOpenPicker(opts, interrupted)) {
		process.stdout.write("NEW\n");
		return;
	}

	const initialMode = opts.all
		? "all"
		: interrupted.all.length > 0
			? "interrupted"
			: "recent";

	const decision = await runInteractivePicker({
		initialMode,
		stateDir: opts.stateDir,
		sessionsDir: opts.sessionsDir,
		cwd: opts.cwd,
	});
	process.stdout.write(`${decision}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
