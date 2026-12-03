import type { AgentDraft, AgentMessage, AgentThread, AgentUndo, PendingAction } from "#shared";
import { MAX_AGENT_MESSAGES } from "#shared/schemas";
import type { QueryClient } from "@tanstack/react-query";
import { createStore } from "@tanstack/react-store";
import { z } from "zod";
import { api, errorMessage } from "./api";

// The assistant's side panel (components/AgentPanel.tsx): whether it's open, and the conversation in it. Stores rather
// than state, so a question still being answered survives the panel closing, which on a phone unmounts it.

const OPEN = "agent-open";
const CHAT = "agent-chat";

/** Tools that change mail, labels, or rules and therefore require refreshing cached mail queries. */
const MUTATING_TOOLS = new Set(["create_label", "modify_threads", "judge_message", "mark_read", "create_rule", "update_rule", "reorder_rules", "delete_rule", "apply_rule"]);
/** Tools that save drafts and require refreshing the drafts list. */
const DRAFT_TOOLS = new Set(["draft_reply", "create_draft"]);

const storage = (kind: "local" | "session"): Storage | null => {
	if (typeof window === "undefined") return null;
	try {
		return kind === "local" ? window.localStorage : window.sessionStorage;
	} catch {
		return null;
	}
};

/** Open or not, kept across visits. */
function readOpen(): boolean {
	try {
		return storage("local")?.getItem(OPEN) === "1";
	} catch {
		return false;
	}
}

export const agentOpen = createStore(readOpen());
export function toggleAgent(open = !agentOpen.state) {
	try {
		if (open) storage("local")?.setItem(OPEN, "1");
		else storage("local")?.removeItem(OPEN);
	} catch {
		// Storage unavailable (private mode or blocked): keep in-memory state.
	}
	agentOpen.setState(() => open);
}

interface Chat {
	messages: AgentMessage[];
	/** What the agent waits for the person to approve or decline. */
	pending: PendingAction | null;
	waiting: boolean;
	error: string | null;
}

/** The view and/or conversation open beside the panel, which the agent is told of. */
export type AgentContext = { view?: string; mailboxId?: string; threadId?: string } | null;

const EMPTY: Chat = { messages: [], pending: null, waiting: false, error: null };

const SavedAddressSchema = z.object({ address: z.string(), name: z.string().optional() });

const SavedThreadSchema = z.object({
	mailboxId: z.string(),
	id: z.string(),
	subject: z.string(),
	participants: z.array(SavedAddressSchema),
	lastMessageAt: z.number(),
	unreadCount: z.number(),
}) satisfies z.ZodType<AgentThread>;

const SavedDraftSchema = z.object({
	id: z.string(),
	mailboxId: z.string(),
	to: z.array(SavedAddressSchema),
	subject: z.string(),
}) satisfies z.ZodType<AgentDraft>;

const SavedUndoSchema = z.object({
	label: z.string(),
	mailboxes: z.array(
		z.object({
			mailboxId: z.string(),
			deltas: z.array(
				z.object({
					messageId: z.string(),
					add: z.array(z.string()).optional(),
					remove: z.array(z.string()).optional(),
					isRead: z.boolean().optional(),
				}),
			),
		}),
	),
}) satisfies z.ZodType<AgentUndo>;

const SavedMessageSchema = z.discriminatedUnion("role", [
	z.object({ role: z.literal("user"), content: z.string() }),
	z.object({
		role: z.literal("assistant"),
		content: z.string(),
		toolCalls: z.array(z.object({ id: z.string(), name: z.string(), arguments: z.string() })).optional(),
	}),
	z.object({
		role: z.literal("tool"),
		toolCallId: z.string(),
		name: z.string(),
		content: z.string(),
		summary: z.string(),
		threads: z.array(SavedThreadSchema).optional(),
		drafts: z.array(SavedDraftSchema).optional(),
		undo: SavedUndoSchema.optional(),
		undone: z.boolean().optional(),
	}),
]) satisfies z.ZodType<AgentMessage>;

const SavedPendingSchema = z.object({
	id: z.string(),
	name: z.string(),
	args: z.record(z.string(), z.unknown()),
	summary: z.string(),
	threads: z.array(SavedThreadSchema).optional(),
}) satisfies z.ZodType<PendingAction>;

const SavedChatSchema = z.object({
	messages: z.array(SavedMessageSchema),
	pending: SavedPendingSchema.nullable().default(null),
});

/** Parses saved tab chat state defensively: corrupt or stale storage falls back to an empty chat. */
export function parseSavedChat(raw: string | null): Chat {
	if (!raw) return EMPTY;
	try {
		const parsed = SavedChatSchema.safeParse(JSON.parse(raw));
		return parsed.success ? { ...EMPTY, messages: parsed.data.messages, pending: parsed.data.pending } : EMPTY;
	} catch {
		return EMPTY;
	}
}

/** Kept for this tab, so a reload doesn't lose it, and no longer: it quotes mail. */
function restore(): Chat {
	try {
		return parseSavedChat(storage("session")?.getItem(CHAT) ?? null);
	} catch {
		return EMPTY;
	}
}

export const agentChat = createStore<Chat>(restore());
agentChat.subscribe(() => {
	const store = storage("session");
	if (!store) return;
	const { messages, pending } = agentChat.state;
	if (messages.length === 0) {
		try {
			store.removeItem(CHAT);
		} catch {}
		return;
	}
	// Thrown here, a full quota would come out of setState(), and stop whatever set it from asking: past it, the end of
	// the conversation is kept, or none.
	try {
		store.setItem(CHAT, JSON.stringify({ messages, pending }));
	} catch {
		try {
			store.setItem(CHAT, JSON.stringify({ messages: recent(messages), pending }));
		} catch {
			try {
				store.removeItem(CHAT);
			} catch {}
		}
	}
});

/** Counts conversations and cancels, so an answer to one that's gone (New chat, signing out, Stop) is dropped. */
let generation = 0;
let inFlight: AbortController | null = null;

function stopInFlight() {
	inFlight?.abort();
	inFlight = null;
}

/** Starts over. Signing out does too (endSession()), so the next person can't scroll back through it. */
export function newChat() {
	generation++;
	stopInFlight();
	agentChat.setState(() => EMPTY);
}

/** Stops the in-flight request while keeping the conversation (and any streamed tool steps) so the user can rephrase. */
export function cancel() {
	if (!agentChat.state.waiting) return;
	generation++;
	stopInFlight();
	agentChat.setState((s) => ({ ...s, waiting: false, error: null }));
}

/** Asks the agent. Asking something else while it waits for approval declines what it asked. */
export function ask(qc: QueryClient, text: string, context: AgentContext) {
	const { pending, messages, waiting } = agentChat.state;
	if (waiting) return;
	agentChat.setState((s) => ({ ...s, messages: [...messages, ...(pending ? [declined(pending)] : []), { role: "user", content: text }], pending: null }));
	void converse(qc, context);
}

/** Does what the agent asked to, then lets it go on. */
export async function approve(qc: QueryClient, context: AgentContext) {
	const { pending } = agentChat.state;
	if (!pending || agentChat.state.waiting) return;
	const at = generation;
	const controller = new AbortController();
	inFlight = controller;
	agentChat.setState((s) => ({ ...s, waiting: true, error: null }));
	try {
		const { message } = await api.approveAgent({ id: pending.id, name: pending.name, args: pending.args }, controller.signal);
		if (at !== generation) return;
		inFlight = null;
		agentChat.setState((s) => ({ ...s, messages: [...s.messages, message], pending: null, waiting: false }));
		void qc.invalidateQueries({ queryKey: ["mail"] });
	} catch (error) {
		if (at === generation) {
			inFlight = null;
			agentChat.setState((s) => ({ ...s, waiting: false, error: errorMessage(error) }));
		}
		return;
	}
	await converse(qc, context);
}

/** Updates a tool message after a successful Undo so the model-visible history records the reversal too. */
export function markUndone(message: Extract<AgentMessage, { role: "tool" }>): Extract<AgentMessage, { role: "tool" }> {
	let previous: unknown;
	try {
		previous = JSON.parse(message.content);
	} catch {
		previous = message.content;
	}
	const note = "The user undid this action in the app, so its changes were reverted.";
	let content = JSON.stringify({ undoneByUser: true, note, previousResult: previous });
	if (content.length > 60_000) content = JSON.stringify({ undoneByUser: true, note });
	return { ...message, content, undone: true };
}

/** Reverts a reversible mutation (modify_threads / mark_read) captured on a tool card. */
export async function undo(qc: QueryClient, index: number): Promise<void> {
	const target = agentChat.state.messages[index];
	if (!target || target.role !== "tool" || !target.undo || target.undone) return;
	const at = generation;
	await api.undoAgent(target.undo);
	if (at !== generation) return;
	agentChat.setState((s) => ({
		...s,
		messages: s.messages.map((m, i) => (i === index && m.role === "tool" ? markUndone(m) : m)),
	}));
	void qc.invalidateQueries({ queryKey: ["mail"] });
}

/** Tells the agent no, and lets it answer that. */
export function decline(qc: QueryClient, context: AgentContext) {
	const { pending } = agentChat.state;
	if (!pending || agentChat.state.waiting) return;
	agentChat.setState((s) => ({ ...s, messages: [...s.messages, declined(pending)], pending: null }));
	void converse(qc, context);
}

/** Tries again what failed: the approval, if it waits still, or else the conversation. */
export const retry = (qc: QueryClient, context: AgentContext) => void (agentChat.state.pending ? approve(qc, context) : converse(qc, context));

function declined(pending: PendingAction): AgentMessage {
	return { role: "tool", toolCallId: pending.id, name: pending.name, content: "The user declined.", summary: `Rejected: ${pending.summary}` };
}

async function converse(qc: QueryClient, context: AgentContext) {
	const at = generation;
	const controller = new AbortController();
	inFlight = controller;
	agentChat.setState((s) => ({ ...s, waiting: true, error: null }));
	let streamError: string | null = null;
	try {
		await api.agentStream(
			{ messages: recent(agentChat.state.messages), context },
			(event) => {
				if (at !== generation) return;
				if (event.type === "message") {
					const m = event.message;
					agentChat.setState((s) => ({ ...s, messages: [...s.messages, m] }));
					if (m.role === "tool" && MUTATING_TOOLS.has(m.name)) void qc.invalidateQueries({ queryKey: ["mail"] });
					if (m.role === "tool" && DRAFT_TOOLS.has(m.name)) void qc.invalidateQueries({ queryKey: ["drafts"] });
				} else if (event.type === "pending") {
					agentChat.setState((s) => ({ ...s, pending: event.pending }));
				} else if (event.type === "error") {
					streamError = event.error;
				}
			},
			controller.signal,
		);
		if (at !== generation) return;
		inFlight = null;
		agentChat.setState((s) => ({ ...s, waiting: false, error: streamError }));
	} catch (error) {
		if (at === generation) {
			inFlight = null;
			agentChat.setState((s) => ({ ...s, waiting: false, error: errorMessage(error) }));
		}
	}
}

/**
 * As much of the end of the conversation as the server takes, starting with a question, so no result loses its call.
 * When a new user follow-up sits at the very end of a long tool sequence, keeps the prior question and the latest
 * assistant/tool steps before it instead of dropping all prior context.
 */
export function recent(messages: AgentMessage[]): AgentMessage[] {
	if (messages.length <= MAX_AGENT_MESSAGES) return messages;
	const tail = messages.slice(-MAX_AGENT_MESSAGES);
	const start = tail.findIndex((m) => m.role === "user");
	if (start !== -1 && start < tail.length - 1) return tail.slice(start);
	const searchBefore = start === tail.length - 1 ? messages.length - 1 : messages.length;
	let question = -1;
	for (let i = searchBefore - 1; i >= 0; i--) {
		if (messages[i]!.role === "user") {
			question = i;
			break;
		}
	}
	let from = Math.max(0, messages.length - (question === -1 ? MAX_AGENT_MESSAGES : MAX_AGENT_MESSAGES - 1));
	while (from < messages.length && messages[from]!.role === "tool") from++;
	return [...(question === -1 ? [] : [messages[question]!]), ...messages.slice(from)];
}
