// The godmode login gate: a superadmin account that has picked a login
// approver (settings: superadmins.approvers) doesn't get a session when it
// signs in — it gets a login_requests row and a waiting page, and the
// approver's Approve mints the session. The root's approver is preset to
// @cluck in the settings defaults. The master switch
// (superadmins.login_gate) turns the whole gate off; it is the recovery
// path when an approver is lost, next to the root resetting an approver.

import { randomBytes } from "node:crypto";
import { sessionKey, startSession, type Session } from "./auth";
import { sql } from "./db";
import { newId } from "./ids";
import { setSetting, settings, type Settings } from "./settings";
import { isRootName, superadminNameHere } from "./superadmins";

export type SuperadminSettings = Settings["superadmins"];

// read-modify-write the whole superadmins settings group (it is stored as
// one value, so every writer goes through here)
export async function mutateSuperadmins(mutate: (s: SuperadminSettings) => void): Promise<SuperadminSettings> {
	const next: SuperadminSettings = structuredClone(settings().superadmins);
	mutate(next);
	await setSetting("superadmins", next);
	return next;
}

export const approverNameOf = (superadminName: string): string | null => settings().superadmins.approvers?.[superadminName.toLowerCase()] ?? null;

// the accounts (by name) that are someone's login approver
export const approverNames = (): string[] => [...new Set(Object.values(settings().superadmins.approvers ?? {}).map((n) => String(n).toLowerCase()))];

async function auditRow(actorId: string | null, action: string, target: string | null, detail: unknown = null) {
	await sql`insert into audit_log (id, actor_id, action, target, detail)
		values (${newId()}::bigint, ${actorId}::bigint, ${action}, ${target}, ${detail === null ? null : JSON.stringify(detail)}::text::jsonb)`;
}

// Who must approve this account's sign-ins, or null when its logins aren't
// gated: the gate needs the master switch on, a superadmin account, an
// approver picked, and that approver still a usable local account. An
// approver who is gone or suspended lifts the gate rather than locking the
// account out for good — the root resetting approvers is the other way back.
export async function gateForUser(userId: string): Promise<{ approverId: string; approverName: string } | null> {
	if (!settings().superadmins.login_gate) return null;
	const [u] = await sql`select screen_name from users where id = ${userId}::bigint and instance is null`;
	if (!u || !superadminNameHere(u.screen_name)) return null;
	const name = approverNameOf(u.screen_name);
	if (!name) return null;
	const [a] = await sql`select id::text, screen_name from users where lower(screen_name) = ${name} and instance is null and status <> 'suspended' and deactivated_at is null`;
	if (!a || String(a.id) === String(userId)) return null;
	return { approverId: String(a.id), approverName: a.screen_name };
}

// a proven sign-in becomes a pending request; any older pending request of
// the same account expires on the spot
export async function createLoginRequest(userId: string, gate: { approverId: string }, ip: string | null, userAgent: string | null): Promise<string> {
	const claim = randomBytes(24).toString("hex");
	await sql.begin(async (tx) => {
		await tx`update login_requests set status = 'expired' where user_id = ${userId}::bigint and status = 'pending'`;
		await tx`insert into login_requests (id, user_id, approver_id, claim, ip, user_agent, expires_at)
			values (${newId()}::bigint, ${userId}::bigint, ${gate.approverId}::bigint, ${claim}, ${ip}, ${userAgent}, now() + interval '10 minutes')`;
	});
	const [u] = await sql`select screen_name from users where id = ${userId}::bigint`;
	await auditRow(userId, "login_gate_request", userId, { account: u?.screen_name });
	return claim;
}

// a live (pending or approved, unexpired) request's claim, if one exists —
// a second sign-in while one is outstanding joins it instead of minting a
// second request (and expiring the first one's waiting page)
export async function existingClaimFor(userId: string): Promise<string | null> {
	const [r] = await sql`select claim from login_requests where user_id = ${userId}::bigint and status in ('pending', 'approved') and expires_at > now() order by created_at desc limit 1`;
	return r?.claim ?? null;
}

// THE hold point for proven sign-ins (password, second factor, passkey):
// if the account is gated, the just-minted session is destroyed and a
// login request takes its place; the caller hands back the claim and the
// waiting page (loginWaitRoute) mints the real session on approval.
// Returns the claim, or null when the sign-in may proceed.
export async function holdSession(session: Session, ip: string | null, userAgent: string | null): Promise<string | null> {
	const gate = await gateForUser(session.userId);
	if (!gate) return null;
	await sql`delete from sessions where token = ${sessionKey(session.token)}`;
	return (await existingClaimFor(session.userId)) ?? (await createLoginRequest(session.userId, gate, ip, userAgent));
}

export type LoginRequestRow = {
	id: string; user_id: string; screen_name: string; ip: string | null; user_agent: string | null;
	created_at: Date; expires_at: Date;
};

export async function pendingForApprover(approverId: string): Promise<LoginRequestRow[]> {
	return (await sql`select r.id::text, r.user_id::text, u.screen_name, r.ip, r.user_agent, r.created_at, r.expires_at
		from login_requests r join users u on u.id = r.user_id
		where r.approver_id = ${approverId}::bigint and r.status = 'pending' and r.expires_at > now()
		order by r.id desc`) as LoginRequestRow[];
}

export async function ownPendingRequests(userId: string): Promise<LoginRequestRow[]> {
	return (await sql`select r.id::text, r.user_id::text, u.screen_name, r.ip, r.user_agent, r.created_at, r.expires_at
		from login_requests r join users u on u.id = r.user_id
		where r.user_id = ${userId}::bigint and r.status = 'pending' and r.expires_at > now()
		order by r.id desc`) as LoginRequestRow[];
}

// Approve mints nothing yet: the session is made when the waiting page
// claims it (claimLogin), so no live session token ever sits in a row.
export async function decideLoginRequest(actor: { id: string; screen_name: string }, requestId: string, approve: boolean): Promise<string | undefined> {
	return sql.begin(async (tx) => {
		const [r] = await tx`select id::text, user_id::text, approver_id::text, status, expires_at from login_requests where id = ${requestId}::bigint for update`;
		if (!r) return "No such login request.";
		if (String(r.approver_id) !== String(actor.id)) return "That request isn't yours to decide.";
		if (r.status !== "pending") return "That request was already decided.";
		if (new Date(r.expires_at) <= new Date()) {
			await tx`update login_requests set status = 'expired' where id = ${r.id}::bigint`;
			return "That request has expired.";
		}
		await tx`update login_requests set status = ${approve ? "approved" : "denied"}, decided_at = now(), decided_by = ${actor.id}::bigint where id = ${r.id}::bigint`;
		await tx`insert into audit_log (id, actor_id, action, target, detail)
			values (${newId()}::bigint, ${actor.id}::bigint, ${approve ? "login_gate_approve" : "login_gate_deny"}, ${String(r.user_id)}, ${JSON.stringify({ request: String(r.id) })}::text::jsonb)`;
		return undefined;
	});
}

// what the waiting page polls: the request's state, and — exactly once, on
// the first poll after approval — the session minted for that response
export async function claimLogin(claim: string): Promise<{ state: string; session?: Session }> {
	if (!/^[0-9a-f]{48}$/.test(claim)) return { state: "unknown" };
	const [r] = await sql`select id::text, user_id::text, status, expires_at from login_requests where claim = ${claim}`;
	if (!r) return { state: "unknown" };
	if (r.status === "pending" && new Date(r.expires_at) <= new Date()) {
		await sql`update login_requests set status = 'expired' where id = ${r.id}::bigint and status = 'pending'`;
		return { state: "expired" };
	}
	if (r.status !== "approved") return { state: r.status };
	const session = await sql.begin(async (tx) => {
		const [row] = await tx`select id::text from login_requests where id = ${r.id}::bigint and status = 'approved' for update`;
		if (!row) return undefined;
		const s = await startSession(String(r.user_id), tx);
		await tx`update login_requests set status = 'claimed' where id = ${r.id}::bigint`;
		return s;
	});
	return session ? { state: "approved", session } : { state: "claimed" };
}

// Set (or clear, with null) a superadmin account's login approver. The
// caller has already checked who may do this (the account itself, or the
// root); the approver must be a real local account, not the account itself
// and not another superadmin account.
export async function setApprover(actor: { id: string; screen_name: string }, targetName: string, approverName: string | null): Promise<string | undefined> {
	const target = targetName.toLowerCase();
	if (!superadminNameHere(targetName)) return "That account isn't a superadmin account.";
	if (approverName === null) {
		await mutateSuperadmins((s) => {
			delete s.approvers[target];
		});
		await auditRow(actor.id, "login_approver_clear", null, { account: target });
		return undefined;
	}
	const name = approverName.replace(/^@/, "").trim().toLowerCase();
	if (name === target) return "An account can't approve its own logins.";
	if (superadminNameHere(name)) return "The approver can't be another superadmin account.";
	const [a] = await sql`select id::text, status, deactivated_at from users where lower(screen_name) = ${name} and instance is null`;
	if (!a) return "No local account goes by that handle.";
	if (a.status === "suspended" || a.deactivated_at) return "That account can't approve logins right now.";
	await mutateSuperadmins((s) => {
		s.approvers[target] = name;
	});
	await auditRow(actor.id, "login_approver_set", String(a.id), { account: target, approver: name });
	return undefined;
}

// the root's name is the one membership answers to; re-exported here so the
// gate's callers don't need a second import for the preset check
export { isRootName };
