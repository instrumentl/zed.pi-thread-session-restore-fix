import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function defaultZedSettingsPath() {
	if (process.env.ZED_SETTINGS_PATH) return process.env.ZED_SETTINGS_PATH;
	if (process.platform === "win32" && process.env.APPDATA) {
		return path.join(process.env.APPDATA, "Zed", "settings.json");
	}
	const configHome = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
	return path.join(configHome, "zed", "settings.json");
}

export function stripJsonc(input) {
	let out = "";
	let inString = false;
	let escape = false;
	let inLineComment = false;
	let inBlockComment = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		const next = input[i + 1];
		if (inLineComment) {
			if (ch === "\n") {
				inLineComment = false;
				out += ch;
			}
			continue;
		}
		if (inBlockComment) {
			if (ch === "*" && next === "/") {
				inBlockComment = false;
				i++;
			}
			continue;
		}
		if (inString) {
			out += ch;
			if (escape) escape = false;
			else if (ch === "\\") escape = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			inLineComment = true;
			i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			inBlockComment = true;
			i++;
			continue;
		}
		out += ch;
	}
	return out.replace(/,\s*([}\]])/g, "$1");
}

function findObjectRange(raw, openBrace) {
	let depth = 0;
	let inString = false;
	let escape = false;
	let inLineComment = false;
	let inBlockComment = false;

	for (let i = openBrace; i < raw.length; i++) {
		const ch = raw[i];
		const next = raw[i + 1];
		if (inLineComment) {
			if (ch === "\n") inLineComment = false;
			continue;
		}
		if (inBlockComment) {
			if (ch === "*" && next === "/") {
				inBlockComment = false;
				i++;
			}
			continue;
		}
		if (inString) {
			if (escape) escape = false;
			else if (ch === "\\") escape = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "/" && next === "/") {
			inLineComment = true;
			i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			inBlockComment = true;
			i++;
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return { openBrace, closeBrace: i };
		}
	}
	return null;
}

function findAgentBlockRange(raw) {
	const match = /"agent"\s*:\s*\{/.exec(raw);
	if (!match) return null;
	return findObjectRange(raw, match.index + match[0].length - 1);
}

export function updateZedSettings(raw, initCmd) {
	if (!raw.trim()) {
		const next = JSON.stringify({ agent: { terminal_init_command: initCmd } }, null, 2) + "\n";
		return { status: "changed", next, note: `create settings with ${initCmd}` };
	}

	const parsed = JSON.parse(stripJsonc(raw));
	const current = parsed?.agent?.terminal_init_command;
	if (current === initCmd) {
		return { status: "ok", next: raw, note: "already configured" };
	}

	const range = findAgentBlockRange(raw);
	if (!range) {
		const rootOpen = raw.indexOf("{");
		if (rootOpen === -1) {
			throw new Error("Could not find root object in Zed settings.json");
		}
		const afterRoot = raw.slice(rootOpen + 1).trim();
		const comma = afterRoot.startsWith("}") ? "" : ",";
		const block = `\n  "agent": {\n    "terminal_init_command": ${JSON.stringify(initCmd)}\n  }${comma}`;
		const next = `${raw.slice(0, rootOpen + 1)}${block}${raw.slice(rootOpen + 1)}`;
		JSON.parse(stripJsonc(next));
		return { status: "changed", next, note: `add agent.terminal_init_command` };
	}

	const agentSlice = raw.slice(range.openBrace, range.closeBrace + 1);
	const propPattern = /^([ \t]*"terminal_init_command"\s*:\s*)(?:"[^"]*"|null)/m;
	let nextAgentSlice;

	if (propPattern.test(agentSlice)) {
		nextAgentSlice = agentSlice.replace(propPattern, `$1${JSON.stringify(initCmd)}`);
	} else {
		const lineStart = raw.lastIndexOf("\n", range.openBrace) + 1;
		const baseIndent = raw.slice(lineStart, range.openBrace).match(/^\s*/)?.[0] ?? "  ";
		const childIndent = `${baseIndent}  `;
		const inner = agentSlice.slice(1, -1).trim();
		const comma = inner.length > 0 ? "," : "";
		const addition = `\n${childIndent}"terminal_init_command": ${JSON.stringify(initCmd)}${comma}`;
		nextAgentSlice = inner.length > 0
			? `{${addition}${agentSlice.slice(1)}`
			: `{${addition}\n${baseIndent}}`;
	}

	const next = `${raw.slice(0, range.openBrace)}${nextAgentSlice}${raw.slice(range.closeBrace + 1)}`;
	JSON.parse(stripJsonc(next));
	return {
		status: "changed",
		next,
		note: current ? `replace ${JSON.stringify(current)}` : `add ${JSON.stringify(initCmd)}`,
	};
}

export function removeZedSettingsCommand(raw, initCmd) {
	if (!raw.trim()) return { status: "ok", next: raw, note: "nothing to remove" };
	const parsed = JSON.parse(stripJsonc(raw));
	const current = parsed?.agent?.terminal_init_command;
	if (!current || (initCmd && current !== initCmd && !current.endsWith("zed-pi-thread.sh"))) {
		return { status: "ok", next: raw, note: "not managed by zed-pi-thread" };
	}
	const range = findAgentBlockRange(raw);
	if (!range) return { status: "ok", next: raw, note: "no agent block" };
	const agentSlice = raw.slice(range.openBrace, range.closeBrace + 1);
	const linePattern = /^[ \t]*"terminal_init_command"\s*:\s*"[^"]*"[ \t]*,?[ \t]*\n?/m;
	if (!linePattern.test(agentSlice)) return { status: "ok", next: raw, note: "not found" };
	const nextAgentSlice = agentSlice.replace(linePattern, "");
	const next = `${raw.slice(0, range.openBrace)}${nextAgentSlice}${raw.slice(range.closeBrace + 1)}`;
	JSON.parse(stripJsonc(next));
	return { status: "changed", next, note: "removed terminal_init_command" };
}

export function updateBashrc(raw) {
	const guardedPattern = /if \[ -z "\$\{ZED_TERM:-\}" \]; then\n[ \t]*PS1="\\\[\\e\]0;/;
	if (guardedPattern.test(raw)) {
		return { status: "ok", next: raw, note: "already guarded" };
	}
	const pattern = /(^[ \t]*PS1="\\\[\\e\]0;[^\n]*\n)/m;
	if (!pattern.test(raw)) {
		return { status: "ok", next: raw, note: "no xterm OSC 0 PS1 line found" };
	}
	const next = raw.replace(pattern, (match) => {
		const indent = match.match(/^[ \t]*/)?.[0] ?? "";
		const trimmed = match.trimStart();
		return `${indent}if [ -z "\${ZED_TERM:-}" ]; then\n${indent}  ${trimmed}${indent}fi\n`;
	});
	return { status: "changed", next, note: "guard xterm title PS1 when ZED_TERM is set" };
}

export function removeBashrcGuard(raw) {
	const guardedPattern = /([ \t]*)if \[ -z "\$\{ZED_TERM:-\}" \]; then\n[ \t]*(PS1="\\\[\\e\]0;[^\n]*\n)[ \t]*fi\n/m;
	if (!guardedPattern.test(raw)) {
		return { status: "ok", next: raw, note: "no guard present" };
	}
	const next = raw.replace(guardedPattern, "$1$2");
	return { status: "changed", next, note: "removed ZED_TERM PS1 guard" };
}

const ZSH_MARKER = "# zed-pi-thread: keep Zed sidebar titles";

export function updateZshrc(raw) {
	if (raw.includes(ZSH_MARKER) || /DISABLE_AUTO_TITLE/.test(raw)) {
		return { status: "ok", next: raw, note: "already guarded or DISABLE_AUTO_TITLE set" };
	}
	const hasTitleRisk = /oh-my-zsh|\\e\]0;|\\033\]0;/.test(raw);
	if (!hasTitleRisk) {
		return { status: "ok", next: raw, note: "no zsh title overwrite found" };
	}
	const snippet = `\n${ZSH_MARKER}\n[[ -n "\${ZED_TERM:-}" ]] && DISABLE_AUTO_TITLE="true"\n`;
	return { status: "changed", next: `${raw.replace(/\n*$/, "\n")}${snippet}`, note: "disable Oh-My-Zsh auto-title in Zed" };
}

export function removeZshrcGuard(raw) {
	const pattern = new RegExp(`\\n?${ZSH_MARKER}\\n\\[\\[ -n "\\$\\{ZED_TERM:-\\}" \\]\\] && DISABLE_AUTO_TITLE="true"\\n?`, "m");
	if (!pattern.test(raw)) return { status: "ok", next: raw, note: "no guard present" };
	return { status: "changed", next: raw.replace(pattern, "\n"), note: "removed zsh title guard" };
}

export function formatHunkDiff(label, before, after) {
	const a = before.split("\n");
	const b = after.split("\n");
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length - 1;
	let endB = b.length - 1;
	while (endA >= start && endB >= start && a[endA] === b[endB]) {
		endA--;
		endB--;
	}
	const ctxStart = Math.max(0, start - 2);
	const ctxEndB = Math.min(b.length - 1, endB + 2);
	const out = [`--- a/${label}`, `+++ b/${label}`];
	for (let i = ctxStart; i < start; i++) out.push(`  ${a[i]}`);
	for (let i = start; i <= endA; i++) out.push(`- ${a[i]}`);
	for (let i = start; i <= endB; i++) out.push(`+ ${b[i]}`);
	for (let i = endB + 1; i <= ctxEndB; i++) out.push(`  ${b[i]}`);
	return out.join("\n");
}

export function runSetup({
	mode = "apply",
	initCmd,
	settingsPath = defaultZedSettingsPath(),
	bashrcPath = process.env.BASHRC_PATH || path.join(homedir(), ".bashrc"),
	zshrcPath = process.env.ZSHRC_PATH || path.join(homedir(), ".zshrc"),
}) {
	const messages = [];
	let exitCode = 0;

	if (mode === "uninstall") {
		if (existsSync(settingsPath)) {
			const raw = readFileSync(settingsPath, "utf8");
			const res = removeZedSettingsCommand(raw, initCmd);
			messages.push(`zed settings (${settingsPath}): ${res.status} — ${res.note}`);
			if (res.status === "changed") writeFileSync(settingsPath, res.next);
		}
		if (existsSync(bashrcPath)) {
			const raw = readFileSync(bashrcPath, "utf8");
			const res = removeBashrcGuard(raw);
			messages.push(`bashrc (${bashrcPath}): ${res.status} — ${res.note}`);
			if (res.status === "changed") writeFileSync(bashrcPath, res.next);
		}
		if (existsSync(zshrcPath)) {
			const raw = readFileSync(zshrcPath, "utf8");
			const res = removeZshrcGuard(raw);
			messages.push(`zshrc (${zshrcPath}): ${res.status} — ${res.note}`);
			if (res.status === "changed") writeFileSync(zshrcPath, res.next);
		}
		return { exitCode: 0, messages };
	}

	if (!existsSync(settingsPath)) {
		if (mode === "check") {
			messages.push(`zed settings: missing (${settingsPath})`);
			exitCode = 1;
		} else {
			const res = updateZedSettings("", initCmd);
			messages.push(`zed settings (${settingsPath}): ${res.status} — ${res.note}`);
			if (mode === "dry-run") messages.push(formatHunkDiff("settings.json", "", res.next));
			if (mode === "apply") {
				mkdirSync(path.dirname(settingsPath), { recursive: true });
				writeFileSync(settingsPath, res.next);
				messages.push("  created");
			}
		}
	} else {
		const raw = readFileSync(settingsPath, "utf8");
		const res = updateZedSettings(raw, initCmd);
		messages.push(`zed settings (${settingsPath}): ${res.status} — ${res.note}`);
		if (res.status !== "ok") {
			if (mode === "check") exitCode = 1;
			if (mode === "dry-run") messages.push(formatHunkDiff("settings.json", raw, res.next));
			if (mode === "apply") {
				writeFileSync(settingsPath, res.next);
				messages.push("  updated");
			}
		}
	}

	for (const [label, filePath, updater] of [
		["bashrc", bashrcPath, updateBashrc],
		["zshrc", zshrcPath, updateZshrc],
	]) {
		if (!existsSync(filePath)) continue;
		const raw = readFileSync(filePath, "utf8");
		const res = updater(raw);
		messages.push(`${label} (${filePath}): ${res.status} — ${res.note}`);
		if (res.status !== "ok") {
			if (mode === "check") exitCode = 1;
			if (mode === "dry-run") messages.push(formatHunkDiff(path.basename(filePath), raw, res.next));
			if (mode === "apply") {
				writeFileSync(filePath, res.next);
				messages.push("  updated");
			}
		}
	}

	return { exitCode, messages };
}
