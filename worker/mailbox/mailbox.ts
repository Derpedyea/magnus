import { DurableObject } from "cloudflare:workers";
import {
	type Address,
	type AddressFilter,
	type AgentUndoDelta,
	ALL_MAIL,
	type AttachmentMeta,
	buildReferences,
	type Contact,
	type Counts,
	type DeliveryEventInput,
	type DeliveryStatus,
	ensureAngleBrackets,
	type FailedMail,
	type InboundJob,
	type IngestInput,
	isOwnLabel,
	isValidAddress,
	isValidMessageId,
	type Label,
	type LabelChange,
	type LabelColor,
	type LabelDef,
	type ListCursor,
	type ListPage,
	LIVE_RECHECK,
	type MailCheck,
	type MailHeader,
	type MailSettings,
	type MailboxAnalysis,
	type LiveEvent,
	type LocalRecipient,
	type MessageBlobs,
	type MessageDetail,
	makeSnippet,
	matchConditions,
	MAX_AI_RULES,
	MAX_LABEL_DEPTH,
	MAX_RULES,
	newLinkToken,
	normalizeAddress,
	normalizeSubject,
	offersUnsubscribe,
	r2Keys,
	replyParents,
	RETRYABLE,
	type Rule,
	type RuleAction,
	type RuleFacts,
	type RuleHit,
	type RuleInput,
	type RulePreview,
	type SendAttachmentRef,
	type SendInput,
	type SenderCheck,
	type SendQueued,
	type StoredAttachment,
	stripSubaddress,
	SYSTEM_LABELS,
	THROUGH_MAX,
	type ThreadDetail,
	type ThreadSummary,
	ulid,
	ulidTime,
	type Verdict,
	withForward,
} from "#shared";
import { importLabelChain } from "#shared/import";
import { noteBody } from "#shared/markdown";
import { isRevokedSend, mailboxInUse, mailboxState, outboxSendAccess } from "../directory";
import { retryAddressing } from "./retry";
import { MIGRATIONS } from "./schema";

const SUBJECT_FALLBACK_WINDOW_MS = 30 * 24 * 3600 * 1000;
const MAX_SEND_ATTEMPTS = 8;
/** How soon R2 objects it wouldn't delete are tried again. */
const TRASH_RETRY_MS = 60_000;
/** Keys in trash no message has any more. A forward sends from the original's keys, so one can outlive its message. */
const DELETABLE_TRASH = `SELECT r2_key FROM trash t WHERE NOT EXISTS (SELECT 1 FROM attachments a WHERE a.r2_key = t.r2_key)`;
const OUTBOX_BATCH = 10;
const MAX_PARTICIPANTS = 12;
/**
 * Longer than the inbound queue keeps a message: 10 tries to parse it, then up to 10 more to list it under Failed, at
 * most an hour apart (worker/mail/inbound.ts, wrangler.jsonc).
 */
export const INGEST_WINDOW_MS = 24 * 3600 * 1000;
/** How long a restore holds its mailbox against another (worker/restore.ts): long past any restore, in case one dies. */
export const RESTORE_LEASE_MS = 10 * 60_000;

/** Failed mail listed at once. counts() has the total. */
const FAILED_LIMIT = 200;
/** Threads a release of held mail names in its live event, at most (judgeAddresses()). */
const MAX_RELEASED_THREADS = 100;
/** Message ids per holding() call when a deleted mailbox asks the others what they still hold. */
const HOLDING_BATCH = 10_000;
/** Inbound mail a rule is tried on, or applied to, at most, newest first (previewRule()). */
const RULE_SCAN = 1000;
/** Characters of each body ruleScan() reads, at most. */
const RULE_SCAN_TEXT = 100_000;
/** Messages applyRule() files per transaction. */
const RULE_BATCH = 100;
/** A socket is authorized once, when it opens. After this long it has to reconnect, which checks the sign-in again. */
const SOCKET_MS = 5 * 60 * 1000;
/** Who opened a live socket. Set by the Worker after it checks the sign-in; nothing else can reach the object. */
export const LIVE_USER_HEADER = "X-Magnus-User";
/** What each live socket keeps: when it has to recheck its sign-in, and whose it is, for notifyUser(). */
interface SocketTag {
	expires: number;
	userId: string | null;
}

/** Error codes worth retrying: Email Sending's, and R2 failing to keep an upload (E_STORAGE). Everything else is a permanent failure. */
const TRANSIENT_SEND_ERRORS = new Set(["E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR", "E_DELIVERY_FAILED", "E_STORAGE"]);

/** What applying a restore did: outbox messages it failed, and links it stopped. */
export interface RestoreApplied {
	held: number;
	linksStopped: number;
}

/** Why enqueueSend() didn't queue a send. */
export interface SendRefused {
	refused: "gone" | "restoring" | "revoked";
}

/** A message waiting in the outbox, which a restore would take away or hold (prepareRestore()). */
export interface Waiting {
	subject: string;
	recipients: string[];
	sendAt: number;
}

interface OutboxPayload {
	from: Address;
	to: Address[];
	cc: Address[];
	bcc: Address[];
	subject: string;
	text: string;
	html?: string;
	headers: Record<string, string>;
	attachments: StoredAttachment[];
	// Optional so rows queued before local delivery existed still go out through Email Sending.
	localRecipients?: LocalRecipient[];
	localOnly?: boolean;
	/** Who queued it (SendInput.senderId). Rows queued before it was recorded can't be re-authorized, and fail closed. */
	senderId?: string;
}

type Row = Record<string, SqlStorageValue>;

interface ThreadRow extends Row {
	id: string;
	subject: string;
	snippet: string;
	last_message_at: number;
	participants: string;
	message_count: number;
	unread_count: number;
	labels: string;
	addresses: string;
}

interface MessageRow extends Row {
	id: string;
	thread_id: string;
	direction: "in" | "out";
	message_id_header: string | null;
	in_reply_to: string;
	refs: string;
	from_json: string;
	to_json: string;
	cc_json: string;
	bcc_json: string;
	reply_to_json: string;
	subject: string;
	date: number;
	text_body: string | null;
	html_key: string | null;
	raw_key: string | null;
	body_digest: string | null;
	is_read: number;
	auth_json: string | null;
	verdict_json: string | null;
	sender: string | null;
	delivery_status: DeliveryStatus | null;
	delivery_detail: string | null;
	headers_json: string | null;
	imported_source: "upload" | "proton" | null;
	labels: string;
}

interface ContactRow extends Row, Contact {}

interface LabelRow extends Row {
	key: string;
	name: string;
	parent: string | null;
	color: LabelColor | null;
	position: number;
	hidden: number;
}

interface RuleRow extends Row {
	id: string;
	position: number;
	json: string;
	created_by: Rule["createdBy"];
	created_at: number;
	updated_at: number;
}

interface RuleRunRow extends Row {
	message_id: string;
	rule_id: string;
	rule_name: string;
	reason: string | null;
}

interface RuleFactsRow extends Row {
	id: string;
	thread_id: string;
	envelope_to: string;
	from_json: string;
	to_json: string;
	cc_json: string;
	subject: string;
	text_body: string | null;
	sender: string | null;
	headers_json: string | null;
	attached: number;
}

interface FailedRow extends Row {
	id: string;
	raw_key: string;
	envelope_from: string;
	envelope_to: string;
	subaddress: string | null;
	raw_size: number;
	received_at: number;
	error: string | null;
	failed_at: number;
	retried_at: number | null;
	imported: string | null;
}

interface RetryRow extends Row {
	thread_id: string;
	from_json: string;
	to_json: string;
	cc_json: string;
	bcc_json: string;
	subject: string;
	text_body: string | null;
	in_reply_to: string;
	refs: string;
	provider_message_id: string | null;
	delivery_status: DeliveryStatus | null;
	/** JSON array of the recipients whose servers refused it. */
	refused: string;
}

/** A message to send again, addressed to just the recipients it goes to this time. */
interface Retry {
	row: RetryRow;
	from: Address;
	to: Address[];
	cc: Address[];
	bcc: Address[];
	/** Normalized. */
	recipients: Set<string>;
}

interface AttachmentRow extends Row {
	id: string;
	message_id: string;
	filename: string;
	content_type: string;
	size: number;
	content_id: string | null;
	inline: number;
	r2_key: string;
	link_token: string | null;
	link_stopped: number;
}

const THREAD_SELECT = `
	SELECT t.id, t.subject, t.snippet, t.last_message_at, t.participants,
		(SELECT count(*) FROM messages m WHERE m.thread_id = t.id) AS message_count,
		(SELECT count(*) FROM messages m WHERE m.thread_id = t.id AND m.is_read = 0) AS unread_count,
		(SELECT json_group_array(DISTINCT l.label) FROM messages m
			JOIN message_labels l ON l.message_id = m.id WHERE m.thread_id = t.id) AS labels,
		(SELECT json_group_array(DISTINCT a.address) FROM messages m
			JOIN message_addresses a ON a.message_id = m.id WHERE m.thread_id = t.id) AS addresses
	FROM threads t`;

/** Predicate on message alias `m`: NULL = any message, else a JSON array of addresses it must belong to. */
const IN_ADDRESSES = (param: string) =>
	`(${param} IS NULL OR EXISTS (SELECT 1 FROM message_addresses a
		WHERE a.message_id = m.id AND a.address IN (SELECT value FROM json_each(${param}))))`;
const addressParam = (filter: AddressFilter) => (filter.addresses ? JSON.stringify(filter.addresses) : null);
/** The key in `param` and the keys of every label inside it, at any depth: what a label's view lists. */
const SUBTREE = (param: string) =>
	`WITH RECURSIVE sub(key, depth) AS (SELECT ${param}, 1 UNION SELECT l.key, sub.depth + 1 FROM labels l JOIN sub ON l.parent = sub.key WHERE sub.depth < ${MAX_LABEL_DEPTH})
	 SELECT key FROM sub`;
/**
 * Predicate on thread alias `t`: `label`'s view lists it, its key read from `param`. One of its messages carries the label, or
 * one inside it, and belongs to the filtered addresses (?2); All mail is everything but Spam and Trash.
 */
const IN_LABEL = (param: string, label: string, extra = "") =>
	label === ALL_MAIL
		? `EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id${extra} AND ${IN_ADDRESSES("?2")} AND NOT EXISTS (
				SELECT 1 FROM message_labels l WHERE l.message_id = m.id AND l.label IN ('trash', 'spam')))`
		: `EXISTS (SELECT 1 FROM messages m JOIN message_labels l ON l.message_id = m.id
				WHERE m.thread_id = t.id AND l.label IN (${SUBTREE(param)})${extra} AND ${IN_ADDRESSES("?2")})`;
/** Where a label goes last among those inside the label in `param` (NULL for the top). */
const LAST_POSITION = (param: string) => `(SELECT coalesce(max(position), 0) + 1 FROM labels WHERE parent IS ${param})`;
/** IN_ADDRESSES for the failed table, whose rows carry the one address they were delivered to. */
const FAILED_IN_ADDRESSES = (param: string) =>
	`(${param} IS NULL OR address IN (SELECT value FROM json_each(${param}))
		OR EXISTS (SELECT 1 FROM json_each(imported, '$.addresses') i WHERE i.value IN (SELECT value FROM json_each(${param}))))`;

/** Ids an imported message answers that ingest() points at its thread, so a huge References header stays cheap. */
const MAX_NAMED_IDS = 64;

/** What a message answers, each once: the first it names (its In-Reply-To) and the newest, at most MAX_NAMED_IDS. */
function namedIds(input: Pick<IngestInput, "inReplyTo" | "references">): string[] {
	const ids = [...new Set([...input.inReplyTo, ...input.references])];
	return ids.length <= MAX_NAMED_IDS ? ids : [...ids.slice(0, 1), ...ids.slice(1 - MAX_NAMED_IDS)];
}

/** Predicate on deliveries alias `d`: the recipient's server refused the message, so a retry sends to them. */
const REFUSED = `d.status IN (${[...RETRYABLE].map((s) => `'${s}'`).join(", ")})`;

/**
 * One instance per mailbox (name = mailbox id from the D1 directory).
 * Holds every message's metadata, threads, labels, search index, and the outbox.
 * Bodies and attachments live in R2; this object stores their keys.
 */
export class Mailbox extends DurableObject<Env> {
	private readonly sql: SqlStorage;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		// Heartbeats from the web client are answered without waking the object.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		ctx.blockConcurrencyWhile(async () => this.migrate());
	}

	private migrate(): void {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		const row = this.sql.exec<{ value: string }>(`SELECT value FROM _meta WHERE key = 'schema_version'`).toArray()[0];
		const applied = row ? Number(row.value) : 0;
		for (let i = applied; i < MIGRATIONS.length; i++) {
			this.ctx.storage.transactionSync(() => {
				this.sql.exec(MIGRATIONS[i]!);
				this.sql.exec(
					`INSERT INTO _meta (key, value) VALUES ('schema_version', ?1)
					 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
					String(i + 1),
				);
			});
		}
	}

	// ─── Live updates ───────────────────────────────────────────────────────

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket", { status: 426 });
		}
		const pair = new WebSocketPair();
		this.ctx.acceptWebSocket(pair[1]);
		pair[1].serializeAttachment({ expires: Date.now() + SOCKET_MS, userId: request.headers.get(LIVE_USER_HEADER) } satisfies SocketTag);
		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		ws.close(code, "closing");
	}

	/** Tells one person's open tabs about something only they see, like their drafts. */
	async notifyUser(userId: string, event: LiveEvent): Promise<void> {
		this.broadcast(event, userId);
	}

	/** A socket past its time gets LIVE_RECHECK and a close instead, so a suspended or removed person stops hearing. */
	private broadcast(event: LiveEvent, userId?: string): void {
		const data = JSON.stringify(event);
		const now = Date.now();
		for (const ws of this.ctx.getWebSockets()) {
			const tag = ws.deserializeAttachment() as SocketTag | null;
			if (userId !== undefined && tag?.userId !== userId) continue;
			try {
				if (tag && tag.expires > now) {
					ws.send(data);
				} else {
					ws.send(LIVE_RECHECK);
					ws.close(1000, "Sign-in check due");
				}
			} catch {
				// Socket already closing; the runtime cleans it up.
			}
		}
	}

	/**
	 * Asks the directory something the outbox needs to know before it sends. Undefined if it can't answer: nothing may
	 * send, and the alarm asks again in a minute, since Cloudflare stops retrying an alarm that keeps failing and nothing
	 * else would wake the outbox.
	 */
	private async askDirectory<T>(question: () => Promise<T>): Promise<{ answer: T } | undefined> {
		try {
			return { answer: await question() };
		} catch (error) {
			console.error(JSON.stringify({ msg: "outbox waiting on the directory", error: String(error) }));
			await this.ctx.storage.setAlarm(Date.now() + TRASH_RETRY_MS);
			return undefined;
		}
	}

	/**
	 * Whether this queued send may go now. Undefined means the directory couldn't say, "undone" that Undo took it out of
	 * the outbox while asking, false that the message has been permanently failed, true that it may proceed.
	 */
	private async reauthorizeSend(messageId: string, threadId: string, payload: OutboxPayload, senderId: string): Promise<boolean | "undone" | undefined> {
		const access = await this.askDirectory(() => outboxSendAccess(this.env.DIRECTORY, this.mailboxId(), senderId, payload.from.address));
		if (!access) return undefined;
		if (!this.inOutbox(messageId)) return "undone";
		const { user, member, identity } = access.answer;
		if (user && member && identity) return true;
		const detail = !member
			? "Not sent: whoever sent it had left this mailbox when it was due."
			: !user
				? "Not sent: whoever sent it was suspended or no longer in Magnus when it was due."
				: `Not sent: this mailbox could no longer send as ${payload.from.address} when it was due.`;
		this.finishSend(messageId, threadId, { status: "failed", detail });
		return false;
	}

	/**
	 * Applies the directory's latest restore of this mailbox, if it hasn't been (applyRestore()). Asked here, by the
	 * object itself, so the answer comes after any restart into a restore. Throws if the directory can't say.
	 */
	private async applyLatestRestore(): Promise<void> {
		const state = await mailboxState(this.env.DIRECTORY, this.mailboxId());
		if (state?.restoreId) this.applyRestore(state.restoreId, state.restoringUntil);
	}

	// ─── Restoring to an earlier time ───────────────────────────────────────
	// Cloudflare keeps 30 days of this object's storage and can put it back as it was at any moment in them (point-in-time
	// recovery). worker/restore.ts calls these in turn. The directory names the restore (mailboxes.restore_id) before
	// it happens, and this object marks its state as from before it (restore_pending:<id>), so a restarted object can tell
	// which state it's in: anything still pending is from before, and anything not is restored. A restored state is
	// applied (applyRestore()) before it sends, queues a send, or serves a file by link, whichever comes first. From the
	// moment it's prepared until it's done, the restore refuses new sends (restoring()), in both states: one queued before
	// the restart would be lost to it, and one after could be a draft the restore is about to put back.

	/**
	 * Checks the moment can be restored to, and marks the state as from before this restore. Returns the bookmark to
	 * restore: Cloudflare's name for that moment, which compares as a string, earlier first. `bookmark` is one a restore
	 * returned for undoing it; otherwise it's the one for `at`. Returns what's waiting to send instead, if anything is,
	 * leaving the state unmarked: the restore would take away whatever was queued since that moment, unsent, and hold the
	 * rest. From then until `until` (its lease's end), nothing joins the outbox (restoring()).
	 */
	async prepareRestore(at: number, bookmark: string | null, restoreId: string, until: number): Promise<{ bookmark: string; current: string } | { waiting: Waiting[] }> {
		// One that rewound but failed before it was applied is applied now, or this attempt's mark would make its state look
		// like one from before a restore, never to be applied.
		await this.applyLatestRestore();
		// Throws for a time over 30 days ago.
		const target = bookmark ?? (await this.pointInTime().getBookmarkForTime(at));
		// The mark has to come after the state restored, or the restored state would carry it and seem unrestored. The
		// current bookmark undoes the restore should arming it fail without saying so.
		const current = await this.pointInTime().getCurrentBookmark();
		if (target > current) throw new Error("A restore can't go forward in time");
		// Nothing awaits from here to the marks, so nothing can join the outbox between the two.
		const waiting = this.sql
			.exec<{ subject: string; recipients: string; send_at: number }>(
				`SELECT m.subject, o.send_at,
					(SELECT json_group_array(json_extract(p.value, '$.address')) FROM (
						SELECT value FROM json_each(m.to_json) UNION ALL SELECT value FROM json_each(m.cc_json) UNION ALL SELECT value FROM json_each(m.bcc_json)
					) p) AS recipients
				 FROM outbox o JOIN messages m ON m.id = o.message_id ORDER BY o.send_at`,
			)
			.toArray()
			.map((row): Waiting => ({ subject: row.subject, recipients: JSON.parse(row.recipients), sendAt: row.send_at }));
		if (waiting.length > 0) return { waiting };
		// One mark per attempt, so a retry leaves the mark of one that failed before rewinding, which D1 may still name.
		this.sql.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES (?1, '1')`, `restore_pending:${restoreId}`);
		// One armed by an attempt that never restarted takes effect at the next start whatever this one does, so the hold
		// stays indefinite.
		this.fence(restoreId, this.hold()?.until === null ? null : until);
		return { bookmark: target, current };
	}

	/** Whether a restore under way refuses new sends, and R2 deletions it could need back (fence()). */
	private restoring(): boolean {
		const hold = this.hold();
		return hold !== null && (hold.until === null || hold.until > Date.now());
	}

	private hold(): { id: string; until: number | null } | null {
		const raw = this.meta("restore_fence");
		return raw === undefined ? null : JSON.parse(raw);
	}

	/**
	 * Refuses new sends for this restore until `until`, or with null until the restart that takes the state back to
	 * before this was written. Replaces any other restore's.
	 */
	private fence(restoreId: string, until: number | null): void {
		this.sql.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES ('restore_fence', ?1)`, JSON.stringify({ id: restoreId, until }));
	}

	/**
	 * Sets the bookmark to come back to on the next start. Returns one for undoing it: the moment just before. Nothing
	 * changes until the object restarts, which restart() does at once (and Cloudflare could at any time).
	 */
	async armRestore(bookmark: string, restoreId: string): Promise<string> {
		const undo = await this.pointInTime().onNextSessionRestoreBookmark(bookmark);
		// Armed, it takes effect at the next start however long that takes, lease or no lease, so sends are refused till
		// then. The rewind takes this away with everything else since the moment restored to.
		this.fence(restoreId, null);
		return undo;
	}

	/** Cloudflare's recovery API. Local development has none ("not supported in local development"); tests stand one in. */
	protected pointInTime(): Pick<DurableObjectStorage, "getBookmarkForTime" | "getCurrentBookmark" | "onNextSessionRestoreBookmark"> {
		return this.ctx.storage;
	}

	/** Restarts the object, so a restore armed takes effect. Its caller sees an error: the object resets mid-call. */
	async restart(): Promise<void> {
		this.ctx.abort("Restarting into a restore");
	}

	/**
	 * In the restarted object: applies the restore, refusing sends until endRestore() or `until` (its lease's end), and
	 * sets the alarm again for what's left. Null if this is still the state from before (it didn't restart).
	 */
	async finishRestore(restoreId: string, until: number): Promise<RestoreApplied | null> {
		if (this.meta(`restore_pending:${restoreId}`)) return null;
		const applied = this.applyRestore(restoreId, until);
		await this.scheduleOutbox();
		return applied;
	}

	/**
	 * In the restored object, once the directory has put back the drafts the restore caught mid-send: refuses every send
	 * the directory has revoked (revoked_sends), since this mailbox has no record of them and a retry could send one
	 * twice, then lets sends through again. Kept here too so the refusal is in the same transaction as the insert.
	 */
	async endRestore(restoreId: string, revoked: string[]): Promise<void> {
		this.ctx.storage.transactionSync(() => {
			for (const id of revoked) this.sql.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES (?1, '1')`, `revoked_send:${id}`);
			if (this.hold()?.id === restoreId) this.sql.exec(`DELETE FROM _meta WHERE key = 'restore_fence'`);
		});
	}

	/**
	 * Fails every outbox message a restore brought back and stops every file it shares by link, once per restore: since
	 * the moment restored to, each message may have gone out, and each link may have been stopped, and nothing here can
	 * tell which. A state from before the restore (still pending) is left alone. Sends stay refused until `until`, the
	 * restore's lease's end, if it still holds the mailbox. Returns what it did, or did before.
	 */
	private applyRestore(restoreId: string, until: number | null): RestoreApplied {
		const applied = this.meta("restore_applied");
		if (applied === restoreId) {
			return { held: Number(this.meta("restore_held") ?? 0), linksStopped: Number(this.meta("restore_links_stopped") ?? 0) };
		}
		if (this.meta(`restore_pending:${restoreId}`)) return { held: 0, linksStopped: 0 };
		// Older than one this state has applied: the directory was put back to before a later restore (docs/RESTORE.md),
		// and nothing here was. Restore ids are ULIDs, so a later one sorts after.
		if (applied !== undefined && restoreId < applied) return { held: 0, linksStopped: 0 };
		const rows = this.sql.exec<{ message_id: string; thread_id: string }>(`SELECT o.message_id, m.thread_id FROM outbox o JOIN messages m ON m.id = o.message_id`).toArray();
		const detail = "Not sent: the mailbox was restored to before it went out, so it may have gone already. Send it again only if it didn't.";
		for (const row of rows) this.finishSend(row.message_id, row.thread_id, { status: "failed", detail });
		const linksStopped = this.sql.exec(`UPDATE attachments SET link_stopped = 1 WHERE link_token IS NOT NULL AND link_stopped = 0 RETURNING id`).toArray().length;
		this.sql.exec(
			`INSERT OR REPLACE INTO _meta (key, value) VALUES ('restore_applied', ?1), ('restore_held', ?2), ('restore_links_stopped', ?3)`,
			restoreId,
			String(rows.length),
			String(linksStopped),
		);
		// Whatever hold the state was restored with is another restore's.
		if (until === null) this.sql.exec(`DELETE FROM _meta WHERE key = 'restore_fence'`);
		else this.fence(restoreId, until);
		return { held: rows.length, linksStopped };
	}

	/**
	 * Until when some mailbox may still take in again, from originals under raw/, mail its latest restore took from it
	 * (replayMail() in worker/restore.ts): its lease, then the inbound queue's retries. Till then it doesn't hold that
	 * mail, so its answer to holding() can't tell whether an original is still needed. Asked after those answers: a
	 * restore names itself here before it rewinds, so one that rewound a mailbox before it answered shows. Whole rows
	 * (SELECT *), so a directory not yet migrated has no restore_id: nothing restored.
	 */
	private async replayingUntil(): Promise<number> {
		const { results } = await this.env.DIRECTORY.prepare(`SELECT * FROM mailboxes`).all<Record<string, unknown>>();
		const now = Date.now();
		const until = results.flatMap((m) => [
			typeof m.restore_id === "string" ? ulidTime(m.restore_id) + RESTORE_LEASE_MS + INGEST_WINDOW_MS : 0,
			// Claimed but not yet named: it may rewind, then take its mail in again, by a day after its lease at the latest.
			typeof m.restoring_until === "number" && m.restoring_until > now ? m.restoring_until + INGEST_WINDOW_MS : 0,
			// Unfinished: restoring again replays, however long it's left. Asked again a day on.
			m.restore_incomplete === 1 ? now + INGEST_WINDOW_MS : 0,
		]);
		return Math.max(0, ...until);
	}

	private meta(key: string): string | undefined {
		return this.sql.exec<{ value: string }>(`SELECT value FROM _meta WHERE key = ?1`, key).toArray()[0]?.value;
	}

	/**
	 * Makes every open tab check its sign-in now rather than at its socket's next check (SOCKET_MS), as when someone in
	 * the mailbox is removed: reconnecting checks who may read it again. The others' tabs swap sockets and stay live.
	 */
	async recheckSockets(): Promise<void> {
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(LIVE_RECHECK);
			} catch {
				// Socket already closing; the close below is all it needs.
			}
			ws.close(1000, "Sign-in check due");
		}
	}

	/** Deletes everything this mailbox holds: its R2 objects, then its own storage. The directory rows go first. */
	async destroy(): Promise<void> {
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) return;
		// Preserve pending mail cleanup too. A failed check or delete leaves storage and this alarm for a retry.
		await this.ctx.storage.setAlarm(Date.now() + TRASH_RETRY_MS);
		this.sql.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES ('destroying', '1')`);
		await this.deleteOriginals();
		for (const prefix of [r2Keys.mailbox(mailboxId), r2Keys.upload(mailboxId, "")]) {
			let cursor: string | undefined;
			do {
				const page = await this.env.MAIL.list({ prefix, cursor });
				if (page.objects.length > 0) await this.env.MAIL.delete(page.objects.map((o) => o.key));
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		}
		for (const ws of this.ctx.getWebSockets()) ws.close(1000, "mailbox deleted");
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.deleteAlarm();
	}

	/**
	 * An original under raw/ is shared by every mailbox its message was delivered to, so it goes only once no mailbox
	 * left in the directory holds that message. A recent one may still be queued for another mailbox; it stays if the
	 * copy's `mailboxes` names one that's left, or if the copy predates `mailboxes` and can't say.
	 */
	private async deleteOriginals(): Promise<void> {
		const rows = this.sql
			.exec<{ id: string; raw_key: string; received_at: number }>(
				`SELECT id, raw_key, received_at FROM messages WHERE raw_key IS NOT NULL
				 UNION SELECT id, raw_key, received_at FROM deleted_messages WHERE raw_key IS NOT NULL
				 UNION SELECT id, raw_key, received_at FROM failed`,
			)
			.toArray();
		const { results } = await this.env.DIRECTORY.prepare(`SELECT id FROM mailboxes`).all<{ id: string }>();
		const others = new Set(results.map((r) => r.id));
		const held = new Set<string>();
		for (let i = 0; i < rows.length; i += HOLDING_BATCH) {
			const ids = rows.slice(i, i + HOLDING_BATCH).map((r) => r.id);
			const lists = await Promise.all([...others].map((id) => this.env.MAILBOX.getByName(id).holding(ids)));
			for (const id of lists.flat()) held.add(id);
		}
		const replay = await this.replayingUntil();
		if (replay > Date.now()) {
			// Tried again then, by this alarm, and by whatever asked for the deletion.
			await this.ctx.storage.setAlarm(replay);
			throw new Error(`Waiting until ${new Date(replay).toISOString()} for a restored mailbox to take its mail in again`);
		}

		const recent = Date.now() - INGEST_WINDOW_MS;
		const orphans: string[] = [];
		for (const row of rows) {
			if (held.has(row.id)) continue;
			if (row.received_at > recent) {
				const head = await this.env.MAIL.head(row.raw_key);
				const due = head?.customMetadata?.mailboxes?.split(",");
				if (head && (!due || due.some((id) => others.has(id)))) continue;
			}
			orphans.push(row.raw_key);
		}
		for (let i = 0; i < orphans.length; i += 1000) await this.env.MAIL.delete(orphans.slice(i, i + 1000));
	}

	/**
	 * Which of these messages this mailbox has, under Failed, or deleted for good: what a restore's replay mustn't queue
	 * again (ingest() would drop one deleted for good anyway, but only after the queue and a parse).
	 */
	async known(messageIds: string[]): Promise<string[]> {
		return this.sql
			.exec<{ id: string }>(
				`SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?1))
				 UNION SELECT id FROM failed WHERE id IN (SELECT value FROM json_each(?1))
				 UNION SELECT id FROM deleted_messages WHERE id IN (SELECT value FROM json_each(?1))`,
				JSON.stringify(messageIds),
			)
			.toArray()
			.map((r) => r.id);
	}

	/**
	 * Which of these messages this mailbox has, under Failed too, for a mailbox deleting them to check before it removes
	 * their originals.
	 */
	async holding(messageIds: string[]): Promise<string[]> {
		return this.sql
			.exec<{ id: string }>(
				`SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?1))
				 UNION SELECT id FROM failed WHERE id IN (SELECT value FROM json_each(?1))`,
				JSON.stringify(messageIds),
			)
			.toArray()
			.map((r) => r.id);
	}

	// ─── Inbound ────────────────────────────────────────────────────────────

	/** `inbox`: this delivery put new mail in the inbox, rather than in Spam or onto a copy already here. */
	async ingest(input: IngestInput): Promise<{ threadId: string; duplicate: boolean; inbox: boolean } | { deleted: true }> {
		if (this.sql.exec(`SELECT 1 FROM _meta WHERE key = 'destroying'`).toArray().length > 0) return { deleted: true };
		if (this.sql.exec(`SELECT 1 FROM deleted_messages WHERE id = ?1`, input.id).toArray().length > 0) {
			// The parser may already have rewritten these objects before it reached the tombstone.
			// Arm recovery before recording cleanup, so a crash cannot strand those bytes.
			await this.ctx.storage.setAlarm(Date.now());
			const renamed = this.ctx.storage.transactionSync(() => {
				if (input.htmlKey) this.queueTrash(input.htmlKey);
				for (const a of input.attachments) this.queueTrash(a.r2Key);
				this.sql.exec(`UPDATE deleted_messages SET raw_key = ?2 WHERE id = ?1`, input.id, input.rawKey);
				// A copy an earlier import dropped for the one already here can still name its labels.
				return this.nameImported(input, false);
			});
			if (renamed) this.broadcast({ type: "labels.changed" });
			await this.emptyTrash();
			await this.scheduleOutbox();
			return { deleted: true };
		}
		const existing = this.sql.exec<{ thread_id: string }>(`SELECT thread_id FROM messages WHERE id = ?1`, input.id).toArray()[0];
		if (existing) {
			if (this.ctx.storage.transactionSync(() => this.nameImported(input, false))) this.broadcast({ type: "labels.changed" });
			this.clearFailed(input.id);
			return { threadId: existing.thread_id, duplicate: true, inbox: false };
		}

		// Imported mail goes where it was at the provider it came from, and isn't judged here.
		const judged = input.imported ? null : this.judge(input.sender, input.check);
		const place = judged ? placeFor(judged, this.mailSettings()) : null;
		const labels = place ? [place, ...input.labels] : input.labels;
		// Its banner names the setting only when the setting is why it's in Spam, not after someone moves it there.
		const verdict = judged?.kind === "checked" && judged.category === "outreach" && place === "spam" ? { ...judged, bySetting: true as const } : judged;

		// Same message delivered twice to this mailbox (e.g. sent to two of our addresses,
		// or our own outbound copy coming back): keep one copy, merge labels.
		if (input.messageIdHeader) {
			const twin = this.sql
				.exec<{ id: string; thread_id: string; direction: "in" | "out" }>(
					`SELECT id, thread_id, direction FROM messages
					 WHERE (message_id_header = ?1 OR provider_message_id = ?1)
					   AND (direction = 'out' OR body_digest = ?2 OR (?3 = 1 AND body_digest IS NULL))
					 LIMIT 1`,
					input.messageIdHeader,
					input.bodyDigest,
					input.imported ? 1 : 0,
				)
				.toArray()[0];
			if (twin && input.imported) {
				// An import leaves mail already here as it is, and keeps none of what parsing its copy stored, original included.
				// Its id is tombstoned like deleted mail's, so importing the same file once the mail here is deleted for good
				// doesn't bring it back.
				await this.ctx.storage.setAlarm(Date.now());
				const renamed = this.ctx.storage.transactionSync(() => {
					for (const key of [input.rawKey, ...(input.htmlKey ? [input.htmlKey] : []), ...input.attachments.map((a) => a.r2Key)]) this.queueTrash(key);
					this.sql.exec(`INSERT OR IGNORE INTO deleted_messages (id, raw_key, received_at) VALUES (?1, NULL, ?2)`, input.id, input.receivedAt);
					return this.nameImported(input, false);
				});
				if (renamed) this.broadcast({ type: "labels.changed" });
				this.clearFailed(input.id);
				await this.emptyTrash();
				await this.scheduleOutbox();
				return { threadId: twin.thread_id, duplicate: true, inbox: false };
			}
			if (twin) {
				// Our own mail came back because it was sent to us too: it arrives like local delivery would leave it. A copy
				// that came in before keeps where its verdict put it, since this one's could disagree. Whatever parsing this
				// duplicate wrote is cleaned first, with the alarm armed before the commit as deleted mail's cleanup is.
				await this.ctx.storage.setAlarm(Date.now());
				this.ctx.storage.transactionSync(() => {
					this.queueCopyTrash(input);
					this.addLabels([twin.id], twin.direction === "out" ? ["inbox", ...input.labels] : input.labels);
					this.addAddress(twin.id, stripSubaddress(input.envelopeTo).base);
					this.clearFailed(input.id);
				});
				this.broadcast({ type: "threads.changed", threadIds: [twin.thread_id] });
				await this.emptyTrash();
				await this.scheduleOutbox();
				return { threadId: twin.thread_id, duplicate: true, inbox: false };
			}
		}

		const snippet = makeSnippet(input.text);
		// Threads of held mail that imported sent mail lets in, writing to its senders (recordContacts()).
		let released: string[] = [];
		const delivered = this.ctx.storage.transactionSync(() => {
			const threadId =
				this.findThread(input) ?? this.createThread(input.subject, input.date);
			// Not held after all: a sender whose mail this mailbox already took (they're not new), or a reply in a
			// conversation already in the inbox or one this mailbox wrote in (half a conversation in the Screener would still
			// show in the inbox).
			const held = labels[0] === "screener" && !this.heardFrom(input.sender.verified) && !this.inConversation(threadId);
			const placed = labels[0] === "screener" && !held ? ["inbox", ...labels.slice(1)] : labels;

			const { rowid } = this.sql
				.exec<{ rowid: number }>(
					`INSERT INTO messages (id, thread_id, direction, message_id_header, in_reply_to, refs,
						envelope_from, envelope_to, from_json, to_json, cc_json, reply_to_json, subject, snippet,
						date, received_at, text_body, html_key, raw_key, is_read, auth_json, verdict_json, sender, bcc_json, headers_json, body_digest, imported_source)
					 VALUES (?1, ?2, ?22, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?23, ?19, ?20, ?21, ?24, ?25, ?26, ?27)
					 RETURNING rowid`,
					input.id,
					threadId,
					input.messageIdHeader,
					JSON.stringify(input.inReplyTo),
					JSON.stringify(input.references),
					input.envelopeFrom,
					input.envelopeTo,
					JSON.stringify(input.from),
					JSON.stringify(input.to),
					JSON.stringify(input.cc),
					JSON.stringify(input.replyTo),
					input.subject,
					snippet,
					input.date,
					input.receivedAt,
					input.text,
					input.htmlKey,
					input.rawKey,
					input.auth ? JSON.stringify(input.auth) : null,
					verdict ? JSON.stringify(verdict) : null,
					input.sender.verified,
					input.imported?.sent ? "out" : "in",
					input.imported?.read ? 1 : 0,
					JSON.stringify(input.bcc ?? []),
					JSON.stringify(input.headers),
					input.bodyDigest,
					input.imported?.source ?? null,
				)
				.one();

			this.nameImported(input, true);
			this.addLabels([input.id], placed);
			// Imported mail says which of the mailbox's addresses it belongs to, which can be none.
			const filed = input.imported ? input.imported.addresses : [stripSubaddress(input.envelopeTo).base];
			for (const address of filed) this.addAddress(input.id, address);
			for (const a of input.attachments) this.insertAttachment(input.id, a);
			if (input.messageIdHeader) this.registerRef(input.messageIdHeader, threadId);
			// Imports come in any order, so the ids an imported message answers point here too, for those messages to join it
			// when they come. Only for imports, and not spam: live mail naming an id would let anyone who writes in claim it.
			if (input.imported && !input.labels.includes("spam")) for (const id of namedIds(input)) this.registerRef(id, threadId);
			const bcc = input.bcc ?? [];
			this.indexMessage(rowid, input.subject, input.from, [...input.to, ...input.cc, ...bcc], input.text);
			this.touchThread(threadId, input.date, snippet, [input.from, ...input.to, ...input.cc]);
			// Titled by the message that started it, which an import can bring after its replies. Not for live mail, whose
			// Date anyone can set.
			if (input.imported) {
				this.sql.exec(
					`UPDATE threads SET subject = ?2, subject_key = ?3 WHERE id = ?1
					 AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = ?1 AND id != ?4 AND date <= ?5)`,
					threadId,
					input.subject,
					normalizeSubject(input.subject),
					input.id,
					input.date,
				);
			}
			if (input.imported?.sent) released = this.recordContacts([...input.to, ...input.cc, ...bcc], true, input.date, true);
			else if (!labels.includes("spam")) this.recordContacts([input.from], false, input.date);
			// Delivered by a retry.
			this.sql.exec(`DELETE FROM failed WHERE id = ?1`, input.id);
			// The mailbox's rules file new mail once triage has placed it, and not mail whose sender is forged: a rule for
			// someone's mail mustn't take in mail pretending to be theirs. Who it's from is still learned from where triage
			// put it (above), not where a rule did.
			const ruled = judged !== null && judged.kind !== "spoofed" && this.runRules(input);
			// Where it was placed, not every label it has; a +tag can't add `inbox` (labelFromTag()). A rule that took it out
			// of the inbox, or marked it read, means nobody needs telling. Imported mail is old: it never notifies (push.ts),
			// wherever it goes.
			const waiting = () =>
				this.sql.exec(`SELECT 1 FROM messages m JOIN message_labels l ON l.message_id = m.id AND l.label = 'inbox' WHERE m.id = ?1 AND m.is_read = 0`, input.id).toArray().length > 0;
			return { threadId, inbox: !input.imported && placed[0] === "inbox" && (!ruled || waiting()) };
		});

		this.broadcast({ type: "threads.changed", threadIds: [...new Set([delivered.threadId, ...released])] });
		return { threadId: delivered.threadId, duplicate: false, inbox: delivered.inbox };
	}

	async settings(): Promise<MailSettings> {
		return this.mailSettings();
	}

	/** Changes the settings given, leaving the rest as they are. */
	async updateSettings(change: Partial<MailSettings>): Promise<MailSettings> {
		const next = { ...this.mailSettings(), ...change };
		this.sql.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES ('settings', ?1)`, JSON.stringify(next));
		return next;
	}

	/** Defaults for a mailbox that hasn't changed them. */
	private mailSettings(): MailSettings {
		const stored = this.sql.exec<{ value: string }>(`SELECT value FROM _meta WHERE key = 'settings'`).toArray()[0];
		return { screener: false, outreachToSpam: true, ...(stored ? JSON.parse(stored.value) : {}) };
	}

	/** Whether the queue should have Workers AI check mail from this sender before delivering it (worker/mail/checks.ts). */
	async needsCheck(sender: SenderCheck, messageIdHeader: string | null, ingestId: string, bodyDigest: string): Promise<boolean> {
		// Being deleted: its mail goes nowhere, so it isn't shown to the models either.
		if (this.sql.exec(`SELECT 1 FROM _meta WHERE key = 'destroying'`).toArray().length > 0) return false;
		if (this.alreadyHere(ingestId, messageIdHeader, bodyDigest)) return false;
		return this.judge(sender, null).kind === "unknown";
	}

	/**
	 * Already delivered or deleted (the queue redelivered it), or a second copy of a message, which keeps where the first
	 * went (ingest()): no need to check it again, or show it to a model at all.
	 */
	private alreadyHere(ingestId: string, messageIdHeader: string | null, bodyDigest: string): boolean {
		const known = this.sql.exec(
			`SELECT 1 FROM messages WHERE id = ?1 OR (?2 IS NOT NULL AND (message_id_header = ?2 OR provider_message_id = ?2)
				AND (direction = 'out' OR body_digest = ?3))
			 UNION ALL SELECT 1 FROM deleted_messages WHERE id = ?1 LIMIT 1`,
			ingestId,
			messageIdHeader,
			bodyDigest,
		);
		return known.toArray().length > 0;
	}

	/**
	 * Where inbound mail goes, from what the queue checked of its sender and what this mailbox has said about them. A
	 * forged From address can't borrow anyone's standing: only a verified sender has one. The models' call only
	 * counts for a sender the mailbox still doesn't know; one it came to know since needsCheck() goes by that instead.
	 */
	private judge(sender: SenderCheck, check: MailCheck | null): Verdict {
		if (sender.spoofed) return { kind: "spoofed" };
		const judged = sender.verified
			? this.sql.exec<{ verdict: string }>(`SELECT verdict FROM senders WHERE address = ?1`, sender.verified).toArray()[0]
			: undefined;
		if (judged) return { kind: judged.verdict === "spam" ? "marked" : "trusted" };
		if (sender.internal) return { kind: "trusted" };
		return check ?? { kind: "unknown" };
	}

	/**
	 * Judges who verifiably sent these messages, so their next mail goes where this mail was put. Mail they didn't
	 * verifiably send says nothing about them. Returns the threads whose held mail it moved (judge()).
	 */
	private judgeSenders(messageIds: string[], verdict: "trusted" | "spam"): string[] {
		const senders = this.sql
			.exec<{ sender: string }>(
				`SELECT DISTINCT sender FROM messages WHERE id IN (SELECT value FROM json_each(?1)) AND direction = 'in' AND sender IS NOT NULL`,
				JSON.stringify(messageIds),
			)
			.toArray()
			.map((r) => r.sender);
		return this.judgeAddresses(senders, verdict);
	}

	/**
	 * Records a judgment of these (normalized) senders. Their other mail waiting in the Screener follows it, to the inbox
	 * or Spam, since the Screener asks once per sender. Returns the threads that mail is in.
	 */
	private judgeAddresses(addresses: string[], verdict: "trusted" | "spam"): string[] {
		if (addresses.length === 0) return [];
		const list = JSON.stringify(addresses);
		this.sql.exec(
			`INSERT INTO senders (address, verdict) SELECT value, ?2 FROM json_each(?1) WHERE true
			 ON CONFLICT (address) DO UPDATE SET verdict = excluded.verdict`,
			list,
			verdict,
		);
		// A sender decides how much mail they leave here, so this is a few statements, whatever the count.
		const HELD = `SELECT l.message_id FROM message_labels l JOIN messages m ON m.id = l.message_id
			WHERE l.label = 'screener' AND m.sender IN (SELECT value FROM json_each(?1))`;
		// Clients refetch on any change, so a few of the threads is enough to say so.
		const threads = this.sql
			.exec<{ thread_id: string }>(`SELECT DISTINCT thread_id FROM messages WHERE id IN (${HELD}) LIMIT ${MAX_RELEASED_THREADS}`, list)
			.toArray()
			.map((r) => r.thread_id);
		this.sql.exec(`INSERT OR IGNORE INTO message_labels (message_id, label) SELECT message_id, ?2 FROM (${HELD})`, list, verdict === "spam" ? "spam" : "inbox");
		this.sql.exec(`DELETE FROM message_labels WHERE label = 'screener' AND message_id IN (${HELD})`, list);
		return threads;
	}

	/** Whether this thread holds mail in the inbox, or mail this mailbox sent. */
	/**
	 * Whether this verified sender's mail has been taken before: delivered and not in Spam or the Screener. Mail from before
	 * verdicts were kept has no verified sender, and its From address alone could be forged, so it doesn't count.
	 */
	private heardFrom(sender: string | null): boolean {
		if (sender === null) return false;
		return (
			this.sql
				.exec(
					`SELECT 1 FROM messages m WHERE m.sender = ?1 AND m.direction = 'in'
						AND NOT EXISTS (SELECT 1 FROM message_labels l WHERE l.message_id = m.id AND l.label IN ('spam', 'screener')) LIMIT 1`,
					sender,
				)
				.toArray().length > 0
		);
	}

	private inConversation(threadId: string): boolean {
		return (
			this.sql
				.exec(
					`SELECT 1 FROM messages m WHERE m.thread_id = ?1 AND (m.direction = 'out'
						OR EXISTS (SELECT 1 FROM message_labels l WHERE l.message_id = m.id AND l.label = 'inbox')) LIMIT 1`,
					threadId,
				)
				.toArray().length > 0
		);
	}

	/**
	 * RFC 5322 threading: match In-Reply-To/References against known Message-IDs, and for imported mail, its own
	 * Message-ID against those imported replies named (ingest()). If the message claims to be a reply but nothing
	 * matches (e.g. a reply to an outbound message whose final Message-ID we never saw), fall back to normalized subject
	 * + a verified sender already being a participant, within a recent window. Not for imported mail: it comes in any order, so what
	 * a reply answers can still be on its way, and the subject would put it with an older conversation instead.
	 */
	private findThread(input: Pick<IngestInput, "messageIdHeader" | "inReplyTo" | "references" | "subject" | "from" | "date" | "imported" | "labels" | "sender">): string | null {
		const candidates = [...new Set([...input.inReplyTo, ...input.references.toReversed()])];
		const own = input.imported && input.messageIdHeader ? [input.messageIdHeader] : [];
		const lookup = (id: string) => this.sql.exec<{ thread_id: string }>(`SELECT thread_id FROM thread_refs WHERE message_id_header = ?1`, id).toArray()[0]?.thread_id;
		// An import's lookups are bounded like the ids it registers, so thousands of References stay cheap. Live mail's are
		// bounded at parsing (ingest()), and go newest first, so a reply joins its nearest known ancestor's thread.
		const ids = input.imported ? [...namedIds(input), ...own] : candidates;
		if (!input.imported || input.labels.includes("spam")) {
			for (const id of ids) {
				const hit = lookup(id);
				if (hit) return hit;
			}
		} else {
			// An import can connect threads its earlier messages started apart: two replies imported before what they both
			// answer each began one. They become one, the first it matches. Not for live mail or spam, which could join any
			// two conversations by naming them.
			const [thread, ...others] = [...new Set(ids.flatMap((id) => lookup(id) ?? []))];
			for (const other of others) this.mergeThread(other, thread!);
			if (thread) return thread;
		}
		if (candidates.length === 0 || input.imported || input.sender.verified === null) return null;

		const key = normalizeSubject(input.subject);
		if (!key) return null;
		const hit = this.sql
			.exec<{ id: string }>(
				`SELECT t.id FROM threads t
				 WHERE t.subject_key = ?1 AND t.last_message_at >= ?2
				   AND EXISTS (SELECT 1 FROM json_each(t.participants) p WHERE json_extract(p.value, '$.address') = ?3)
				 ORDER BY t.last_message_at DESC LIMIT 1`,
				key,
				input.date - SUBJECT_FALLBACK_WINDOW_MS,
				input.from.address.toLowerCase(),
			)
			.toArray()[0];
		return hit?.id ?? null;
	}

	/** Moves a thread's messages and ids into another, which keeps the subject of its oldest message, and drops it. */
	private mergeThread(from: string, into: string): void {
		this.sql.exec(`UPDATE messages SET thread_id = ?2 WHERE thread_id = ?1`, from, into);
		this.sql.exec(`UPDATE thread_refs SET thread_id = ?2 WHERE thread_id = ?1`, from, into);
		this.sql.exec(`DELETE FROM threads WHERE id = ?1`, from);
		const oldest = this.sql.exec<{ subject: string }>(`SELECT subject FROM messages WHERE thread_id = ?1 ORDER BY date, id LIMIT 1`, into).one();
		this.sql.exec(`UPDATE threads SET subject = ?2, subject_key = ?3 WHERE id = ?1`, into, oldest.subject, normalizeSubject(oldest.subject));
		this.rebuildThread(into);
	}

	private createThread(subject: string, at: number): string {
		const id = ulid(at);
		this.sql.exec(
			`INSERT INTO threads (id, subject, subject_key, last_message_at) VALUES (?1, ?2, ?3, ?4)`,
			id,
			subject,
			normalizeSubject(subject),
			at,
		);
		return id;
	}

	private touchThread(threadId: string, at: number, snippet: string, people: Address[]): void {
		const row = this.sql.exec<{ last_message_at: number; participants: string }>(
			`SELECT last_message_at, participants FROM threads WHERE id = ?1`,
			threadId,
		).one();
		const participants: Address[] = JSON.parse(row.participants);
		for (const p of people) {
			const address = p.address.toLowerCase();
			if (participants.length >= MAX_PARTICIPANTS) break;
			if (!participants.some((x) => x.address === address)) participants.push({ address, name: p.name });
		}
		const newest = at >= row.last_message_at;
		this.sql.exec(
			`UPDATE threads SET participants = ?2, last_message_at = max(last_message_at, ?3),
				snippet = CASE WHEN ?4 THEN ?5 ELSE snippet END
			 WHERE id = ?1`,
			threadId,
			JSON.stringify(participants),
			at,
			newest ? 1 : 0,
			snippet,
		);
	}

	private registerRef(messageIdHeader: string, threadId: string): void {
		this.sql.exec(`INSERT OR IGNORE INTO thread_refs (message_id_header, thread_id) VALUES (?1, ?2)`, messageIdHeader, threadId);
	}

	private indexMessage(rowid: number, subject: string, from: Address, recipients: Address[], body: string | null): void {
		const fmt = (a: Address) => `${a.name ?? ""} ${a.address}`;
		this.sql.exec(
			`INSERT INTO messages_fts (rowid, subject, sender, recipients, body) VALUES (?1, ?2, ?3, ?4, ?5)`,
			rowid,
			subject,
			fmt(from),
			recipients.map(fmt).join(" "),
			body ?? "",
		);
	}

	private insertAttachment(messageId: string, a: StoredAttachment): void {
		this.sql.exec(
			`INSERT INTO attachments (id, message_id, filename, content_type, size, content_id, inline, r2_key, link_token)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
			a.id,
			messageId,
			a.filename,
			a.contentType,
			a.size,
			a.contentId,
			a.inline ? 1 : 0,
			a.r2Key,
			a.link?.token ?? null,
		);
	}

	/** Labels of the person's own that mail gets and this mailbox didn't have (a +tag's, an import's) are named after their keys. */
	private addLabels(messageIds: string[], labels: string[]): void {
		this.defineLabels(labels.filter(isOwnLabel).map((key) => ({ key, name: key, parent: null, color: null })));
		for (const id of messageIds) {
			for (const label of labels) {
				this.sql.exec(`INSERT OR IGNORE INTO message_labels (message_id, label) VALUES (?1, ?2)`, id, label);
			}
		}
	}

	/**
	 * Remembers who this mailbox writes to (`sent`) and hears from, for recipient suggestions. Writing to someone also
	 * trusts their mail, even if it was marked as spam before, and lets them in from the Screener; returns the threads
	 * that moved. An undone send still counts: the address was typed on purpose. Sent mail imported from elsewhere
	 * (`imported`) does so only for people not judged here yet: it's older than whatever this mailbox has said of them.
	 * A member could trust anyone just as well by writing to them, so an import isn't a way around anything; it's marked
	 * as imported where it's shown.
	 */
	private recordContacts(people: Address[], sent: boolean, at: number, imported = false): string[] {
		const valid = people.filter((p) => isValidAddress(p.address));
		for (const p of valid) {
			this.sql.exec(
				`INSERT INTO contacts (address, name, sent, last_at) VALUES (?1, ?2, ?3, ?4)
				 ON CONFLICT (address) DO UPDATE SET
					name = CASE WHEN excluded.name IS NOT NULL AND excluded.last_at >= last_at THEN excluded.name ELSE name END,
					sent = sent + excluded.sent,
					last_at = max(last_at, excluded.last_at)`,
				normalizeAddress(p.address),
				p.name?.trim() || null,
				sent ? 1 : 0,
				at,
			);
		}
		if (!sent) return [];
		const addresses = [...new Set(valid.map((p) => normalizeAddress(p.address)))];
		const judging = imported
			? this.sql
					.exec<{ value: string }>(`SELECT value FROM json_each(?1) WHERE value NOT IN (SELECT address FROM senders)`, JSON.stringify(addresses))
					.toArray()
					.map((r) => r.value)
			: addresses;
		return this.judgeAddresses(judging, "trusted");
	}

	private addAddress(messageId: string, address: string): void {
		this.sql.exec(`INSERT OR IGNORE INTO message_addresses (message_id, address) VALUES (?1, ?2)`, messageId, address);
	}

	private removeLabels(messageIds: string[], labels: string[]): void {
		for (const id of messageIds) {
			for (const label of labels) {
				this.sql.exec(`DELETE FROM message_labels WHERE message_id = ?1 AND label = ?2`, id, label);
			}
		}
	}

	// ─── Reads ──────────────────────────────────────────────────────────────

	/**
	 * A thread is listed when one of its messages carries the label, or a label inside it, and belongs to the filtered
	 * addresses.
	 */
	async listThreads(query: { label: string; unreadOnly?: boolean } & ListPage & AddressFilter): Promise<ThreadSummary[]> {
		return this.page(IN_LABEL("?1", query.label, query.unreadOnly ? " AND m.is_read = 0" : ""), query.label, query);
	}

	/**
	 * Threads with a matching message, in list order like any other view so they page the same way. The assistant's
	 * search can narrow it further: to words in the sender (`from`), recipient (`to`), messages dated from `since` up to
	 * `until`, unread messages (`unreadOnly`), attachments (`hasAttachment`), and threads a label's view lists.
	 */
	async search(
		query: {
			query?: string;
			from?: string;
			to?: string;
			since?: number;
			until?: number;
			label?: string;
			unreadOnly?: boolean;
			hasAttachment?: boolean;
		} & ListPage &
			AddressFilter,
	): Promise<ThreadSummary[]> {
		const hasFts = Boolean(query.query?.trim() || query.from?.trim());
		const match = [query.query ? toFtsQuery(query.query) : null, query.from ? toFtsQuery(query.from, "sender") : null].filter(Boolean).join(" ");
		if (hasFts && !match) return [];
		const toFilter = query.to ? " AND (instr(lower(m.to_json), ?9) > 0 OR instr(lower(m.cc_json), ?9) > 0 OR instr(lower(coalesce(m.envelope_to, '')), ?9) > 0)" : "";
		const unreadFilter = query.unreadOnly ? " AND m.is_read = 0" : "";
		const attachFilter = query.hasAttachment ? " AND EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.inline = 0)" : "";
		const base = hasFts
			? `SELECT m.thread_id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
			   WHERE messages_fts MATCH ?1 AND ${IN_ADDRESSES("?2")} AND (?7 IS NULL OR m.date >= ?7) AND (?8 IS NULL OR m.date < ?8)${toFilter}${unreadFilter}${attachFilter}`
			: `SELECT m.thread_id FROM messages m
			   WHERE ?1 = '' AND ${IN_ADDRESSES("?2")} AND (?7 IS NULL OR m.date >= ?7) AND (?8 IS NULL OR m.date < ?8)${toFilter}${unreadFilter}${attachFilter}`;
		const filter = `t.id IN (${base}) ${query.label ? `AND ${IN_LABEL("?6", query.label)}` : ""}`;
		// Every view's SQL reads the highest parameter (?9 when `to` is set, else ?8) and may leave out lower ones.
		const more: (string | number | null)[] = [query.label ?? null, query.since ?? null, query.until ?? null];
		if (query.to) more.push(query.to.trim().toLowerCase());
		return this.page(filter, match, query, more);
	}

	/** Sender volume/triage patterns and rule hit/shadow analytics for suggesting and cleaning up rules. */
	async analyzeMailbox(): Promise<MailboxAnalysis> {
		const topSenders = this.sql
			.exec<{ address: string; name: string | null; total: number; unread: number; inInbox: number }>(
				`SELECT lower(json_extract(m.from_json, '$.address')) AS address,
					max(nullif(trim(json_extract(m.from_json, '$.name')), '')) AS name,
					count(*) AS total,
					sum(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END) AS unread,
					sum(CASE WHEN EXISTS (SELECT 1 FROM message_labels l WHERE l.message_id = m.id AND l.label = 'inbox') THEN 1 ELSE 0 END) AS inInbox
				 FROM messages m
				 WHERE m.direction = 'in'
					AND NOT EXISTS (SELECT 1 FROM message_labels l WHERE l.message_id = m.id AND l.label IN ('trash', 'spam'))
				 GROUP BY lower(json_extract(m.from_json, '$.address'))
				 HAVING address IS NOT NULL
				 ORDER BY total DESC, address ASC
				 LIMIT 15`,
			)
			.toArray()
			.map((s) => ({ ...s, archived: s.total - s.inInbox }));
		const hitRows = this.sql
			.exec<{ rule_id: string; hits: number }>(`SELECT rule_id, count(*) AS hits FROM rule_runs GROUP BY rule_id`)
			.toArray();
		const hitsById = new Map(hitRows.map((r) => [r.rule_id, r.hits]));
		const list = this.ruleList();
		let unconditionalStop: string | null = null;
		const seenStops = new Map<string, string>();
		const rules = list.map((r) => {
			const sig = JSON.stringify({ match: r.match, conditions: r.conditions, ai: r.ai });
			const shadowedBy = unconditionalStop ?? seenStops.get(sig) ?? null;
			if (r.enabled && r.stop) {
				if (r.conditions.length === 0 && r.ai === null && unconditionalStop === null) unconditionalStop = r.name;
				else if (!seenStops.has(sig)) seenStops.set(sig, r.name);
			}
			return { id: r.id, name: r.name, enabled: r.enabled, hasAi: r.ai !== null, stop: r.stop, hits: hitsById.get(r.id) ?? 0, shadowedBy };
		});
		return { topSenders, rules };
	}

	/** Exact per-message label and read state of these threads, captured before reversible mutations to enable exact Undo. */
	async threadStates(threadIds: string[]): Promise<{ threadId: string; id: string; isRead: boolean; labels: string[] }[]> {
		if (threadIds.length === 0) return [];
		return this.sql
			.exec<{ thread_id: string; id: string; is_read: number; labels: string }>(
				`SELECT m.thread_id, m.id, m.is_read,
					(SELECT json_group_array(label) FROM message_labels l WHERE l.message_id = m.id) AS labels
				 FROM messages m WHERE m.thread_id IN (SELECT value FROM json_each(?1))`,
				JSON.stringify(threadIds),
			)
			.toArray()
			.map((r) => ({ threadId: r.thread_id, id: r.id, isRead: r.is_read === 1, labels: JSON.parse(r.labels) }));
	}

	/** Atomically applies exact per-message undo deltas and broadcasts threads.changed. Returns restored message count. */
	async restoreThreadStates(deltas: AgentUndoDelta[]): Promise<number> {
		if (deltas.length === 0) return 0;
		const { restored, threadIds } = this.ctx.storage.transactionSync(() => {
			const ids = deltas.map((d) => d.messageId);
			const existing = new Map(
				this.sql
					.exec<{ id: string; thread_id: string }>(`SELECT id, thread_id FROM messages WHERE id IN (SELECT value FROM json_each(?1))`, JSON.stringify(ids))
					.toArray()
					.map((r) => [r.id, r.thread_id]),
			);
			const touched = new Set<string>();
			let count = 0;
			for (const d of deltas) {
				const threadId = existing.get(d.messageId);
				if (!threadId) continue;
				if (d.remove?.length) this.removeLabels([d.messageId], d.remove);
				if (d.add?.length) this.addLabels([d.messageId], d.add);
				if (d.isRead !== undefined) this.sql.exec(`UPDATE messages SET is_read = ?2 WHERE id = ?1`, d.messageId, d.isRead ? 1 : 0);
				touched.add(threadId);
				count++;
			}
			return { restored: count, threadIds: [...touched] };
		});
		if (threadIds.length > 0) this.broadcast({ type: "threads.changed", threadIds });
		return restored;
	}

	/**
	 * One page of threads passing `filter` (see ListPage), which reads its own parameter as ?1, the address filter as ?2,
	 * and any `more` from ?6 on.
	 */
	private page(filter: string, param: string, query: ListPage & AddressFilter, more: (string | number | null)[] = []): ThreadSummary[] {
		const read = (side: "<" | ">=", cursor: ListCursor, limit: number) =>
			this.sql
				.exec<ThreadRow>(
					`${THREAD_SELECT} WHERE ${filter} AND (t.last_message_at, t.id) ${side} (?3, ?4)
					 ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?5`,
					param,
					addressParam(query),
					cursor.at,
					cursor.id,
					limit,
					...more,
				)
				.toArray()
				.map(toThreadSummary);
		const limit = Math.min(query.limit ?? 50, THROUGH_MAX + 1);
		if (query.through) return [...read(">=", query.through, limit), ...read("<", query.through, 1)];
		return read("<", query.before ?? { at: Number.MAX_SAFE_INTEGER, id: "" }, limit);
	}

	/** Existing threads among these ids, newest first, for validating and previewing multi-thread actions. */
	async getThreads(threadIds: string[]): Promise<ThreadSummary[]> {
		if (threadIds.length === 0) return [];
		return this.sql
			.exec<ThreadRow>(`${THREAD_SELECT} WHERE t.id IN (SELECT value FROM json_each(?1)) ORDER BY t.last_message_at DESC, t.id DESC`, JSON.stringify(threadIds))
			.toArray()
			.map(toThreadSummary);
	}

	async getThread(threadId: string): Promise<ThreadDetail | null> {
		const thread = this.sql.exec<ThreadRow>(`${THREAD_SELECT} WHERE t.id = ?1`, threadId).toArray()[0];
		if (!thread) return null;
		const messages = this.sql
			.exec<MessageRow>(
				`SELECT m.*, (SELECT json_group_array(label) FROM message_labels l WHERE l.message_id = m.id) AS labels
				 FROM messages m WHERE m.thread_id = ?1 ORDER BY m.date, m.id`,
				threadId,
			)
			.toArray();
		const attachments = this.sql
			.exec<AttachmentRow>(
				`SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.thread_id = ?1`,
				threadId,
			)
			.toArray();
		const refused = this.sql
			.exec<{ message_id: string; recipient: string }>(
				`SELECT d.message_id, d.recipient FROM deliveries d JOIN messages m ON m.id = d.message_id
				 WHERE m.thread_id = ?1 AND ${REFUSED}`,
				threadId,
			)
			.toArray();
		const hits = this.sql
			.exec<RuleRunRow>(`SELECT r.* FROM rule_runs r JOIN messages m ON m.id = r.message_id WHERE m.thread_id = ?1 ORDER BY r.rowid`, threadId)
			.toArray();
		// A reply can name any send of a retried message, not just the latest one in message_id_header.
		const sends = this.sql
			.exec<{ message_id: string; provider_message_id: string }>(
				`SELECT s.message_id, s.provider_message_id FROM sends s JOIN messages m ON m.id = s.message_id WHERE m.thread_id = ?1`,
				threadId,
			)
			.toArray();
		const parents = replyParents(
			messages.map((m) => ({
				id: m.id,
				messageIds: [
					...(m.message_id_header ? [m.message_id_header] : []),
					...sends.filter((s) => s.message_id === m.id).map((s) => s.provider_message_id),
				],
				inReplyTo: JSON.parse(m.in_reply_to),
				references: JSON.parse(m.refs),
			})),
		);
		return {
			thread: toThreadSummary(thread),
			messages: messages.map((m) => ({
				...toMessageDetail(
					m,
					attachments.filter((a) => a.message_id === m.id),
					refused.filter((d) => d.message_id === m.id).map((d) => d.recipient),
					hits.filter((r) => r.message_id === m.id).map(toRuleHit),
				),
				...(parents.get(m.id) ?? { parentId: null, hasDirectParent: false }),
			})),
		};
	}

	/** One message, with where its body and files are stored. */
	async getMessage(messageId: string): Promise<{ message: MessageDetail; blobs: MessageBlobs } | null> {
		const row = this.sql
			.exec<MessageRow>(
				`SELECT m.*, (SELECT json_group_array(label) FROM message_labels l WHERE l.message_id = m.id) AS labels
				 FROM messages m WHERE m.id = ?1`,
				messageId,
			)
			.toArray()[0];
		if (!row) return null;
		const attachments = this.sql.exec<AttachmentRow>(`SELECT * FROM attachments WHERE message_id = ?1`, messageId).toArray();
		const refused = this.sql
			.exec<{ recipient: string }>(`SELECT d.recipient FROM deliveries d WHERE d.message_id = ?1 AND ${REFUSED}`, messageId)
			.toArray();
		const hits = this.sql.exec<RuleRunRow>(`SELECT * FROM rule_runs WHERE message_id = ?1 ORDER BY rowid`, messageId).toArray();
		return {
			message: toMessageDetail(row, attachments, refused.map((d) => d.recipient), hits.map(toRuleHit)),
			blobs: { rawKey: row.raw_key, htmlKey: row.html_key, attachments: attachments.map(toStoredAttachment) },
		};
	}

	/** Received mail's original, and the address of ours it came to, for unsubscribing from its list. Null otherwise. */
	async unsubscribeSource(messageId: string): Promise<{ rawKey: string; envelopeTo: string } | null> {
		const row = this.sql
			.exec<{ raw_key: string | null; envelope_to: string }>(`SELECT raw_key, envelope_to FROM messages WHERE id = ?1 AND direction = 'in'`, messageId)
			.toArray()[0];
		return row?.raw_key ? { rawKey: row.raw_key, envelopeTo: row.envelope_to } : null;
	}

	/** Draft-file cleanup must keep originals until a queued send has copied them. */
	async holdsFile(key: string): Promise<boolean> {
		return this.sql.exec(`SELECT 1 FROM attachments WHERE r2_key = ?1 LIMIT 1`, key).toArray().length > 0;
	}

	/** A saved draft's stable send id also recovers an acknowledgement lost after the queue insert. */
	async queuedSend(id: string): Promise<SendQueued | null> {
		const row = this.sql.exec<{ thread_id: string; date: number }>(`SELECT thread_id, date FROM messages WHERE id = ?1`, id).toArray()[0];
		if (!row) return null;
		await this.scheduleOutbox();
		return { id, threadId: row.thread_id, sendAt: row.date };
	}

	async getMessageBlobs(messageId: string): Promise<MessageBlobs | null> {
		const msg = this.sql
			.exec<{ raw_key: string | null; html_key: string | null }>(`SELECT raw_key, html_key FROM messages WHERE id = ?1`, messageId)
			.toArray()[0];
		if (!msg) return null;
		const attachments = this.sql.exec<AttachmentRow>(`SELECT * FROM attachments WHERE message_id = ?1`, messageId).toArray();
		return { rawKey: msg.raw_key, htmlKey: msg.html_key, attachments: attachments.map(toStoredAttachment) };
	}

	/** A file sent as a link, found by its token for the public download route, which checks it's still shared. */
	async getLinkedFile(token: string): Promise<{ file: StoredAttachment; from: Address } | null> {
		await this.applyLatestRestore();
		const row = this.sql
			.exec<AttachmentRow & { from_json: string }>(
				`SELECT a.*, m.from_json FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.link_token = ?1`,
				token,
			)
			.toArray()[0];
		return row ? { file: toStoredAttachment(row), from: JSON.parse(row.from_json) } : null;
	}

	/** People written to first, then newest first: mergeContacts() keeps the same order across mailboxes. */
	async contacts(limit: number): Promise<Contact[]> {
		return this.sql
			.exec<ContactRow>(`SELECT address, name, sent, last_at AS lastAt FROM contacts ORDER BY sent > 0 DESC, last_at DESC LIMIT ?1`, limit)
			.toArray();
	}

	async counts(query: AddressFilter): Promise<Counts> {
		// A label of the person's own counts what its view lists: its mail and the mail of the labels inside it.
		const labels = this.sql
			.exec<{ label: string; threads: number; unread: number }>(
				`WITH RECURSIVE views(label, key, depth) AS (
					SELECT value, value, 1 FROM json_each(?2)
					UNION ALL SELECT key, key, 1 FROM labels
					UNION SELECT v.label, l.key, v.depth + 1 FROM views v JOIN labels l ON l.parent = v.key WHERE v.depth < ${MAX_LABEL_DEPTH}
				 )
				 SELECT v.label, count(DISTINCT m.thread_id) AS threads,
					count(DISTINCT CASE WHEN m.is_read = 0 THEN m.thread_id END) AS unread
				 FROM views v JOIN message_labels l ON l.label = v.key JOIN messages m ON m.id = l.message_id
				 WHERE ${IN_ADDRESSES("?1")} GROUP BY v.label`,
				addressParam(query),
				JSON.stringify(SYSTEM_LABELS),
			)
			.toArray();
		const addresses = this.sql
			.exec<{ address: string; unread: number }>(
				`SELECT a.address, count(DISTINCT m.thread_id) AS unread
				 FROM message_addresses a JOIN messages m ON m.id = a.message_id
				 JOIN message_labels l ON l.message_id = m.id AND l.label = 'inbox'
				 WHERE m.is_read = 0 GROUP BY a.address`,
			)
			.toArray();
		const failed = this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM failed WHERE ${FAILED_IN_ADDRESSES("?1")}`, addressParam(query)).one().n;
		return { labels, addresses, failed };
	}

	// ─── Labels ─────────────────────────────────────────────────────────────

	/** The person's own labels, in no particular order. */
	async labels(): Promise<Label[]> {
		return this.sql.exec<LabelRow>(`SELECT key, name, parent, color, position, hidden FROM labels`).toArray().map(toLabel);
	}

	/** Takes on labels another mailbox has, or a new one (defineLabels()). */
	async addLabelDefs(defs: LabelDef[]): Promise<void> {
		if (this.ctx.storage.transactionSync(() => this.defineLabels(defs))) this.broadcast({ type: "labels.changed" });
	}

	/**
	 * Renames, recolors, moves, reorders, or hides a label. Says why when it can't: a label can't go inside itself, deeper
	 * than MAX_LABEL_DEPTH, or beside one with the same name.
	 */
	async updateLabel(key: string, change: LabelChange): Promise<{ error: string } | null> {
		const refused = this.ctx.storage.transactionSync(() => {
			const label = this.label(key);
			if (!label) return { error: "There's no such label" };
			const parent = change.parent === undefined ? label.parent : change.parent;
			const moved = parent !== label.parent;
			if (moved && parent !== null) {
				if (!this.label(parent)) return { error: "There's no such label to put it in" };
				if (this.subtree(key).includes(parent)) return { error: "A label can't go inside itself" };
				if (this.depth(parent) + this.height(key) > MAX_LABEL_DEPTH) return { error: `Labels go at most ${MAX_LABEL_DEPTH} deep` };
			}
			const name = change.name ?? label.name;
			if ((moved || change.name !== undefined) && this.nameTaken(parent, name, [key])) return { error: `There's already a label called “${name}” there` };
			this.sql.exec(
				`UPDATE labels SET name = ?2, parent = ?3, color = ?4, hidden = ?5, position = coalesce(?6, ${LAST_POSITION("?3")}) WHERE key = ?1`,
				key,
				name,
				parent,
				change.color === undefined ? label.color : change.color,
				(change.hidden ?? label.hidden) ? 1 : 0,
				change.position ?? (moved ? null : label.position),
			);
			return null;
		});
		if (!refused) this.broadcast({ type: "labels.changed" });
		return refused;
	}

	/**
	 * Takes a label off all mail and deletes it; the mail stays where else it is. Labels inside it move up to where it
	 * was. False if there's no such label.
	 */
	async deleteLabel(key: string): Promise<boolean> {
		const deleted = this.ctx.storage.transactionSync(() => {
			const label = this.label(key);
			if (!label) return false;
			const children = this.sql.exec<LabelRow>(`SELECT * FROM labels WHERE parent = ?1 ORDER BY position, name`, key).toArray();
			// Into the gap it leaves, before the label that came after it.
			const after = this.sql
				.exec<{ position: number | null }>(`SELECT min(position) AS position FROM labels WHERE parent IS ?1 AND position > ?2`, label.parent, label.position)
				.one().position;
			const step = ((after ?? label.position + 1) - label.position) / (children.length + 1);
			children.forEach((child, i) => {
				let name = child.name;
				for (let n = 2; this.nameTaken(label.parent, name, [child.key, key]); n++) name = numbered(child.name, n);
				this.sql.exec(`UPDATE labels SET parent = ?2, name = ?3, position = ?4 WHERE key = ?1`, child.key, label.parent, name, label.position + step * (i + 1));
			});
			this.sql.exec(`DELETE FROM message_labels WHERE label = ?1`, key);
			this.sql.exec(`DELETE FROM labels WHERE key = ?1`, key);
			return true;
		});
		if (deleted) this.broadcast({ type: "labels.changed" });
		return deleted;
	}

	/**
	 * Adds the labels this mailbox doesn't have yet, outermost first, each last among those beside it. One whose parent
	 * it doesn't have (or that would go too deep) goes at the top, and one named like a label beside it gets a number.
	 * With `rename`, one it has that nobody's named (unnamed()) takes on the name and place given too. Whether it added
	 * or renamed any.
	 */
	private defineLabels(defs: LabelDef[], rename = false): boolean {
		let added = false;
		for (const def of defs) {
			if (this.label(def.key) && !(rename && this.unnamed(def.key))) continue;
			const parent = def.parent !== null && this.label(def.parent) && this.depth(def.parent) < MAX_LABEL_DEPTH ? def.parent : null;
			let name = def.name;
			for (let n = 2; this.nameTaken(parent, name, [def.key]); n++) name = numbered(def.name, n);
			// A renamed one stays where it was among the labels beside it, unless it moves.
			this.sql.exec(
				`INSERT INTO labels (key, name, parent, color, position) VALUES (?1, ?2, ?3, ?4, ${LAST_POSITION("?3")})
				 ON CONFLICT (key) DO UPDATE SET name = excluded.name, parent = excluded.parent,
					position = CASE WHEN parent IS excluded.parent THEN position ELSE excluded.position END`,
				def.key,
				name,
				parent,
				def.color,
			);
			added = true;
		}
		return added;
	}

	/**
	 * Takes on the folders and labels imported mail was in as they were named there, inside the ones they were in
	 * (importLabelChain()). From the label mail gets outwards, only as far as labels nobody's named: one an earlier import
	 * left named after its key is named now, and the person's own stay as they have them. Only for labels it's imported
	 * with, since what else a path says isn't the import's to define. Mail it doesn't store (`stored` false: it's here
	 * already, or was dropped) brings no labels, so for it, only labels this mailbox has. Whether it added or renamed any.
	 */
	private nameImported(input: Pick<IngestInput, "labels" | "imported">, stored: boolean): boolean {
		let changed = false;
		for (const path of input.imported?.paths ?? []) {
			const chain = importLabelChain(path);
			const key = chain.at(-1)?.key;
			if (!key || !input.labels.includes(key) || !(stored || this.label(key))) continue;
			let from = chain.length;
			while (from > 0 && this.unnamed(chain[from - 1]!.key)) from--;
			if (this.defineLabels(chain.slice(from), true)) changed = true;
		}
		return changed;
	}

	/**
	 * Whether nobody's named this label: there's none, or it's still as addLabels() made it, named after its key at the
	 * top, with no color and nothing inside.
	 */
	private unnamed(key: string): boolean {
		const label = this.label(key);
		return !label || (label.name === key && label.parent === null && label.color === null && this.height(key) === 1);
	}

	private label(key: string): Label | undefined {
		const row = this.sql.exec<LabelRow>(`SELECT * FROM labels WHERE key = ?1`, key).toArray()[0];
		return row && toLabel(row);
	}

	/** Whether a label inside `parent`, other than those in `except`, has this name, whatever its case. */
	private nameTaken(parent: string | null, name: string, except: readonly string[]): boolean {
		const wanted = name.toLowerCase();
		return this.sql
			.exec<{ key: string; name: string }>(`SELECT key, name FROM labels WHERE parent IS ?1`, parent)
			.toArray()
			.some((l) => !except.includes(l.key) && l.name.toLowerCase() === wanted);
	}

	/** The label and every label inside it. */
	private subtree(key: string): string[] {
		return this.sql.exec<{ key: string }>(SUBTREE("?1"), key).toArray().map((r) => r.key);
	}

	/** How many labels deep it sits: 1 at the top. */
	private depth(key: string): number {
		return this.sql
			.exec<{ depth: number }>(
				`WITH RECURSIVE up(key, depth) AS (SELECT ?1, 1 UNION SELECT l.parent, up.depth + 1 FROM labels l JOIN up ON l.key = up.key
					WHERE l.parent IS NOT NULL AND up.depth <= ${MAX_LABEL_DEPTH})
				 SELECT max(depth) AS depth FROM up`,
				key,
			)
			.one().depth;
	}

	/** How many levels it and the labels inside it take up: 1 with none inside. */
	private height(key: string): number {
		return this.sql
			.exec<{ depth: number }>(
				`WITH RECURSIVE down(key, depth) AS (SELECT ?1, 1 UNION SELECT l.key, down.depth + 1 FROM labels l JOIN down ON l.parent = down.key
					WHERE down.depth <= ${MAX_LABEL_DEPTH})
				 SELECT max(depth) AS depth FROM down`,
				key,
			)
			.one().depth;
	}

	// ─── Rules ──────────────────────────────────────────────────────────────

	/** In the order they run. */
	async rules(): Promise<Rule[]> {
		return this.ruleList();
	}

	/**
	 * Enabled rules through the last enabled AI rule, for the queue to pick AI candidates (aiRuleCandidates()) before
	 * delivering mail (worker/mail/rules.ts). Earlier static rules are included so a matching `stop` rule can short-circuit
	 * shadowed AI rules. None for mail going to Spam, unchecked mail (even with the Screener on), or forged senders: no
	 * model reads that, and no rule files it by what one says. Nor for mail already here (needsCheck()), nor while the
	 * mailbox is being deleted.
	 */
	async aiRules(sender: SenderCheck, check: MailCheck | null, messageIdHeader: string | null, ingestId: string, bodyDigest: string): Promise<Rule[]> {
		if (this.sql.exec(`SELECT 1 FROM _meta WHERE key = 'destroying'`).toArray().length > 0) return [];
		if (this.alreadyHere(ingestId, messageIdHeader, bodyDigest)) return [];
		const verdict = this.judge(sender, check);
		if (verdict.kind === "spoofed" || verdict.kind === "unchecked" || placeFor(verdict, this.mailSettings()) === "spam") return [];
		const enabled = this.ruleList().filter((r) => r.enabled);
		const lastAi = enabled.findLastIndex((r) => r.ai !== null);
		return lastAi < 0 ? [] : enabled.slice(0, lastAi + 1);
	}

	/** Adds a rule, last. Says why when it can't (refuseRule()), or when the mailbox has as many as it can. */
	async createRule(input: RuleInput, createdBy: Rule["createdBy"]): Promise<Rule | { error: string }> {
		const created = this.ctx.storage.transactionSync((): Rule | { error: string } => {
			const rules = this.ruleList();
			if (rules.length >= MAX_RULES) return { error: `A mailbox can have at most ${MAX_RULES} rules` };
			const refused = this.refuseRule(input, rules);
			if (refused) return refused;
			const now = Date.now();
			const rule: Rule = { id: ulid(now), ...ruleInput(input), createdBy, createdAt: now, updatedAt: now };
			this.sql.exec(
				`INSERT INTO rules (id, position, json, created_by, created_at, updated_at) VALUES (?1, (SELECT coalesce(max(position), 0) + 1 FROM rules), ?2, ?3, ?4, ?4)`,
				rule.id,
				JSON.stringify(ruleInput(input)),
				createdBy,
				now,
			);
			return rule;
		});
		if (!("error" in created)) this.broadcast({ type: "rules.changed" });
		return created;
	}

	/** Rewrites a rule, keeping its place. Says why when it can't (refuseRule()); null if there's no such rule. */
	async updateRule(id: string, input: RuleInput): Promise<Rule | { error: string } | null> {
		const updated = this.ctx.storage.transactionSync((): Rule | { error: string } | null => {
			const rules = this.ruleList();
			const rule = rules.find((r) => r.id === id);
			if (!rule) return null;
			const refused = this.refuseRule(input, rules.filter((r) => r.id !== id), rule);
			if (refused) return refused;
			const now = Date.now();
			this.sql.exec(`UPDATE rules SET json = ?2, updated_at = ?3 WHERE id = ?1`, id, JSON.stringify(ruleInput(input)), now);
			return { ...rule, ...ruleInput(input), updatedAt: now };
		});
		if (updated && !("error" in updated)) this.broadcast({ type: "rules.changed" });
		return updated;
	}

	/** Mail it filed stays where it is, and still says which rule filed it. False if there's no such rule. */
	async deleteRule(id: string): Promise<boolean> {
		const deleted = this.sql.exec(`DELETE FROM rules WHERE id = ?1 RETURNING id`, id).toArray().length > 0;
		if (deleted) this.broadcast({ type: "rules.changed" });
		return deleted;
	}

	/** Puts the rules in this order. False unless it names each of them once. */
	async reorderRules(ids: string[]): Promise<boolean> {
		const reordered = this.ctx.storage.transactionSync(() => {
			const current = new Set(this.ruleList().map((r) => r.id));
			if (ids.length !== current.size || new Set(ids).size !== ids.length || !ids.every((id) => current.has(id))) return false;
			ids.forEach((id, i) => this.sql.exec(`UPDATE rules SET position = ?2 WHERE id = ?1`, id, i + 1));
			return true;
		});
		if (reordered) this.broadcast({ type: "rules.changed" });
		return reordered;
	}

	/**
	 * Which of the newest inbound mail (RULE_SCAN messages, Trash and Spam aside) a rule would match, for trying it before
	 * it runs. Of a rule with an AI condition, only the other conditions are checked: the model reads new mail only.
	 */
	async previewRule(input: Pick<RuleInput, "match" | "conditions" | "ai">, limit = 50): Promise<RulePreview> {
		const { scanned, matched } = this.ruleScan(input);
		const threadIds = [...new Set(matched.map((m) => m.threadId))].slice(0, limit);
		const threads = this.sql
			.exec<ThreadRow>(`${THREAD_SELECT} WHERE t.id IN (SELECT value FROM json_each(?1)) ORDER BY t.last_message_at DESC, t.id DESC`, JSON.stringify(threadIds))
			.toArray()
			.map(toThreadSummary);
		return { threads, matched: matched.length, scanned, aiNotChecked: input.ai !== null };
	}

	/**
	 * Sample inbound messages for testing a candidate rule (including its AI condition via checkRules() in worker/agent.ts).
	 * Either inspects the requested `messageIds` or picks the newest static-matching messages.
	 */
	async sampleRuleMessages(
		input: Pick<RuleInput, "match" | "conditions">,
		messageIds?: string[],
		limit = 5,
	): Promise<
		{
			id: string;
			threadId: string;
			from: Address;
			to: Address[];
			cc: Address[];
			replyTo: Address[];
			envelopeTo: string;
			subject: string;
			text: string | null;
			hasHtml: boolean;
			senderVerified: boolean;
			headers: MailHeader[];
			inReplyTo: string[];
			attachments: { filename: string; contentType: string; contentId: string | null; inline: boolean }[];
			staticMatch: boolean;
		}[]
	> {
		const cap = Math.min(Math.max(limit, 1), 5);
		const pickedIds = messageIds?.length ? [...new Set(messageIds)].slice(0, cap) : this.ruleScan(input).matched.slice(0, cap).map((m) => m.id);
		if (pickedIds.length === 0) return [];
		const rows = this.sql
			.exec<MessageRow & { envelope_to: string | null; headers_json: string | null }>(
				`SELECT m.*, '[]' AS labels FROM messages m WHERE m.direction = 'in' AND m.id IN (SELECT value FROM json_each(?1)) ORDER BY m.date DESC, m.id DESC`,
				JSON.stringify(pickedIds),
			)
			.toArray();
		const atts = this.sql
			.exec<AttachmentRow>(`SELECT * FROM attachments WHERE message_id IN (SELECT value FROM json_each(?1))`, JSON.stringify(pickedIds))
			.toArray();
		return rows.map((r) => {
			const msgAtts = atts.filter((a) => a.message_id === r.id).map((a) => ({ filename: a.filename, contentType: a.content_type, contentId: a.content_id, inline: a.inline === 1 }));
			const from: Address = JSON.parse(r.from_json);
			const to: Address[] = JSON.parse(r.to_json);
			const cc: Address[] = JSON.parse(r.cc_json);
			const headers: MailHeader[] = r.headers_json ? JSON.parse(r.headers_json) : [];
			const facts: RuleFacts = { from, to, cc, envelopeTo: r.envelope_to ?? "", subject: r.subject, text: r.text_body, headers, attachments: msgAtts, sender: { verified: r.sender } };
			return {
				id: r.id,
				threadId: r.thread_id,
				from,
				to,
				cc,
				replyTo: JSON.parse(r.reply_to_json),
				envelopeTo: r.envelope_to ?? "",
				subject: r.subject,
				text: r.text_body,
				hasHtml: r.html_key !== null,
				senderVerified: r.sender !== null,
				headers,
				inReplyTo: JSON.parse(r.in_reply_to),
				attachments: msgAtts,
				staticMatch: matchConditions(input, facts),
			};
		});
	}

	/**
	 * Files the mail already here that a rule would match (previewRule()) as if it had just come. Only a rule without an AI
	 * condition. Null if there's no such rule.
	 */
	async applyRule(id: string): Promise<{ applied: number } | { error: string } | null> {
		const rule = this.ruleList().find((r) => r.id === id);
		if (!rule) return null;
		if (rule.ai !== null) return { error: "A rule with an AI condition files new mail only" };
		const { matched } = this.ruleScan(rule);
		for (let i = 0; i < matched.length; i += RULE_BATCH) {
			const ids = matched.slice(i, i + RULE_BATCH).map((m) => m.id);
			this.ctx.storage.transactionSync(() => {
				this.applyActions(ids, rule.actions);
				this.recordRuns(ids, rule, null);
			});
		}
		// Clients refetch on any change, so a few of the threads is enough to say so.
		if (matched.length > 0) this.broadcast({ type: "threads.changed", threadIds: [...new Set(matched.map((m) => m.threadId))].slice(0, MAX_RELEASED_THREADS) });
		return { applied: matched.length };
	}

	private ruleList(): Rule[] {
		return this.sql.exec<RuleRow>(`SELECT * FROM rules ORDER BY position, id`).toArray().map(toRule);
	}

	/**
	 * Why a rule can't be saved beside `others`: a label it files mail under is gone (one it named would be made again,
	 * named after its key), or the mailbox has as many rules with an AI condition as it can. A label deleted since the
	 * rule (`before`) named it is skipped when it runs (applyActions()), so it doesn't stop it being turned off or renamed.
	 */
	private refuseRule(input: RuleInput, others: Rule[], before?: Rule): { error: string } | null {
		const had = (label: string) => before?.actions.some((a) => a.do === "label" && a.label === label) === true;
		for (const action of input.actions) if (action.do === "label" && !had(action.label) && !this.label(action.label)) return { error: `No label named “${action.label}”` };
		if (input.ai !== null && others.filter((r) => r.ai !== null).length >= MAX_AI_RULES) return { error: `At most ${MAX_AI_RULES} rules can have an AI condition` };
		return null;
	}

	/**
	 * Runs the enabled rules on a message ingest() is delivering, in order, and records which matched. One with an AI
	 * condition matches only if the queue's model said so (IngestInput.ruleAnswers). Whether any did.
	 */
	private runRules(input: IngestInput): boolean {
		let matched = false;
		for (const rule of this.ruleList()) {
			if (!rule.enabled || !matchConditions(rule, input)) continue;
			const answer = rule.ai === null ? undefined : input.ruleAnswers?.[rule.id];
			if (rule.ai !== null && answer?.match !== true) continue;
			this.applyActions([input.id], rule.actions);
			this.recordRuns([input.id], rule, answer?.reason ?? null);
			matched = true;
			if (rule.stop) break;
		}
		return matched;
	}

	/**
	 * Does what a rule does to these messages. Spam and Trash take them out of the inbox and the Screener, as moving them
	 * there does, but judge nobody: a rule filing someone's mail says nothing new about them (modifyThreads()). A label
	 * deleted since the rule was written is skipped rather than made again.
	 */
	private applyActions(messageIds: string[], actions: RuleAction[]): void {
		for (const action of actions) {
			switch (action.do) {
				case "label":
					if (this.label(action.label)) this.addLabels(messageIds, [action.label]);
					break;
				case "star":
					this.addLabels(messageIds, ["starred"]);
					break;
				case "skip-inbox":
					this.removeLabels(messageIds, ["inbox"]);
					break;
				case "mark-read":
					this.sql.exec(`UPDATE messages SET is_read = 1 WHERE id IN (SELECT value FROM json_each(?1))`, JSON.stringify(messageIds));
					break;
				case "spam":
				case "trash":
					this.removeLabels(messageIds, ["inbox", "screener"]);
					this.addLabels(messageIds, [action.do]);
					break;
			}
		}
	}

	private recordRuns(messageIds: string[], rule: Rule, reason: string | null): void {
		this.sql.exec(
			`INSERT OR REPLACE INTO rule_runs (message_id, rule_id, rule_name, reason) SELECT value, ?2, ?3, ?4 FROM json_each(?1)`,
			JSON.stringify(messageIds),
			rule.id,
			rule.name,
			reason,
		);
	}

	/**
	 * The mail previewRule() and applyRule() try a rule on, newest first, as its conditions read it, and which of it the
	 * rule matches. Read a message at a time, and only the first RULE_SCAN_TEXT characters of each body: anyone can send
	 * mail big enough that the lot wouldn't fit in memory. New mail is matched on all of it (runRules()).
	 */
	private ruleScan(rule: Pick<RuleInput, "match" | "conditions">): { scanned: number; matched: { id: string; threadId: string }[] } {
		const rows = this.sql.exec<RuleFactsRow>(
			`SELECT m.id, m.thread_id, m.envelope_to, m.from_json, m.to_json, m.cc_json, m.subject, substr(m.text_body, 1, ${RULE_SCAN_TEXT}) AS text_body, m.sender, m.headers_json,
				EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.inline = 0) AS attached
			 FROM messages m WHERE m.direction = 'in'
				AND NOT EXISTS (SELECT 1 FROM message_labels l WHERE l.message_id = m.id AND l.label IN ('trash', 'spam'))
			 ORDER BY m.date DESC, m.id DESC LIMIT ${RULE_SCAN}`,
		);
		let scanned = 0;
		const matched: { id: string; threadId: string }[] = [];
		for (const r of rows) {
			scanned++;
			const facts: RuleFacts = {
				from: JSON.parse(r.from_json),
				to: JSON.parse(r.to_json),
				cc: JSON.parse(r.cc_json),
				envelopeTo: r.envelope_to,
				subject: r.subject,
				text: r.text_body,
				// Mail from before headers were kept matches no header condition.
				headers: r.headers_json ? JSON.parse(r.headers_json) : [],
				attachments: r.attached ? [{ inline: false }] : [],
				sender: { verified: r.sender },
			};
			if (matchConditions(rule, facts)) matched.push({ id: r.id, threadId: r.thread_id });
		}
		return { scanned, matched };
	}

	// ─── Failed ─────────────────────────────────────────────────────────────

	/**
	 * Lists inbound mail the queue gave up on under Failed, or updates the error of mail already there. Mail this mailbox
	 * has, or has deleted, stays out: an attempt that got it here can still fail on something after. A try with no error
	 * to report (inbound.ts) keeps the last one.
	 */
	async recordFailed(job: InboundJob, error: string | null): Promise<void> {
		if (this.sql.exec(`SELECT 1 FROM _meta WHERE key = 'destroying'`).toArray().length > 0) return;
		const known = this.sql.exec(`SELECT 1 FROM messages WHERE id = ?1 UNION ALL SELECT 1 FROM deleted_messages WHERE id = ?1`, job.ingestId);
		if (known.toArray().length > 0) return;
		this.sql.exec(
			`INSERT INTO failed (id, raw_key, envelope_from, envelope_to, address, subaddress, raw_size, received_at, error, failed_at, imported)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
			 ON CONFLICT (id) DO UPDATE SET error = coalesce(excluded.error, failed.error), failed_at = excluded.failed_at,
				imported = excluded.imported`,
			job.ingestId,
			job.rawKey,
			job.envelopeFrom,
			job.envelopeTo,
			// Imported mail can name no address at all.
			isValidAddress(job.envelopeTo) ? stripSubaddress(job.envelopeTo).base : "",
			job.subaddress,
			job.rawSize,
			job.receivedAt,
			error,
			Date.now(),
			job.imported ? JSON.stringify(job.imported) : null,
		);
		this.broadcast({ type: "failed.changed" });
	}

	/** Newest first. */
	async listFailed(query: AddressFilter): Promise<FailedMail[]> {
		return this.sql
			.exec<FailedRow>(
				`SELECT * FROM failed WHERE ${FAILED_IN_ADDRESSES("?1")} ORDER BY received_at DESC, id DESC LIMIT ?2`,
				addressParam(query),
				FAILED_LIMIT,
			)
			.toArray()
			.map((r) => ({
				id: r.id,
				from: r.envelope_from,
				to: r.envelope_to,
				size: r.raw_size,
				receivedAt: r.received_at,
				error: r.error,
				// A retry can only follow the failure it retries, even within the same millisecond. One older than the queue keeps
				// a job was dropped without being listed again, so it can be retried again.
				retrying: r.retried_at !== null && r.retried_at >= r.failed_at && r.retried_at > Date.now() - INGEST_WINDOW_MS,
			}));
	}

	/** Queues failed mail to be parsed again. It leaves Failed once ingest() delivers it, or comes back if it fails again. */
	async retryFailed(id: string): Promise<boolean> {
		const row = this.sql.exec<FailedRow>(`SELECT * FROM failed WHERE id = ?1`, id).toArray()[0];
		if (!row) return false;
		const job: InboundJob = {
			v: 1,
			ingestId: row.id,
			rawKey: row.raw_key,
			rawSize: row.raw_size,
			mailboxId: this.mailboxId(),
			envelopeFrom: row.envelope_from,
			envelopeTo: row.envelope_to,
			subaddress: row.subaddress,
			receivedAt: row.received_at,
		};
		if (row.imported) job.imported = JSON.parse(row.imported);
		await this.env.INBOUND.send(job);
		// Changes nothing if the retry delivered it, or someone deleted it, while it was being queued.
		this.sql.exec(`UPDATE failed SET retried_at = ?2 WHERE id = ?1`, id, Date.now());
		this.broadcast({ type: "failed.changed" });
		return true;
	}

	/**
	 * Deletes failed mail for good, as permanent deletion does: the tombstone keeps a retry still queued from delivering
	 * it, and its original goes once no other mailbox holds it (deleteTrashedOriginals). Files an attempt extracted
	 * before it failed go through trash; no row names them, so they're found by their prefix.
	 */
	async deleteFailed(id: string): Promise<boolean> {
		if (this.sql.exec(`SELECT 1 FROM failed WHERE id = ?1`, id).toArray().length === 0) return false;
		// Listed before anything changes, so a failed listing leaves the mail under Failed to delete again.
		const extracted: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.env.MAIL.list({ prefix: r2Keys.message(this.mailboxId(), id), cursor });
			extracted.push(...page.objects.map((o) => o.key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		// Armed before the commit, as deleteTrash() does, so a crash after it still has an alarm to finish the cleanup.
		await this.ctx.storage.setAlarm(Date.now());
		const deleted = this.ctx.storage.transactionSync(() => {
			// Checked again: it can have been delivered or deleted while the files were listed.
			const row = this.sql.exec<{ raw_key: string; received_at: number }>(`SELECT raw_key, received_at FROM failed WHERE id = ?1`, id).toArray()[0];
			if (!row) return false;
			this.sql.exec(`DELETE FROM failed WHERE id = ?1`, id);
			this.sql.exec(`INSERT OR IGNORE INTO deleted_messages (id, raw_key, received_at) VALUES (?1, ?2, ?3)`, id, row.raw_key, row.received_at);
			for (const key of extracted) this.queueTrash(key);
			return true;
		});
		if (!deleted) return false;
		await this.emptyTrash();
		await this.scheduleOutbox();
		this.broadcast({ type: "failed.changed" });
		return true;
	}

	/** Where failed mail's original is, to download it. */
	async failedRawKey(id: string): Promise<string | null> {
		return this.sql.exec<{ raw_key: string }>(`SELECT raw_key FROM failed WHERE id = ?1`, id).toArray()[0]?.raw_key ?? null;
	}

	/** For ingest() paths that find the message already here. */
	private clearFailed(id: string): void {
		if (this.sql.exec(`DELETE FROM failed WHERE id = ?1`, id).rowsWritten > 0) this.broadcast({ type: "failed.changed" });
	}

	// ─── Mutations ──────────────────────────────────────────────────────────

	/** Deletes only mail still in Trash at commit time, never an untrashed reply or an active send. Idempotent. */
	async deleteTrash(input: AddressFilter & { threadId?: string }): Promise<{ blocked: boolean; deleted: number; restoring?: true }> {
		// This alarm is durable before the transaction. It recovers cleanup after a crash or a lost response.
		await this.ctx.storage.setAlarm(Date.now());
		const result = this.ctx.storage.transactionSync((): { blocked: boolean; deleted: number; threadIds: string[]; restoring?: true } => {
			// The mail a restore under way brings back could need these bodies and files.
			if (this.restoring()) return { blocked: false, deleted: 0, threadIds: [], restoring: true };
			const messages = this.sql.exec<{
				id: string; thread_id: string; html_key: string | null; raw_key: string | null; received_at: number; pending: number;
			}>(
				`SELECT m.id, m.thread_id, m.html_key, m.raw_key, m.received_at,
					EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = m.id) OR m.delivery_status = 'sending' AS pending
				 FROM messages m JOIN message_labels l ON l.message_id = m.id AND l.label = 'trash'
				 WHERE (?1 IS NULL OR m.thread_id = ?1) AND ${IN_ADDRESSES("?2")}`,
				input.threadId ?? null, addressParam(input),
			).toArray();
			if (messages.some((m) => m.pending)) return { blocked: true, deleted: 0, threadIds: [] };
			const ids = JSON.stringify(messages.map((m) => m.id));
			const attachments = this.sql.exec<{ r2_key: string }>(
				`SELECT r2_key FROM attachments WHERE message_id IN (SELECT value FROM json_each(?1))`, ids,
			).toArray();
			for (const a of attachments) this.queueTrash(a.r2_key);
			for (const m of messages) {
				if (m.html_key) this.queueTrash(m.html_key);
				this.sql.exec(`INSERT INTO deleted_messages (id, raw_key, received_at) VALUES (?1, ?2, ?3)`, m.id, m.raw_key, m.received_at);
			}
			this.sql.exec(`DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE id IN (SELECT value FROM json_each(?1)))`, ids);
			// Foreign keys cascade labels, addresses, files, delivery state, and send ids together.
			this.sql.exec(`DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?1))`, ids);
			const threadIds = [...new Set(messages.map((m) => m.thread_id))];
			for (const id of threadIds) this.rebuildThread(id);
			return { blocked: false, deleted: messages.length, threadIds };
		});
		if (result.threadIds.length > 0) this.broadcast({ type: "threads.changed", threadIds: result.threadIds });
		await this.emptyTrash();
		await this.deleteTrashedOriginals();
		await this.scheduleOutbox();
		return result.restoring ? { blocked: false, deleted: 0, restoring: true } : { blocked: result.blocked, deleted: result.deleted };
	}

	/**
	 * The extracted objects of a copy no message row will point at. Its original goes through deleted_messages instead:
	 * one inbound original can be shared with other mailboxes, whose rows this object can't see, so only the delayed
	 * shared-original cleanup can say no one needs it.
	 */
	private queueCopyTrash(input: IngestInput): void {
		if (input.htmlKey) this.queueTrash(input.htmlKey);
		for (const a of input.attachments) this.queueTrash(a.r2Key);
		this.sql.exec(`INSERT OR IGNORE INTO deleted_messages (id, raw_key, received_at) VALUES (?1, ?2, ?3)`, input.id, input.rawKey, input.receivedAt);
	}

	private queueTrash(key: string): void {
		// Draft sources can still belong to another draft. Only the account's reference-aware cleanup owns them.
		if (isDraftFile(key)) return;
		this.sql.exec(`INSERT OR IGNORE INTO trash (r2_key) VALUES (?1)`, key);
	}

	/** Rebuild previews from surviving messages so deleted text and participants never linger in the list. */
	private rebuildThread(threadId: string): void {
		const left = this.sql.exec<{ date: number; snippet: string; from_json: string; to_json: string; cc_json: string }>(
			`SELECT date, snippet, from_json, to_json, cc_json FROM messages WHERE thread_id = ?1 ORDER BY date, id`, threadId,
		).toArray();
		if (left.length === 0) {
			this.sql.exec(`DELETE FROM threads WHERE id = ?1`, threadId);
			return;
		}
		this.sql.exec(`UPDATE threads SET snippet = '', last_message_at = 0, participants = '[]' WHERE id = ?1`, threadId);
		for (const m of left) this.touchThread(threadId, m.date, m.snippet, [JSON.parse(m.from_json), ...JSON.parse(m.to_json), ...JSON.parse(m.cc_json)]);
	}

	/** `define`: labels being added that this mailbox may not have yet (LabelDefSchema). Gives the threads that are here. */
	async modifyThreads(input: { threadIds: string[]; add?: string[]; remove?: string[]; define?: LabelDef[] }): Promise<string[]> {
		const add = input.add ?? [];
		// Trash and spam imply leaving the inbox, and the Screener.
		const remove = [...(input.remove ?? []), ...(add.some((l) => l === "trash" || l === "spam") ? ["inbox", "screener"] : [])];
		const { found, corrected, released } = this.ctx.storage.transactionSync(() => {
			const found = this.threadsHere(input.threadIds);
			const ids = this.messageIdsForThreads(input.threadIds);
			// Spam, Not spam, and letting someone in from the Screener teach it about the senders. Moving mail out of Spam
			// also says where the filter went wrong; the Screener only asked.
			const spam = this.labeled(ids, "spam");
			let wrong: string[] = [];
			let released: string[] = [];
			if (add.includes("spam")) {
				const already = new Set(spam);
				wrong = ids.filter((id) => !already.has(id));
				released = this.judgeSenders(this.reported(ids), "spam");
			} else if (add.includes("inbox")) {
				if (remove.includes("spam")) wrong = spam;
				released = this.judgeSenders([...wrong, ...(remove.includes("screener") ? this.labeled(ids, "screener") : [])], "trusted");
			}
			const corrected = this.verdictsOf(wrong);
			if (add.includes("spam") || remove.includes("spam")) this.forgetSetting(ids);
			this.removeLabels(ids, remove);
			this.defineLabels(input.define ?? []);
			this.addLabels(ids, add);
			return { found, corrected, released };
		});
		// What the filter decided for mail someone had to move, to tune it by. No content or addresses.
		if (corrected.length > 0) console.log(JSON.stringify({ msg: "spam verdict corrected", to: add.includes("spam") ? "spam" : "inbox", verdicts: corrected }));
		this.broadcast({ type: "threads.changed", threadIds: [...new Set([...input.threadIds, ...released])] });
		return found;
	}

	/**
	 * A banner's answer about one inbound message: Not spam or Let in (trusted), or Spam. It moves that message and judges
	 * only its sender, whoever else is in the thread; their other mail waiting in the Screener follows. False if there's
	 * no such inbound message.
	 */
	async judgeMessage(input: { messageId: string; verdict: "trusted" | "spam" }): Promise<boolean> {
		const moved = this.ctx.storage.transactionSync(() => {
			const row = this.sql
				.exec<{ thread_id: string }>(`SELECT thread_id FROM messages WHERE id = ?1 AND direction = 'in'`, input.messageId)
				.toArray()[0];
			if (!row) return null;
			const ids = [input.messageId];
			const wasSpam = this.labeled(ids, "spam").length > 0;
			const corrected = wasSpam === (input.verdict === "spam") ? [] : this.verdictsOf(ids);
			this.forgetSetting(ids);
			const released = this.judgeSenders(ids, input.verdict);
			// Out of Spam is into the inbox, not left in Trash too, as Move to inbox does.
			this.removeLabels(ids, input.verdict === "spam" ? ["inbox", "screener"] : ["spam", "trash", "screener"]);
			this.addLabels(ids, [input.verdict === "spam" ? "spam" : "inbox"]);
			return { threadIds: [...new Set([row.thread_id, ...released])], corrected };
		});
		if (moved === null) return false;
		if (moved.corrected.length > 0) console.log(JSON.stringify({ msg: "spam verdict corrected", to: input.verdict === "spam" ? "spam" : "inbox", verdicts: moved.corrected }));
		this.broadcast({ type: "threads.changed", threadIds: moved.threadIds });
		return true;
	}

	/** Stops or resumes a linked file's download link. Returns false if there's no such linked file. */
	async setLinkShared(messageId: string, attachmentId: string, shared: boolean): Promise<boolean> {
		const updated = this.sql
			.exec(
				`UPDATE attachments SET link_stopped = ?3 WHERE id = ?1 AND message_id = ?2 AND link_token IS NOT NULL RETURNING id`,
				attachmentId,
				messageId,
				shared ? 0 : 1,
			)
			.toArray();
		if (updated.length === 0) return false;
		const { thread_id } = this.sql.exec<{ thread_id: string }>(`SELECT thread_id FROM messages WHERE id = ?1`, messageId).one();
		this.broadcast({ type: "threads.changed", threadIds: [thread_id] });
		return true;
	}

	/** Gives the threads that are here. */
	async markRead(input: { threadIds: string[]; read: boolean }): Promise<string[]> {
		const found = this.threadsHere(input.threadIds);
		for (const threadId of input.threadIds) {
			this.sql.exec(`UPDATE messages SET is_read = ?2 WHERE thread_id = ?1`, threadId, input.read ? 1 : 0);
		}
		this.broadcast({ type: "threads.changed", threadIds: input.threadIds });
		return found;
	}

	/**
	 * Of these messages, the ones whose senders a Spam click on their threads reports. A thread from one sender speaks for
	 * them. In a conversation with several, someone already trusted isn't reported for what the others sent. Mail no one
	 * verifiably sent counts as someone else, even under a trusted sender's address: it may be forged to get them reported.
	 */
	private reported(messageIds: string[]): string[] {
		const rows = this.sql
			.exec<{ id: string; thread_id: string; sender: string | null; from_address: string; trusted: number }>(
				`SELECT m.id, m.thread_id, m.sender, lower(json_extract(m.from_json, '$.address')) AS from_address,
					json_extract(m.verdict_json, '$.kind') = 'trusted' OR EXISTS (SELECT 1 FROM senders s WHERE s.address = m.sender AND s.verdict = 'trusted') AS trusted
				 FROM messages m WHERE m.id IN (SELECT value FROM json_each(?1)) AND m.direction = 'in'`,
				JSON.stringify(messageIds),
			)
			.toArray();
		const people = new Map<string, Set<string>>();
		for (const r of rows) people.set(r.thread_id, (people.get(r.thread_id) ?? new Set()).add(r.sender ?? `unverified:${r.from_address}`));
		return rows.filter((r) => r.sender !== null && ((people.get(r.thread_id)?.size ?? 0) <= 1 || !r.trusted)).map((r) => r.id);
	}

	/**
	 * Someone moved these messages into or out of Spam themselves, so a setting no longer explains where they are: their
	 * banner stops naming it (Verdict `bySetting`).
	 */
	private forgetSetting(messageIds: string[]): void {
		this.sql.exec(
			`UPDATE messages SET verdict_json = json_remove(verdict_json, '$.bySetting')
			 WHERE id IN (SELECT value FROM json_each(?1)) AND json_extract(verdict_json, '$.bySetting') IS NOT NULL`,
			JSON.stringify(messageIds),
		);
	}

	private verdictsOf(messageIds: string[]): Verdict[] {
		return this.sql
			.exec<{ verdict_json: string }>(
				`SELECT verdict_json FROM messages WHERE id IN (SELECT value FROM json_each(?1)) AND direction = 'in' AND verdict_json IS NOT NULL`,
				JSON.stringify(messageIds),
			)
			.toArray()
			.map((r) => JSON.parse(r.verdict_json));
	}

	private labeled(messageIds: string[], label: string): string[] {
		return this.sql
			.exec<{ message_id: string }>(
				`SELECT message_id FROM message_labels WHERE label = ?2 AND message_id IN (SELECT value FROM json_each(?1))`,
				JSON.stringify(messageIds),
				label,
			)
			.toArray()
			.map((r) => r.message_id);
	}

	private threadsHere(threadIds: string[]): string[] {
		return this.sql
			.exec<{ id: string }>(`SELECT id FROM threads WHERE id IN (SELECT value FROM json_each(?1))`, JSON.stringify(threadIds))
			.toArray()
			.map((r) => r.id);
	}

	private messageIdsForThreads(threadIds: string[]): string[] {
		return threadIds.flatMap((t) =>
			this.sql.exec<{ id: string }>(`SELECT id FROM messages WHERE thread_id = ?1`, t).toArray().map((r) => r.id),
		);
	}

	// ─── Outbound ───────────────────────────────────────────────────────────

	/**
	 * Refused when a forward's original was cancelled while the forward was put together, taking its files with it
	 * ("gone"), while a restore refuses sends ("restoring"), or for a send a restore put back (endRestore(): "revoked").
	 */
	async enqueueSend(input: SendInput): Promise<SendQueued | SendRefused> {
		if (!input.id) return this.enqueueSendOnce(input);
		const pending = this.pendingSends.get(input.id);
		if (pending) return pending;
		// Coalesce concurrent retries before R2 I/O, so a duplicate cannot overwrite the HTML with new file-link tokens.
		const task = this.enqueueSendOnce(input);
		this.pendingSends.set(input.id, task);
		try {
			return await task;
		} finally {
			this.pendingSends.delete(input.id);
		}
	}

	private readonly pendingSends = new Map<string, Promise<SendQueued | SendRefused>>();

	private async enqueueSendOnce(input: SendInput): Promise<SendQueued | SendRefused> {
		this.bindMailboxId(input.mailboxId);
		// Before it joins the outbox, so applying a restore later can't take it for one the restore brought back.
		await this.applyLatestRestore();
		if (input.id) {
			const queued = await this.queuedSend(input.id);
			if (queued) return queued;
			// Revoked by a restore: the directory's list outlives this mailbox's copy, which a later restore rewinds.
			if (await isRevokedSend(this.env.DIRECTORY, input.mailboxId, input.id)) return { refused: "revoked" };
		}
		const now = Date.now();
		const id = input.id ?? ulid(now);
		const sendAt = now + Math.max(0, input.delayMs);

		const parent = input.parentMessageId
			? this.sql
					.exec<{ thread_id: string; message_id_header: string | null; refs: string }>(
						`SELECT thread_id, message_id_header, refs FROM messages WHERE id = ?1`,
						input.parentMessageId,
					)
					.toArray()[0]
			: undefined;

		const headers: Record<string, string> = {};
		if (parent?.message_id_header && isValidMessageId(parent.message_id_header)) {
			headers["In-Reply-To"] = parent.message_id_header;
			headers.References = buildReferences(JSON.parse(parent.refs), parent.message_id_header).join(" ");
		}

		const stored = (a: SendAttachmentRef, link: StoredAttachment["link"]): StoredAttachment => ({
			id: ulid(now),
			filename: a.filename,
			contentType: a.contentType,
			size: a.size,
			contentId: a.contentId ?? null,
			inline: a.contentId !== undefined,
			link,
			r2Key: a.r2Key,
		});
		const attached = input.attachments.map((a) => stored(a, null));
		const linked = input.links.map((a) => {
			const token = newLinkToken();
			return { file: stored(a, { token, shared: true }), url: input.linkBase + token };
		});
		const attachments = [...attached, ...linked.map((l) => l.file)];

		// The sent copy keeps the links too, so the sender sees what recipients got. They sit with the note, above a forward.
		const note = noteBody(input.markdown, linked.map((l) => ({ ...l.file, url: l.url })));
		const { text, html } = input.forward ? withForward(note, input.forward) : note;

		let htmlKey: string | null = null;
		if (html) {
			htmlKey = r2Keys.html(input.mailboxId, id);
			await this.env.MAIL.put(htmlKey, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
		}

		const payload: OutboxPayload = {
			from: input.from,
			to: input.to,
			cc: input.cc,
			bcc: input.bcc,
			subject: input.subject,
			text,
			html,
			headers,
			attachments,
			localRecipients: input.localRecipients,
			localOnly: input.localOnly,
			senderId: input.senderId,
		};

		const snippet = makeSnippet(text);
		// A forward's files are the original's (keepAttachments copies only composer sources). Asked with the insert,
		// so either the original's cancel sees this message has them (emptyTrash) or this sees they're gone.
		const forwarded = attachments.filter((a) => !needsAttachmentCopy(a)).map((a) => a.r2Key);
		// Threads of held mail that writing to its senders lets in (recordContacts()).
		let released: string[] = [];
		const inserted = this.ctx.storage.transactionSync((): { threadId: string } | SendRefused => {
			// Another retry can commit while HTML is written. Check in the insert's transaction, after the await.
			const existing = this.sql.exec<{ thread_id: string }>(`SELECT thread_id FROM messages WHERE id = ?1`, id).toArray()[0];
			if (existing) return { threadId: existing.thread_id };
			if (this.restoring()) return { refused: "restoring" };
			if (input.id !== undefined && this.meta(`revoked_send:${input.id}`)) return { refused: "revoked" };
			if (forwarded.some((key) => this.sql.exec(`SELECT 1 FROM attachments WHERE r2_key = ?1`, key).toArray().length === 0)) return { refused: "gone" };
			const threadId = parent?.thread_id ?? this.createThread(input.subject, now);
			const { rowid } = this.sql
				.exec<{ rowid: number }>(
					`INSERT INTO messages (id, thread_id, direction, in_reply_to, refs, from_json, to_json, cc_json, bcc_json,
						subject, snippet, date, received_at, text_body, html_key, is_read, delivery_status)
					 VALUES (?1, ?2, 'out', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12, ?13, 1, 'queued')
					 RETURNING rowid`,
					id,
					threadId,
					JSON.stringify(headers["In-Reply-To"] ? [headers["In-Reply-To"]] : []),
					JSON.stringify(headers.References ? headers.References.split(" ") : []),
					JSON.stringify(input.from),
					JSON.stringify(input.to),
					JSON.stringify(input.cc),
					JSON.stringify(input.bcc),
					input.subject,
					snippet,
					sendAt,
					text,
					htmlKey,
				)
				.one();
			this.addLabels([id], ["outbox"]);
			this.addAddress(id, normalizeAddress(input.from.address));
			for (const a of attachments) this.insertAttachment(id, a);
			this.indexMessage(rowid, input.subject, input.from, [...input.to, ...input.cc, ...input.bcc], text);
			this.touchThread(threadId, sendAt, snippet, [input.from, ...input.to, ...input.cc]);
			if (!input.automatic) released = this.recordContacts([...input.to, ...input.cc, ...input.bcc], true, now);
			this.sql.exec(`INSERT INTO outbox (message_id, send_at, payload) VALUES (?1, ?2, ?3)`, id, sendAt, JSON.stringify(payload));
			return { threadId };
		});
		if ("refused" in inserted) {
			if (htmlKey) this.sql.exec(`INSERT OR IGNORE INTO trash (r2_key) VALUES (?1)`, htmlKey);
			await this.emptyTrash();
			return inserted;
		}
		const { threadId } = inserted;

		await this.scheduleOutbox();
		this.broadcast({ type: "threads.changed", threadIds: [...new Set([threadId, ...released])] });
		// Gone only if undone as it was queued.
		return (await this.queuedSend(id)) ?? { refused: "gone" };
	}

	/**
	 * Undo send: only possible while the message is still waiting in the outbox. Not for a retry of mail that
	 * already went out to someone, since undoing deletes the message.
	 */
	async cancelSend(messageId: string): Promise<boolean> {
		const row = this.sql
			.exec<{ thread_id: string; rowid: number; html_key: string | null }>(
				`SELECT m.thread_id, m.rowid, m.html_key FROM outbox o JOIN messages m ON m.id = o.message_id
				 WHERE o.message_id = ?1 AND m.delivery_status = 'queued' AND m.provider_message_id IS NULL`,
				messageId,
			)
			.toArray()[0];
		if (!row) return false;
		// Its own files in R2 go with it: copies an attempt made (keepAttachments), a retry's, and its body. A forward's are
		// the original's, and trash keeps any another message still has. Composer sources stay for Undo's new draft.
		// (An attempt still copying clears up after itself.)
		const own = this.sql
			.exec<{ id: string; r2_key: string }>(`SELECT id, r2_key FROM attachments WHERE message_id = ?1`, messageId)
			.toArray()
			.filter((a) => a.r2_key === r2Keys.attachment(this.mailboxId(), messageId, a.id))
			.map((a) => a.r2_key);
		if (row.html_key) own.push(row.html_key);
		this.ctx.storage.transactionSync(() => {
			for (const key of own) this.sql.exec(`INSERT OR IGNORE INTO trash (r2_key) VALUES (?1)`, key);
			this.sql.exec(`DELETE FROM messages_fts WHERE rowid = ?1`, row.rowid);
			this.sql.exec(`DELETE FROM outbox WHERE message_id = ?1`, messageId);
			this.sql.exec(`DELETE FROM message_labels WHERE message_id = ?1`, messageId);
			this.sql.exec(`DELETE FROM attachments WHERE message_id = ?1`, messageId);
			this.sql.exec(`DELETE FROM messages WHERE id = ?1`, messageId);
			const left = this.sql
				.exec<{ date: number; snippet: string; from_json: string; to_json: string; cc_json: string }>(
					`SELECT date, snippet, from_json, to_json, cc_json FROM messages WHERE thread_id = ?1 ORDER BY date, id`,
					row.thread_id,
				)
				.toArray();
			if (left.length === 0) {
				this.sql.exec(`DELETE FROM thread_refs WHERE thread_id = ?1`, row.thread_id);
				this.sql.exec(`DELETE FROM threads WHERE id = ?1`, row.thread_id);
				return;
			}
			// The thread's preview may be the cancelled message's (its text, send time, recipients): rebuild it from the rest, oldest first.
			this.sql.exec(`UPDATE threads SET snippet = '', last_message_at = 0, participants = '[]' WHERE id = ?1`, row.thread_id);
			for (const m of left) {
				this.touchThread(row.thread_id, m.date, m.snippet, [JSON.parse(m.from_json), ...JSON.parse(m.to_json), ...JSON.parse(m.cc_json)]);
			}
		});
		await this.emptyTrash();
		await this.scheduleOutbox();
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		return true;
	}

	/** Who a retry would go to, and as whom, so the API can check the sender and route the recipients first. */
	async retryTarget(messageId: string): Promise<{ from: string; recipients: string[] } | null> {
		const target = this.findRetry(messageId);
		return target && { from: target.from.address, recipients: [...target.recipients] };
	}

	/**
	 * Puts a failed or bounced message back in the outbox, addressed to whoever it didn't reach (see findRetry).
	 * It's the same message: a retry of mail that already went out keeps its date, and delivery events for
	 * either send still land on it (the `sends` table).
	 */
	async retrySend(messageId: string, local: LocalRecipient[], senderId: string): Promise<boolean | "restoring"> {
		await this.applyLatestRestore();
		const htmlKey = this.sql.exec<{ html_key: string | null }>(`SELECT html_key FROM messages WHERE id = ?1`, messageId).toArray()[0]?.html_key;
		const html = htmlKey ? await (await this.env.MAIL.get(htmlKey))?.text() : undefined;
		// Checked after reading R2, since other calls can run while it waits.
		const target = this.findRetry(messageId);
		if (!target) return false;

		const { row, recipients } = target;
		const inReplyTo: string[] = JSON.parse(row.in_reply_to).filter(isValidMessageId).slice(0, 1);
		const refs: string[] = buildReferences(JSON.parse(row.refs), null);
		const localRecipients = local.filter((r) => recipients.has(r.address));
		const payload: OutboxPayload = {
			from: target.from,
			to: target.to,
			cc: target.cc,
			bcc: target.bcc,
			subject: row.subject,
			text: row.text_body ?? "",
			html,
			headers: {
				...(inReplyTo[0] ? { "In-Reply-To": inReplyTo[0] } : {}),
				...(refs.length ? { References: refs.join(" ") } : {}),
			},
			attachments: this.sql.exec<AttachmentRow>(`SELECT * FROM attachments WHERE message_id = ?1`, messageId).toArray().map(toStoredAttachment),
			localRecipients,
			localOnly: localRecipients.length === recipients.size,
			senderId,
		};

		const queued = this.ctx.storage.transactionSync(() => {
			if (this.restoring()) return false;
			this.sql.exec(`INSERT INTO outbox (message_id, send_at, payload) VALUES (?1, ?2, ?3)`, messageId, Date.now(), JSON.stringify(payload));
			this.sql.exec(`UPDATE messages SET delivery_status = 'queued', delivery_detail = NULL WHERE id = ?1`, messageId);
			return true;
		});
		if (!queued) return "restoring";
		await this.scheduleOutbox();
		this.broadcast({ type: "delivery.changed", messageId, status: "queued" });
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		return true;
	}

	/** Who a retry goes to (see retryAddressing). Null when there's nothing to retry, including while one is queued. */
	private findRetry(messageId: string): Retry | null {
		const row = this.sql
			.exec<RetryRow>(
				`SELECT m.thread_id, m.from_json, m.to_json, m.cc_json, m.bcc_json, m.subject, m.text_body, m.in_reply_to, m.refs,
					m.provider_message_id, m.delivery_status,
					(SELECT json_group_array(d.recipient) FROM deliveries d WHERE d.message_id = m.id AND ${REFUSED}) AS refused
				 FROM messages m
				 WHERE m.id = ?1 AND m.direction = 'out' AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = m.id)`,
				messageId,
			)
			.toArray()[0];
		if (!row?.delivery_status || !RETRYABLE.has(row.delivery_status)) return null;
		const addressing = retryAddressing(
			{ to: JSON.parse(row.to_json), cc: JSON.parse(row.cc_json), bcc: JSON.parse(row.bcc_json) },
			row.provider_message_id === null ? null : new Set<string>(JSON.parse(row.refused)),
		);
		return addressing.recipients.size > 0 ? { row, from: JSON.parse(row.from_json), ...addressing } : null;
	}

	private async scheduleOutbox(): Promise<void> {
		if (this.sql.exec(`SELECT 1 FROM _meta WHERE key = 'destroying'`).toArray().length > 0) {
			await this.ctx.storage.setAlarm(Date.now() + TRASH_RETRY_MS);
			return;
		}
		const due = this.sql.exec<{ at: number | null }>(`SELECT min(send_at) AS at FROM outbox`).one().at;
		const retry = this.sql.exec(`${DELETABLE_TRASH} LIMIT 1`).toArray().length > 0 ? Date.now() + TRASH_RETRY_MS : null;
		const raw = this.sql.exec<{ at: number | null }>(`SELECT min(received_at) + ?1 AS at FROM deleted_messages WHERE raw_key IS NOT NULL`, INGEST_WINDOW_MS).one().at;
		const wait = Number(this.meta("originals_wait") ?? 0);
		const times = [due, retry, raw === null ? null : Math.max(raw, Date.now() + TRASH_RETRY_MS, wait)].filter((at) => at !== null);
		const next = times.length > 0 ? Math.min(...times) : null;
		if (next === null) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > next) await this.ctx.storage.setAlarm(next);
	}

	/**
	 * Recipients routed back into this mailbox get the sent copy as their received copy: labelled and
	 * unread like inbound mail. When the send also went out through Email Sending, the copy that loops
	 * back through MX is merged into this one by ingest().
	 */
	private deliverLocally(messageId: string, recipients: LocalRecipient[]): void {
		const now = Date.now();
		for (const r of recipients) {
			this.addLabels([messageId], r.labels);
			this.addAddress(messageId, stripSubaddress(r.address).base);
			this.sql.exec(
				`INSERT OR REPLACE INTO deliveries (message_id, recipient, status, detail, updated_at) VALUES (?1, ?2, 'delivered', NULL, ?3)`,
				messageId,
				normalizeAddress(r.address),
				now,
			);
		}
		this.sql.exec(`UPDATE messages SET is_read = 0 WHERE id = ?1`, messageId);
	}

	/** Drains due outbox rows. Each message is handled independently so one failure can't block the rest. */
	override async alarm(): Promise<void> {
		if (this.sql.exec(`SELECT 1 FROM _meta WHERE key = 'destroying'`).toArray().length > 0) return this.destroy();
		await this.emptyTrash();
		await this.deleteTrashedOriginals();
		// Before anything due goes, in case the restore's own finishRestore() hasn't run yet.
		// One cutoff for both, so nothing comes due between asking and choosing what to send.
		const cutoff = Date.now();
		const anyDue = this.sql.exec(`SELECT 1 FROM outbox WHERE send_at <= ?1 LIMIT 1`, cutoff).toArray().length > 0;
		if (anyDue && !(await this.askDirectory(() => this.applyLatestRestore()))) return;
		const due = this.sql
			.exec<{ message_id: string; attempts: number; payload: string; delivery_status: DeliveryStatus; thread_id: string }>(
				`SELECT o.message_id, o.attempts, o.payload, m.delivery_status, m.thread_id
				 FROM outbox o JOIN messages m ON m.id = o.message_id
				 WHERE o.send_at <= ?1 ORDER BY o.send_at LIMIT ?2`,
				cutoff,
				OUTBOX_BATCH,
			)
			.toArray();

		for (const row of due) {
			if (row.delivery_status === "sending") {
				// A previous attempt was interrupted after handing off to Email Sending.
				// Don't risk a duplicate: surface it to the user instead.
				this.finishSend(row.message_id, row.thread_id, { status: "failed", detail: "Interrupted mid-send; check Sent logs before retrying." });
				continue;
			}
			// A removed person's mailbox sends nothing (worker/removals.ts): what comes due meanwhile fails, for them to send
			// again if they're restored. Asked for each message, as a removal can land while an earlier one goes, so none starts
			// after it.
			const inUse = await this.askDirectory(() => mailboxInUse(this.env.DIRECTORY, this.mailboxId()));
			if (!inUse) return;
			if (!inUse.answer) {
				this.finishSend(row.message_id, row.thread_id, { status: "failed", detail: "Not sent: this mailbox was removed from Magnus when it was due." });
				continue;
			}
			const payload: OutboxPayload = JSON.parse(row.payload);
			// Nor does anything someone queued once they may no longer send it: suspended or gone, out of the mailbox,
			// or with the From address's send permission revoked. In a shared mailbox the others see it failed, and send it
			// again if it should go. Rows from before senderId was recorded can't prove who queued them, so they fail closed.
			const { senderId } = payload;
			if (senderId === undefined) {
				this.finishSend(row.message_id, row.thread_id, { status: "failed", detail: "Not sent: whoever sent it couldn't be checked when it was due." });
				continue;
			}
			const allowed = await this.reauthorizeSend(row.message_id, row.thread_id, payload, senderId);
			if (allowed === undefined) return;
			if (allowed !== true) continue;

			let providerMessageId: string | undefined;
			let handoff: number;
			let attemptCounted = false;
			try {
				// Kept while still `queued`, so Undo still works and a copy cut short is simply redone.
				const attachments = await this.keepAttachments(row.message_id, payload.attachments);
				// Linked files stay behind; the text already links to them. (Rows queued before links existed lack the field.)
				const attached = payload.localOnly ? [] : await this.loadAttachments(attachments.filter((a) => !a.link));
				// Asked again after file work, immediately before the handoff, so a revocation meanwhile can't slip through. Undo
				// may have landed during the file work, this question, or while an earlier row sent: the message is gone, so
				// its copies go too. Nothing awaits between this and the handoff, so Undo can't land after it.
				const stillAllowed = await this.reauthorizeSend(row.message_id, row.thread_id, payload, senderId);
				if (stillAllowed === undefined) return;
				if (stillAllowed === "undone") {
					await this.deleteCopies(row.message_id, payload.attachments);
					continue;
				}
				if (!stillAllowed) continue;
				this.sql.exec(`UPDATE outbox SET attempts = attempts + 1 WHERE message_id = ?1`, row.message_id);
				attemptCounted = true;
				// Taken before anything reaches Email Sending, so every delivery event for this send is newer.
				handoff = Date.now();
				if (!payload.localOnly) {
					// Only now could a crash leave the message with Email Sending, so only now is it `sending` (see above).
					this.sql.exec(`UPDATE messages SET delivery_status = 'sending' WHERE id = ?1`, row.message_id);
					providerMessageId = (await this.env.EMAIL.send(buildSendRequest(payload, attached))).messageId;
				}
			} catch (err) {
				// Undone while its files were copied or read, before this failed: nothing to retry, only the copies made since.
				if (!this.inOutbox(row.message_id)) {
					await this.deleteCopies(row.message_id, payload.attachments);
					continue;
				}
				const code = typeof err === "object" && err && "code" in err ? String(err.code) : "E_UNKNOWN";
				const detail = `${code}: ${err instanceof Error ? err.message : String(err)}`;
				if (!attemptCounted) this.sql.exec(`UPDATE outbox SET attempts = attempts + 1 WHERE message_id = ?1`, row.message_id);
				const attempts = row.attempts + 1;
				if (TRANSIENT_SEND_ERRORS.has(code) && attempts < MAX_SEND_ATTEMPTS) {
					const backoff = Math.min(30_000 * 2 ** (attempts - 1), 3_600_000);
					this.sql.exec(`UPDATE outbox SET send_at = ?2 WHERE message_id = ?1`, row.message_id, Date.now() + backoff);
					this.sql.exec(`UPDATE messages SET delivery_status = 'queued', delivery_detail = ?2 WHERE id = ?1`, row.message_id, detail);
				} else {
					this.finishSend(row.message_id, row.thread_id, { status: "failed", detail });
				}
				console.error(JSON.stringify({ msg: "send failed", messageId: row.message_id, code, attempts }));
				continue;
			}

			this.finishSend(row.message_id, row.thread_id, { status: "sent", providerMessageId, payload, handoff });
			await this.emptyTrash();
		}

		await this.scheduleOutbox();
	}

	private async loadAttachments(attachments: StoredAttachment[]): Promise<EmailAttachment[]> {
		return Promise.all(
			attachments.map(async (a) => {
				const obj = await this.env.MAIL.get(a.r2Key).catch(storageFailed);
				if (!obj) throw Object.assign(new Error(`Attachment missing: ${a.filename}`), { code: "E_ATTACHMENT_MISSING" });
				const part = { content: await obj.arrayBuffer().catch(storageFailed), filename: a.filename, type: a.contentType };
				return a.inline && a.contentId
					? { ...part, disposition: "inline" as const, contentId: a.contentId }
					: { ...part, disposition: "attachment" as const };
			}),
		);
	}

	/**
	 * Composer files get a permanent copy with each sent message. Legacy uploads may expire; account-owned draft
	 * sources can be shared by conflict copies and are kept until draft cleanup finds no references.
	 * The payload still names the sources, so a retry skips any whose row already moved.
	 * Streamed rather than buffered: linked files run up to MAX_UPLOAD_BYTES.
	 */
	private async keepAttachments(messageId: string, attachments: StoredAttachment[]): Promise<StoredAttachment[]> {
		const kept: StoredAttachment[] = [];
		for (const a of attachments) {
			if (!needsAttachmentCopy(a)) {
				kept.push(a);
				continue;
			}
			const r2Key = r2Keys.attachment(this.mailboxId(), messageId, a.id);
			const moved = this.sql.exec(`SELECT 1 FROM attachments WHERE id = ?1 AND r2_key = ?2`, a.id, r2Key).toArray().length > 0;
			if (!moved) {
				const upload = await this.env.MAIL.get(a.r2Key).catch(storageFailed);
				if (!upload) throw Object.assign(new Error(`Attachment missing: ${a.filename}`), { code: "E_ATTACHMENT_MISSING" });
				await this.env.MAIL.put(r2Key, upload.body, { httpMetadata: { contentType: a.contentType } }).catch(storageFailed);
				this.sql.exec(`UPDATE attachments SET r2_key = ?2 WHERE id = ?1`, a.id, r2Key);
			}
			kept.push({ ...a, r2Key });
		}
		return kept;
	}

	/** Whether the message still waits to send. Undo takes it out, maybe while an alarm is working on it. */
	private inOutbox(messageId: string): boolean {
		return this.sql.exec(`SELECT 1 FROM outbox WHERE message_id = ?1`, messageId).toArray().length > 0;
	}

	/**
	 * Removes what keepAttachments made for a message that won't be sent. Its sources stay for Undo's new draft.
	 * The copies go through trash, so any R2 won't delete now are tried again rather than left for good.
	 */
	private async deleteCopies(messageId: string, attachments: StoredAttachment[]): Promise<void> {
		for (const a of attachments.filter(needsAttachmentCopy)) {
			this.sql.exec(`INSERT OR IGNORE INTO trash (r2_key) VALUES (?1)`, r2Keys.attachment(this.mailboxId(), messageId, a.id));
		}
		await this.emptyTrash();
	}

	/**
	 * Deletes from R2 what's in trash and no message has. Whatever R2 refuses stays, and the alarm comes back for it
	 * (scheduleOutbox), as it does once the last message to have one is cancelled too.
	 */
	private async emptyTrash(): Promise<void> {
		const keys = this.sql.exec<{ r2_key: string }>(`${DELETABLE_TRASH} LIMIT 1000`).toArray().map((r) => r.r2_key);
		if (keys.length === 0) return;
		const deleted = await this.env.MAIL.delete(keys).then(
			() => true,
			() => false,
		);
		if (deleted) this.sql.exec(`DELETE FROM trash WHERE r2_key IN (SELECT value FROM json_each(?1))`, JSON.stringify(keys));
		// More than one batch, or an R2 failure: remaining work always gets another alarm.
		await this.scheduleOutbox();
	}

	/** Shared originals wait out inbound retries, then go only if every other mailbox has let them go. */
	private async deleteTrashedOriginals(): Promise<void> {
		const rows = this.sql.exec<{ id: string; raw_key: string }>(
			`SELECT id, raw_key FROM deleted_messages WHERE raw_key IS NOT NULL AND received_at <= ?1 LIMIT 1000`,
			Date.now() - INGEST_WINDOW_MS,
		).toArray();
		if (rows.length === 0) return;
		try {
			const { results } = await this.env.DIRECTORY.prepare(`SELECT id FROM mailboxes WHERE id != ?1`).bind(this.mailboxId()).all<{ id: string }>();
			const held = new Set((await Promise.all(results.map((m) => this.env.MAILBOX.getByName(m.id).holding(rows.map((r) => r.id))))).flat());
			const replay = await this.replayingUntil();
			if (replay > Date.now()) {
				this.sql.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES ('originals_wait', ?1)`, String(replay));
				await this.scheduleOutbox();
				return;
			}
			const keys = rows.filter((r) => !held.has(r.id)).map((r) => r.raw_key);
			if (keys.length > 0) await this.env.MAIL.delete(keys);
			// Another holder owns its original's eventual cleanup. Keep the id even after cleanup to block replay.
			for (const row of rows) this.sql.exec(`UPDATE deleted_messages SET raw_key = NULL WHERE id = ?1 AND raw_key = ?2`, row.id, row.raw_key);
		} catch (error) {
			console.error(JSON.stringify({ msg: "deleted originals cleanup failed", mailboxId: this.mailboxId(), error: String(error) }));
			// Fail closed: keep the jobs and retry both failed checks and failed R2 deletes.
			await this.scheduleOutbox();
		}
	}

	private finishSend(
		messageId: string,
		threadId: string,
		outcome: { status: "failed"; detail: string } | { status: "sent"; providerMessageId?: string; payload: OutboxPayload; handoff: number },
	): void {
		const now = Date.now();
		const sent = outcome.status === "sent" ? outcome : null;
		const headerId = sent?.providerMessageId ? ensureAngleBrackets(sent.providerMessageId) : null;
		const status = this.ctx.storage.transactionSync((): DeliveryStatus => {
			this.sql.exec(`DELETE FROM outbox WHERE message_id = ?1`, messageId);
			// A failed retry keeps the ids of the send before it, and a retry keeps the date the message first went out.
			this.sql.exec(
				`UPDATE messages SET delivery_status = ?2, delivery_detail = ?3,
					provider_message_id = coalesce(?4, provider_message_id), message_id_header = coalesce(?5, message_id_header),
					date = CASE WHEN ?2 = 'sent' AND provider_message_id IS NULL THEN ?6 ELSE date END
				 WHERE id = ?1`,
				messageId,
				outcome.status,
				outcome.status === "failed" ? outcome.detail : null,
				sent?.providerMessageId ?? null,
				headerId,
				now,
			);
			if (!sent) return outcome.status;
			// Commit legacy-upload cleanup with the send. Shared draft sources belong to cleanDraftFiles instead.
			for (const a of sent.payload.attachments.filter((file) => file.r2Key.startsWith("uploads/"))) {
				this.sql.exec(`INSERT OR IGNORE INTO trash (r2_key) VALUES (?1)`, a.r2Key);
			}
			this.removeLabels([messageId], ["outbox"]);
			this.addLabels([messageId], ["sent"]);
			if (headerId) {
				// We can't set Message-ID ourselves; register what Email Sending gave us so replies thread and its
				// delivery events find this message.
				this.registerRef(headerId, threadId);
				this.sql.exec(`INSERT OR IGNORE INTO sends (provider_message_id, message_id) VALUES (?1, ?2)`, headerId, messageId);
			}
			// Everyone it went to is `sent` until their server answers, so it's delivered only once they all are. A retry's
			// recipients start over from the handoff: events from the send before are older, so they no longer apply.
			// Everyone else in a retry of mail that already went out keeps their state, which may be worse than `sent`
			// (a complaint, a deferral).
			const { to, cc, bcc, localRecipients = [] } = sent.payload;
			this.sql.exec(
				`INSERT INTO deliveries (message_id, recipient, status, detail, updated_at)
				 SELECT ?1, value, 'sent', NULL, ?3 FROM json_each(?2) WHERE true
				 ON CONFLICT (message_id, recipient) DO UPDATE SET status = 'sent', detail = NULL, updated_at = excluded.updated_at`,
				messageId,
				JSON.stringify([...to, ...cc, ...bcc].map((a) => normalizeAddress(a.address))),
				sent.handoff,
			);
			if (localRecipients.length > 0) this.deliverLocally(messageId, localRecipients);
			return this.rollUpDelivery(messageId);
		});
		this.broadcast({ type: "delivery.changed", messageId, status });
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
	}

	/** Applies an Email Sending lifecycle event. Returns false if the message isn't in this mailbox. */
	async applyDeliveryEvent(event: DeliveryEventInput): Promise<boolean> {
		const msg = this.sql
			.exec<{ id: string; thread_id: string }>(
				`SELECT m.id, m.thread_id FROM sends s JOIN messages m ON m.id = s.message_id WHERE s.provider_message_id = ?1`,
				ensureAngleBrackets(event.providerMessageId),
			)
			.toArray()[0];
		if (!msg) return false;

		this.sql.exec(
			`INSERT INTO deliveries (message_id, recipient, status, detail, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
			 ON CONFLICT (message_id, recipient) DO UPDATE SET status = excluded.status, detail = excluded.detail,
				updated_at = excluded.updated_at
			 WHERE excluded.updated_at >= deliveries.updated_at`,
			msg.id,
			normalizeAddress(event.recipient),
			event.status,
			event.detail,
			event.at,
		);
		this.broadcast({ type: "delivery.changed", messageId: msg.id, status: this.rollUpDelivery(msg.id) });
		return true;
	}

	/** Sets a message's status to the worst of its recipients' (summarizeDelivery) and returns it. */
	private rollUpDelivery(messageId: string): DeliveryStatus {
		const statuses = this.sql
			.exec<{ status: DeliveryStatus; detail: string | null }>(`SELECT status, detail FROM deliveries WHERE message_id = ?1`, messageId)
			.toArray();
		const summary = summarizeDelivery(statuses);
		this.sql.exec(
			`UPDATE messages SET delivery_status = ?2, delivery_detail = ?3 WHERE id = ?1`,
			messageId,
			summary.status,
			summary.detail,
		);
		return summary.status;
	}

	/**
	 * The DO name is the mailbox id, but `ctx.id.name` isn't populated in every context
	 * (alarms, cross-process local dev), so callers pass it and we remember it for the alarm.
	 */
	private bindMailboxId(mailboxId: string): string {
		const stored = this.sql.exec<{ value: string }>(`SELECT value FROM _meta WHERE key = 'mailbox_id'`).toArray()[0];
		if (stored && stored.value !== mailboxId) throw new Error(`Mailbox id mismatch: ${mailboxId} != ${stored.value}`);
		if (!stored) this.sql.exec(`INSERT INTO _meta (key, value) VALUES ('mailbox_id', ?1)`, mailboxId);
		return mailboxId;
	}

	private mailboxId(): string {
		const stored = this.sql.exec<{ value: string }>(`SELECT value FROM _meta WHERE key = 'mailbox_id'`).toArray()[0];
		const id = stored?.value ?? this.ctx.id.name;
		if (!id) throw new Error("Mailbox id unknown; enqueueSend binds it before any alarm runs");
		return id;
	}
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Composer sources need per-message copies, independently of who owns their eventual cleanup. */
function needsAttachmentCopy(a: StoredAttachment): boolean {
	return a.r2Key.startsWith("uploads/") || isDraftFile(a.r2Key);
}

function isDraftFile(key: string): boolean { return /^m\/[^/]+\/draft-files\//.test(key); }

/** R2 failing mid-copy passes, so it's retried like a transient send error. */
function storageFailed(err: unknown): never {
	throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { code: "E_STORAGE" });
}

/** Defense in depth for header-ish structured fields, including names and metadata inbound mail supplied. */
const stripHeaderBreaks = (value: string) => value.replace(/[\x00\r\n]/g, "");

function buildSendRequest(p: OutboxPayload, attachments: EmailAttachment[]): EmailMessageBuilder {
	const toEmail = (a: Address) => {
		const name = a.name ? stripHeaderBreaks(a.name) : "";
		return name ? { email: a.address, name } : a.address;
	};
	const cc = p.cc.length ? { cc: p.cc.map(toEmail) } : {};
	const bcc = p.bcc.length ? { bcc: p.bcc.map(toEmail) } : {};
	// A retry to Bcc'd recipients alone has nobody in To, which Email Sending allows as long as there's a Bcc.
	const destinations: EmailDestinations = p.to.length ? { to: p.to.map(toEmail), ...cc, ...bcc } : { bcc: p.bcc.map(toEmail) };
	const parts: EmailAttachment[] = attachments.map((a) =>
		a.disposition === "inline"
			? { ...a, filename: stripHeaderBreaks(a.filename), type: stripHeaderBreaks(a.type), contentId: stripHeaderBreaks(a.contentId) }
			: { ...a, filename: stripHeaderBreaks(a.filename), type: stripHeaderBreaks(a.type) },
	);
	return {
		from: toEmail(p.from),
		...destinations,
		subject: stripHeaderBreaks(p.subject),
		text: p.text,
		...(p.html ? { html: p.html } : {}),
		...(Object.keys(p.headers).length ? { headers: p.headers } : {}),
		...(parts.length ? { attachments: parts } : {}),
	};
}

/** Worst-first: any hard failure wins, then in-flight states, then delivered. */
function summarizeDelivery(rows: { status: DeliveryStatus; detail: string | null }[]): {
	status: DeliveryStatus;
	detail: string | null;
} {
	const order: DeliveryStatus[] = ["bounced", "rejected", "failed", "complained", "deferred", "sent", "delivered"];
	for (const status of order) {
		const hit = rows.find((r) => r.status === status);
		if (hit) return { status, detail: hit.detail };
	}
	return { status: "sent", detail: null };
}

/** Turn free text into a safe FTS5 query: every term quoted, last term prefix-matched. */
function toFtsQuery(input: string, column?: "sender"): string | null {
	const terms = input
		.split(/\s+/)
		.map((t) => t.replaceAll('"', ""))
		.filter(Boolean)
		.slice(0, 12);
	if (terms.length === 0) return null;
	return terms.map((t, i) => `${column ? `${column} : ` : ""}${i === terms.length - 1 ? `"${t}"*` : `"${t}"`}`).join(" ");
}

/** A label's name with a number after it, for one beside a label of the same name: still a name LabelNameSchema takes. */
function numbered(name: string, n: number): string {
	const suffix = ` ${n}`;
	return `${name.slice(0, 64 - suffix.length).trimEnd()}${suffix}`;
}

function toLabel(r: LabelRow): Label {
	return { key: r.key, name: r.name, parent: r.parent, color: r.color, position: r.position, hidden: r.hidden === 1 };
}

function toThreadSummary(r: ThreadRow): ThreadSummary {
	return {
		id: r.id,
		subject: r.subject,
		snippet: r.snippet,
		lastMessageAt: r.last_message_at,
		messageCount: r.message_count,
		unreadCount: r.unread_count,
		participants: JSON.parse(r.participants),
		labels: JSON.parse(r.labels),
		addresses: JSON.parse(r.addresses),
	};
}

function toStoredAttachment(a: AttachmentRow): StoredAttachment {
	return { ...toAttachmentMeta(a), r2Key: a.r2_key };
}

function toAttachmentMeta(a: AttachmentRow): AttachmentMeta {
	return {
		id: a.id,
		filename: a.filename,
		contentType: a.content_type,
		size: a.size,
		contentId: a.content_id,
		inline: a.inline === 1,
		link: a.link_token === null ? null : { token: a.link_token, shared: a.link_stopped === 0 },
	};
}

function toMessageDetail(m: MessageRow, attachments: AttachmentRow[], undelivered: string[], rules: RuleHit[]): MessageDetail {
	return {
		id: m.id,
		threadId: m.thread_id,
		direction: m.direction,
		messageIdHeader: m.message_id_header,
		from: JSON.parse(m.from_json),
		to: JSON.parse(m.to_json),
		cc: JSON.parse(m.cc_json),
		bcc: JSON.parse(m.bcc_json),
		replyTo: JSON.parse(m.reply_to_json),
		subject: m.subject,
		date: m.date,
		text: m.text_body,
		hasHtml: m.html_key !== null,
		isRead: m.is_read === 1,
		labels: JSON.parse(m.labels),
		attachments: attachments.map(toAttachmentMeta),
		delivery: m.delivery_status ? { status: m.delivery_status, detail: m.delivery_detail, undelivered } : null,
		auth: m.auth_json ? JSON.parse(m.auth_json) : null,
		verdict: m.verdict_json ? JSON.parse(m.verdict_json) : null,
		senderVerified: m.sender !== null,
		imported: m.imported_source !== null || (m.raw_key?.endsWith("/original.eml") ?? false),
		importSource: m.imported_source,
		rules,
		// Mail from before headers were kept has none to offer.
		unsubscribe: m.direction === "in" && m.headers_json !== null && m.headers_json.includes('"list-unsubscribe"') && offersUnsubscribe(JSON.parse(m.headers_json)),
	};
}

function toRule(r: RuleRow): Rule {
	return { id: r.id, ...(JSON.parse(r.json) as RuleInput), createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at };
}

function toRuleHit(r: RuleRunRow): RuleHit {
	return { id: r.rule_id, name: r.rule_name, reason: r.reason };
}

/** Just what a rule says, from a rule or anything else with its fields: what's stored as its json. */
function ruleInput({ name, enabled, match, conditions, ai, actions, stop }: RuleInput): RuleInput {
	return { name, enabled, match, conditions, ai, actions, stop };
}

/**
 * Where a verdict puts inbound mail. Mail that couldn't be checked waits in Spam, saying so, rather than pass unseen.
 * With the Screener on, mail from first-time senders waits there instead of the inbox, apart from receipts, codes,
 * and other account mail, which can't wait.
 */
function placeFor(verdict: Verdict, settings: MailSettings): string {
	const firstTime = settings.screener ? "screener" : "inbox";
	switch (verdict.kind) {
		case "spoofed":
		case "marked":
			return "spam";
		case "unchecked":
			return settings.screener ? "screener" : "spam";
		case "checked":
			if (verdict.category === "spam" || verdict.category === "phishing") return "spam";
			if (verdict.category === "outreach") return settings.outreachToSpam ? "spam" : firstTime;
			return verdict.category === "transactional" ? "inbox" : firstTime;
		case "unknown":
			return firstTime;
		case "trusted":
			return "inbox";
	}
}
