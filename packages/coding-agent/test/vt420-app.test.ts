import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import goalExtension from "@mrq/pi-goal";
import { type InputEvent, InputParser, type TerminalResponse } from "@mrq/vt420/input.js";
import { charsetDesignations, SESSION_MODES, statusLineType } from "@mrq/vt420/sequences.js";
import type { TerminalCapabilities } from "@mrq/vt420/terminal.js";
import {
	EMU_BOLD,
	EMU_FLAGS,
	EMU_REVERSE,
	EMU_UNDERLINE,
	type EmulatorOptions,
	Vt420Emulator,
} from "@mrq/vt420-emu/emulator.js";
import { type LineOptions, SerialLine } from "@mrq/vt420-emu/line.js";
import type { Vt420Setup } from "@mrq/vt420-emu/vt420.js";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../src/core/extensions/index.ts";
import { Vt420App, type Vt420AppOptions, type Vt420Io, type Vt420Runtime } from "../src/experimental/vt420/app.ts";
import loopExtension from "../src/experimental/vt420/extensions/loop.ts";
import { Keymap } from "../src/experimental/vt420/keys.ts";
import { formatTokens } from "../src/experimental/vt420/widgets.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

interface Line {
	/** How long the terminal takes to answer; a line that loses answers never does. */
	answerDelayMs?: number;
	/** Answers one at a time, this long apart at least, as a terminal that takes that long over each piece. */
	serialMs?: number;
	drop?: boolean;
	/** A serial line instead, with the VT420's input buffer, flow control and glides, and its Set-Up. */
	serial?: Omit<LineOptions, "onHost" | "onFlow" | "clock">;
	setup?: Partial<Vt420Setup>;
}

interface Running {
	emulator: Vt420Emulator;
	serial: SerialLine | undefined;
	output: string[];
	/** Frame requests sent and answered, and the most unanswered at once. */
	line: { requests: number; answers: number; mostAhead: number; mostBytes: number };
	/** Entries the app asked the runtime to fork from. */
	forks: string[];
	/** Whether the app has asked for the mouse wheel. */
	wheel: () => boolean;
	done: Promise<void>;
	input(event: InputEvent): void;
	key(key: string): Promise<void>;
	type(text: string): Promise<void>;
	submit(text: string): Promise<void>;
	screen(): string;
}

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForIdle(harness: Harness): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (!harness.session.isStreaming && harness.getPendingResponseCount() === 0) break;
		await settle(10);
	}
	await settle();
}

async function start(
	harness: Harness,
	caps: Partial<TerminalCapabilities> = {},
	statusState?: EmulatorOptions["statusState"],
	line?: Line,
	extra: Partial<Vt420AppOptions> = {},
): Promise<Running> {
	const capabilities: TerminalCapabilities = {
		rows: 24,
		columns: 80,
		level: 4,
		name: "VT420",
		technical: true,
		statusLine: true,
		rectangularOps: true,
		eraseCharacters: true,
		supplemental: "dec",
		eightBit: false,
		unicode: false,
		...caps,
	};
	const counts = { requests: 0, answers: 0, mostAhead: 0, mostBytes: 0 };
	/** Bytes of each piece written and not answered yet. */
	const inFlight: number[] = [];
	const forks: string[] = [];
	let respond: ((response: TerminalResponse) => void) | undefined;
	let nextAnswer = 0;
	const answers = new InputParser({
		onEvent: (event) => {
			if (event.type !== "response") return;
			counts.answers++;
			inFlight.shift();
			respond?.(event.response);
		},
	});
	const serial = line?.serial ? new SerialLine({ ...line.serial, onHost: (bytes) => answers.feed(bytes) }) : undefined;
	const emulator = new Vt420Emulator({
		rows: capabilities.rows,
		columns: capabilities.columns,
		utf8: capabilities.unicode,
		statusState,
		lineAttributes: capabilities.doubleSize !== false,
		setup: line?.setup,
		onResponse: (bytes) => {
			if (serial) {
				serial.answer(bytes);
				return;
			}
			if (!line || line.drop) return;
			const at = Math.max(Date.now() + (line.answerDelayMs ?? 0), nextAnswer + (line.serialMs ?? 0));
			nextAnswer = at;
			setTimeout(() => answers.feed(bytes), at - Date.now());
		},
	});
	serial?.attach(emulator);
	emulator.feed(
		SESSION_MODES +
			charsetDesignations({
				technical: capabilities.technical,
				supplemental: capabilities.supplemental,
				eightBit: false,
			}) +
			(capabilities.statusLine ? statusLineType(2) : ""),
	);
	const output: string[] = [];
	let listener: ((event: InputEvent) => void) | undefined;
	let wheel = false;
	const io: Vt420Io = {
		caps: capabilities,
		backlogMs: 0,
		setWheel: (on) => {
			wheel = on;
		},
		write: (bytes) => {
			output.push(bytes);
			const requests = bytes.match(/\x1b\[5n|\x1b\[c/g)?.length ?? 0;
			counts.requests += requests;
			if (requests > 0) inFlight.push(bytes.length);
			counts.mostAhead = Math.max(counts.mostAhead, counts.requests - counts.answers);
			counts.mostBytes = Math.max(
				counts.mostBytes,
				inFlight.reduce((sum, length) => sum + length, 0),
			);
			const chunk = Buffer.from(bytes, capabilities.unicode ? "utf8" : "latin1");
			if (serial) serial.write(chunk);
			else emulator.feed(chunk);
		},
		onInput: (handler) => {
			listener = handler;
		},
		onResize: () => {},
		...(line
			? {
					onResponse: (handler: ((response: TerminalResponse) => void) | undefined) => {
						respond = handler;
					},
				}
			: {}),
	};
	const runtime: Vt420Runtime = {
		get session() {
			return harness.session;
		},
		cwd: harness.tempDir,
		newSession: async () => ({ cancelled: false }),
		switchSession: async () => ({ cancelled: false }),
		fork: async (entryId) => {
			forks.push(entryId);
			return { cancelled: false, selectedText: "picked again" };
		},
		importFromJsonl: async () => ({ cancelled: false }),
		services: { agentDir: harness.tempDir },
		setRebindSession: () => {},
	};
	const app = new Vt420App({
		runtime,
		io,
		keymap: new Keymap(),
		version: "test",
		pasteWindowMs: 0,
		animationFps: 20,
		...extra,
	});
	const done = app.run();
	await settle();
	const send = async (event: InputEvent): Promise<void> => {
		listener?.(event);
		await settle();
	};
	return {
		emulator,
		serial,
		output,
		line: counts,
		forks,
		wheel: () => wheel,
		done,
		input: (event) => listener?.(event),
		key: (key) => send({ type: "key", key }),
		type: (text) => send({ type: "text", text }),
		submit: async (text) => {
			await send({ type: "text", text });
			await send({ type: "key", key: "return" });
		},
		screen: () => emulator.screen().join("\n"),
	};
}

const echoBash: AgentTool = {
	name: "bash",
	label: "bash",
	description: "Run a command",
	parameters: Type.Object({ command: Type.String() }),
	execute: async (_id, params) => {
		const command = (params as { command: string }).command;
		if (command.startsWith("false")) throw new Error("boom\nCommand exited with code 2");
		return { content: [{ type: "text", text: "line one\nline two" }], details: {} };
	},
};

const fakeEdit: AgentTool = {
	name: "edit",
	label: "edit",
	description: "Edit a file",
	parameters: Type.Object({ path: Type.String() }),
	execute: async () => ({
		content: [{ type: "text", text: "Successfully replaced 1 block(s)." }],
		details: { diff: "-1 old line\n+1 new line\n+2 added" },
	}),
};

describe("vt420 app", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("shows the double-height banner and a status line footer", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// A status line with its own designations, which only shows special characters if they are redone there.
		const app = await start(harness, {}, "isolated");
		expect(app.emulator.lineAttr(0)).toBe(2);
		expect(app.emulator.lineAttr(1)).toBe(3);
		expect(app.emulator.text(0)).toBe(" π");
		expect(app.emulator.text(2)).toContain("⎧ VT420 80x24 + status line · pi test");
		expect(app.emulator.text(4)).toContain("⎩ Help keys · /help commands");
		const window = formatTokens(harness.getModel().contextWindow);
		// Right-aligned against the last column but one, leaving the left side under the prompt empty.
		expect(app.emulator.statusText()).toMatch(new RegExp(`^ {20,}↑0 ↓0 · ·+ 0/${window} · \\S+$`));
		expect(app.emulator.statusText()).toHaveLength(79);
		expect(app.emulator.statusText()).not.toContain("π");
		expect(app.emulator.statusText()).not.toContain("$");
		expect(app.emulator.statusText()).not.toContain(harness.getModel().id);
		expect(app.emulator.status.attrs.every((attrs) => (attrs & EMU_FLAGS) === 0)).toBe(true);
		expect(app.emulator.text(2)).toContain("⎧ VT420");
		await app.key("ctrl+d");
		await app.done;
	});

	it("puts the footer in the window title behind vt420-term, which shows it on the VT420's status line", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// what ssh carries from a zellij pane on the VT420's host
		process.env.LC_VT420_TERM = "VT420";
		try {
			const app = await start(harness, { unicode: true, supplemental: "latin1", statusLine: false });
			const titles = app.output.join("").match(/\x1b\]2;[^\x1b]*\x1b\\/g) ?? [];
			expect(titles.at(-1)).toMatch(/^\x1b\]2;π ↑0 ↓0 · .+\x1b\\$/);
			// the footer's row is the transcript's: nothing but the editor below the separator
			const rows = app.emulator.screen();
			expect(rows.at(-1)).not.toContain("↑0 ↓0");
			expect(rows.some((row) => row.includes("↑0 ↓0"))).toBe(false);
			await app.key("ctrl+d");
			await app.done;
			// and on the way out the title is left to the next program
			expect(app.output.join("")).toMatch(/\x1b\]2;\x1b\\$/);
		} finally {
			delete process.env.LC_VT420_TERM;
		}
	});

	it("titles an emulator's window with the session's name or the directory, and gives the old title back on the way out", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness, { unicode: true, supplemental: "latin1", statusLine: false });
		const where = harness.session.sessionManager.getCwd().split("/").at(-1);
		const titles = (): string[] => app.output.join("").match(/\x1b\]0;[^\x1b]*\x1b\\/g) ?? [];
		expect(app.output.join("")).toContain("\x1b[22;0t");
		expect(titles()).toEqual([`\x1b]0;${where}\x1b\\`]);
		await app.submit("/name bugs");
		expect(titles().at(-1)).toBe("\x1b]0;bugs\x1b\\");
		// only when it changes
		await app.type("x");
		expect(titles()).toHaveLength(2);
		await app.key("ctrl+u");
		await app.key("ctrl+d");
		await app.done;
		expect(app.output.join("")).toMatch(/\x1b\[23;0t/);

		// a VT420 has no window to title
		const vt420 = await start(harness);
		await vt420.key("ctrl+d");
		await vt420.done;
		expect(vt420.output.join("")).not.toMatch(/\x1b\]0;|\x1b\[2[23];0t/);
	});

	it("tells an emulator what the agent is doing (OSC 7501), a dialog included, and a VT420 nothing", async () => {
		const asking: ExtensionFactory = (pi) => {
			pi.registerCommand("ask", {
				description: "ask something",
				handler: async (_args, ctx) => {
					await ctx.ui.select("Pick one", ["this", "that"]);
				},
			});
		};
		const harness = await createHarness({ extensionFactories: [{ factory: asking }] });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);
		const app = await start(harness, { unicode: true, supplemental: "latin1", statusLine: false });
		const statuses = (running: Running): string[] =>
			(running.output.join("").match(/\x1b\]7501;[^\x1b]*\x1b\\/g) ?? []).map((status) => status.slice(7, -2));
		await app.submit("hello");
		await waitForIdle(harness);
		expect(statuses(app)).toEqual(["state=idle:app=pi", "state=working:app=pi", "state=done:app=pi"]);
		await app.submit("/ask");
		expect(statuses(app).at(-1)).toBe(
			`state=blocked:app=pi:kind=question:msg=${Buffer.from("Pick one").toString("base64")}`,
		);
		await app.key("return");
		expect(statuses(app).at(-1)).toBe("state=done:app=pi");
		await app.key("ctrl+d");
		await app.done;
		expect(statuses(app).at(-1)).toBe("state=clear");

		// a VT420 has no use for it, and PI_PROGRAM_STATUS=0 turns it off anywhere
		const vt420 = await start(harness);
		await vt420.key("ctrl+d");
		await vt420.done;
		expect(statuses(vt420)).toEqual([]);
		process.env.PI_PROGRAM_STATUS = "0";
		try {
			const off = await start(harness, { unicode: true, supplemental: "latin1", statusLine: false });
			await off.key("ctrl+d");
			await off.done;
			expect(statuses(off)).toEqual([]);
		} finally {
			delete process.env.PI_PROGRAM_STATUS;
		}
	});

	it("gives an emulator a VT420 phosphor's colours, and the terminal's own back on exit", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const saved: unknown[] = [];
		const colors = (running: Running): string[] =>
			running.output.join("").match(/\x1b\]1[012]{1,2};?[^\x1b]*\x1b\\/g) ?? [];
		const app = await start(
			harness,
			{ unicode: true, supplemental: "latin1", statusLine: false },
			undefined,
			undefined,
			{ saveSettings: (settings) => saved.push(settings) },
		);
		// white by default: the text and cursor lit, the background the tube's faint glow
		expect(colors(app)).toEqual(["\x1b]10;#eef4ff\x1b\\", "\x1b]11;#0c0d0f\x1b\\", "\x1b]12;#eef4ff\x1b\\"]);
		await app.submit("/phosphor amber");
		expect(colors(app).slice(-3)).toEqual([
			"\x1b]10;#ffb848\x1b\\",
			"\x1b]11;#0d0b08\x1b\\",
			"\x1b]12;#ffb848\x1b\\",
		]);
		expect(saved).toEqual([{ phosphor: "amber" }]);
		await app.key("ctrl+d");
		await app.done;
		expect(colors(app).slice(-3)).toEqual(["\x1b]110\x1b\\", "\x1b]111\x1b\\", "\x1b]112\x1b\\"]);

		// a VT420 glows in its own colour
		const vt420 = await start(harness);
		await vt420.key("ctrl+d");
		await vt420.done;
		expect(colors(vt420)).toEqual([]);
	});

	it("brings back the session's prompts with Up when it resumes one", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const app = await start(harness);
		const editor = (): string | undefined => app.emulator.screen().find((row) => row.startsWith("π"));
		await app.key("up");
		expect(editor()).toBe("π second question");
		await app.key("up");
		expect(editor()).toBe("π first question");
		// back down to the empty line, which Ctrl+D quits from
		await app.key("down");
		await app.key("down");
		expect(editor()).toBe("π");
		await app.key("ctrl+d");
		await app.done;
	});

	it("scrolls the transcript a line with the arrows while F19 has them, and goes back to the live view after", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const answer = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n\n");
		harness.setResponses([fauxAssistantMessage(answer)]);
		await harness.session.prompt("count");
		const app = await start(harness);
		const rows = (): string[] => app.emulator.screen();
		const editor = (): string | undefined => rows().find((row) => row.startsWith("π"));
		const separator = (): string => rows().find((row) => row.startsWith("─"))!;
		const live = rows();
		await app.key("f19");
		expect(app.wheel()).toBe(true);
		expect(separator()).toMatch(/ Scrolling · F19 off ─$/);
		await app.key("up");
		await app.key("up");
		expect(editor()).toBe("π");
		expect(separator()).toMatch(/ Scrolling · ↓ 2 more · Select ─$/);
		expect(rows()[2]).toBe(live[0]);
		await app.key("down");
		expect(separator()).toMatch(/ Scrolling · ↓ 1 more · Select ─$/);
		// a notch of the wheel is three lines
		await app.key("wheelup");
		expect(separator()).toMatch(/ Scrolling · ↓ 4 more · Select ─$/);
		await app.key("wheeldown");
		await app.key("wheeldown");
		expect(separator()).toMatch(/ Scrolling · F19 off ─$/);
		await app.key("f19");
		expect(app.wheel()).toBe(false);
		expect(separator()).toContain("Up and Down move in the input");
		const transcript = (screen: string[]): string[] =>
			screen.slice(
				0,
				screen.findIndex((row) => row.startsWith("─")),
			);
		expect(transcript(rows())).toEqual(transcript(live));
		await app.key("up");
		expect(editor()).toBe("π count");
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
	});

	it("takes the Returns of a paste for new lines, its last one too, and sends only on a Return typed after", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("got it")]);
		const app = await start(harness, {}, undefined, undefined, { pasteWindowMs: 30 });
		// a paste comes in at line speed, as keys: text and Returns hard on each other's heels
		for (const event of [
			{ type: "text", text: "line one" },
			{ type: "key", key: "return" },
			{ type: "text", text: "line two" },
			{ type: "key", key: "return" },
		] as const) {
			app.input(event);
		}
		await settle(100);
		expect(harness.session.messages).toHaveLength(0);
		expect(app.screen()).toContain("line two");
		await app.key("return");
		await settle(100);
		await waitForIdle(harness);
		const sent = harness.session.messages.find((message) => message.role === "user");
		expect(sent && "content" in sent ? JSON.stringify(sent.content) : "").toContain("line one\\nline two");
		await app.key("ctrl+d");
		await app.done;
	});

	it("brings queued messages back into an empty input with Up, out of the queue", async () => {
		const harness = await createHarness({ tokensPerSecond: 40 });
		harnesses.push(harness);
		const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
		harness.setResponses([fauxAssistantMessage(words), fauxAssistantMessage("ok")]);
		const app = await start(harness);
		const editor = (): string | undefined => app.emulator.screen().find((row) => row.startsWith("π"));
		await app.submit("go");
		await app.submit("first change");
		await app.submit("second change");
		expect(harness.session.getSteeringMessages()).toHaveLength(2);
		await app.key("up");
		expect(harness.session.getSteeringMessages()).toHaveLength(0);
		expect(editor()).toBe("π first change");
		expect(app.screen()).toContain("second change");
		// with nothing queued, Up is the last prompt again
		await app.key("ctrl+c");
		await app.key("up");
		expect(editor()).toBe("π second change");
		await app.key("ctrl+c");
		await app.key("f6");
		await waitForIdle(harness);
		await app.key("ctrl+d");
		await app.done;
	});

	it("puts queued messages back in the input when a run is interrupted, ahead of what was typed, as pi does", async () => {
		const harness = await createHarness({ tokensPerSecond: 40 });
		harnesses.push(harness);
		const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
		harness.setResponses([fauxAssistantMessage(words), fauxAssistantMessage("ok")]);
		const app = await start(harness);
		await app.submit("go");
		await app.submit("first change");
		await app.submit("second change");
		await app.type("a draft");
		await app.key("f6");
		await waitForIdle(harness);
		expect(harness.session.getSteeringMessages()).toHaveLength(0);
		const rows = app.emulator.screen();
		const first = rows.indexOf("π first change");
		expect(first).toBeGreaterThan(-1);
		expect(rows.slice(first, first + 5).map((row) => row.trimEnd())).toEqual([
			"π first change",
			"␤",
			"␤ second change",
			"␤",
			"␤ a draft",
		]);
		// nothing went out on its own: the run stopped, the queue waits in the input
		expect(harness.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
	});

	it("shows a /loop's runs as the /loop that sent them, in the transcript and the history, after a resume too", async () => {
		const harness = await createHarness({ extensionFactories: [{ factory: loopExtension }] });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("checked")]);
		const app = await start(harness);
		const editor = (running: Running): string | undefined =>
			running.emulator.screen().find((row) => row.startsWith("π"));
		await app.submit("/loop 1h check the build");
		await waitForIdle(harness);
		// on the right of the separator row, which says Help keys beside it when nothing works
		const separator = (): string => app.emulator.screen().find((row) => row.startsWith("─"))!;
		// how long it has looped, a second at a time
		expect(separator()).toMatch(/─ ∞ [01]s · Help keys ─$/);
		await settle(1100);
		expect(separator()).toMatch(/─ ∞ [12]s · Help keys ─$/);
		expect(app.screen()).toContain("π /loop 1h check the build");
		expect(app.screen()).not.toContain("π check the build");
		await app.key("up");
		expect(editor(app)).toBe("π /loop 1h check the build");
		await app.key("ctrl+c");
		await app.submit("/loop stop");
		await app.key("ctrl+d");
		await app.done;
		// a frontend that finds the session as it was, the way a resume does
		const again = await start(harness);
		expect(again.screen()).toContain("π /loop 1h check the build");
		await again.key("up");
		expect(editor(again)).toBe("π /loop 1h check the build");
		await again.key("ctrl+c");
		await again.key("ctrl+d");
		await again.done;
	});

	it("shows a /goal as typed, the reviewer's word as a notice, and recalls the /goal, after a resume too", async () => {
		const harness = await createHarness({ extensionFactories: [{ factory: goalExtension }] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("the build is green now"),
			fauxAssistantMessage('{"verdict":"done","reason":"the build output shows green"}'),
		]);
		const app = await start(harness);
		const editor = (running: Running): string | undefined =>
			running.emulator.screen().find((row) => row.startsWith("π"));
		await app.submit("/goal make the build green");
		await waitForIdle(harness);
		expect(app.screen()).toContain("π /goal make the build green");
		expect(app.screen()).toContain("Goal met: the build output shows green");
		expect(app.screen()).not.toContain("verdict");
		await app.key("up");
		expect(editor(app)).toBe("π /goal make the build green");
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
		const again = await start(harness);
		expect(again.screen()).toContain("π /goal make the build green");
		await again.key("up");
		expect(editor(again)).toBe("π /goal make the build green");
		await again.key("ctrl+c");
		await again.key("ctrl+d");
		await again.done;
	});

	it("switches folding, thinking, tool calls and scroll mode by command as by their keys", async () => {
		const harness = await createHarness({ tools: [echoBash] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxThinking("look"), fauxToolCall("bash", { command: "ls" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const app = await start(harness, {}, undefined, undefined, { foldAfter: 0 });
		const separator = (): string => app.emulator.screen().find((row) => row.startsWith("─"))!;
		await app.submit("go");
		await waitForIdle(harness);
		expect(app.screen()).not.toMatch(/^> ls/m);
		await app.submit("/fold off");
		expect(app.screen()).toMatch(/^> ls/m);
		expect(separator()).toContain("Unfolded thinking and calls");
		await app.submit("/fold");
		expect(app.screen()).not.toMatch(/^> ls/m);
		await app.submit("/thoughts on");
		expect(separator()).toContain("Showing thinking");
		await app.submit("/expand");
		expect(separator()).toContain("Expanded tool calls");
		await app.submit("/scroll on");
		expect(app.wheel()).toBe(true);
		await app.submit("/scroll off");
		expect(app.wheel()).toBe(false);
		await app.submit("/fold maybe");
		expect(app.screen()).toContain("Usage: /fold [on|off|auto|<steps>]");
		await app.key("ctrl+d");
		await app.done;
	});

	it("leaves the rows of what folds blank at the bottom, the live view only scrolling up", async () => {
		const harness = await createHarness({ tools: [echoBash] });
		harnesses.push(harness);
		const answer = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n\n");
		harness.setResponses([
			fauxAssistantMessage(answer),
			fauxAssistantMessage([fauxThinking("look"), fauxToolCall("bash", { command: "ls" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("count");
		const app = await start(harness, {}, undefined, undefined, { foldAfter: 0 });
		await app.submit("/fold off");
		await app.submit("list");
		await waitForIdle(harness);
		const region = (): string[] => {
			const rows = app.emulator.screen();
			return rows.slice(
				0,
				rows.findIndex((row) => row.startsWith("─")),
			);
		};
		const before = region();
		const stretch = before.findIndex((row) => row.startsWith("∴ Thought for"));
		expect(stretch).toBeGreaterThan(0);
		await app.key("f17");
		const after = region();
		// all above the stretch where it was, the stretch one line, what followed it up, its rows left blank below
		expect(after.slice(0, stretch)).toEqual(before.slice(0, stretch));
		expect(after[stretch]).toMatch(/^∴ 1 sec · > *$/);
		expect(after.slice(stretch + 1, stretch + 3)).toEqual(["", "done"]);
		expect(after.slice(stretch + 3).every((row) => row === "")).toBe(true);
		await app.key("ctrl+d");
		await app.done;
	});

	it("quits on /q as on /quit", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness);
		await app.submit("/q");
		await app.done;
	});

	it("paces its frames by the terminal's answers, a few hundred bytes at most ahead", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness, { deviceStatus: true }, undefined, { answerDelayMs: 40 });
		for (let typed = 0; typed < 50; typed++) {
			app.input({ type: "text", text: "x" });
			await settle(4);
		}
		await settle(300);
		expect(app.line.mostAhead).toBeGreaterThan(1);
		expect(app.line.mostBytes).toBeLessThanOrEqual(200);
		// fewer frames than keys, the last showing all of them
		expect(app.line.requests).toBeLessThan(30);
		expect(app.screen()).toContain("x".repeat(50));
		// DSR, whose answer is a few bytes, rather than DA1
		expect(app.output.join("")).not.toContain("\x1b[c");
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
	});

	it("sends a whole page to a DEC terminal in answered pieces, never more out than its input buffer holds", async () => {
		for (const bytesPerSecond of [1920, 3840]) {
			const harness = await createHarness();
			harnesses.push(harness);
			const app = await start(harness, { deviceStatus: true, bytesPerSecond }, undefined, { answerDelayMs: 30 });
			const before = app.output.length;
			await app.key("help");
			await settle(1500);
			const sent = app.output.slice(before);
			expect(sent.length).toBeGreaterThanOrEqual(8);
			// pieces of about 96 bytes, each with its request, two of them at most out: a VT420 buffers 254, so with
			// no XOFF honoured on the way it still loses nothing, at 38400 baud as at 19200
			expect(Math.max(...sent.map((piece) => piece.length))).toBeLessThanOrEqual(140);
			expect(sent.every((piece) => piece.endsWith("\x1b[5n"))).toBe(true);
			expect(app.line.mostBytes).toBeLessThanOrEqual(200);
			expect(app.screen()).toContain("send, steer while working");
			await app.key("f11");
			await app.key("ctrl+d");
			await app.done;
		}
	});

	it("paces with DA1 when the terminal does not answer DSR, and gets past a lost answer", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const da1 = await start(harness, {}, undefined, { answerDelayMs: 5 });
		da1.input({ type: "text", text: "hello" });
		await settle(100);
		expect(da1.output.join("")).toContain("\x1b[c");
		expect(da1.line.answers).toBe(da1.line.requests);
		await da1.key("ctrl+c");
		await da1.key("ctrl+d");
		await da1.done;

		const line: Line = { drop: true };
		const lost = await start(harness, { deviceStatus: true, bytesPerSecond: 1920 }, undefined, line, {
			syncTimeoutMs: 100,
		});
		lost.input({ type: "text", text: "a" });
		await settle(40);
		lost.input({ type: "text", text: "b" });
		await settle(40);
		// the first frame and the "a" are out unanswered, so the "b" waits
		expect(lost.screen()).not.toContain("ab");
		const before = lost.output.length;
		await settle(400);
		// answers have stopped: only probes go out, DA1, which a DSR answer cannot be taken for
		const probes = lost.output.slice(before);
		expect(probes.length).toBeGreaterThanOrEqual(2);
		expect(probes.every((bytes) => bytes === "\x1b[c")).toBe(true);
		expect(lost.screen()).not.toContain("ab");
		// the terminal answers again: a probe's answer settles what was out, and the "b" follows
		line.drop = false;
		await settle(600);
		expect(lost.screen()).toContain("ab");
		await lost.key("ctrl+c");
		await lost.key("ctrl+d");
		await lost.done;
	}, 10_000);

	it("still draws now and then for a terminal that answers nothing", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(
			harness,
			{ deviceStatus: true, bytesPerSecond: 1920 },
			undefined,
			{ drop: true },
			{
				syncTimeoutMs: 50,
			},
		);
		app.input({ type: "text", text: "a" });
		await settle(40);
		app.input({ type: "text", text: "b" });
		// four probes unanswered, 50, 100 and 200 ms apart, then a window goes out with each
		await settle(1000);
		expect(app.screen()).toContain("ab");
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
	});

	it("darkens the screen after a spell without keys, and the key that wakes it does nothing else", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness, {}, undefined, undefined, { screensaver: "blank", screensaverMinutes: 0.003 });
		expect(app.emulator.text(2)).toContain("VT420");
		await settle(300);
		expect(app.emulator.screen().every((row) => row === "")).toBe(true);
		expect(app.emulator.statusText().trim()).toBe("");
		expect(app.emulator.cursorVisible).toBe(false);
		await app.type("x");
		expect(app.emulator.text(2)).toContain("VT420");
		expect(app.screen()).not.toContain("π x");
		await app.key("ctrl+d");
		await app.done;
	});

	it("keeps no screen saver on an emulator or a terminal that does not say what it is, whatever the setting", async () => {
		for (const caps of [
			{ unicode: true, supplemental: "latin1" as const },
			{ level: 0, name: "terminal" },
		]) {
			const harness = await createHarness();
			harnesses.push(harness);
			const saved: unknown[] = [];
			const app = await start(harness, caps, undefined, undefined, {
				screensaver: "matrix",
				screensaverMinutes: 0.003,
				saveSettings: (settings) => saved.push(settings),
			});
			await settle(300);
			expect(app.screen()).toContain("Help keys");
			await app.key("f20");
			await app.submit("/screensaver blank");
			expect(app.screen()).toContain("No screen saver here");
			expect(app.screen()).toContain("Help keys");
			expect(saved).toEqual([]);
			await app.key("ctrl+d");
			await app.done;
		}
	});

	it("shows how the work goes, somewhere else every so often, and /screensaver keeps its setting", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const saved: unknown[] = [];
		const app = await start(harness, {}, undefined, undefined, {
			screensaver: "off",
			saverMoveMs: 60,
			saveSettings: (settings) => saved.push(settings),
		});
		await app.submit("/screensaver progress 0.003");
		expect(saved).toEqual([{ screensaver: "progress", screensaverMinutes: 0.003 }]);
		await settle(300);
		const places = new Set<string>();
		for (let look = 0; look < 6; look++) {
			const rows = app.emulator.screen();
			const lit = rows.flatMap((row, index) => (row === "" ? [] : [{ row: index, text: row }]));
			expect(lit).toHaveLength(1);
			expect(lit[0]!.text.trim()).toBe("π");
			places.add(`${lit[0]!.row}:${lit[0]!.text.indexOf("π")}`);
			await settle(70);
		}
		expect(places.size).toBeGreaterThan(1);
		await app.key("f8");
		await settle(40);
		expect(app.emulator.text(2)).toContain("VT420");
		await app.key("ctrl+d");
		await app.done;
	});

	it("rains what the model writes down the screen, and starts at once without minutes", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const saved: unknown[] = [];
		const app = await start(harness, {}, undefined, undefined, { saveSettings: (settings) => saved.push(settings) });
		// F20 rains at once without touching the setting; any key ends it
		await app.key("f20");
		expect(
			app.emulator
				.screen()
				.filter((row) => row !== "")
				.map((row) => row.trim()),
		).toEqual(["π"]);
		expect(saved).toEqual([]);
		await app.type("x");
		expect(app.emulator.text(2)).toContain("VT420");
		await app.submit("/screensaver matrix");
		expect(saved).toEqual([{ screensaver: "matrix", screensaverMinutes: 10 }]);
		// nothing generated yet: the π line alone
		expect(
			app.emulator
				.screen()
				.filter((row) => row !== "")
				.map((row) => row.trim()),
		).toEqual(["π"]);
		const before = app.output.length;
		harness.setResponses([fauxAssistantMessage("alpha bravo charlie delta echo foxtrot golf hotel india juliet")]);
		void harness.session.prompt("spell it");
		// words read top to bottom in their columns as they fall
		const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
		const fallen = (): boolean => {
			const rows = app.emulator.screen();
			const columns = Array.from({ length: 80 }, (_, col) => rows.map((row) => row[col] ?? " ").join(""));
			return columns.some((text) => words.some((word) => text.includes(word)));
		};
		let seen = false;
		for (let look = 0; look < 60 && !seen; look++) {
			await settle(25);
			seen = fallen();
		}
		expect(seen).toBe(true);
		// the screen moves down a line at a time, gliding, with smooth scroll on for the whole rain
		expect(app.output.join("")).toContain("\x1b[?4h");
		expect(app.output.slice(before).join("")).toContain("\x1bM");
		// one line a frame: several at once would jump instead of gliding
		expect(app.output.slice(before).join("")).not.toContain("\x1bM\x1bM");
		await app.type("x");
		expect(app.emulator.text(2)).toContain("VT420");
		await waitForIdle(harness);
		await app.key("ctrl+d");
		await app.done;
	});

	it("keeps two lines of rain out at most, so a key wakes the screen a glide or two later", async () => {
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "Take a while",
			parameters: Type.Object({}),
			execute: async () => {
				await settle(3000);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [slow] });
		harnesses.push(harness);
		// each piece takes the terminal 60 ms, as a line takes a VT420 to glide
		const app = await start(harness, { deviceStatus: true, bytesPerSecond: 3840 }, undefined, { serialMs: 60 });
		await app.submit("/screensaver matrix");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		void harness.session.prompt("wait");
		// π falls on its own, a few bytes a line, which a window in bytes would let pile up by the dozen; two lines of a
		// few pieces each are out at most, with room for a frame of something else on a loaded machine
		await settle(1500);
		expect(app.line.mostAhead).toBeLessThanOrEqual(8);
		await app.type("x");
		await settle(500);
		expect(app.emulator.text(2)).toContain("VT420");
		await waitForIdle(harness);
		await app.key("ctrl+d");
		await app.done;
	});

	it("rains on a VT420 behind ssh, whose tty keeps sending past XOFF, and loses nothing", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// 38400 baud and a glide of about a ninth of a second; the host never stops for the terminal's XOFF
		const app = await start(harness, { deviceStatus: true, bytesPerSecond: 3840 }, undefined, {
			serial: { baud: 38400, glideMs: 110 },
		});
		await app.submit("/screensaver matrix");
		harness.setResponses([fauxAssistantMessage(Array.from({ length: 400 }, (_, i) => `word${i}`).join(" "))]);
		void harness.session.prompt("talk");
		await settle(4000);
		const stats = app.serial!.stats;
		expect(stats.glides).toBeGreaterThan(10);
		expect(stats.lost).toBe(0);
		expect(stats.peak).toBeLessThan(254);
		// a key wakes it a glide or two later, the transcript where the rain was, at the terminal's pace
		await waitForIdle(harness);
		await app.type("x");
		const woken = (): boolean => app.screen().includes("word399") && app.screen().includes("Help keys");
		for (let wait = 0; wait < 100 && !woken(); wait++) await settle(50);
		expect(app.screen()).toContain("word399");
		expect(app.screen()).toContain("Help keys");
		await app.key("ctrl+d");
		await app.done;
	}, 20_000);

	it("streams an answer to a VT420 set up as the factory sets it, gliding, and loses nothing", async () => {
		const harness = await createHarness({ tokensPerSecond: 150 });
		harnesses.push(harness);
		// smooth scroll as its probe would report it
		const app = await start(harness, { deviceStatus: true, bytesPerSecond: 3840, smoothScroll: true }, undefined, {
			serial: { baud: 38400, glideMs: 110 },
			setup: { smoothScroll: true, xoff: 64 },
		});
		harness.setResponses([
			fauxAssistantMessage([
				fauxThinking(Array.from({ length: 120 }, (_, i) => `thought${i}`).join(" ")),
				fauxText(Array.from({ length: 60 }, (_, i) => `Paragraph ${i} of a long answer.`).join("\n\n")),
			]),
		]);
		await app.submit("tell me");
		for (let wait = 0; wait < 200 && (harness.session.isStreaming || app.serial!.pending > 0); wait++)
			await settle(50);
		await settle(500);
		const stats = app.serial!.stats;
		expect(stats.glides).toBeGreaterThan(0);
		expect(stats.lost).toBe(0);
		expect(app.screen()).toContain("Paragraph 59 of a long answer.");
		await app.key("ctrl+d");
		await app.done;
	}, 30_000);

	it("lets π fall alone while a tool works and there is nothing to rain", async () => {
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "Take a while",
			parameters: Type.Object({}),
			execute: async () => {
				await settle(2000);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [slow] });
		harnesses.push(harness);
		const app = await start(harness);
		await app.submit("/screensaver matrix");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		void harness.session.prompt("wait");
		await settle(800);
		const lit = (): string => app.emulator.screen().join("").replace(/\s/g, "");
		const where = (): number => app.emulator.screen().findIndex((row) => row.includes("π"));
		expect(lit()).toBe("π");
		const first = where();
		const before = app.output.length;
		await settle(300);
		expect(lit()).toBe("π");
		expect(where()).not.toBe(first);
		// it glides down with the screen rather than being written a line further each time
		expect(app.output.join("")).toContain("\x1b[?4h");
		expect(app.output.slice(before).join("")).toContain("\x1bM");
		await app.type("x");
		await waitForIdle(harness);
		await app.key("ctrl+d");
		await app.done;
	});

	it("says how long it thought, after /tree too, and how many tokens where it did not see it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxThinking("Before the frontend"), fauxText("answer zero")]),
			fauxAssistantMessage([fauxThinking("Consider the question"), fauxText("answer one")]),
			fauxAssistantMessage("answer two"),
		]);
		await harness.session.prompt("question zero");
		const app = await start(harness, { rows: 36 });
		await app.submit("first question");
		await waitForIdle(harness);
		await app.submit("second question");
		await waitForIdle(harness);
		const thoughts = (): string[] => app.emulator.screen().filter((line) => line.startsWith("∴"));
		expect(thoughts()).toEqual(["∴ Thought for ≃5 tokens", "∴ Thought for 1 sec"]);
		await app.submit("/tree");
		await app.type("second question");
		await app.key("return");
		await app.key("return");
		await settle(200);
		expect(app.screen()).not.toContain("answer two");
		expect(thoughts()).toEqual(["∴ Thought for ≃5 tokens", "∴ Thought for 1 sec"]);
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
	});

	it("moves to an earlier point with /tree and forks from a message with /fork", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer two")]);
		const app = await start(harness);
		await app.submit("first question");
		await waitForIdle(harness);
		await app.submit("second question");
		await waitForIdle(harness);
		expect(app.screen()).toContain("answer two");
		await app.submit("/tree");
		expect(app.screen()).toContain("Session tree");
		await app.type("second question");
		await app.key("return");
		expect(app.screen()).toContain("Summarize the branch you leave?");
		await app.key("return");
		await settle(200);
		// back before the second question, which is in the editor again
		expect(app.screen()).not.toContain("answer two");
		expect(app.screen()).toContain("π second question");
		await app.key("ctrl+c");
		await app.submit("/fork");
		expect(app.screen()).toContain("Fork from message");
		await app.key("return");
		await settle(100);
		expect(app.forks).toHaveLength(1);
		expect(app.screen()).toContain("π picked again");
		await app.key("ctrl+c");
		await app.key("ctrl+d");
		await app.done;
	});

	it("changes settings from /settings: toggles flip, choices open their values", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const saved: unknown[] = [];
		const app = await start(harness, {}, undefined, undefined, { saveSettings: (settings) => saved.push(settings) });
		const autoCompact = harness.session.autoCompactionEnabled;
		await app.submit("/settings");
		expect(app.screen()).toContain("Steering mode");
		await app.key("return");
		expect(harness.session.autoCompactionEnabled).toBe(!autoCompact);
		// back on the same row, which shows the new value
		expect(app.screen()).toContain("Settings");
		await app.key("down");
		await app.key("return");
		expect(app.screen()).toContain("one-at-a-time");
		await app.type("all");
		await app.key("return");
		expect(harness.session.steeringMode).toBe("all");
		await app.type("screen saver");
		await app.key("return");
		await app.type("matrix");
		await app.key("return");
		expect(saved).toEqual([{ screensaver: "matrix", screensaverMinutes: 10 }]);
		await app.key("f11");
		await app.key("ctrl+d");
		await app.done;
	});

	it("picks the models next-model goes through with /scoped-models, and saves them", async () => {
		const harness = await createHarness({ models: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }] });
		harnesses.push(harness);
		const app = await start(harness);
		await app.submit("/scoped-models");
		expect(app.screen()).toContain("Scoped models");
		await app.type("beta");
		await app.key("return");
		// from all models to all but beta, at once in the session
		expect(harness.session.scopedModels.map((scoped) => scoped.model.id).sort()).toEqual(["alpha", "gamma"]);
		await app.type("save");
		await app.key("return");
		expect(
			harness.settingsManager
				.getEnabledModels()
				?.map((id) => id.split("/").pop())
				.sort(),
		).toEqual(["alpha", "gamma"]);
		await app.type("enable all");
		await app.key("return");
		expect(harness.session.scopedModels).toHaveLength(0);
		await app.key("f11");
		await app.key("ctrl+d");
		await app.done;
	});

	it("walks through /bug with pi's consents", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness);
		await app.submit("/bug the screen froze");
		expect(app.screen()).toContain("not shared publicly");
		// the description comes prefilled with what followed /bug
		expect(app.screen()).toContain("the screen froze");
		await app.key("return");
		expect(app.screen()).toContain("Include the session transcript?");
		await app.key("return");
		expect(app.screen()).toContain("Upload Report");
		await app.type("cancel");
		await app.key("return");
		expect(app.screen()).toContain("Bug report cancelled");
		await app.key("ctrl+d");
		await app.done;
	});

	it("runs extension commands with the frontend's dialogs, and lists them", async () => {
		const harness = await createHarness({
			extensionFactories: [
				{
					factory: (pi) => {
						pi.registerCommand("greet", {
							description: "say hello",
							handler: async (args, ctx) => {
								const who = await ctx.ui.select("Greet whom?", ["world", "VT420"]);
								const loud = await ctx.ui.confirm("Loudly?", "With an exclamation mark");
								ctx.ui.notify(`hello ${who}${loud ? "!" : ""} ${args}`.trim(), "info");
								ctx.ui.setStatus("greet", "greeted");
							},
						});
					},
				},
			],
		});
		harnesses.push(harness);
		const app = await start(harness);
		// completion and the help know it
		await app.type("/gre");
		await app.key("tab");
		expect(app.screen()).toContain("π /greet");
		await app.type("there");
		await app.key("return");
		await settle(100);
		expect(app.screen()).toContain("Greet whom?");
		await app.key("down");
		await app.key("return");
		await settle(50);
		expect(app.screen()).toContain("Loudly?");
		await app.key("return");
		await settle(100);
		expect(app.screen()).toContain("hello VT420! there");
		expect(app.screen()).toContain("greeted");
		await app.key("f14");
		await app.type("greet");
		expect(app.screen()).toContain("say hello");
		await app.key("f11");
		await app.key("ctrl+d");
		await app.done;
	});

	it("letter-spaces the banner and keeps headings at normal size without double-size lines", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("# Plan\n\nDone.")]);
		const app = await start(harness, { doubleSize: false, unicode: true, supplemental: "latin1" });
		expect(app.emulator.text(0)).toBe("  π");
		expect(app.emulator.text(1)).toBe("");
		expect(app.emulator.text(2)).toContain("⎧ VT420 80x24 + status line · UTF-8 · pi test");
		await app.submit("plan it");
		await waitForIdle(harness);
		expect(app.emulator.screen()).toContain("Plan");
		const planRow = app.emulator.screen().indexOf("Plan");
		expect(app.emulator.attrsAt(planRow, 0)).toBe(EMU_BOLD | EMU_UNDERLINE);
		expect(app.output.join("")).not.toContain("\x1b#");
		await app.key("ctrl+d");
		await app.done;
	});

	it("streams a conversation with tools into the transcript", async () => {
		const harness = await createHarness({ tools: [echoBash, fakeEdit] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxThinking("Consider the directory first"),
					fauxToolCall("bash", { command: "ls -la" }),
					fauxToolCall("bash", { command: "false && exit" }),
					fauxToolCall("edit", { path: `${harness.tempDir}/src/main.ts` }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done: **all good** → `ok`"),
		]);
		const app = await start(harness, {}, undefined, undefined, { foldAfter: 0 });
		await app.submit("list files");
		await waitForIdle(harness);
		const screen = app.screen();
		expect(screen).toContain("π list files");
		expect(screen).not.toContain("Consider the directory first");
		// the thinking and the calls fold into one line, the failed one marked
		expect(screen).toMatch(/^∴ 1 sec · > >× Δ *$/m);
		expect(screen).not.toContain("> ls -la");
		expect(screen).toContain("Done: all good → ok");
		// F17 shows them all again
		await app.key("f17");
		const expanded = app.screen();
		expect(expanded).toContain("∴ Thought for 1 sec");
		expect(expanded).toMatch(/> ls -la\s+√/);
		expect(expanded).toContain("  │ line one");
		expect(expanded).toContain("  └ line two");
		expect(expanded).toMatch(/^> false && exit +×$/m);
		expect(expanded).toContain("  └ Command exited with code 2");
		expect(expanded).toMatch(/Δ src\/main\.ts\s+\+2 -1 √/);
		expect(expanded).toContain("  │ +1 new line");
		await app.key("f17");
		// your message sits in a box whose edges replace the blank rows around it, with nothing inverted
		const rows = app.emulator.screen();
		const userRow = rows.findIndex((line) => line.startsWith("│ π list files"));
		expect(rows[userRow]).toMatch(/^│ π list files {60,}│$/);
		expect(rows[userRow - 1]).toMatch(/^┌─{78}┐$/);
		expect(rows[userRow + 1]).toMatch(/^└─{78}┘$/);
		expect(rows[userRow - 2]).not.toBe("");
		expect(rows[userRow + 2]).not.toBe("");
		for (let col = 0; col < 80; col++) expect(app.emulator.attrsAt(userRow, col) & EMU_REVERSE).toBe(0);
		expect(app.emulator.attrsAt(userRow, 2) & EMU_BOLD).toBe(EMU_BOLD);
		for (const chunk of app.output) for (const char of chunk) expect(char.charCodeAt(0)).toBeLessThan(0x80);
		await app.submit("/session");
		expect(app.screen()).toContain(`${harness.getModel().provider}/${harness.getModel().id}`);
		expect(app.screen()).toMatch(/tokens ↑\d/);
		expect(app.screen()).not.toMatch(/\$\d/);
		await app.key("ctrl+d");
		await app.done;
	});

	it("expands a tool call with PF4, the command with its line breaks", async () => {
		const harness = await createHarness({ tools: [echoBash] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "cd src &&\n  ls -la" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("listed"),
		]);
		const app = await start(harness, {}, undefined, undefined, { foldAfter: 0 });
		await app.submit("list");
		await waitForIdle(harness);
		expect(app.screen()).toMatch(/^> *$/m);
		await app.key("f17");
		await app.key("pf4");
		const rows = app.emulator.screen();
		const call = rows.findIndex((line) => line.startsWith("> cd src &&"));
		expect(rows[call]).toMatch(/^> cd src && +√$/);
		expect(rows[call + 1]?.trimEnd()).toBe("    ls -la");
		expect(rows[call + 2]?.trimEnd()).toBe("  │ line one");
		await app.key("ctrl+d");
		await app.done;
	});

	it("traces on the separator what the model is at: a sine thinking, its voice writing, a square wave for a tool", async () => {
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "Take a while",
			parameters: Type.Object({}),
			execute: async () => {
				await settle(400);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const words = (count: number): string => Array.from({ length: count }, (_, i) => `word${i}`).join(" ");
		const reply = [
			fauxAssistantMessage([fauxThinking(words(30)), fauxText(words(30)), fauxToolCall("slow", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		];
		for (const softFont of [false, true]) {
			const harness = await createHarness({ tools: [slow], tokensPerSecond: 150 });
			harnesses.push(harness);
			harness.setResponses(reply);
			const app = await start(harness, { softFont });
			const seen = async (pattern: RegExp): Promise<void> => {
				for (let tries = 0; tries < 150; tries++) {
					if (app.emulator.screen().some((row) => pattern.test(row))) return;
					await settle(10);
				}
				throw new Error(`no separator row like ${pattern}`);
			};
			// the soft font's glyphs, from 0x21: four of the sine, sixteen of the voice, four of the square wave
			const soft = (first: number, count: number): string =>
				`[${String.fromCodePoint(0xf0000 + first)}-${String.fromCodePoint(0xf0000 + first + count - 1)}]{4}`;
			const sine = softFont ? soft(0x21, 4) : "[⎺⎻─⎼⎽]{4}";
			const voice = softFont ? soft(0x25, 16) : "[⎺⎻─⎼⎽]{4}";
			const square = softFont ? soft(0x35, 4) : "[⎺⎽]{4}";
			if (softFont) expect(app.output.join("")).toContain("\x1bP1;1;1;10;0;2;16;0{ @");
			else expect(app.output.join("")).not.toContain("\x1bP");
			await app.type("go");
			await app.key("return");
			// in the same column whatever the word
			await seen(new RegExp(`^─◆ Thinking ${sine} `, "u"));
			await seen(new RegExp(`^─◆ Writing  ${voice} `, "u"));
			await seen(new RegExp(`^─◆ Running  ${square} `, "u"));
			await waitForIdle(harness);
			await app.key("ctrl+d");
			await app.done;
		}
	});

	it("sends the scope font to a DEC terminal in answered pieces like a frame's", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness, { deviceStatus: true, softFont: true, bytesPerSecond: 3840 }, undefined, {
			answerDelayMs: 30,
		});
		await settle(1500);
		const pieces = app.output.filter((piece) => piece.startsWith("\x1bP"));
		expect(pieces.length).toBe(20);
		expect(pieces.every((piece) => piece.length <= 100 && piece.endsWith("\x1b\\\x1b[5n"))).toBe(true);
		expect(app.line.mostBytes).toBeLessThanOrEqual(200);
		await app.key("ctrl+d");
		await app.done;
	});

	it("says how long a tool ran, as it ends and from the session", async () => {
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "Take a while",
			parameters: Type.Object({}),
			execute: async () => {
				await settle(1100);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [slow] });
		harnesses.push(harness);
		const run = [
			fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		];
		harness.setResponses([...run, ...run]);
		await harness.session.prompt("before the frontend");
		const app = await start(harness, {}, undefined, undefined, { foldAfter: 0 });
		await app.submit("again");
		await waitForIdle(harness);
		const timed = app.emulator.screen().filter((line) => /^ƒ +1s$/.test(line));
		expect(timed).toHaveLength(2);
		await app.key("ctrl+d");
		await app.done;
	});

	it("opens help, the model selector and the character set showcase", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness);
		await app.key("help");
		expect(app.emulator.text(0)).toBe("Keys");
		expect(app.emulator.lineAttr(0)).toBe(1);
		expect(app.screen()).toContain("Do");
		await app.key("x");
		await app.key("pf2");
		expect(app.screen()).toContain("Select model");
		expect(app.screen()).toContain(`◆ ${harness.getModel().provider}/${harness.getModel().id}`);
		const rows = app.emulator.screen();
		const chosen = rows.findIndex((line) => line.includes(`◆ ${harness.getModel().provider}/`));
		for (let col = 0; col < 80; col++) expect(app.emulator.attrsAt(chosen, col) & EMU_REVERSE).toBe(0);
		const marker = rows[chosen]!.indexOf("◆");
		expect(app.emulator.attrsAt(chosen, marker) & EMU_BOLD).toBe(EMU_BOLD);
		expect(app.emulator.attrsAt(chosen, marker + 2) & EMU_BOLD).toBe(EMU_BOLD);
		await app.key("f11");
		expect(app.screen()).not.toContain("Select model");
		await app.submit("/charset");
		expect(app.screen()).toContain("Composite symbols");
		await app.key("find");
		expect(app.emulator.text(0)).toBe(" π");
		await app.key("ctrl+c");
		await app.key("ctrl+c");
		await app.done;
	});

	it("lists the models their servers run first, asking the servers and not the models", async () => {
		const requests: string[] = [];
		const server = createServer((request, response) => {
			requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ object: "list", data: [{ id: "served", object: "model" }] }));
		});
		const listen = async (target: ReturnType<typeof createServer>): Promise<number> => {
			await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
			return (target.address() as AddressInfo).port;
		};
		const port = await listen(server);
		const gone = createServer();
		const gonePort = await listen(gone);
		await new Promise<void>((resolve) => gone.close(() => resolve()));
		try {
			const provider = (name: string, at: number, ids: string[]) => ({
				[name]: {
					baseUrl: `http://127.0.0.1:${at}/v1`,
					api: "openai-completions",
					apiKey: "local-key",
					models: ids.map((id) => ({ id })),
				},
			});
			const harness = await createHarness({
				modelsJson: {
					providers: { ...provider("up", port, ["waiting", "served"]), ...provider("down", gonePort, ["gone"]) },
				},
			});
			harnesses.push(harness);
			const app = await start(harness);
			await app.key("pf2");
			for (let attempt = 0; attempt < 50 && !app.screen().includes("Select model"); attempt++) await settle(20);
			const rows = app.emulator.screen();
			const row = (label: string): number => rows.findIndex((line) => line.includes(label));
			const current = `${harness.getModel().provider}/${harness.getModel().id}`;
			expect(row("up/served")).toBeGreaterThan(0);
			expect([row("up/served"), row(current), row("up/waiting"), row("down/gone")]).toEqual(
				[row("up/served"), row(current), row("up/waiting"), row("down/gone")].sort((a, b) => a - b),
			);
			expect(rows[row("up/served")]).toContain("running");
			expect(rows[row(current)]).toContain("current");
			expect(rows[row("up/waiting")]).toContain("not loaded");
			expect(rows[row("down/gone")]).toContain("offline");
			expect(requests).toEqual(["GET /v1/models Bearer local-key"]);
			await app.key("f11");
			await app.key("ctrl+d");
			await app.done;
		} finally {
			server.close();
		}
	});

	it("shows the thinking level on the status line", async () => {
		const harness = await createHarness({ models: [{ id: "thinker", reasoning: true }] });
		harnesses.push(harness);
		const app = await start(harness);
		const level = harness.session.thinkingLevel;
		expect(app.emulator.statusText()).toContain(`↑0 ↓0 · ∴ ${level} · `);
		await app.key("pf1");
		expect(harness.session.thinkingLevel).not.toBe(level);
		expect(app.emulator.statusText()).toContain(`∴ ${harness.session.thinkingLevel} · `);
		await app.key("ctrl+d");
		await app.done;
	});

	it("picks the thinking level from a list with /effort, or sets it with /effort low", async () => {
		const harness = await createHarness({ models: [{ id: "thinker", reasoning: true }] });
		harnesses.push(harness);
		const app = await start(harness);
		const levels = harness.session.getAvailableThinkingLevels();
		const current = harness.session.thinkingLevel;
		await app.submit("/effort");
		expect(app.screen()).toContain("Thinking level");
		for (const level of levels) expect(app.screen()).toContain(level);
		const chosen = app.emulator.screen().find((row) => row.includes("◆"));
		expect(chosen).toContain(current);
		expect(chosen).toContain("current");
		await app.key("down");
		await app.key("return");
		expect(harness.session.thinkingLevel).toBe(levels[levels.indexOf(current) + 1]);
		await app.submit("/effort low");
		expect(harness.session.thinkingLevel).toBe("low");
		await app.key("ctrl+d");
		await app.done;
	});

	it("compacts with an animation of its own, the context squeezed between two arrows", async () => {
		const harness = await createHarness({
			tokensPerSecond: 20,
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("so far ".repeat(200)),
		]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const app = await start(harness);
		await app.submit("/compact");
		const frames = new Set<string>();
		for (let attempt = 0; attempt < 30; attempt++) {
			const row = app.emulator.screen().find((line) => line.includes("Compacting"));
			const frame = row ? /Compacting (.{8}) · /.exec(row)?.[1] : undefined;
			if (frame) frames.add(frame);
			await settle(40);
		}
		expect([...frames].length).toBeGreaterThan(1);
		for (const frame of frames) expect(frame).toMatch(/^ *(→▒*←|▒▒) *$/);
		await app.key("f6");
		await waitForIdle(harness);
		await app.key("ctrl+d");
		await app.done;
	});

	it("resumes a session on Left from an empty input", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness);
		await app.type("x");
		await app.key("left");
		expect(app.screen()).not.toContain("No earlier sessions");
		await app.key("ctrl+c");
		await app.key("left");
		expect(app.screen()).toContain("No earlier sessions in this directory");
		await app.key("ctrl+d");
		await app.done;
	});

	it("writes the footer as Unicode on a UTF-8 terminal", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness, { unicode: true, supplemental: "latin1" });
		expect(app.emulator.statusText()).toContain("↑0 ↓0 · ······ 0/");
		expect(app.emulator.text(2)).toContain("⎧ VT420");
		await app.key("ctrl+d");
		await app.done;
	});

	it("uses words instead of missing DEC Technical glyphs", async () => {
		const harness = await createHarness({ tools: [echoBash] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "ls" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const app = await start(harness, { technical: false }, undefined, undefined, { foldAfter: 0 });
		expect(app.emulator.statusText()).toContain("in 0 out 0 · ");
		expect(app.emulator.statusText()).not.toMatch(/\^0|v0|\$/);
		await app.submit("go");
		await waitForIdle(harness);
		await app.key("f17");
		expect(app.screen()).toMatch(/> ls\s+ok/);
		await app.key("ctrl+d");
		await app.done;
	});

	it("falls back to a footer row without a host-writable status line", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const app = await start(harness, { statusLine: false, technical: false });
		expect(app.emulator.text(23)).toMatch(/^ {20,}in 0 out 0 · /);
		expect(app.emulator.attrsAt(23, 0) & EMU_REVERSE).toBe(0);
		expect(app.emulator.text(2)).toContain("/ VT420 80x24");
		await app.key("f10");
		await app.done;
	});
});
