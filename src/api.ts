import { type Address, type AgentReply, type AgentStreamEvent, type CustomHotkeys, formatScope, type LabelChange, type LabelDef, type MailSettings, type RuleInput, type StepId } from "#shared";
import { adminClient, emailOTPClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/client";
import { hc, type InferRequestType, parseResponse } from "hono/client";
import type { DraftWrite } from "#shared/drafts";
import type { ImportPlacement } from "#shared/import";
// Built declarations, not the worker's source: see tsconfig.app.json.
import type { AppType } from "#worker/api";

/** An address the user can send as, and the mailbox that sends it. */
export interface Identity {
	mailboxId: string;
	address: string;
	displayName: string | null;
	signature: string | null;
}

export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** Better Auth's name for it, when it gives one. */
		readonly code?: string,
	) {
		super(message);
	}
}

/**
 * Where a list read starts: `after` a previous page's `next` ("" for the top), or from the top `through` a thread
 * already shown, to reread everything loaded in one request.
 */
export type ListPlace = { after: string } | { through: string };

const placeQuery = (place: ListPlace) => ("through" in place ? { through: place.through } : { cursor: place.after || undefined });

/** For error boundaries, which receive whatever was thrown. */
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong");

/** Our API answers `{ error }` and Better Auth `{ message }`. Validation errors are objects, so those fall back to the status. */
async function failureMessage(res: Response): Promise<string> {
	const body: unknown = await res.json().catch(() => null);
	if (typeof body !== "object" || body === null) return res.statusText;
	if ("error" in body && typeof body.error === "string") return body.error;
	if ("message" in body && typeof body.message === "string") return body.message;
	return res.statusText;
}

/** Better Auth from the browser: sign-in, sign-out, and the admin plugin's people actions. */
export const authClient = createAuthClient({
	basePath: "/api/auth",
	plugins: [emailOTPClient(), adminClient()],
	fetchOptions: {
		// Throws with Better Auth's own message (the default error only carries the status text).
		onError: ({ error, response }) => {
			throw new ApiError(error.message ?? response.statusText, response.status, error.code);
		},
		throw: true,
	},
});

/**
 * The worker's routes, typed from worker/api.ts. A failure throws ApiError with the server's message, so
 * parseResponse only ever sees successes and returns their body (undefined for a 204).
 */
const client = hc<AppType>("/", {
	fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
		const res = await fetch(input, init);
		if (!res.ok) throw new ApiError(await failureMessage(res), res.status);
		return res;
	},
}).api;

/** A route's JSON body, for wrappers that pass one straight through. */
type Json<Route> = InferRequestType<Route> extends { json: infer Body } ? Body : never;

const mailbox = client.mailboxes[":mailboxId"];

export const api = {
	config: () => parseResponse(client.config.$get()),
	me: () => parseResponse(client.me.$get()),
	saveSignature: (address: string, text: string) => parseResponse(client.signatures.$put({ json: { address, text } })),
	saveHotkeys: (hotkeys: CustomHotkeys) => parseResponse(client.hotkeys.$put({ json: { hotkeys } })),
	contacts: () => parseResponse(client.contacts.$get()),
	drafts: () => parseResponse(client.drafts.$get()),
	draft: (id: string) => parseResponse(client.drafts[":id"].$get({ param: { id } })),
	saveDraft: (id: string, json: DraftWrite, signal: AbortSignal) => parseResponse(client.drafts[":id"].$put({ param: { id }, json }, { init: { signal } })),
	discardDraft: (id: string, revision: number, signal: AbortSignal) => parseResponse(client.drafts[":id"].$delete({ param: { id }, json: { revision } }, { init: { signal } })),
	/** One page of a list, or every thread down to `through` (see ListPlace). */
	threads: (scope: string[], label: string, place: ListPlace) =>
		parseResponse(client.threads.$get({ query: { in: formatScope(scope), label, ...placeQuery(place) } })),
	search: (scope: string[], q: string, place: ListPlace) =>
		parseResponse(client.search.$get({ query: { in: formatScope(scope), q, ...placeQuery(place) } })),
	counts: (scope: string[]) => parseResponse(client.counts.$get({ query: { in: formatScope(scope) } })),
	thread: (mailboxId: string, threadId: string) => parseResponse(mailbox.threads[":threadId"].$get({ param: { mailboxId, threadId } })),
	deleteThread: (mailboxId: string, threadId: string) => parseResponse(mailbox.threads[":threadId"].$delete({ param: { mailboxId, threadId } })),
	emptyTrash: (scope: string[]) => parseResponse(client.trash.$delete({ query: { in: formatScope(scope) } })),
	/** `define`: the labels being added as the user has them, outermost first, for a mailbox that doesn't have them yet. */
	modify: (mailboxId: string, threadIds: string[], add: string[], remove: string[], define: LabelDef[] = []) =>
		parseResponse(mailbox.threads.modify.$post({ param: { mailboxId }, json: { threadIds, add, remove, define } })),
	/** The labels of every mailbox the user belongs to. */
	labels: () => parseResponse(client.labels.$get()),
	/** A new label in the mailboxes of the addresses in view. */
	createLabel: (scope: string[], label: Json<typeof client.labels.$post>) => parseResponse(client.labels.$post({ query: { in: formatScope(scope) }, json: label })),
	// The client puts params in the path as they are.
	updateLabel: (key: string, change: LabelChange) => parseResponse(client.labels[":key"].$patch({ param: { key: encodeURIComponent(key) }, json: change })),
	/** Takes it off all mail and deletes it; the labels inside it move up. */
	deleteLabel: (key: string) => parseResponse(client.labels[":key"].$delete({ param: { key: encodeURIComponent(key) } })),
	/** Not spam (trusted) or Spam for one message and its sender, not the whole thread. */
	judge: (mailboxId: string, messageId: string, verdict: "trusted" | "spam") =>
		parseResponse(mailbox.messages[":messageId"].judge.$post({ param: { mailboxId, messageId }, json: { verdict } })),
	/** Asks the list received mail came from to stop sending it: done here, or a page to finish on. */
	unsubscribe: (mailboxId: string, messageId: string) => parseResponse(mailbox.messages[":messageId"].unsubscribe.$post({ param: { mailboxId, messageId } })),
	settings: (mailboxId: string) => parseResponse(mailbox.settings.$get({ param: { mailboxId } })),
	updateSettings: (mailboxId: string, change: Partial<MailSettings>) => parseResponse(mailbox.settings.$patch({ param: { mailboxId }, json: change })),
	/** A mailbox's rules, in the order they run. */
	rules: (mailboxId: string) => parseResponse(mailbox.rules.$get({ param: { mailboxId } })),
	createRule: (mailboxId: string, rule: RuleInput) => parseResponse(mailbox.rules.$post({ param: { mailboxId }, json: rule })),
	updateRule: (mailboxId: string, ruleId: string, rule: RuleInput) => parseResponse(mailbox.rules[":ruleId"].$put({ param: { mailboxId, ruleId }, json: rule })),
	deleteRule: (mailboxId: string, ruleId: string) => parseResponse(mailbox.rules[":ruleId"].$delete({ param: { mailboxId, ruleId } })),
	/** Every rule's id, in their new order. Refused if the rules changed meanwhile. */
	reorderRules: (mailboxId: string, ids: string[]) => parseResponse(mailbox.rules.order.$post({ param: { mailboxId }, json: { ids } })),
	/** What a rule would match of the newest mail here, AI condition aside, before it's saved. */
	previewRule: (mailboxId: string, rule: RuleInput) => parseResponse(mailbox.rules.preview.$post({ param: { mailboxId }, json: rule })),
	/** Files the mail already here that a saved rule, one without an AI condition, matches. */
	applyRule: (mailboxId: string, ruleId: string) => parseResponse(mailbox.rules[":ruleId"].apply.$post({ param: { mailboxId, ruleId } })),
	markRead: (mailboxId: string, threadIds: string[], read: boolean) =>
		parseResponse(mailbox.threads.read.$post({ param: { mailboxId }, json: { threadIds, read } })),
	upload: (mailboxId: string, file: File) =>
		parseResponse(
			mailbox.uploads.$post(
				{ param: { mailboxId } },
				{ init: { body: file }, headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name) } },
			),
		),
	/** One message from another provider's export, filed where it was there. */
	importMessage: (mailboxId: string, file: Blob, placement: ImportPlacement, signal: AbortSignal) =>
		parseResponse(
			mailbox.import.$post(
				{
					param: { mailboxId },
					query: {
						labels: placement.labels.join(","),
						paths: placement.paths,
						read: placement.read ? "1" : "0",
						sent: placement.sent === undefined ? undefined : placement.sent ? "1" : "0",
					},
				},
				{ init: { body: file, signal }, headers: { "Content-Type": "message/rfc822" } },
			),
		),
	/** The import from Proton running in this mailbox, or the last one until it's cleared. */
	protonImport: (mailboxId: string) => parseResponse(mailbox["proton-import"].$get({ param: { mailboxId } })),
	/** Signs in to Proton on the server and starts importing; takes a while when its container has to start. */
	startProtonImport: (mailboxId: string, login: string, password: string) =>
		parseResponse(mailbox["proton-import"].$post({ param: { mailboxId }, json: { login, password } })),
	/** The answer to Proton's question `prompt` in import `job`: a code, the mailbox password, or "" once the human check is done. */
	answerProton: (mailboxId: string, job: string, prompt: number, value: string) =>
		parseResponse(mailbox["proton-import"].answer.$post({ param: { mailboxId }, json: { job, prompt, value } })),
	stopProtonImport: (mailboxId: string, job: string) => parseResponse(mailbox["proton-import"].cancel.$post({ param: { mailboxId }, json: { job } })),
	clearProtonImport: (mailboxId: string, job: string) => parseResponse(mailbox["proton-import"].$delete({ param: { mailboxId }, query: { job } })),
	send: (mailboxId: string, draft: Json<typeof mailbox.send.$post>) => parseResponse(mailbox.send.$post({ param: { mailboxId }, json: draft })),
	shareLink: (mailboxId: string, messageId: string, attachmentId: string, shared: boolean) =>
		parseResponse(mailbox.messages[":messageId"].attachments[":attachmentId"].$patch({ param: { mailboxId, messageId, attachmentId }, json: { shared } })),
	cancel: (mailboxId: string, messageId: string) => parseResponse(mailbox.outbox[":messageId"].cancel.$post({ param: { mailboxId, messageId } })),
	/** Sends a failed or bounced message again, to whoever it didn't reach. */
	retry: (mailboxId: string, messageId: string) => parseResponse(mailbox.messages[":messageId"].retry.$post({ param: { mailboxId, messageId } })),
	/** Incoming mail that couldn't be read, newest first. */
	failed: (scope: string[]) => parseResponse(client.failed.$get({ query: { in: formatScope(scope) } })),
	retryFailed: (mailboxId: string, failedId: string) => parseResponse(mailbox.failed[":failedId"].retry.$post({ param: { mailboxId, failedId } })),
	deleteFailed: (mailboxId: string, failedId: string) => parseResponse(mailbox.failed[":failedId"].$delete({ param: { mailboxId, failedId } })),
	/** The key browsers subscribe with, and the endpoint this session's notifications go to, if any. */
	push: () => parseResponse(client.push.$get()),
	enablePush: (json: Json<typeof client.push.$put>) => parseResponse(client.push.$put({ json })),
	disablePush: () => parseResponse(client.push.$delete()),
	/** The mail agent's answer to the conversation so far (src/agent.ts). */
	agent: (json: Json<typeof client.agent.$post>, signal?: AbortSignal) => parseResponse(client.agent.$post({ json }, signal ? { init: { signal } } : undefined)),
	/** Streams incremental assistant and tool messages live over SSE from POST /api/agent. */
	agentStream: async (json: Json<typeof client.agent.$post>, onEvent: (event: AgentStreamEvent) => void, signal?: AbortSignal): Promise<void> => {
		const res = await fetch("/api/agent", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
			body: JSON.stringify(json),
			signal,
		});
		if (!res.ok) throw new ApiError(await failureMessage(res), res.status);
		if (!res.headers.get("Content-Type")?.includes("text/event-stream") || !res.body) {
			const reply = (await res.json()) as AgentReply;
			for (const message of reply.messages) onEvent({ type: "message", message });
			if (reply.pending) onEvent({ type: "pending", pending: reply.pending });
			onEvent({ type: "done" });
			return;
		}
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			for (let sep = buffer.indexOf("\n\n"); sep !== -1; sep = buffer.indexOf("\n\n")) {
				const frame = buffer.slice(0, sep);
				buffer = buffer.slice(sep + 2);
				for (const line of frame.split("\n")) {
					if (!line.startsWith("data: ")) continue;
					onEvent(JSON.parse(line.slice(6)) as AgentStreamEvent);
				}
			}
		}
	},
	approveAgent: (action: Json<typeof client.agent.approve.$post>["action"], signal?: AbortSignal) =>
		parseResponse(client.agent.approve.$post({ json: { action } }, signal ? { init: { signal } } : undefined)),
	undoAgent: (undo: Json<typeof client.agent.undo.$post>["undo"]) => parseResponse(client.agent.undo.$post({ json: { undo } })),
};

/** First run: prove ownership with a Cloudflare token, then become the first admin (and get signed in). */
export const setupApi = {
	verify: (token: string) => parseResponse(client.setup.verify.$post({ json: { token } })),
	complete: (json: Json<typeof client.setup.complete.$post>) => parseResponse(client.setup.complete.$post({ json })),
	finish: (token: string) => parseResponse(client.setup.finish.$post({ json: { token } })),
};

const admin = client.admin;

export const adminApi = {
	directory: () => parseResponse(admin.directory.$get()),
	/** Checked against this install, then saved encrypted; Cloudflare calls below use it. */
	saveToken: (token: string) => parseResponse(admin["cloudflare-token"].$put({ json: { token } })),
	forgetToken: () => parseResponse(admin["cloudflare-token"].$delete()),
	zones: () => parseResponse(admin.zones.$get()),
	addDomain: (zoneId: string) => parseResponse(admin.domains.$post({ json: { zoneId } })),
	runStep: (domain: string, step: StepId, moveMail: boolean) =>
		parseResponse(admin.domains[":domain"].steps[":step"].$post({ param: { domain, step }, json: { moveMail } })),
	setCatchAll: (domain: string, catchAllMailboxId: string | null, hold = false) =>
		parseResponse(admin.domains[":domain"].$patch({ param: { domain }, json: { catchAllMailboxId, hold } })),
	removeDomain: (domain: string) => parseResponse(admin.domains[":domain"].$delete({ param: { domain } })),
	addPerson: (json: Json<typeof admin.people.$post>) => parseResponse(admin.people.$post({ json })),
	removePerson: (id: string) => parseResponse(admin.people[":id"].$delete({ param: { id } })),
	resetPassword: (id: string) => parseResponse(admin.people[":id"]["reset-password"].$post({ param: { id } })),
	restorePerson: (id: string) => parseResponse(admin.people[":id"].restore.$post({ param: { id } })),
	deletePerson: (id: string, archiveId: string) => parseResponse(admin.people[":id"].delete.$post({ param: { id }, json: { archiveId } })),
	addAddress: (json: Json<typeof admin.addresses.$post>) => parseResponse(admin.addresses.$post({ json })),
	// hc puts params into the path as given.
	removeAddress: (address: string) => parseResponse(admin.addresses[":address"].$delete({ param: { address: encodeURIComponent(address) } })),
	/** Mail held for an address not added yet, to these mailboxes. */
	deliverHeld: (address: string, mailboxIds: string[]) =>
		parseResponse(admin.held[":address"].deliver.$post({ param: { address: encodeURIComponent(address) }, json: { mailboxIds } })),
	discardHeld: (address: string) => parseResponse(admin.held[":address"].$delete({ param: { address: encodeURIComponent(address) } })),
	/** An address, or `*@domain` for everyone there (see blockPattern). */
	blockSender: (pattern: string) => parseResponse(admin["blocked-senders"].$post({ json: { pattern } })),
	unblockSender: (pattern: string) => parseResponse(admin["blocked-senders"][":pattern"].$delete({ param: { pattern: encodeURIComponent(pattern) } })),
};

export const messageUrl = (mb: string, messageId: string) => `/api/mailboxes/${mb}/messages/${messageId}`;
/** Failed mail's original, as an .eml download. */
export const failedRawUrl = (mb: string, failedId: string) => `/api/mailboxes/${mb}/failed/${failedId}/raw`;

/** "Jane <jane@x.com>, bob@y.com" → Address[], one per line works too (quoted names containing commas aren't supported). */
export function parseAddressList(input: string): Address[] {
	return input
		.split(/[,;\n]/)
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const m = part.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
			if (m) return m[1] ? { address: m[2]!.trim(), name: m[1].trim() } : { address: m[2]!.trim() };
			return { address: part };
		});
}

export function formatList(list: Address[]): string {
	return list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");
}
