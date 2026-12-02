import { zValidator } from "@hono/zod-validator";
import {
	canMatch,
	escapeMarkdown,
	formatBytes,
	forwardedPart,
	type Label,
	labelChain,
	labelKey,
	type ListCursor,
	type ListPage,
	type LocalRecipient,
	localRecipients,
	type MailboxQuery,
	MAX_UPLOAD_BYTES,
	type MessageBody,
	mergeContacts,
	MAX_LABEL_DEPTH,
	mergeCounts,
	mergeLabels,
	mergePage,
	mergeThrough,
	normalizeAddress,
	parseCursor,
	planAttachments,
	planScope,
	r2Keys,
	type RuleInput,
	type SendAttachmentRef,
	stripSubaddress,
	THROUGH_MAX,
	type ThreadSummary,
	type User,
	withForward,
} from "#shared";
import { noteBody } from "#shared/markdown";
import {
	AgentApproveSchema,
	AgentRequestSchema,
	AgentUndoSchema,
	ComposeSchema,
	CreateLabelSchema,
	JudgeSchema,
	MarkReadSchema,
	MAX_ATTACHMENTS,
	HotkeysSchema,
	MailSettingsSchema,
	ModifyThreadsSchema,
	RuleInputSchema,
	RuleOrderSchema,
	ShareLinkSchema,
	SignatureSchema,
	UpdateLabelSchema,
} from "#shared/schemas";
import { isAPIError } from "better-auth/api";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { DraftSchema } from "#shared/drafts";
import { ImportQuerySchema, MAX_IMPORT_BYTES } from "#shared/import";
import { ProtonAnswerSchema, ProtonJobRefSchema, ProtonStartSchema } from "#shared/proton-export";
import { admin } from "./admin";
import { type Agent, AgentError, approveAction, converse, undoAction } from "./agent";
import { auth, currentUser, endReplacedSession, googleEnabled } from "./auth";
import { CloudflareError } from "./cloudflare";
import { getCustomHotkeys, getSendIdentities, getUserMailboxes, mailboxAccess, mailboxesRestoring, type Reader, resolveRecipient, setCustomHotkeys, setSignature } from "./directory";
import { fileHeaders, proxyImage, renderEmailHtml, serveFile } from "./html";
import { LIVE_USER_HEADER, type Mailbox } from "./mailbox/mailbox";
import { getInstall } from "./settings";
import { setup } from "./setup";
import { draftRoutes } from "./draft-api";
import { pushRoutes } from "./push-api";
import { claimDraft, draftsChanged, finishDraftSend, readDraft, releaseDraft } from "./drafts";
import { importMessage } from "./mail/import";
import { originalHeaders, postOneClick, unsubscribePlan } from "./mail/unsubscribe";

type MailboxStub = DurableObjectStub<Mailbox>;

export type AppEnv = {
	Bindings: Env;
	Variables: { user: User; reader: Reader; mailboxId: string; mailbox: MailboxStub };
};

export const app = new Hono<AppEnv>().basePath("/api");

app.onError((err, c) => {
	// Worded for people already: a Cloudflare API refusal, or Better Auth turning something down.
	if (err instanceof CloudflareError) return c.json({ error: err.message }, 400);
	if (isAPIError(err)) return Response.json({ error: err.message }, { status: err.statusCode });
	console.error(JSON.stringify({ msg: "unhandled", path: c.req.path, error: String(err), stack: err.stack }));
	return c.json({ error: "Internal error" }, 500);
});

// ─── Auth ───────────────────────────────────────────────────────────────────

// Better Auth's own endpoints: sign-in, the OAuth callback, sign-out, session, admin. It checks origins itself.
app.on(["GET", "POST"], "/auth/*", async (c) => {
	const res = await (await auth(c.req.raw)).handler(c.req.raw);
	if (!res.headers.getSetCookie().some((cookie) => cookie.includes("session_token"))) return res;
	await endReplacedSession(c.req.raw, res);
	// Signing in or out empties this site's browser cache: nothing kept for one account, including anything cached
	// before mail was sent `no-store`, is served to the next.
	const cleared = new Response(res.body, res);
	cleared.headers.set("Clear-Site-Data", '"cache"');
	return cleared;
});

// ─── Views across mailboxes ─────────────────────────────────────────────────
// Lists, search, and counts span every mailbox the user belongs to. `?in=a@x.com,b@y.com`
// narrows them to some of the user's addresses. Everything else stays mailbox-scoped below.

const PAGE = 50;
/** While an admin restores the mailbox to an earlier time (worker/restore.ts), it's out of use. */
const RESTORING = "This mailbox is being restored to an earlier time. Try again in a few minutes.";
/** Enough to find anyone by typing, small enough to send whole so matching needs no round trip. */
const CONTACTS = 1000;

const ScopeQuery = z.object({ in: z.string().optional() });
/**
 * `cursor` is a previous page's `next`; without one (or with a malformed one) a list starts at the top. `through`
 * rereads a list already loaded, down to its last thread, in one request. The app only ever sends one it was given,
 * so a malformed one is an error rather than the top.
 */
const PageQuery = ScopeQuery.extend({
	cursor: z.string().optional().transform(parseCursor),
	through: z
		.string()
		.transform((value, ctx) => {
			const cursor = parseCursor(value);
			if (!cursor) ctx.addIssue("Malformed through");
			return cursor ?? z.NEVER;
		})
		.optional(),
});
const onePlace = (q: { cursor?: ListCursor; through?: ListCursor }) => !(q.cursor && q.through);
const ThreadsQuery = PageQuery.extend({ label: z.string().default("inbox") }).refine(onePlace, "Send cursor or through, not both");
const SearchQuery = PageQuery.extend({ q: z.string().trim().default("") }).refine(onePlace, "Send cursor or through, not both");

async function planRequest(c: Context<AppEnv>, scope = ""): Promise<MailboxQuery[]> {
	const mailboxes = await getUserMailboxes(c.env.DIRECTORY, c.var.reader);
	const selected = scope.split(",").map(normalizeAddress).filter(Boolean);
	return planScope(
		mailboxes.map((m) => ({ id: m.id, addresses: m.addresses.map((a) => a.address) })),
		selected,
	);
}

/** What a mailbox needs to take on these labels (Mailbox.addLabelDefs()). */
const defs = (labels: Label[]) => labels.map(({ key, name, parent, color }) => ({ key, name, parent, color }));

/**
 * Each of the user's mailboxes with its labels, for changing a label in every one that has it. Null while one is being
 * restored, which would undo the change.
 */
async function labelsByMailbox(c: Context<AppEnv>, scope?: string) {
	const queries = (await planRequest(c, scope)).filter(canMatch);
	if ((await mailboxesRestoring(c.env.DIRECTORY, queries.map((q) => q.mailboxId), Date.now())).length > 0) return null;
	return Promise.all(
		queries.map(async (q) => {
			const stub = c.env.MAILBOX.getByName(q.mailboxId);
			return { stub, labels: await stub.labels() };
		}),
	);
}

/**
 * Puts in the mailbox the labels a rule files into that only the user's other mailboxes have, with the labels they go
 * inside, as ModifyThreadsSchema's `define` does for mail: the rule editor offers all of their labels.
 */
async function defineRuleLabels(c: Context<AppEnv>, actions: RuleInput["actions"]) {
	const keys = actions.flatMap((a) => (a.do === "label" ? [a.label] : []));
	if (keys.length === 0) return;
	const own = new Set((await c.var.mailbox.labels()).map((l) => l.key));
	const missing = keys.filter((k) => !own.has(k));
	if (missing.length === 0) return;
	const lists = await Promise.all((await planRequest(c)).map((q) => c.env.MAILBOX.getByName(q.mailboxId).labels()));
	const labels = mergeLabels(lists);
	const chains = missing.flatMap((k) => labelChain(labels, k));
	if (chains.length > 0) await c.var.mailbox.addLabelDefs(defs(chains));
}

/**
 * A new label, in the mailboxes of the addresses in `scope` (all of them without one), with the labels it goes inside.
 * Another mailbox takes it on when mail there gets it (ModifyThreadsSchema's `define`). Says why when it can't.
 */
async function addLabel(c: Context<AppEnv>, scope: string | undefined, { name, parent, color }: z.output<typeof CreateLabelSchema>) {
	type Refused = { error: string; status: 400 | 404 | 409 | 503 };
	const [all, targets] = await Promise.all([labelsByMailbox(c), labelsByMailbox(c, scope)]);
	if (!all || !targets) return { error: RESTORING, status: 503 } satisfies Refused;
	if (targets.length === 0) return { error: "None of these addresses has a mailbox", status: 400 } satisfies Refused;
	const labels = mergeLabels(all.map((m) => m.labels));
	const chain = parent === null ? [] : labelChain(labels, parent);
	if (parent !== null && chain.length === 0) return { error: "There's no such label to put it in", status: 404 } satisfies Refused;
	if (chain.length >= MAX_LABEL_DEPTH) return { error: `Labels go at most ${MAX_LABEL_DEPTH} deep`, status: 409 } satisfies Refused;
	if (labels.some((l) => l.parent === parent && l.name.toLowerCase() === name.toLowerCase())) {
		return { error: `There's already a label called “${name}” there`, status: 409 } satisfies Refused;
	}
	const key = labelKey([...chain.map((l) => l.name), name], new Set(labels.map((l) => l.key)));
	const label = { key, name, parent, color };
	await Promise.all(targets.map((m) => m.stub.addLabelDefs([...defs(chain), label])));
	return label;
}

/** Who the mail agent acts for (worker/agent.ts): the signed-in person, with what they can do here. */
async function agentFor(c: Context<AppEnv>): Promise<Agent> {
	return {
		env: c.env,
		reader: c.var.reader,
		user: c.var.user,
		models: c.env.AI,
		mailboxes: await getUserMailboxes(c.env.DIRECTORY, c.var.reader),
		createLabel: async ({ name, parent }) => {
			const added = await addLabel(c, undefined, { name, parent, color: null });
			return "error" in added ? { error: added.error } : added;
		},
		notifyDrafts: (mailboxId) => draftsChanged(c, mailboxId),
	};
}

/** A page of threads from every mailbox the request can match, each tagged with where it lives. With `through`, every thread down to it. */
async function readPage(
	c: Context<AppEnv>,
	scope: string | undefined,
	{ cursor, through }: { cursor?: ListCursor; through?: ListCursor },
	read: (stub: MailboxStub, q: MailboxQuery, page: ListPage) => Promise<ThreadSummary[]>,
) {
	const page: ListPage = through ? { through, limit: THROUGH_MAX + 1 } : { before: cursor, limit: PAGE + 1 };
	const queries = (await planRequest(c, scope)).filter(canMatch);
	const lists = await Promise.all(
		queries.map(async (q) => (await read(c.env.MAILBOX.getByName(q.mailboxId), q, page)).map((t) => ({ ...t, mailboxId: q.mailboxId }))),
	);
	return through ? mergeThrough(lists, through, THROUGH_MAX) : mergePage(lists, PAGE);
}

const views = new Hono<AppEnv>()
	.delete("/trash", zValidator("query", ScopeQuery), async (c) => {
		const queries = (await planRequest(c, c.req.valid("query").in)).filter(canMatch);
		// None while one is out of use: the mailbox's own hold covers only a restore under way, not one left unfinished.
		if ((await mailboxesRestoring(c.env.DIRECTORY, queries.map((q) => q.mailboxId), Date.now())).length > 0) return c.json({ error: RESTORING }, 503);
		// Each mailbox commits independently. Retrying after a partial failure is safe.
		let deleted = 0;
		for (const q of queries) {
			const result = await c.env.MAILBOX.getByName(q.mailboxId).deleteTrash({ addresses: q.addresses });
			if (result.restoring) return c.json({ error: RESTORING }, 503);
			if (result.blocked) return c.json({ error: "Mail is still queued or sending. Undo the send or wait for it to finish, then try again." }, 409);
			deleted += result.deleted;
		}
		return c.json({ deleted });
	})

	.get("/threads", zValidator("query", ThreadsQuery), async (c) => {
		const { label, in: scope, ...place } = c.req.valid("query");
		return c.json(await readPage(c, scope, place, (stub, q, page) => stub.listThreads({ label, ...page, addresses: q.addresses })));
	})

	.get("/search", zValidator("query", SearchQuery), async (c) => {
		const { q: query, in: scope, ...place } = c.req.valid("query");
		if (!query) return c.json({ threads: [], next: null });
		return c.json(await readPage(c, scope, place, (stub, q, page) => stub.search({ query, ...page, addresses: q.addresses })));
	})

	// Every mailbox, not just matching ones: per-address unread counts cover all of the user's addresses.
	.get("/counts", zValidator("query", ScopeQuery), async (c) => {
		const queries = await planRequest(c, c.req.valid("query").in);
		const parts = await Promise.all(queries.map((q) => c.env.MAILBOX.getByName(q.mailboxId).counts({ addresses: q.addresses })));
		return c.json(mergeCounts(parts));
	})

	/** Inbound mail the queue gave up parsing, newest first, from every mailbox the request can match. */
	.get("/failed", zValidator("query", ScopeQuery), async (c) => {
		const queries = (await planRequest(c, c.req.valid("query").in)).filter(canMatch);
		const lists = await Promise.all(
			queries.map(async (q) => (await c.env.MAILBOX.getByName(q.mailboxId).listFailed({ addresses: q.addresses })).map((m) => ({ ...m, mailboxId: q.mailboxId }))),
		);
		return c.json({ failed: lists.flat().sort((a, b) => b.receivedAt - a.receivedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)) });
	})

	/** The labels of every mailbox the user belongs to, as one list (mergeLabels()). */
	.get("/labels", async (c) => {
		const queries = await planRequest(c);
		const lists = await Promise.all(queries.map((q) => c.env.MAILBOX.getByName(q.mailboxId).labels()));
		return c.json({ labels: mergeLabels(lists) });
	})

	/** A new label, in the mailboxes of the addresses in view (addLabel()). */
	.post("/labels", zValidator("query", ScopeQuery), zValidator("json", CreateLabelSchema), async (c) => {
		const added = await addLabel(c, c.req.valid("query").in, c.req.valid("json"));
		return "error" in added ? c.json({ error: added.error }, added.status) : c.json(added, 201);
	})

	/** Changes a label in every mailbox of the user's that has it, putting the label it moves into there too. */
	.patch("/labels/:key", zValidator("json", UpdateLabelSchema), async (c) => {
		const key = c.req.param("key");
		const change = c.req.valid("json");
		const mailboxes = await labelsByMailbox(c);
		if (!mailboxes) return c.json({ error: RESTORING }, 503);
		const holding = mailboxes.filter((m) => m.labels.some((l) => l.key === key));
		if (holding.length === 0) return c.json({ error: "Not found" }, 404);
		const into = change.parent ? labelChain(mergeLabels(mailboxes.map((m) => m.labels)), change.parent) : [];
		if (change.parent && into.length === 0) return c.json({ error: "There's no such label to put it in" }, 404);
		// One at a time, so a mailbox that refuses (two labels can't share a name there) stops the rest from changing.
		for (const m of holding) {
			if (change.parent && !m.labels.some((l) => l.key === change.parent)) await m.stub.addLabelDefs(defs(into));
			const refused = await m.stub.updateLabel(key, change);
			if (refused) return c.json(refused, 409);
		}
		return c.body(null, 204);
	})

	/** Takes a label off all mail in every mailbox of the user's that has it, and deletes it. */
	.delete("/labels/:key", async (c) => {
		const key = c.req.param("key");
		const mailboxes = await labelsByMailbox(c);
		if (!mailboxes) return c.json({ error: RESTORING }, 503);
		const deleted = await Promise.all(mailboxes.map((m) => m.stub.deleteLabel(key)));
		return deleted.includes(true) ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
	})

	/** Everyone the user's mailboxes have written to or heard from, best first, for the composer to suggest. */
	.get("/contacts", async (c) => {
		const queries = await planRequest(c);
		const lists = await Promise.all(queries.map((q) => c.env.MAILBOX.getByName(q.mailboxId).contacts(CONTACTS)));
		return c.json({ contacts: mergeContacts(lists, CONTACTS) });
	})

	/**
	 * The mail agent's answer to the conversation so far, which the app keeps and sends whole. It acts as the person, and
	 * what needs their approval comes back as `pending`, not done. Streams SSE events when `Accept: text/event-stream`
	 * is requested so tool progress appears live in the panel.
	 */
	.post("/agent", zValidator("json", AgentRequestSchema), async (c) => {
		const agent = await agentFor(c);
		const body = c.req.valid("json");
		if (c.req.header("Accept")?.includes("text/event-stream")) {
			const encoder = new TextEncoder();
			const stream = new ReadableStream({
				async start(controller) {
					const send = (event: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
					try {
						await converse(agent, body, send);
						send({ type: "done" });
					} catch (error) {
						send({ type: "error", error: error instanceof AgentError ? error.message : "Internal error" });
					} finally {
						controller.close();
					}
				},
			});
			return new Response(stream, {
				headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
			});
		}
		try {
			return c.json(await converse(agent, body));
		} catch (error) {
			if (error instanceof AgentError) return c.json({ error: error.message }, 502);
			throw error;
		}
	})

	/** Does what the agent asked to and the person approved, checked again first. The app then asks the agent to go on. */
	.post("/agent/approve", zValidator("json", AgentApproveSchema), async (c) => c.json({ message: await approveAction(await agentFor(c), c.req.valid("json").action) }))

	/** Reverts a reversible mutation (modify_threads or mark_read) using its captured per-message deltas. */
	.post("/agent/undo", zValidator("json", AgentUndoSchema), async (c) => {
		const result = await undoAction(await agentFor(c), c.req.valid("json").undo);
		return "error" in result ? c.json({ error: result.error }, 409) : c.json(result);
	});

// ─── Mailbox-scoped routes ──────────────────────────────────────────────────

/** The identity this mailbox sends `from` as, if it may. */
async function sendIdentity(c: Context<AppEnv>, from: string) {
	const identities = await getSendIdentities(c.env.DIRECTORY, c.var.mailboxId);
	return identities.find((i) => i.address === normalizeAddress(from));
}

/** A short burst cap no human hits, so automation can't queue mail or uploads unboundedly. A daily quota is still a gap. */
async function outboundBurst(c: Context<AppEnv>, kind: "send" | "upload") {
	const { success } = await c.env.OUTBOUND_LIMIT_30_PER_60S.limit({ key: `${c.var.user.id}:${kind}` });
	if (success) return null;
	c.header("Retry-After", "60");
	return c.json({ error: `Too many ${kind === "send" ? "sends" : "uploads"}. Try again in a minute.` }, 429);
}

/** Of these normalized recipients, the ones a send from `from` delivers by itself (see localRecipients()). */
async function localTo(c: Context<AppEnv>, from: string, recipients: string[]): Promise<LocalRecipient[]> {
	const routed = await Promise.all(
		recipients.map(async (address) => ({ address, route: await resolveRecipient(c.env.DIRECTORY, [from], address) })),
	);
	return localRecipients(routed, c.var.mailboxId);
}

const protonImport = (c: Context<AppEnv>) => c.env.PROTON_IMPORT.getByName(c.var.mailboxId);

const mb = new Hono<AppEnv>()
	.use("*", async (c, next) => {
		const mailboxId = c.req.param("mailboxId");
		const access = mailboxId ? await mailboxAccess(c.env.DIRECTORY, c.var.reader, mailboxId, Date.now()) : null;
		if (!mailboxId || !access) return c.json({ error: "Not found" }, 404);
		// So nothing done in it meanwhile is lost to the rewind. A request already past here meets the mailbox's own hold
		// on sends (Mailbox.prepareRestore()).
		if (access === "restoring") {
			c.header("Retry-After", "60");
			return c.json({ error: RESTORING }, 503);
		}
		c.set("mailboxId", mailboxId);
		c.set("mailbox", c.env.MAILBOX.getByName(mailboxId));
		await next();
	})

	.get("/threads/:threadId", async (c) => {
		const detail = await c.var.mailbox.getThread(c.req.param("threadId"));
		return detail ? c.json(detail) : c.json({ error: "Not found" }, 404);
	})

	.delete("/threads/:threadId", async (c) => {
		const result = await c.var.mailbox.deleteTrash({ threadId: c.req.param("threadId") });
		if (result.restoring) return c.json({ error: RESTORING }, 503);
		return result.blocked
			? c.json({ error: "Mail is still queued or sending. Undo the send or wait for it to finish, then try again." }, 409)
			: c.json({ deleted: result.deleted });
	})

	.post("/threads/modify", zValidator("json", ModifyThreadsSchema), async (c) => {
		await c.var.mailbox.modifyThreads(c.req.valid("json"));
		return c.body(null, 204);
	})

	.post("/messages/:messageId/judge", zValidator("json", JudgeSchema), async (c) =>
		(await c.var.mailbox.judgeMessage({ messageId: c.req.param("messageId"), ...c.req.valid("json") }))
			? c.body(null, 204)
			: c.json({ error: "Not found" }, 404),
	)

	.get("/settings", async (c) => c.json(await c.var.mailbox.settings()))

	.patch("/settings", zValidator("json", MailSettingsSchema), async (c) => c.json(await c.var.mailbox.updateSettings(c.req.valid("json"))))

	// ─── Rules (Mailbox.createRule() and on) ─────────────────────────────────────

	.get("/rules", async (c) => c.json({ rules: await c.var.mailbox.rules() }))

	.post("/rules", zValidator("json", RuleInputSchema), async (c) => {
		await defineRuleLabels(c, c.req.valid("json").actions);
		const rule = await c.var.mailbox.createRule(c.req.valid("json"), "user");
		return "error" in rule ? c.json({ error: rule.error }, 409) : c.json(rule, 201);
	})

	.put("/rules/:ruleId", zValidator("json", RuleInputSchema), async (c) => {
		await defineRuleLabels(c, c.req.valid("json").actions);
		const rule = await c.var.mailbox.updateRule(c.req.param("ruleId"), c.req.valid("json"));
		if (!rule) return c.json({ error: "Not found" }, 404);
		return "error" in rule ? c.json({ error: rule.error }, 409) : c.json(rule);
	})

	.delete("/rules/:ruleId", async (c) => ((await c.var.mailbox.deleteRule(c.req.param("ruleId"))) ? c.body(null, 204) : c.json({ error: "Not found" }, 404)))

	/** Every rule's id, in the order they're to run. */
	.post("/rules/order", zValidator("json", RuleOrderSchema), async (c) =>
		(await c.var.mailbox.reorderRules(c.req.valid("json").ids)) ? c.body(null, 204) : c.json({ error: "The rules changed meanwhile. Reload and try again." }, 409),
	)

	/** What a rule being written would match of the mail here, before it's saved. */
	.post("/rules/preview", zValidator("json", RuleInputSchema), async (c) => c.json(await c.var.mailbox.previewRule(c.req.valid("json"))))

	/** Files the mail already here that a saved rule matches. */
	.post("/rules/:ruleId/apply", async (c) => {
		const result = await c.var.mailbox.applyRule(c.req.param("ruleId"));
		if (!result) return c.json({ error: "Not found" }, 404);
		return "error" in result ? c.json({ error: result.error }, 409) : c.json(result);
	})

	.post("/threads/read", zValidator("json", MarkReadSchema), async (c) => {
		await c.var.mailbox.markRead(c.req.valid("json"));
		return c.body(null, 204);
	})

	.get("/messages/:messageId/body", async (c) => {
		const messageId = c.req.param("messageId");
		const blobs = await c.var.mailbox.getMessageBlobs(messageId);
		if (!blobs?.htmlKey) return c.json({ error: "Not found" }, 404);
		const obj = await c.env.MAIL.get(blobs.htmlKey);
		if (!obj) return c.json({ error: "Not found" }, 404);
		const base = `/api/mailboxes/${c.var.mailboxId}/messages/${messageId}/attachments`;
		return renderEmailHtml(obj.body, {
			attachments: blobs.attachments,
			attachmentUrl: (id) => `${base}/${id}`,
			remoteUrl: (url) => `/api/remote-image?url=${encodeURIComponent(url)}`,
			blockTrackers: c.req.query("images") !== "1",
			origin: new URL(c.req.url).origin,
		});
	})

	// The optional name is ignored; it's there so viewers (Chrome's PDF viewer, "Save video as…") show and save it.
	.get("/messages/:messageId/attachments/:attachmentId/:filename?", async (c) => {
		const blobs = await c.var.mailbox.getMessageBlobs(c.req.param("messageId"));
		const att = blobs?.attachments.find((a) => a.id === c.req.param("attachmentId"));
		const file = att && (await serveFile(c.env.MAIL, att.r2Key, c.req.raw, fileHeaders(att, c.req.query("download") === "1")));
		return file || c.json({ error: "Not found" }, 404);
	})

	/** Stops or resumes sharing a file that was sent as a download link. */
	.patch("/messages/:messageId/attachments/:attachmentId", zValidator("json", ShareLinkSchema), async (c) => {
		const { messageId, attachmentId } = c.req.param();
		const ok = await c.var.mailbox.setLinkShared(messageId, attachmentId, c.req.valid("json").shared);
		return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
	})

	/**
	 * Takes the address received mail came to off its list, the way its List-Unsubscribe header offers: the list's
	 * one-click POST (RFC 8058), else mail to the list from that address (RFC 2369), else the list's page, which the
	 * browser opens for the person to finish on.
	 */
	.post("/messages/:messageId/unsubscribe", async (c) => {
		const messageId = c.req.param("messageId");
		const source = await c.var.mailbox.unsubscribeSource(messageId);
		const headers = source && (await originalHeaders(c.env.MAIL, source.rawKey));
		const plan = headers && unsubscribePlan(headers);
		if (!source || !plan) return c.json({ error: "This message doesn't say how to unsubscribe" }, 404);
		if (plan.oneClick && (await postOneClick(plan.oneClick))) return c.json({ done: "one-click" as const });

		const address = stripSubaddress(source.envelopeTo).base;
		const identity = plan.mail && (await sendIdentity(c, address));
		if (plan.mail && identity) {
			const recipients = plan.mail.to;
			const local = await localTo(c, identity.address, recipients);
			const queued = await c.var.mailbox.enqueueSend({
				// One per message, so asking twice sends it once.
				id: `unsubscribe-${messageId}`,
				mailboxId: c.var.mailboxId,
				senderId: c.var.user.id,
				from: { address: identity.address, name: identity.displayName ?? c.var.user.name },
				to: recipients.map((a) => ({ address: a })),
				cc: [],
				bcc: [],
				subject: plan.mail.subject,
				// As the list wrote it, which can be a token: markdown would take `*` or `_` in it for formatting.
				markdown: escapeMarkdown(plan.mail.body),
				attachments: [],
				links: [],
				linkBase: `${new URL(c.req.url).origin}/f/${c.var.mailboxId}/`,
				delayMs: 0,
				localRecipients: local,
				localOnly: local.length === recipients.length,
				automatic: true,
			});
			if (!("refused" in queued)) return c.json({ done: "mail" as const });
			if (queued.refused === "restoring") return c.json({ error: RESTORING }, 503);
		}
		if (plan.page) return c.json({ page: plan.page });
		return c.json({ error: plan.mail ? `The list takes requests by mail, and this mailbox can't send as ${address}` : "The list didn't take the request. Try again later." }, 502);
	})

	.get("/messages/:messageId/raw", async (c) => {
		const messageId = c.req.param("messageId");
		const blobs = await c.var.mailbox.getMessageBlobs(messageId);
		const obj = blobs?.rawKey ? await c.env.MAIL.get(blobs.rawKey) : null;
		return obj ? original(obj, messageId) : c.json({ error: "Not found" }, 404);
	})

	/** Queues failed mail to be parsed again. It leaves Failed once it's delivered. */
	.post("/failed/:failedId/retry", async (c) => {
		return (await c.var.mailbox.retryFailed(c.req.param("failedId"))) ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
	})

	.delete("/failed/:failedId", async (c) => {
		return (await c.var.mailbox.deleteFailed(c.req.param("failedId"))) ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
	})

	/** The original of failed mail, to open somewhere else. */
	.get("/failed/:failedId/raw", async (c) => {
		const failedId = c.req.param("failedId");
		const key = await c.var.mailbox.failedRawKey(failedId);
		const obj = key ? await c.env.MAIL.get(key) : null;
		return obj ? original(obj, failedId) : c.json({ error: "Not found" }, 404);
	})

	/**
	 * One message imported from another provider: the raw message as the body, where it was there in the query. It's
	 * parsed from the inbound queue, so it shows up shortly after. The same file imported again is the same message.
	 */
	.post("/import", zValidator("query", ImportQuerySchema), async (c) => {
		const length = Number(c.req.header("Content-Length") ?? 0);
		if (!length) return c.json({ error: "Content-Length required" }, 411);
		const tooBig = () => c.json({ error: `Messages over ${formatBytes(MAX_IMPORT_BYTES)} can't be imported` }, 413);
		if (length > MAX_IMPORT_BYTES) return tooBig();
		const limited = await c.env.IMPORT_LIMIT_60_PER_60S.limit({ key: c.var.user.id });
		if (!limited.success) return c.json({ error: "Too many imported messages at once. Wait a minute, then keep going." }, 429);
		const raw = new Uint8Array(await c.req.arrayBuffer());
		if (raw.byteLength > MAX_IMPORT_BYTES) return tooBig();
		const result = await importMessage(c.env, c.var.mailboxId, raw, c.req.valid("query"));
		return "refused" in result ? c.json({ error: result.refused }, 422) : c.json(result, 202);
	})

	// ─── Importing from Proton on the server (worker/proton-import.ts) ───────────
	// One import per mailbox. Only whoever started it sees Proton's questions, answers them, or stops it.

	.get("/proton-import", async (c) => c.json({ job: await protonImport(c).status(c.var.user.id) }))

	/** Signs in to Proton and starts exporting. The password goes to the export tool's container and nowhere else. */
	.post("/proton-import", zValidator("json", ProtonStartSchema), async (c) => {
		const { login, password } = c.req.valid("json");
		const result = await protonImport(c).start({ userId: c.var.user.id, mailboxId: c.var.mailboxId, login, password });
		return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result, 202);
	})

	.post("/proton-import/answer", zValidator("json", ProtonAnswerSchema), async (c) => {
		const { job, prompt, value } = c.req.valid("json");
		const result = await protonImport(c).answer(c.var.user.id, job, { prompt, value });
		return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
	})

	.post("/proton-import/cancel", zValidator("json", ProtonJobRefSchema), async (c) => {
		const result = await protonImport(c).cancel(c.var.user.id, c.req.valid("json").job);
		return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
	})

	/** Clears a finished import from the page. */
	.delete("/proton-import", zValidator("query", ProtonJobRefSchema), async (c) => {
		const result = await protonImport(c).dismiss(c.var.user.id, c.req.valid("query").job);
		return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
	})

	/** Composer attachment upload: raw body, filename in X-Filename (URI-encoded). Whatever doesn't fit in the message goes as a link. */
	.post("/uploads", async (c) => {
		const limited = await outboundBurst(c, "upload");
		if (limited) return limited;
		const length = Number(c.req.header("Content-Length") ?? 0);
		if (!length) return c.json({ error: "Content-Length required" }, 411);
		if (length > MAX_UPLOAD_BYTES) return c.json({ error: `Files are limited to ${formatBytes(MAX_UPLOAD_BYTES)}` }, 413);
		const body = c.req.raw.body;
		if (!body) return c.json({ error: "Empty body" }, 400);

		const filename = decodeURIComponent(c.req.header("X-Filename") ?? "attachment").slice(0, 255);
		const contentType = c.req.header("Content-Type") || "application/octet-stream";
		const r2Key = r2Keys.draftFile(c.var.mailboxId, c.var.user.id, crypto.randomUUID());
		// Register before object I/O: a failed/abandoned upload still has retryable cleanup work.
		await c.env.DIRECTORY.prepare(`INSERT INTO draft_files (r2_key, mailbox_id, user_id, created_at) VALUES (?1, ?2, ?3, ?4)`)
			.bind(r2Key, c.var.mailboxId, c.var.user.id, Date.now()).run();
		const obj = await c.env.MAIL.put(r2Key, body, { httpMetadata: { contentType }, customMetadata: { filename } });
		const ref: SendAttachmentRef = { r2Key, filename, contentType, size: obj.size };
		return c.json(ref, 201);
	})

	.post("/send", zValidator("json", ComposeSchema), async (c) => {
		const limited = await outboundBurst(c, "send");
		if (limited) return limited;
		const req = c.req.valid("json");
		const db = c.env.DIRECTORY;
		const userId = c.var.user.id;
		let saved = req.draft ? await readDraft(db, userId, req.draft.id) : null;
		if (req.draft) {
			if (!saved || saved.mailbox_id !== c.var.mailboxId || saved.revision !== req.draft.revision || saved.state === "deleted") {
				return c.json({ error: "This draft changed on another device or was discarded" }, 409);
			}
			if (saved.state === "sent" && saved.queued) return c.json(QueuedSchema.parse(JSON.parse(saved.queued)), 202);
			if (saved.state === "sending" && saved.send_id) {
				const queued = await c.var.mailbox.queuedSend(saved.send_id);
				if (queued) {
					await finishDraftSend(db, userId, saved.id, saved.send_id, queued);
					return c.json(queued, 202);
				}
			}
			const content = DraftSchema.parse(JSON.parse(saved.content));
			const fields = { from: req.from, to: req.to, cc: req.cc, bcc: req.bcc, subject: req.subject, text: req.text, attachments: req.attachments, replyToMessageId: req.replyToMessageId };
			const expected = { from: content.from, to: content.to, cc: content.cc, bcc: content.bcc, subject: content.subject, text: content.text, attachments: content.attachments, replyToMessageId: content.replyToMessageId };
			if (JSON.stringify(fields) !== JSON.stringify(expected) || req.forward?.messageId !== content.forward?.message.id
				|| JSON.stringify(req.forward?.attachmentIds) !== JSON.stringify(content.forward?.files.map((f) => f.id))) {
				return c.json({ error: "Save your latest edits before sending" }, 409);
			}
		}

		const identity = await sendIdentity(c, req.from);
		if (!identity) return c.json({ error: `This mailbox can't send as ${req.from}` }, 403);

		// Only this mailbox's own uploads, with sizes taken from R2 rather than the client.
		const uploadPrefix = r2Keys.upload(c.var.mailboxId, "");
		const attachments: SendAttachmentRef[] = [];
		for (const a of req.attachments) {
			const draftPrefix = r2Keys.draftFile(c.var.mailboxId, userId, "");
			if (!a.r2Key.startsWith(uploadPrefix) && !a.r2Key.startsWith(draftPrefix)) return c.json({ error: "Unknown attachment" }, 400);
			const head = await c.env.MAIL.head(a.r2Key);
			if (!head) return c.json({ error: `Attachment expired: ${a.filename}` }, 400);
			attachments.push({ ...a, size: head.size });
		}

		// A forward carries the original below the note, with the files picked from it and the images its HTML shows.
		let forward: MessageBody | undefined;
		const embedded: SendAttachmentRef[] = [];
		if (req.forward) {
			const original = await c.var.mailbox.getMessage(req.forward.messageId);
			if (!original) return c.json({ error: "The message to forward is gone" }, 404);
			const files = original.blobs.attachments;
			if (req.forward.attachmentIds.some((id) => !files.some((a) => a.id === id && !a.inline))) return c.json({ error: "Unknown attachment" }, 400);
			const kept = new Set(req.forward.attachmentIds);
			const html = original.blobs.htmlKey ? ((await (await c.env.MAIL.get(original.blobs.htmlKey))?.text()) ?? null) : null;
			const cids = html?.toLowerCase() ?? "";
			for (const a of files) {
				// The renderer resolves cid: against every part, whatever its disposition, so the HTML can show a listed file too.
				const shown = a.contentId !== null && cids.includes(`cid:${a.contentId.toLowerCase()}`);
				if (!(a.inline ? shown : kept.has(a.id))) continue;
				// A message keeps its files in uploads/ until its send copies them out and deletes the uploads, which would break this forward.
				if (a.r2Key.startsWith(uploadPrefix)) return c.json({ error: "Its files are still being sent. Try again in a moment." }, 409);
				const ref = { r2Key: a.r2Key, filename: a.filename, contentType: a.contentType, size: a.size };
				if (a.contentId && shown) embedded.push({ ...ref, contentId: a.contentId });
				else attachments.push(ref);
			}
			forward = forwardedPart({ ...original.message, html }, req.forward.timeZone);
		}

		const linkBase = `${new URL(c.req.url).origin}/f/${c.var.mailboxId}/`;
		const note = noteBody(req.text);
		const body = forward ? withForward(note, forward) : note;
		const embeddedBytes = embedded.reduce((n, a) => n + a.size, 0);
		const { attached, linked, fits } = planAttachments(attachments, body, linkBase, embeddedBytes);
		if (!fits) return c.json({ error: "Message is too long to send" }, 413);
		// The schema counts uploads and kept files; a forward's images add parts that can't become links.
		if (attached.length + embedded.length > MAX_ATTACHMENTS) {
			return c.json({ error: `At most ${MAX_ATTACHMENTS} attachments, counting the forwarded message's images` }, 400);
		}

		const recipients = [...new Set([...req.to, ...req.cc, ...req.bcc].map((a) => normalizeAddress(a.address)))];
		const local = await localTo(c, identity.address, recipients);

		// Freeze the revision before queueing. A crash leaves a recoverable send intent, retried with the same id.
		if (req.draft) {
			// One id per revision: a retry of this send keeps it, while a draft changed since (by a restore, say) is a new send.
			saved = await claimDraft(db, userId, req.draft.id, req.draft.revision, `draft-${req.draft.id}-${req.draft.revision}`);
			if (!saved) return c.json({ error: "This draft changed on another device or was discarded" }, 409);
		}
		const queued = await c.var.mailbox.enqueueSend({
			id: saved?.send_id ?? undefined,
			mailboxId: c.var.mailboxId,
			senderId: userId,
			from: { address: identity.address, name: identity.displayName ?? c.var.user.name },
			to: req.to,
			cc: req.cc,
			bcc: req.bcc,
			subject: req.subject,
			markdown: req.text,
			parentMessageId: req.replyToMessageId ?? req.forward?.messageId,
			forward,
			attachments: [...attached, ...embedded],
			links: linked,
			linkBase,
			delayMs: req.delaySeconds * 1000,
			localRecipients: local,
			localOnly: local.length === recipients.length,
		});
		if ("refused" in queued) {
			if (saved?.send_id) await releaseDraft(db, userId, saved.id, saved.send_id);
			if (queued.refused === "gone") return c.json({ error: "The message to forward is gone" }, 404);
			return c.json({ error: queued.refused === "restoring" ? RESTORING : "A restore put this draft back. Check it, then send it again." }, 409);
		}
		if (saved?.send_id) {
			await finishDraftSend(db, userId, saved.id, saved.send_id, queued);
			draftsChanged(c, saved.mailbox_id);
		}
		return c.json(queued, 202);
	})

	.post("/outbox/:messageId/cancel", async (c) => {
		const cancelled = await c.var.mailbox.cancelSend(c.req.param("messageId"));
		return cancelled ? c.body(null, 204) : c.json({ error: "Already sent" }, 409);
	})

	/** Sends a failed or bounced message again, to whoever it didn't reach. The sender is checked again first. */
	.post("/messages/:messageId/retry", async (c) => {
		const messageId = c.req.param("messageId");
		const target = await c.var.mailbox.retryTarget(messageId);
		if (!target) return c.json({ error: "Nothing to retry" }, 409);
		const identity = await sendIdentity(c, target.from);
		if (!identity) return c.json({ error: `This mailbox can't send as ${target.from}` }, 403);
		const local = await localTo(c, identity.address, target.recipients);
		const queued = await c.var.mailbox.retrySend(messageId, local, c.var.user.id);
		if (queued === "restoring") return c.json({ error: RESTORING }, 409);
		return queued ? c.body(null, 204) : c.json({ error: "Nothing to retry" }, 409);
	})

	/** Live updates: the WebSocket terminates in the Mailbox DO (hibernatable). */
	.get("/live", async (c) => {
		if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "Expected WebSocket" }, 426);
		const headers = new Headers(c.req.raw.headers);
		headers.set(LIVE_USER_HEADER, c.var.user.id);
		return c.var.mailbox.fetch(new Request(c.req.raw, { headers }));
	});

// ─── What the app calls ─────────────────────────────────────────────────────

const routes = app
	// Session cookies ride along on any request to this origin, so refuse ones another origin started
	// (form posts, WebSocket upgrades). Browsers always send Origin on those; same-origin GETs may omit it.
	.use(async (c, next) => {
		const origin = c.req.header("Origin");
		if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "Cross-origin request refused" }, 403);
		await next();
	})

	/** What the app needs before anyone signs in: whether to show /setup, and which sign-in options exist. */
	.get("/config", async (c) => {
		const install = await getInstall(c.env.DIRECTORY);
		return c.json({ setupRequired: !install || Boolean(install.setup), google: googleEnabled() });
	})

	.route("/setup", setup)

	.use(async (c, next) => {
		const signedIn = await currentUser(c.req.raw);
		if (!signedIn) return c.json({ error: "Unauthenticated" }, 401);
		c.set("user", signedIn.user);
		c.set("reader", { userId: signedIn.user.id, sessionId: signedIn.sessionId });
		await next();
		// Everything past sign-in is someone's mail or settings, which the browser mustn't keep for whoever uses it next.
		// A WebSocket upgrade has nothing to cache, so it's passed through untouched.
		if (c.res.status !== 101) c.header("Cache-Control", "no-store");
		for (const cookie of signedIn.cookies) c.res.headers.append("Set-Cookie", cookie);
	})

	.route("/admin", admin)

	.get("/me", async (c) => {
		const user = c.var.user;
		const [mailboxes, hotkeys] = await Promise.all([getUserMailboxes(c.env.DIRECTORY, c.var.reader), getCustomHotkeys(c.env.DIRECTORY, c.var.reader)]);
		return c.json({ user, mailboxes, hotkeys });
	})

	/** Your rebound shortcuts, all of them, replacing what was saved. /me returns them, so every device gets them. */
	.put("/hotkeys", zValidator("json", HotkeysSchema), async (c) => {
		await setCustomHotkeys(c.env.DIRECTORY, c.var.reader, c.req.valid("json").hotkeys);
		return c.body(null, 204);
	})

	/** Your signature for one of the addresses you send as. /me returns them. */
	.put("/signatures", zValidator("json", SignatureSchema), async (c) => {
		const { text } = c.req.valid("json");
		const address = normalizeAddress(c.req.valid("json").address);
		const mailboxes = await getUserMailboxes(c.env.DIRECTORY, c.var.reader);
		if (!mailboxes.some((m) => m.addresses.some((a) => a.address === address && a.canSend))) return c.json({ error: `You can't send as ${address}` }, 403);
		return c.json({ signature: await setSignature(c.env.DIRECTORY, c.var.reader, address, text) });
	})

	/** A remote image in an email, fetched for the reader so the sender never sees their address (renderEmailHtml()). */
	.get("/remote-image", (c) => proxyImage(c.req.query("url")))

	.route("/", views)
	.route("/drafts", draftRoutes)
	.route("/push", pushRoutes)
	.route("/mailboxes/:mailboxId", mb);

/** Every route the app calls, for its typed client (src/api.ts). */
export type AppType = typeof routes;

app.all("*", (c) => c.json({ error: "Not found" }, 404));

const QueuedSchema = z.object({ id: z.string(), threadId: z.string(), sendAt: z.number() });

/** A raw message as an .eml download. */
function original(obj: R2ObjectBody, id: string): Response {
	return new Response(obj.body, {
		headers: {
			"Content-Type": "message/rfc822",
			"Content-Disposition": `attachment; filename="${id}.eml"`,
			"X-Content-Type-Options": "nosniff",
		},
	});
}
