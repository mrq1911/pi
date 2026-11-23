import { describe, expect, it } from "vitest";
import { filterItems } from "../src/experimental/vt420/widgets.ts";

describe("selector filter", () => {
	const sessions = [
		{ value: "/sessions/2026-11-01-aaa.jsonl", label: "open the loop extension", detail: "3 messages" },
		{ value: "/sessions/loop-bbb.jsonl", label: "fix the renderer", detail: "5 messages" },
		{ value: "/sessions/ccc.jsonl", label: "lots of output pending", detail: "2 messages" },
		{ value: "/sessions/ddd.jsonl", label: "debug the loop", detail: "9 messages" },
	];

	it("matches what the rows show, not their values", () => {
		expect(filterItems(sessions, "loop").map((item) => item.label)).not.toContain("fix the renderer");
		expect(filterItems(sessions, "9 mess").map((item) => item.label)).toEqual(["debug the loop"]);
	});

	it("keeps the rows holding the typed words in the list's order, or letter by letter matches when none does", () => {
		expect(filterItems(sessions, "loop").map((item) => item.label)).toEqual([
			"open the loop extension",
			"debug the loop",
		]);
		expect(filterItems(sessions, "lpd").map((item) => item.label)).toEqual(["lots of output pending"]);
	});
});
