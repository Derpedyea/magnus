import type { AgentMessage } from "#shared";
import { MAX_AGENT_MESSAGES } from "#shared/schemas";
import { describe, expect, it } from "vitest";
import { markUndone, parseSavedChat, recent } from "./agent";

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

describe("recent", () => {
	it("preserves prior context when a user follow-up arrives after a long tool sequence", () => {
		const messages: AgentMessage[] = [{ role: "user", content: "Sort my inbox" }];
		for (let i = 0; i < 25; i++) {
			messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "list_threads", arguments: "{}" }] });
			messages.push({ role: "tool", toolCallId: `c${i}`, name: "list_threads", content: "{}", summary: `Step ${i}` });
		}
		messages.push({ role: "assistant", content: "Done with batch 1." });
		messages.push({ role: "user", content: "go on" });

		const trimmed = recent(messages);
		expect(trimmed.length).toBeLessThanOrEqual(MAX_AGENT_MESSAGES);
		expect(trimmed[0]).toEqual({ role: "user", content: "Sort my inbox" });
		expect(trimmed[1]?.role).toBe("assistant");
		expect(trimmed.at(-2)).toEqual({ role: "assistant", content: "Done with batch 1." });
		expect(trimmed.at(-1)).toEqual({ role: "user", content: "go on" });
	});
});

describe("markUndone", () => {
	it("marks the tool message undone and records the reversal in model-visible content", () => {
		const updated = markUndone({
			role: "tool",
			toolCallId: "c1",
			name: "modify_threads",
			content: JSON.stringify({ changed: 1 }),
			summary: "Labeled “Receipts” · 1 conversation",
		});
		expect(updated.undone).toBe(true);
		expect(JSON.parse(updated.content)).toMatchObject({
			undoneByUser: true,
			previousResult: { changed: 1 },
		});
	});
});
