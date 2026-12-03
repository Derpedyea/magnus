import {
	type Address,
	aiRuleCandidates,
	type AuthResults,
	type InboundJob,
	type IngestInput,
	isValidAddress,
	type MailCheck,
	labelFromTag,
	type MailHeader,
	MAX_AI_RULES,
	MAX_THREAD_REFERENCES,
	normalizeAddress,
	parseMessageIds,
	r2Keys,
	type Rule,
	type RuleAnswer,
	type RuleFacts,
	type SenderCheck,
	type StoredAttachment,
	splitAddress,
	stripSubaddress,
} from "#shared";
import PostalMime, { type Address as ParsedAddress, type Attachment, type Email } from "postal-mime";
import { isOwnAddress, mailboxExists } from "../directory";
import { notifyNewMail } from "../push";
import { CheckError, checkMail, type MailFacts, type Models, readHtml, readText } from "./checks";
import { checkRules } from "./rules";

/**
 * Tries at checking mail from an unknown sender, about a minute and a half apart in all, before it's delivered unchecked
 * instead: to Spam, saying so. Mail isn't held for an outage, and isn't let through unseen.
 */
const CHECK_ATTEMPTS = 3;
const MAX_CHECK_ERROR = 300;
const MAX_ATTACHMENTS = 500;
const MAX_MIME_PARTS = 1000;
const MAX_MIME_NESTING_DEPTH = 32;
const MAX_RFC822_NESTING_DEPTH = 2;
const MAX_MIME_HEADERS_SIZE = 256 * 1024;
/** Headers kept for rules (MailHeader), at most, and each one's length. */
const MAX_HEADERS = 60;
const MAX_HEADER_VALUE = 500;
/** Headers every message has a pile of, which say how it travelled or was signed rather than anything a rule is about. */
const TRACE_HEADERS = /^(?:received|dkim-signature|arc-.*|authentication-results)$/;

const PARSE_LIMIT_CODES = new Set(["EMAXNESTINGDEPTH", "EMAXHEADERSIZE", "EMAXPARTCOUNT", "EMAXFORWARDEDADDRESSES"]);

class PermanentParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PermanentParseError";
	}
}

export function isPermanentParseError(error: unknown): boolean {
	return error instanceof PermanentParseError;
}

async function parseEmail(raw: ArrayBuffer): Promise<Email> {
	try {
		return await PostalMime.parse(raw, {
			attachmentEncoding: "arraybuffer",
			maxPartCount: MAX_MIME_PARTS,
			maxNestingDepth: MAX_MIME_NESTING_DEPTH,
			maxRfc822NestingDepth: MAX_RFC822_NESTING_DEPTH,
			maxHeadersSize: MAX_MIME_HEADERS_SIZE,
		});
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : null;
		if (typeof code === "string" && PARSE_LIMIT_CODES.has(code)) throw new PermanentParseError(error instanceof Error ? error.message : String(error));
		throw error;
	}
}

/** Parse a stored raw message, split out bodies/attachments to R2, and hand metadata to the mailbox. */
export async function ingest(env: Env, job: InboundJob, models: Models = env.AI): Promise<void> {
	// The mailbox can be gone since this was queued: its person removed, or a failed add undone after its address took
	// mail. Delivering would bring it back, mail and all, with nobody to open it. (It can also go while this runs: see
	// the end.)
	if (!(await mailboxExists(env.DIRECTORY, job.mailboxId))) return clearGone(env, job);
	const raw = await env.MAIL.get(job.rawKey);
	if (!raw) {
		// Nothing to retry against, or to list under Failed.
		console.error(JSON.stringify({ msg: "raw message missing", rawKey: job.rawKey, mailboxId: job.mailboxId }));
		return;
	}

	const bytes = await raw.arrayBuffer();
	const email = await parseEmail(bytes);
	if (email.attachments.length > MAX_ATTACHMENTS) throw new PermanentParseError(`Too many attachments: ${email.attachments.length} exceeds ${MAX_ATTACHMENTS}`);
	const bodyDigest = await digestBody(bytes, email);
	const messageId = job.ingestId;
	const mailbox = env.MAILBOX.getByName(job.mailboxId);

	const from = firstAddress(email.from) ?? { address: job.envelopeFrom };
	// Imported mail's verdicts were stamped by its old provider, or by whoever wrote the file: they can't be shown as ours
	// or vouch for its sender, and it goes where it was there rather than where a verdict or a model would put it.
	const { imported } = job;
	const results = imported ? null : stampedResults(email.headers);
	const sender = await checkSender(env, from.address, results);
	const text = email.text ?? (email.html ? htmlToText(email.html) : null);
	const replyTo = flatten(email.replyTo);
	const subject = email.subject ?? "(no subject)";
	const messageIdHeader = email.messageId ? (parseMessageIds(email.messageId)[0] ?? null) : null;
	const to = flatten(email.to);
	const cc = flatten(email.cc);
	const headers = keptHeaders(email);
	const listId = headers.find((h) => h.name === "list-id")?.value;
	const isMailingList = headers.some((h) => h.name === "list-id" || h.name === "list-unsubscribe");
	const isReply = parseMessageIds(email.inReplyTo).length > 0;
	// A job queued again for its rules (rulesOrGiveUp()) carries what the checks said.
	const needed = !imported && job.check === undefined && (await mailbox.needsCheck(sender, messageIdHeader, messageId, bodyDigest));
	// Read for the models only when they're asked: parsing a big body costs CPU that known senders' mail needn't.
	const read = async (): Promise<MailFacts> => ({
		to: job.envelopeTo,
		from,
		verifiedSender: sender.verified !== null,
		replyTo,
		toHeader: to,
		cc,
		isMailingList,
		listId,
		isReply,
		subject,
		// What the recipient sees: the app shows the HTML part when there is one, and the sender can make a plain-text
		// part say anything else.
		page: email.html ? await readHtml(email.html, attachedIds(email)) : readText(text ?? ""),
		attachments: email.attachments.map((a) => ({ filename: a.filename ?? "", contentType: a.mimeType })),
	});
	const facts = needed ? await read() : null;
	// Mail of a mailbox deleted since the first check (reading a big body takes a while) mustn't reach the models.
	if (facts && !(await mailboxExists(env.DIRECTORY, job.mailboxId))) return clearGone(env, job);
	const check = job.check !== undefined ? job.check : facts ? await checkOrGiveUp(env, models, facts, job) : null;
	// Back in the queue with the failure counted (checkOrGiveUp()): this copy of the job is done.
	if (check === "requeued") return;

	const ruleFacts: RuleFacts = { from, to, cc, envelopeTo: job.envelopeTo, subject, text, headers, sender, attachments: email.attachments.map((a) => ({ inline: isInline(a) })) };
	// Rules whose AI conditions the model reads, once the rest of each matches and no earlier static stop-rule matches.
	// Imported mail stays where it was filed.
	const candidates = imported ? [] : aiRuleCandidates(await mailbox.aiRules(sender, check, messageIdHeader, messageId, bodyDigest), ruleFacts).slice(0, MAX_AI_RULES);
	let ruleAnswers: Record<string, RuleAnswer> | undefined;
	if (candidates.length > 0) {
		const mail = facts ?? (await read());
		// As for the checks: mail of a mailbox deleted meanwhile mustn't reach the model.
		if (!(await mailboxExists(env.DIRECTORY, job.mailboxId))) return clearGone(env, job);
		const answers = await rulesOrGiveUp(env, models, mail, candidates, job, check);
		if (answers === "requeued") return;
		ruleAnswers = answers;
	}

	let htmlKey: string | null = null;
	if (email.html) {
		htmlKey = r2Keys.html(job.mailboxId, messageId);
		await env.MAIL.put(htmlKey, email.html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
	}

	const attachments: StoredAttachment[] = [];
	for (const [index, a] of email.attachments.entries()) {
		// Deterministic, so a redelivered job overwrites instead of orphaning objects.
		const id = `${messageId}-${index + 1}`;
		const r2Key = r2Keys.attachment(job.mailboxId, messageId, id);
		const content = typeof a.content === "string" ? new TextEncoder().encode(a.content) : a.content;
		await env.MAIL.put(r2Key, content, { httpMetadata: { contentType: a.mimeType } });
		const contentId = a.contentId?.replace(/^<|>$/g, "") ?? null;
		attachments.push({
			id,
			filename: a.filename ?? `attachment-${index + 1}`,
			contentType: a.mimeType,
			size: content.byteLength,
			contentId,
			inline: isInline(a),
			link: null,
			r2Key,
		});
	}

	const input: IngestInput = {
		id: messageId,
		rawKey: job.rawKey,
		envelopeFrom: job.envelopeFrom,
		envelopeTo: job.envelopeTo,
		receivedAt: job.receivedAt,
		messageIdHeader,
		bodyDigest,
		inReplyTo: parseMessageIds(email.inReplyTo).slice(0, 1),
		references: boundReferences(withoutOwnReference(email)),
		from,
		to,
		cc,
		bcc: imported?.sent ? flatten(email.bcc) : undefined,
		replyTo,
		subject,
		date: parseDate(email.date) ?? job.receivedAt,
		text,
		htmlKey,
		attachments,
		auth: results && authResults(results),
		sender,
		check,
		labels: imported ? [...imported.labels] : job.subaddress ? [labelFromTag(job.subaddress)] : [],
		imported: imported ? { source: imported.source, paths: imported.paths, read: imported.read, sent: imported.sent, addresses: imported.addresses } : undefined,
		headers,
		ruleAnswers,
	};

	const delivered = await mailbox
		.ingest(input)
		.then(
			(result) => ({ result }),
			(error: unknown) => ({ error }),
		);
	// Deleted since the check above. Its deletion may have cleared the mailbox before this reached it (the mailbox then
	// refuses it), or after, so clear it either way.
	if (!(await mailboxExists(env.DIRECTORY, job.mailboxId))) return clearGone(env, job);
	if ("error" in delivered) throw delivered.error;
	console.log(JSON.stringify({ msg: "ingested", ingestId: job.ingestId, mailboxId: job.mailboxId, ...delivered.result }));
	if ("threadId" in delivered.result && delivered.result.inbox) {
		// The mail is in, so a failure is logged rather than retried: a retry would find it delivered and notify nobody.
		await notifyNewMail(env, job.mailboxId, delivered.result.threadId, input).catch((error: unknown) =>
			console.error(JSON.stringify({ msg: "push failed", ingestId: job.ingestId, mailboxId: job.mailboxId, error: String(error) })),
		);
	}
}

/** The root and the newest of a long References: the root still joins an import to its thread, the newest a live reply. */
function boundReferences(refs: string[]): string[] {
	return refs.length <= MAX_THREAD_REFERENCES ? refs : [refs[0]!, ...refs.slice(1 - MAX_THREAD_REFERENCES)];
}

/**
 * SHA-256 of who the message says it's from, its subject and date, and the body after the header block. Transit headers
 * (Received, Delivered-To) differ between copies of one message; these don't, so a sender-controlled Message-ID reused
 * with another body, or with the same body under another From or Reply-To, is a different message.
 */
async function digestBody(raw: ArrayBuffer, email: Email): Promise<string> {
	const bytes = new Uint8Array(raw);
	let body = bytes.subarray(bytes.length);
	for (let i = 0; i < bytes.length - 1; i++) {
		if (bytes[i] !== 10) continue;
		if (bytes[i + 1] === 10) {
			body = bytes.subarray(i + 2);
			break;
		}
		if (bytes[i + 1] === 13 && bytes[i + 2] === 10) {
			body = bytes.subarray(i + 3);
			break;
		}
	}
	const said = new TextEncoder().encode(`${JSON.stringify([email.from ?? null, email.sender ?? null, email.replyTo ?? null, email.subject ?? null, email.date ?? null])}\n`);
	const whole = new Uint8Array(said.length + body.length);
	whole.set(said);
	whole.set(body, said.length);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", whole));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A failed check queues the job again, counting the failure, until the last try, which delivers the mail as unchecked
 * instead. If queueing it fails, this throws and the queue retries the job as it was.
 */
async function checkOrGiveUp(env: Env, models: Models, facts: MailFacts, job: InboundJob): Promise<MailCheck | "requeued"> {
	try {
		return await checkMail(models, facts);
	} catch (error) {
		const failures = (job.checkFailures ?? 0) + 1;
		if (failures < CHECK_ATTEMPTS) {
			console.error(JSON.stringify({ msg: "mail check failed", ingestId: job.ingestId, mailboxId: job.mailboxId, failures, error: checkErrorOf(error) }));
			await env.INBOUND.send({ ...job, checkFailures: failures }, { delaySeconds: 30 * 2 ** (failures - 1) });
			return "requeued";
		}
		console.error(JSON.stringify({ msg: "mail unchecked", ingestId: job.ingestId, mailboxId: job.mailboxId, error: checkErrorOf(error) }));
		return { kind: "unchecked", error: checkErrorOf(error) };
	}
}

/**
 * Checks the AI conditions of the rules that this mail's other conditions match. A failure queues the job again like a
 * failed check (checkOrGiveUp()), with what the checks said, so they aren't asked again. After the last try the mail
 * is delivered with no answers: those rules don't match, and it goes where it would without them.
 */
async function rulesOrGiveUp(env: Env, models: Models, facts: MailFacts, rules: Rule[], job: InboundJob, check: MailCheck | null): Promise<Record<string, RuleAnswer> | "requeued"> {
	try {
		return await checkRules(models, facts, rules);
	} catch (error) {
		const failures = (job.ruleFailures ?? 0) + 1;
		if (failures < CHECK_ATTEMPTS) {
			console.error(JSON.stringify({ msg: "rules check failed", ingestId: job.ingestId, mailboxId: job.mailboxId, failures, error: checkErrorOf(error) }));
			await env.INBOUND.send({ ...job, ruleFailures: failures, check }, { delaySeconds: 30 * 2 ** (failures - 1) });
			return "requeued";
		}
		console.error(JSON.stringify({ msg: "rules unchecked", ingestId: job.ingestId, mailboxId: job.mailboxId, rules: rules.length, error: checkErrorOf(error) }));
		return {};
	}
}

/**
 * What a failed check says, safe to log and keep: this code's own messages, or the platform's (the AI binding),
 * bounded. Never a model's answer, which can echo the mail (CheckError).
 */
function checkErrorOf(error: unknown): string {
	return (error instanceof CheckError ? error.message : String(error)).slice(0, MAX_CHECK_ERROR);
}

/**
 * Lists mail the queue gave up on under its mailbox's Failed, where someone can retry, download, or delete it. Like
 * ingest(), it clears a mailbox deleted before or while this runs instead.
 */
export async function recordFailed(env: Env, job: InboundJob, error: string | null): Promise<void> {
	if (!(await mailboxExists(env.DIRECTORY, job.mailboxId))) return clearGone(env, job);
	await env.MAILBOX.getByName(job.mailboxId).recordFailed(job, error);
	if (!(await mailboxExists(env.DIRECTORY, job.mailboxId))) return clearGone(env, job);
	console.error(JSON.stringify({ msg: "mail failed", ingestId: job.ingestId, mailboxId: job.mailboxId, rawKey: job.rawKey, error }));
}

/**
 * For a mailbox deleted before or while its mail was delivered: clears what delivering it left (the mailbox's files and
 * storage, which destroy() takes any number of times), and the original if no other mailbox is due it.
 */
async function clearGone(env: Env, job: InboundJob): Promise<void> {
	await env.MAILBOX.getByName(job.mailboxId).destroy();
	await dropOriginal(env, job.rawKey);
	console.log(JSON.stringify({ msg: "mailbox gone", ingestId: job.ingestId, mailboxId: job.mailboxId }));
}

/**
 * Deletes an original none of whose mailboxes is left, since none will hold it to delete it later. One that doesn't
 * list them is kept, as Mailbox.deleteOriginals keeps it.
 */
async function dropOriginal(env: Env, rawKey: string): Promise<void> {
	const listed = (await env.MAIL.head(rawKey))?.customMetadata?.mailboxes;
	if (!listed) return;
	const left = await env.DIRECTORY.prepare(`SELECT 1 AS ok FROM mailboxes WHERE id IN (SELECT value FROM json_each(?1)) LIMIT 1`)
		.bind(JSON.stringify(listed.split(",")))
		.first();
	if (left === null) await env.MAIL.delete(rawKey);
}

/** Shown in the body rather than offered as a file. */
function isInline(a: Attachment): boolean {
	return a.disposition === "inline" || (a.related === true && a.contentId !== undefined);
}

/** The headers rules can match (MailHeader): the first MAX_HEADERS, less trace headers, each cut to size. */
function keptHeaders(email: Email): MailHeader[] {
	return email.headers
		.filter((h) => !TRACE_HEADERS.test(h.key))
		.slice(0, MAX_HEADERS)
		.map((h) => ({ name: h.key, value: h.value.slice(0, MAX_HEADER_VALUE) }));
}

/** Content-IDs of the attachments, as the renderer matches cid: images against them (worker/html.ts). */
function attachedIds(email: Email): Set<string> {
	return new Set(email.attachments.flatMap((a) => (a.contentId ? [a.contentId.replace(/^<|>$/g, "")] : [])));
}

function flatten(list: ParsedAddress[] | undefined): Address[] {
	if (!list) return [];
	return list.flatMap((a) => (a.group ? a.group : [a])).map((m) => toAddress(m.address, m.name));
}

function firstAddress(a: ParsedAddress | undefined): Address | null {
	return a ? (flatten([a])[0] ?? null) : null;
}

function toAddress(address: string, name: string): Address {
	return name ? { address, name } : { address };
}

function parseDate(value: string | undefined): number | null {
	if (!value) return null;
	const t = Date.parse(value);
	return Number.isNaN(t) ? null : t;
}

/** Who stamps the verdicts we trust: Email Routing's MX. */
const AUTHSERV_ID = "mx.cloudflare.net";

type AuthResult = { method: string; result: string; props: Map<string, string> };

/**
 * The SPF, DKIM, and DMARC verdicts Email Routing stamped on the message. (It already rejects mail that fails a DMARC
 * reject policy, and mail from RBL-listed IPs.) Only its own header counts. It prepends its trace headers, ending with
 * X-CF-SpamH-Score, so anything below that came from the sender and can claim anything, and it doesn't always stamp
 * one (workerd#6740).
 */
export function stampedResults(headers: { key: string; value: string }[]): AuthResult[] | null {
	const end = headers.findIndex((h) => h.key === "x-cf-spamh-score");
	const header = headers
		.slice(0, Math.max(end, 0))
		.find((h) => h.key === "authentication-results" && h.value.split(";")[0]?.trim().toLowerCase() === AUTHSERV_ID);
	return header ? resultsOf(header.value) : null;
}

/** For display. */
function authResults(results: AuthResult[]): AuthResults {
	const dkim = results.filter((r) => r.method === "dkim");
	return {
		// The envelope sender's. A result for the HELO name says nothing about who sent it.
		spf: results.find((r) => r.method === "spf" && r.props.has("smtp.mailfrom"))?.result ?? null,
		// Mail can carry several signatures; one that verifies is what counts.
		dkim: dkim.find((r) => r.result === "pass")?.result ?? dkim[0]?.result ?? null,
		dmarc: results.find((r) => r.method === "dmarc")?.result ?? null,
	};
}

/**
 * Who the mail is verifiably from, for Mailbox.ingest() to trust or distrust. The From address counts as verified
 * when DMARC passed for its domain, or, for domains without a DMARC policy, when a DKIM signature or the envelope
 * sender's SPF passed for that domain or a parent of it (only its owner controls those; a child can belong to anyone
 * on a shared domain).
 */
async function checkSender(env: Env, address: string, results: AuthResult[] | null): Promise<SenderCheck> {
	const passed = (method: string) => results?.filter((r) => r.method === method && r.result === "pass") ?? [];
	const failed = (method: string) => results?.some((r) => r.method === method && r.result === "fail") ?? false;
	const spf = results?.find((r) => r.method === "spf" && r.props.has("smtp.mailfrom"));
	const failedAuthentication = failed("dmarc") || (spf?.result === "fail" && passed("dkim").length === 0);
	const from = normalizeAddress(address);
	if (!isValidAddress(from)) return { verified: null, internal: false, spoofed: failedAuthentication };
	const domain = splitAddress(from).domain;
	const vouches = (d: string | undefined) => {
		const name = d?.toLowerCase().replace(/^.*@/, "");
		return name !== undefined && (domain === name || domain.endsWith(`.${name}`));
	};
	const verified =
		!failedAuthentication &&
		(passed("dmarc").some((r) => r.props.get("header.from")?.toLowerCase() === domain) ||
			passed("dkim").some((r) => vouches(r.props.get("header.d"))) ||
			(spf?.result === "pass" && vouches(spf.props.get("smtp.mailfrom"))));
	const own = await isOwnAddress(env.DIRECTORY, stripSubaddress(from).base);
	const spoofed = failedAuthentication || (own && !verified);
	if (!verified) return { verified: null, internal: false, spoofed };
	return { verified: from, internal: own, spoofed };
}

/** RFC 8601: after the authserv-id, `method=result` then `ptype.property=value` pairs per `;`, with (comments) anywhere. */
function resultsOf(value: string): { method: string; result: string; props: Map<string, string> }[] {
	let text = value;
	// Innermost first, so nested comments go too.
	while (/\([^()]*\)/.test(text)) text = text.replaceAll(/\([^()]*\)/g, " ");
	return text
		.split(";")
		.slice(1)
		.flatMap((part) => {
			const [head, ...rest] = part.trim().split(/\s+/);
			const verdict = head?.match(/^([a-z0-9-]+)=([a-z]+)$/i);
			if (!verdict?.[1] || !verdict[2]) return [];
			const props = new Map(rest.flatMap((p) => {
				const at = p.indexOf("=");
				return at > 0 ? [[p.slice(0, at).toLowerCase(), p.slice(at + 1)] as const] : [];
			}));
			return [{ method: verdict[1].toLowerCase(), result: verdict[2].toLowerCase(), props }];
		});
}

/**
 * References, less the one Proton adds naming the message itself (its Export Tool and Bridge build mail with
 * AddMessageIDReference). It names nothing else, and left in, every message it exported would look like a reply.
 */
function withoutOwnReference(email: Email): string[] {
	const internalId = email.headers.find((h) => h.key === "x-pm-internal-id")?.value.trim();
	const own = internalId ? `<${internalId}@protonmail.internalid>` : null;
	return parseMessageIds(email.references).filter((id) => id !== own);
}

/** me+Receipts@… → label "receipts". */
/** Good enough for snippets and search when a message has no text/plain part. */
function htmlToText(html: string): string {
	return html
		.replaceAll(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
		.replaceAll(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/&nbsp;/g, " ")
		.replaceAll(/&amp;/g, "&")
		.replaceAll(/&lt;/g, "<")
		.replaceAll(/&gt;/g, ">")
		.replaceAll(/&quot;/g, '"')
		.replaceAll(/&#39;/g, "'")
		.replaceAll(/[ \t]+/g, " ")
		.replaceAll(/\n\s*\n+/g, "\n\n")
		.trim();
}
