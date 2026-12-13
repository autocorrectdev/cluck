import { randomBytes } from "node:crypto";
import { type Action, AdminError, audit, idOf } from "./admin";
import { SECURE, SESSION_COOKIE, type Viewer, parseCookies, sessionCookies, sessionKey } from "./auth";
import { sql } from "./db";
import { INSTANCE_ID } from "./federation";
import { reauthenticate } from "./superadmin";
import { isRootViewer, superadminOf } from "./superadmins";

const MINUTES = 60;
const RETURN_COOKIE = `${SECURE ? "__Host-" : ""}xitter_impersonating`;
const tickets = new Map<string, { actorId: string; token: string; csrf: string; userId: string; until: number; minutes: number }>();

// signing in as someone is the root account's alone (cole, Dec 13): granted
// superadmins never get it, whatever their role
const localSuperadmin = (a: Viewer) => isRootViewer(a);

// mint an impersonation session and the one-use ticket that swaps the
// actor's cookies for it; shared by the admin action and the godmode
// portal's Open-as for managed accounts (which passes a long sitting)
export async function startImpersonation(actorId: string, targetId: string, minutes: number): Promise<string> {
	const token = randomBytes(20).toString("hex"), csrf = randomBytes(32).toString("hex");
	await sql`insert into sessions (token, user_id, csrf, impersonator_id, expires_at)
			values (${sessionKey(token)}, ${targetId}::bigint, ${csrf}, ${actorId}::bigint, now() + make_interval(mins => ${minutes}))`;
	const ticket = randomBytes(24).toString("hex");
	for (const [k, t] of tickets) if (t.until < Date.now()) tickets.delete(k);
	tickets.set(ticket, { actorId, token, csrf, userId: targetId, until: Date.now() + 60_000, minutes });
	return `/account/impersonate/${ticket}`;
}

export const impersonateActions: Record<string, Action> = {
	impersonate: {
		role: "admin",
		run: async (a, b) => {
			if (!localSuperadmin(a)) throw new AdminError("Only superadmins can sign in as someone.", 403);
			const id = idOf(b.id);
			if (id === a.id) throw new AdminError("That's you.");
			const [u] = await sql`select id::text, screen_name, role, instance, status, deactivated_at from users where id = ${id}::bigint`;
			if (!u) throw new AdminError("No such account.", 404);
			if (u.instance) throw new AdminError("Only accounts from this instance.");
			if (u.role || superadminOf(INSTANCE_ID, u.screen_name, u.id)) throw new AdminError("Staff can't be impersonated.");
			if (u.status === "suspended" || u.deactivated_at) throw new AdminError("That account is suspended or deactivated.");
			const [me] = await sql`select id::text, password_hash, totp_enabled from users where id = ${a.id}::bigint`;
			const refused = await reauthenticate(me, b.password, b.code);
			if (refused) throw new AdminError(refused, 403);
			const url = await startImpersonation(a.id, id, MINUTES);
			await audit(a, "impersonate", id, { reason: String(b.reason ?? "").slice(0, 500) || undefined, minutes: MINUTES });
			return { url };
		},
	},
};

export async function impersonateRoute(req: Request, path: string, viewer: Viewer | undefined): Promise<Response | undefined> {
	if (path === "/account/impersonate/exit") {
		const cookies = parseCookies(req);
		const back = cookies[RETURN_COOKIE];
		const headers = new Headers({ location: "/admin" });
		const current = cookies[SESSION_COOKIE];
		const [acting] = current ? await sql`delete from sessions where token = ${sessionKey(current)} and impersonator_id is not null returning impersonator_id::text` : [];
		const [own] = back && acting ? await sql`select s.csrf, s.user_id::text from sessions s join users u on u.id = s.user_id
			where s.token = ${sessionKey(back)} and s.impersonator_id is null and s.user_id = ${acting.impersonator_id}::bigint` : [];
		if (own) for (const c of sessionCookies({ token: back!, csrf: own.csrf, userId: own.user_id })) headers.append("set-cookie", c);
		else headers.set("location", "/");
		headers.append("set-cookie", `${RETURN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${SECURE}`);
		return new Response(null, { status: 303, headers });
	}
	const m = /^\/account\/impersonate\/([0-9a-f]{48})$/.exec(path);
	if (!m) return undefined;
	const t = tickets.get(m[1]!);
	tickets.delete(m[1]!);
	const own = parseCookies(req)[SESSION_COOKIE];
	if (!t || t.until < Date.now() || !viewer || viewer.id !== t.actorId || viewer.impersonator || !own) return new Response("That link has expired.", { status: 403 });
	const headers = new Headers({ location: "/home" });
	for (const c of sessionCookies({ token: t.token, csrf: t.csrf, userId: t.userId })) headers.append("set-cookie", c);
	headers.append("set-cookie", `${RETURN_COOKIE}=${own}; Path=/; Max-Age=${t.minutes * 60}; HttpOnly; SameSite=Lax${SECURE}`);
	return new Response(null, { status: 303, headers });
}
