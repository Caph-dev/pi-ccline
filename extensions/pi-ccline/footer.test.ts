import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

import { clearBinaryCache } from "./binary.ts";
import { DEFAULT_CONFIG, DEFAULT_STATUS_BADGES, type PiCclineConfig } from "./config.ts";
import { CclineFooter, default as piCcline } from "./index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every temp directory made below is removed even when an assertion fails. */
const createdDirs: string[] = [];
/** Footers created by attach(); disposed after each test so no interval survives a failure. */
const createdFooters: { dispose(): void }[] = [];
afterEach(() => {
	for (const footer of createdFooters.splice(0)) footer.dispose();
	for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	createdDirs.push(dir);
	return dir;
}

/** Poll instead of sleeping a fixed amount; the machine may be busy. */
async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await sleep(25);
	}
	throw new Error("timed out waiting for condition");
}

/** Spawn counter kept in a file by the fake binaries; 0 while the file is unwritten. */
function countSpawns(path: string): number {
	try {
		return Number(readFileSync(path, "utf8")) || 0;
	} catch {
		return 0;
	}
}

function fakeBinary(script: string): string {
	const path = join(tempDir("pi-ccline-footer-"), "fake-ccline");
	writeFileSync(path, `#!/bin/sh\n${script}\n`, "utf8");
	chmodSync(path, 0o755);
	return path;
}

function fakeContext(): ExtensionContext {
	return {
		cwd: "/work/project",
		mode: "tui",
		hasUI: true,
		model: { id: "test-model", name: "Test Model", contextWindow: 100_000 },
		thinkingLevel: "high",
		getContextUsage: () => ({ tokens: 5000, contextWindow: 100_000, percent: 5 }),
		sessionManager: {
			getBranch: () => [
				{
					type: "message",
					timestamp: new Date().toISOString(),
					message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } },
				},
			],
			getSessionId: () => "sess-1",
			getSessionName: () => "footer test",
		},
	} as unknown as ExtensionContext;
}

interface Harness {
	footer: CclineFooter;
	renders: () => number;
	render: (width: number) => string[];
}

function attach(
	config: Partial<PiCclineConfig>,
	footer = new CclineFooter(fakeContext(), { ...DEFAULT_CONFIG, ...config }),
	statuses = new Map<string, string>(),
	theme?: { paints: [string, string][] },
): Harness {
	clearBinaryCache();
	createdFooters.push(footer);
	let renders = 0;
	const component = footer.attach(
		{ requestRender: () => { renders += 1; } },
		{
			fg: (color: string, text: string) => {
				theme?.paints.push([color, text]);
				return `\u001b[2m${text}\u001b[0m`;
			},
		},
		{ onBranchChange: () => () => {}, getExtensionStatuses: () => statuses },
	);
	return { footer, renders: () => renders, render: (width) => component.render(width) };
}

test("renders a loading notice before the first frame arrives", () => {
	const binary = fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'");
	const harness = attach({ binary });
	const first = harness.render(80);
	assert.equal(first.length, 1);
	assert.match(first[0] ?? "", /ccline/);
	assert.equal(harness.footer.hasFrame, false, "render() must not run the binary inline");
	harness.footer.dispose();
});

test("shows the ccline output once the deferred refresh completes", async () => {
	const binary = fakeBinary("cat > /dev/null; printf '\\033[32mFAKE-CCLINE\\033[0m\\n'");
	const harness = attach({ binary });
	harness.render(80);
	await waitFor(() => harness.footer.hasFrame);
	const lines = harness.render(80);
	assert.equal(lines.length, 1);
	assert.match(lines[0] ?? "", /FAKE-CCLINE/);
	assert.equal(harness.footer.hasFrame, true);
	assert.ok(harness.renders() > 0, "the footer asked for a repaint");
	harness.footer.dispose();
});

test("refreshes for the width the footer was rendered at", async () => {
	const binary = fakeBinary('cat > /dev/null; printf "w=%s\\n" "$COLUMNS"');
	const harness = attach({ binary });
	harness.render(60);
	await waitFor(() => harness.footer.hasFrame);
	assert.match(harness.render(60)[0] ?? "", /w=60/);

	// A width change is picked up by the throttled scheduler, not by render().
	harness.render(100);
	await waitFor(() => /w=100/.test(harness.render(100)[0] ?? ""));
	harness.footer.dispose();
});

test("keeps the last frame and marks it stale when a refresh fails", async () => {
	const directory = tempDir("pi-ccline-flaky-");
	const counter = join(directory, "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`n=0; [ -f "${counter}" ] && n=$(cat "${counter}")`,
			"n=$((n+1))",
			`printf '%s' "$n" > "${counter}"`,
			`if [ "$n" -eq 1 ]; then printf 'GOOD\\n'; exit 0; fi`,
			"printf 'nope\\n' >&2",
			"exit 7",
		].join("\n"),
	);

	const harness = attach({ binary });
	harness.render(40);
	await waitFor(() => /GOOD/.test(harness.render(40)[0] ?? ""));

	harness.footer.requestRefresh();
	await waitFor(() => /stale/.test(harness.render(40)[0] ?? ""));
	const lines = harness.render(40);
	assert.match(lines[0] ?? "", /GOOD/, "the last good frame is kept");
	assert.match(lines[0] ?? "", /stale/);
	assert.match(harness.footer.error ?? "", /code 7/);
	harness.footer.dispose();
});

test("shows a failure notice instead of a blank footer when ccline always fails", async () => {
	const binary = fakeBinary("cat > /dev/null; printf 'broken\n' >&2; exit 9");
	const harness = attach({ binary });
	harness.render(60);
	await waitFor(() => harness.footer.hasFrame);
	const lines = harness.render(60);
	assert.match(lines[0] ?? "", /ccline failed: exited with code 9: broken/);
	assert.equal(harness.footer.hasFrame, true);
	harness.footer.dispose();
});

test("appends extension statuses to the last frame line when they fit", async () => {
	const binary = fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'");
	const statuses = new Map([["other-plugin", "Other status"]]);
	const harness = attach({ binary }, undefined, statuses);
	harness.render(80);
	await waitFor(() => harness.footer.hasFrame);
	assert.deepEqual(harness.render(80), ["FAKE-CCLINE \u2502 Other status"]);

	// pi repaints on setStatus, so a later change needs no refresh of the frame.
	statuses.set("cursor-fast", "Fast");
	assert.equal(
		harness.render(80)[0]?.replace(/\u001b\[[0-9;]*m/g, ""),
		`FAKE-CCLINE \u2502 ${DEFAULT_STATUS_BADGES["cursor-fast"]?.icon} Fast \u2502 Other status`,
	);
	statuses.clear();
	assert.deepEqual(harness.render(80), ["FAKE-CCLINE"]);
	harness.footer.dispose();
});

test("gives a status its own truncated row when the last line leaves no room", async () => {
	const binary = fakeBinary("cat > /dev/null; printf '0123456789012345678901234\\n'");
	const harness = attach({ binary }, undefined, new Map([["k", "status that cannot fit next to it"]]));
	harness.render(30);
	await waitFor(() => harness.footer.hasFrame);
	const lines = harness.render(30);
	assert.equal(lines.length, 2, "the status keeps a row of its own instead of being merged");
	assert.equal(lines[0], "0123456789012345678901234");
	assert.equal(lines[1]?.replace(/\u001b\[[0-9;]*m/g, ""), "status that cannot fit next t…");
	for (const line of lines) assert.ok(visibleWidth(line) <= 30, `visible width was ${visibleWidth(line)}`);
	harness.footer.dispose();
});

test("a status added while only the loading notice is up joins that notice", () => {
	const statuses = new Map([["cursor-fast", "Fast"]]);
	const harness = attach({ binary: fakeBinary("cat > /dev/null; printf 'LATE\\n'") }, undefined, statuses);
	const lines = harness.render(80);
	assert.equal(lines.length, 1);
	assert.match(lines[0] ?? "", /ccline/);
	assert.match(lines[0]?.replace(/\u001b\[[0-9;]*m/g, "") ?? "", new RegExp(`${DEFAULT_STATUS_BADGES["cursor-fast"]?.icon} Fast`));
	harness.footer.dispose();
});

test("the built-in poteto-mode badge decorates the pi-herdr-pstack status", async () => {
	// The fake theme wraps everything in dim, so the marker proves the badge color
	// path ran through theme.fg rather than being pasted on unconditionally.
	const statuses = new Map([
		["pi-herdr-pstack", "poteto-mode"],
		["other-plugin", "Other status"],
	]);
	const harness = attach({ binary: fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'") }, undefined, statuses);
	harness.render(80);
	await waitFor(() => harness.footer.hasFrame);
	const [statusRow] = harness.render(80);
	assert.equal(
		statusRow?.replace(/\u001b\[[0-9;]*m/g, ""),
		`FAKE-CCLINE \u2502 Other status \u2502 ${DEFAULT_STATUS_BADGES["pi-herdr-pstack"]?.icon} poteto-mode`,
	);
	assert.match(statusRow ?? "", /\u001b\[2m/, "the badge is colored through the theme");
	harness.footer.dispose();
});

test("pi-telegram's colored status keeps its colors and gains the icon", async () => {
	// lib/status.ts renders `accent(label) muted|warning|success(state)`, so the
	// badge may only prepend its own icon.
	const telegram = "\u001b[36mtelegram\u001b[39m \u001b[32mconnected\u001b[39m";
	const harness = attach({ binary: fakeBinary("cat > /dev/null; printf 'F\\n'") }, undefined, new Map([["telegram", telegram]]));
	harness.render(120);
	await waitFor(() => harness.footer.hasFrame);
	const row = harness.render(120)[0] ?? "";
	assert.equal(row.replace(/\u001b\[[0-9;]*m/g, ""), `F \u2502 ${DEFAULT_STATUS_BADGES.telegram?.icon} telegram connected`);
	assert.ok(row.includes(telegram), "the plugin's own styling survives");
	harness.footer.dispose();
});

test("pi-ssh-remote's colored host line keeps its colors and gains the server icon", async () => {
	// pi-ssh-remote sends `accent(user@host:path)` while connected and
	// `warning(reconnecting …)` while it reconnects, so the badge may only add
	// the icon and leave whichever color the plugin chose in place.
	const connected = "\u001b[36mubuntu@43.156.169.21:/home/ubuntu\u001b[39m";
	const statuses = new Map([["ssh-remote", connected]]);
	const harness = attach({ binary: fakeBinary("cat > /dev/null; printf 'F\\n'") }, undefined, statuses);
	harness.render(120);
	await waitFor(() => harness.footer.hasFrame);
	const row = harness.render(120)[0] ?? "";
	assert.equal(
		row.replace(/\u001b\[[0-9;]*m/g, ""),
		`F \u2502 ${DEFAULT_STATUS_BADGES["ssh-remote"]?.icon} ubuntu@43.156.169.21:/home/ubuntu`,
	);
	assert.ok(row.includes(connected), "the plugin's own accent survives");
	assert.ok(visibleWidth(row) <= 120, `visible width was ${visibleWidth(row)}`);

	const reconnecting = "\u001b[33mreconnecting ubuntu@43.156.169.21…\u001b[39m";
	statuses.set("ssh-remote", reconnecting);
	const next = harness.render(120)[0] ?? "";
	assert.ok(next.includes(reconnecting), "the warning state keeps its own color too");
	harness.footer.dispose();
});

test("pi-search's plain search row gets the built-in magnifier badge", async () => {
	// pi-search sends `Search | <model> | think:<level>` unstyled and clears it
	// when the tool returns, so the row may only be decorated, never rewritten.
	const harness = attach(
		{ binary: fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'") },
		undefined,
		new Map([["search", "Search | gpt-6-luna | think:high"]]),
	);
	harness.render(120);
	await waitFor(() => harness.footer.hasFrame);
	const row = harness.render(120)[0] ?? "";
	assert.equal(row.replace(/\u001b\[[0-9;]*m/g, ""), `FAKE-CCLINE \u2502 ${DEFAULT_STATUS_BADGES.search?.icon} Search | gpt-6-luna | think:high`);
	assert.match(row, /\u001b\[2m/, "the whole row takes the badge color through theme.fg");
	harness.footer.dispose();
});

test("pi-workspace-history's plain history row gets the built-in clock", async () => {
	// The extension publishes `\u27f2 history` with no color of its own. The arrow
	// is missing from Nerd Fonts and renders double-wide, so the badge drops it
	// and colors the clock plus the remaining word.
	const theme = { paints: [] as [string, string][] };
	const statuses = new Map([["workspace-history", "\u27f2 history"]]);
	const harness = attach({ binary: fakeBinary("cat > /dev/null; printf 'F\\n'") }, undefined, statuses, theme);
	harness.render(80);
	await waitFor(() => harness.footer.hasFrame);
	const row = harness.render(80)[0] ?? "";
	const icon = DEFAULT_STATUS_BADGES["workspace-history"]?.icon ?? "";
	assert.equal(row.replace(/\u001b\[[0-9;]*m/g, ""), `F \u2502 ${icon} history`);
	assert.equal(row.includes("\u27f2"), false, "the fallback arrow is not shown beside the clock");
	const dim = "\u001b[2m";
	const reset = "\u001b[0m";
	assert.ok(row.includes(`${dim}${icon} history${reset}`), "the badge color covers the icon and the history text");
	assert.ok(theme.paints.some(([color, text]) => color === "muted" && text === `${icon} history`), "the badge asks for muted");

	// The failure wording keeps its reason; only the same leading arrow goes.
	statuses.set("workspace-history", "\u27f2 history: snapshot failed, see /history-status");
	const failed = harness.render(80)[0]?.replace(/\u001b\[[0-9;]*m/g, "") ?? "";
	assert.equal(failed, `F \u2502 ${icon} history: snapshot failed, see /history-status`);
	harness.footer.dispose();
});

test("pi-cursor-provider's Fast status gets the built-in bolt", async () => {
	const statuses = new Map<string, string>([["cursor-fast", "Fast"]]);
	const harness = attach({ binary: fakeBinary("cat > /dev/null; printf 'F\\n'") }, undefined, statuses);
	harness.render(80);
	await waitFor(() => harness.footer.hasFrame);
	const enabled = harness.render(80)[0] ?? "";
	assert.equal(enabled.replace(/\u001b\[[0-9;]*m/g, ""), `F \u2502 ${DEFAULT_STATUS_BADGES["cursor-fast"]?.icon} Fast`);
	assert.match(enabled, /\u001b\[2m/, "plain Fast takes the badge color");

	const warning = "\u001b[33mFast unavailable\u001b[39m";
	statuses.set("cursor-fast", warning);
	const unavailable = harness.render(80)[0] ?? "";
	assert.ok(unavailable.includes(warning), "the provider keeps the warning color it chose");
	harness.footer.dispose();
});

test("a configured badge override reaches the rendered row", async () => {
	const statuses = new Map([["pi-herdr-pstack", "poteto-mode"]]);
	const harness = attach(
		{ binary: fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'"), statusBadges: { "pi-herdr-pstack": { icon: "" } } },
		undefined,
		statuses,
	);
	harness.render(80);
	await waitFor(() => harness.footer.hasFrame);
	const row = harness.render(80)[0] ?? "";
	assert.equal(row.replace(/\u001b\[[0-9;]*m/g, ""), "FAKE-CCLINE \u2502 poteto-mode");
	assert.match(row, /\u001b\[2m/, "clearing the icon keeps the configured color");
	harness.footer.dispose();
});

test("the provider suffix follows the width the refresh was built for", async () => {
	const withProvider = (binary: string) =>
		new CclineFooter(
			{
				...fakeContext(),
				model: { id: "test-model", name: "Test Model", provider: "anthropic", contextWindow: 100_000 },
			} as unknown as ExtensionContext,
			{ ...DEFAULT_CONFIG, binary },
		);

	const payloadAt = async (width: number): Promise<string> => {
		const captured = join(tempDir("pi-ccline-provider-"), "stdin.json");
		const binary = fakeBinary(`cat > "${captured}"; printf 'FAKE\\n'`);
		const harness = attach({ binary }, withProvider(binary));
		harness.render(width);
		await waitFor(() => harness.footer.hasFrame);
		const payload = readFileSync(captured, "utf8");
		harness.footer.dispose();
		return payload;
	};

	assert.match(await payloadAt(120), /Test Model \(anthropic\)/, "a wide footer can afford the suffix");
	assert.match(await payloadAt(60), /"display_name":"Test Model"/, "a narrow footer drops it instead of wrapping");
});

test("live ticking advances time-based segments and stops with the agent run", async () => {
	const counter = join(tempDir("pi-ccline-live-"), "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`printf '%s' "$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 ))" > "${counter}"`,
			"printf 'LIVE\\n'",
		].join("\n"),
	);

	const harness = attach({ binary, liveRefreshMs: 250 });
	harness.render(40);
	await waitFor(() => harness.footer.hasFrame);
	const afterFirstFrame = countSpawns(counter);

	harness.footer.startLive();
	await waitFor(() => countSpawns(counter) >= afterFirstFrame + 2);

	harness.footer.stopLive();
	// Stopping only clears the interval: one already-queued refresh may still land.
	await sleep(1400);
	const drained = countSpawns(counter);
	await sleep(1300);
	assert.equal(countSpawns(counter), drained, "no periodic refresh after stopLive");
});

test("dispose stops the ticker even while a refresh is queued", async () => {
	const counter = join(tempDir("pi-ccline-live-dispose-"), "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`printf '%s' "$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 ))" > "${counter}"`,
			"printf 'LIVE\\n'",
		].join("\n"),
	);

	const harness = attach({ binary, liveRefreshMs: 250 });
	harness.render(40);
	await waitFor(() => harness.footer.hasFrame);
	harness.footer.startLive();
	await waitFor(() => countSpawns(counter) >= 2);

	harness.footer.requestRefresh();
	harness.footer.dispose();
	const atDispose = countSpawns(counter);
	await sleep(1400);
	assert.equal(countSpawns(counter), atDispose, "nothing runs after dispose");
	assert.equal(harness.footer.hasFrame, true, "the last frame is kept");
});

test("dispose stops refreshes, keeps the last frame and spawns nothing new", async () => {
	const counter = join(tempDir("pi-ccline-dispose-"), "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`n=0; [ -f "${counter}" ] && n=$(cat "${counter}")`,
			`printf '%s' "$((n+1))" > "${counter}"`,
			"printf 'STABLE\\n'",
		].join("\n"),
	);

	const harness = attach({ binary });
	harness.render(40);
	await waitFor(() => harness.footer.hasFrame);
	const before = harness.render(40);
	const spawnsBefore = Number(readFileSync(counter, "utf8"));
	const rendersBefore = harness.renders();

	harness.footer.dispose();
	harness.footer.requestRefresh();
	await sleep(1300);
	harness.render(40);

	assert.deepEqual(harness.render(40), before);
	assert.equal(Number(readFileSync(counter, "utf8")), spawnsBefore, "no spawn after dispose");
	assert.equal(harness.renders(), rendersBefore, "no repaint request after dispose");
});

test("dispose aborts an in-flight child and never paints its result", async () => {
	const directory = tempDir("pi-ccline-inflight-");
	const counter = join(directory, "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`printf '%s' "$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 ))" > "${counter}"`,
			"sleep 10",
			"printf 'LATE\\n'",
		].join("\n"),
	);

	const harness = attach({ binary });
	harness.render(40);
	await waitFor(() => {
		try {
			return readFileSync(counter, "utf8") === "1";
		} catch {
			return false;
		}
	});
	const rendersBefore = harness.renders();
	const startedAt = Date.now();
	harness.footer.dispose();
	await sleep(300);

	assert.equal(harness.footer.hasFrame, false, "aborted result must not be painted");
	assert.equal(harness.renders(), rendersBefore, "no repaint for an aborted run");
	assert.ok(Date.now() - startedAt < 5000, "abort must not wait for the child");
	assert.equal(readFileSync(counter, "utf8"), "1", "the child was started exactly once");
});

/** Records what the extension registers so the real lifecycle wiring can be driven. */
function fakePi() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerCommand: () => {},
	};
	const dispatch = (name: string, ctx: unknown, event: Record<string, unknown> = {}) => handlers.get(name)?.({ type: name, ...event }, ctx);
	return { pi, handlers, dispatch };
}

/** Session context whose footer factory captures the component pi would render. */
function fakeSession(options: { idle: boolean; binary: string }) {
	const captured: { component: { render(width: number): string[] } | null } = { component: null };
	const ctx = {
		...fakeContext(),
		isIdle: () => options.idle,
		ui: {
			setFooter: (factory: (tui: unknown, theme: unknown, footerData: unknown) => { render(width: number): string[] } | undefined) => {
				captured.component = factory
					? factory(
							{ requestRender: () => {} },
							{ fg: (_color: string, text: string) => text },
							{ onBranchChange: () => () => {}, getExtensionStatuses: () => new Map() },
						)
					: null;
			},
			notify: () => {},
		},
	} as unknown as ExtensionContext;
	const loadConfig = () => ({ ...DEFAULT_CONFIG, binary: options.binary, liveRefreshMs: 250 });
	return { ctx, captured, loadConfig };
}

test("agent_start ticks the footer and agent_end leaves no periodic refresh behind", async () => {
	const counter = join(tempDir("pi-ccline-lifecycle-"), "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`printf '%s' "$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 ))" > "${counter}"`,
			"printf 'LIVE\\n'",
		].join("\n"),
	);
	const { pi, handlers, dispatch } = fakePi();
	piCcline(pi as never, { loadConfig: () => ({ ...DEFAULT_CONFIG, binary, liveRefreshMs: 250 }) });

	for (const event of ["session_start", "turn_start", "turn_end", "agent_start", "agent_end", "agent_settled", "session_shutdown"]) {
		assert.ok(handlers.has(event), `${event} is wired`);
	}

	const { ctx, captured } = fakeSession({ idle: true, binary });
	await dispatch("session_start", ctx);
	assert.ok(captured.component, "the footer was installed");
	captured.component.render(60);
	await waitFor(() => countSpawns(counter) >= 1);

	const idleBaseline = countSpawns(counter);
	await sleep(700);
	assert.equal(countSpawns(counter), idleBaseline, "an idle session must not tick");

	await dispatch("agent_start", ctx);
	await waitFor(() => countSpawns(counter) >= idleBaseline + 2);

	await dispatch("agent_end", ctx);
	await sleep(1400); // let the queued final refresh land
	const drained = countSpawns(counter);
	await sleep(1300);
	assert.equal(countSpawns(counter), drained, "no periodic refresh once the run ended");

	await dispatch("session_shutdown", ctx);
});

test("writes ccline's timing bridge from the streamed answer", async () => {
	const cclineHome = tempDir("pi-ccline-bridge-");
	const previousHome = process.env.CCLINE_HOME;
	process.env.CCLINE_HOME = cclineHome;
	try {
		const binary = fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'");
		const { pi, handlers, dispatch } = fakePi();
		piCcline(pi as never, { loadConfig: () => ({ ...DEFAULT_CONFIG, binary }) });
		for (const event of ["message_start", "message_update", "message_end"]) {
			assert.ok(handlers.has(event), `${event} is wired`);
		}

		const { ctx } = fakeSession({ idle: true, binary });
		await dispatch("session_start", ctx);

		const assistant = { role: "assistant", model: "claude-sonnet-4-5", usage: { output: 500 } };
		await dispatch("message_start", ctx, { message: assistant });
		await sleep(120);
		await dispatch("message_update", ctx, { message: assistant });
		await sleep(220);
		await dispatch("message_end", ctx, { message: assistant });

		const bridge = JSON.parse(readFileSync(join(cclineHome, "bridge", "sess-1.json"), "utf8"));
		assert.equal(bridge.v, 1);
		assert.equal(bridge.session, "sess-1");
		assert.equal(bridge.turn.model, "claude-sonnet-4-5");
		assert.equal(bridge.turn.output_tokens, 500);
		assert.ok(bridge.turn.ttft_ms >= 100, "ttft covers the wait before the first token");
		assert.ok(bridge.turn.tps > 0 && Number.isFinite(bridge.turn.tps));

		await dispatch("session_shutdown", ctx);
		assert.equal(existsSync(join(cclineHome, "bridge", "sess-1.json")), false, "a closed session leaves no bridge");
	} finally {
		if (previousHome === undefined) delete process.env.CCLINE_HOME;
		else process.env.CCLINE_HOME = previousHome;
	}
});

test("publishes cursor's live speed and keeps tool waits out of it", async () => {
	const cclineHome = tempDir("pi-ccline-bridge-live-");
	const previousHome = process.env.CCLINE_HOME;
	process.env.CCLINE_HOME = cclineHome;
	try {
		const binary = fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'");
		const { pi, dispatch } = fakePi();
		piCcline(pi as never, { loadConfig: () => ({ ...DEFAULT_CONFIG, binary }) });
		const { ctx } = fakeSession({ idle: true, binary });
		await dispatch("session_start", ctx);

		const assistant = { role: "assistant", model: "cursor", usage: { output: 999 } };
		const read = () => JSON.parse(readFileSync(join(cclineHome, "bridge", "sess-1.json"), "utf8"));
		await dispatch("message_start", ctx, { message: assistant });
		await dispatch("message_update", ctx, {
			message: assistant,
			cursorOutputTiming: { outputTokens: 40, source: "estimated", elapsedMs: 1_000, tokensPerSecond: 36 },
		});
		assert.equal(read().turn.tps, 36);

		await dispatch("message_update", ctx, {
			type: "toolcall_start",
			message: assistant,
			cursorOutputTiming: { outputTokens: 40, source: "estimated", elapsedMs: 90_000, tokensPerSecond: 1 },
		});
		assert.equal(read().turn.tps, 36, "tool execution does not dilute the live speed");

		await dispatch("message_end", ctx, {
			message: assistant,
			cursorOutputTiming: {
				outputTokens: 80,
				source: "measured",
				accountingSource: "measured",
				elapsedMs: 1_000,
				tokensPerSecond: 36,
			},
		});
		const done = read();
		assert.equal(done.turn.output_tokens, 80);
		assert.equal(done.turn.tps, 36);
		assert.equal(done.turn.duration_ms, 1_000);
		await dispatch("session_shutdown", ctx);
	} finally {
		if (previousHome === undefined) delete process.env.CCLINE_HOME;
		else process.env.CCLINE_HOME = previousHome;
	}
});

test("publishes running tools in the same bridge as the timing", async () => {
	const cclineHome = tempDir("pi-ccline-bridge-tools-");
	const previousHome = process.env.CCLINE_HOME;
	process.env.CCLINE_HOME = cclineHome;
	try {
		const binary = fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'");
		const { pi, dispatch } = fakePi();
		piCcline(pi as never, { loadConfig: () => ({ ...DEFAULT_CONFIG, binary }) });
		const { ctx } = fakeSession({ idle: true, binary });
		await dispatch("session_start", ctx);

		// One finished answer, so the bridge already carries a turn.
		const assistant = { role: "assistant", model: "m", usage: { output: 400 } };
		await dispatch("message_start", ctx, { message: assistant });
		await sleep(120);
		await dispatch("message_update", ctx, { message: assistant });
		await sleep(220);
		await dispatch("message_end", ctx, { message: assistant });

		const read = () => JSON.parse(readFileSync(join(cclineHome, "bridge", "sess-1.json"), "utf8"));
		await dispatch("tool_execution_start", ctx, { toolCallId: "t1", toolName: "Bash" });
		const running = read();
		assert.deepEqual(running.tools.map((tool: { name: string }) => tool.name), ["Bash"]);
		assert.ok(running.tools[0].since > 0);
		assert.ok(running.turn.tps > 0, "a tools update must not blank the timing segment");

		// A nested call from another tool is not a tool the user issued.
		await dispatch("tool_execution_start", ctx, { toolCallId: "t2", toolName: "Read", parentToolCallId: "t1" });
		assert.equal(read().tools.length, 1);

		await dispatch("tool_execution_end", ctx, { toolCallId: "t1" });
		const finished = read();
		assert.equal("tools" in finished, false, "a finished tool leaves no row behind");
		assert.ok(finished.turn.tps > 0);

		// An aborted run may never send the end event; the run boundary clears it.
		await dispatch("tool_execution_start", ctx, { toolCallId: "t3", toolName: "Grep" });
		assert.equal(read().tools.length, 1);
		await dispatch("agent_end", ctx);
		assert.equal("tools" in read(), false, "no tool survives the run that owned it");

		await dispatch("session_shutdown", ctx);
	} finally {
		if (previousHome === undefined) delete process.env.CCLINE_HOME;
		else process.env.CCLINE_HOME = previousHome;
	}
});

test("ignores message events that are not the assistant's answer", async () => {
	const cclineHome = tempDir("pi-ccline-bridge-role-");
	const previousHome = process.env.CCLINE_HOME;
	process.env.CCLINE_HOME = cclineHome;
	try {
		const binary = fakeBinary("cat > /dev/null; printf 'FAKE-CCLINE\\n'");
		const { pi, dispatch } = fakePi();
		piCcline(pi as never, { loadConfig: () => ({ ...DEFAULT_CONFIG, binary }) });
		const { ctx } = fakeSession({ idle: true, binary });
		await dispatch("session_start", ctx);

		// A user message or tool result carries no model timing.
		for (const role of ["user", "toolResult"]) {
			const message = { role, usage: { output: 500 } };
			await dispatch("message_start", ctx, { message });
			await dispatch("message_update", ctx, { message });
			await dispatch("message_end", ctx, { message });
		}
		assert.equal(existsSync(join(cclineHome, "bridge")), false, "no timing is attributed to non-answers");
		await dispatch("session_shutdown", ctx);
	} finally {
		if (previousHome === undefined) delete process.env.CCLINE_HOME;
		else process.env.CCLINE_HOME = previousHome;
	}
});

test("a footer installed mid-run ticks without waiting for the next turn", async () => {
	const counter = join(tempDir("pi-ccline-lifecycle-midrun-"), "count");
	const binary = fakeBinary(
		[
			"cat > /dev/null",
			`printf '%s' "$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 ))" > "${counter}"`,
			"printf 'LIVE\\n'",
		].join("\n"),
	);
	const { pi, dispatch } = fakePi();
	piCcline(pi as never, { loadConfig: () => ({ ...DEFAULT_CONFIG, binary, liveRefreshMs: 250 }) });

	// The agent is already streaming when the session starts, so no agent_start
	// will arrive until the next run.
	const { ctx, captured } = fakeSession({ idle: false, binary });
	await dispatch("session_start", ctx);
	captured.component?.render(60);
	const installed = countSpawns(counter);
	await waitFor(() => countSpawns(counter) >= installed + 2);

	await dispatch("session_shutdown", ctx);
	await sleep(1400);
	const afterShutdown = countSpawns(counter);
	await sleep(1000);
	assert.equal(countSpawns(counter), afterShutdown, "shutdown stops the ticker");
});
