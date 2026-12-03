import { describe, expect, it } from "vitest";
import { parseSavedChat } from "./agent";

describe("parseSavedChat", () => {
	it.each([
		["null", null],
		["invalid JSON", "{broken"],
		["non-object JSON", '"hello"'],
		["empty object missing messages", "{}"],
		["messages not an array", JSON.stringify({ messages: "nope", pending: null })],
		["message with unknown role", JSON.stringify({ messages: [{ role: "system", content: "hi" }], pending: null })],
		["tool message missing summary", JSON.stringify({ messages: [{ role: "tool", toolCallId: "1", name: "x", content: "{}" }], pending: null })],
		["malformed pending action", JSON.stringify({ messages: [{ role: "user", content: "hi" }], pending: { id: "1" } })],
	])("falls back to an empty chat on %s", (_, raw) => {
		expect(parseSavedChat(raw)).toEqual({ messages: [], pending: null, waiting: false, error: null });
	});

	it("restores valid saved messages and pending actions", () => {
		const valid = {
			messages: [
				{ role: "user", content: "Trash it" },
				{ role: "assistant", content: "Asking.", toolCalls: [{ id: "c1", name: "modify_threads", arguments: "{}" }] },
				{ role: "tool", toolCallId: "c1", name: "modify_threads", content: "{}", summary: "Done" },
			],
			pending: { id: "c2", name: "delete_rule", args: { mailboxId: "m1", ruleId: "r1" }, summary: "Delete rule" },
		};
		expect(parseSavedChat(JSON.stringify(valid))).toEqual({
			...valid,
			waiting: false,
			error: null,
		});
	});
});
