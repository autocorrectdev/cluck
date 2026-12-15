// Godmode: everything a local superadmin account (superadmins.ts's merged
// list) can do beyond the admin role — the /godmode portal and its API, the
// invitation onboarding, the login-approvals page, and the helpers the rest
// of the server asks (stealth, the handle vault, the lookalike shield,
// ghost reading, the aura). Membership itself (invites, grants, revokes)
// belongs to the root account alone; the angel badge's look is the root's
// too. Everything that changes something writes an audit row.

import { accountPage, esc, withCsrf } from "./account-page";
import { changeUsername } from "./account-settings";
import { type BuilderExtras, type Viewer, sessionCookies } from "./auth";
import { sql } from "./db";
import { foldGlyphs } from "./fold";
import { retireAccount } from "./held";
import { newId } from "./ids";
import { usernameProblem } from "./invites";
import { html, layout } from "./login";
import { recordSignIn } from "./login-history";
import { cleanPostStyle, DEFAULT_POST_STYLE } from "./post-style";
import { cleanProfileStyle, DEFAULT_PROFILE_STYLE, type ProfileStyle } from "./profile-style";
import { sniffImage } from "./media";
import { feedAccount, parseAmount, sendMoney } from "./money";
import { feature, settings } from "./settings";
import { allSuperadminNames, canUse, canUseAccount, GODMODE_POWER_KEYS, GODMODE_POWERS, isLocalSuperadminViewer, isRootName, isRootViewer, PERK_KEYS, perksOf, powerScope, rootName, superadminNameHere, type GodmodePower } from "./superadmins";
import { approverNameOf, approverNames, claimLogin, decideLoginRequest, mutateSuperadmins, ownPendingRequests, pendingForApprover, setApprover } from "./login-gate";
import { createUser } from "./auth";
import { lookalikeOfGodmode, vaultedByOther, vaultOf } from "./godmode-guards";
import { startImpersonation } from "./impersonate";
import { setSetting } from "./settings";

export class GodmodeError extends Error {
	constructor(
		message: string,
		public status = 400,
	) {
		super(message);
	}
}

const fail = (message: string, status = 400): never => {
	throw new GodmodeError(message, status);
};

export async function auditRow(actorId: string | null, action: string, target: string | null, detail: unknown = null) {
	await sql`insert into audit_log (id, actor_id, action, target, detail)
		values (${newId()}::bigint, ${actorId}::bigint, ${action}, ${target}, ${detail === null ? null : JSON.stringify(detail)}::text::jsonb)`;
}

const god = (viewer: Viewer | null): Viewer => {
	if (!viewer || !isLocalSuperadminViewer(viewer)) fail("Godmode accounts only.", 403);
	return viewer!;
};

// ------------------------------------------------- verification builder

// a builder badge's colour is a plain hex value, its text 1–200
// characters (builder_badges in schema.sql holds the same limits)
export const BUILDER_LABEL_MAX = 200;

export function cleanBuilderColor(raw: unknown): string {
	const color = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	if (!/^#[0-9a-f]{6}$/.test(color)) fail("The badge colour is a hex value like #14b8a6.");
	return color;
}

export function cleanBuilderLabel(raw: unknown): string {
	const label = typeof raw === "string" ? raw.trim() : "";
	if (!label || [...label].length > BUILDER_LABEL_MAX) fail(`The badge text is 1–${BUILDER_LABEL_MAX} characters.`);
	return label;
}

// a badge's extras, cleaned: only the switches the granter turned on are
// kept, and the coin gift is an amount in cents (the console sends what
// was typed — "5", "5.50", "$5" — or the cents themselves). Anything
// else in the object is dropped, never stored.
export function cleanBuilderExtras(raw: unknown): BuilderExtras {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) fail("The badge extras aren't in the right shape.");
	const b = raw as Record<string, unknown>;
	const out: BuilderExtras = {};
	if (b.bio === true) out.bio = true;
	if (b.radar === true) out.radar = true;
	if (b.upload === true) out.upload = true;
	if (b.glow === true) out.glow = true;
	const coins = b.coins;
	if (coins !== undefined && coins !== null && coins !== "" && coins !== 0) {
		const cents = typeof coins === "number" ? coins : typeof coins === "string" ? parseAmount(coins) : null;
		if (cents === null || !Number.isSafeInteger(cents) || cents <= 0) fail("The coin gift is an amount like 5 or 5.50.");
		out.coins = cents;
	}
	return out;
}

// the godmode powers a badge's extras stand for (superadmins.ts's
// BUILDER_POWER_KEYS): the radar extra lifts the radar keyword cap, the
// upload extra the upload size caps — both gates read canUse
export const builderPowerKeys = (extras: BuilderExtras): string[] => [
	...(extras.radar ? ["radar"] : []),
	...(extras.upload ? ["rate_limits"] : []),
];

// canUse is synchronous and settings-shaped, so a badge's powers are
// mirrored into the builder_powers settings group on every grant, edit
// and revoke (builder_badges stays the source of truth). A null extras
// (a revoke) clears the holder's entry.
async function syncBuilderPowers(userId: string, extras: BuilderExtras | null) {
	const keys = extras ? builderPowerKeys(extras) : [];
	const next = structuredClone(settings().builder_powers ?? {});
	if (keys.length) next[userId] = keys;
	else delete next[userId];
	await setSetting("builder_powers", next);
}

export const isGodmodeId = async (userId: string): Promise<boolean> => {
	const [u] = await sql`select screen_name from users where id = ${userId}::bigint and instance is null`;
	return !!u && superadminNameHere(u.screen_name);
};

// ------------------------------------------------------------ preferences

async function prefsOf(userId: string): Promise<Record<string, any>> {
	const [u] = await sql`select preferences from users where id = ${userId}::bigint`;
	return (u?.preferences ?? {}) as Record<string, any>;
}

async function setPref(userId: string, key: string, value: unknown) {
	await sql`update users set preferences = jsonb_set(coalesce(preferences, '{}'), ${`{${key}}`}::text[], ${JSON.stringify(value)}::text::jsonb, true) where id = ${userId}::bigint`;
}

// ghost reading (on unless turned off): a godmode account's views and
// profile visits aren't counted, and its chat read receipts aren't sent
export const ghostReading = async (userId: string): Promise<boolean> => {
	const [u] = await sql`select screen_name, preferences from users where id = ${userId}::bigint`;
	if (!u || !canUseAccount(userId, u.screen_name, "ghost")) return false;
	return (u.preferences?.godmode_ghost !== false);
};

export const goldenRepliesOn = async (userId: string): Promise<boolean> => {
	if (!(await isGodmodeId(userId))) return false;
	return (await prefsOf(userId)).godmode_golden_replies !== false;
};

export const auraOn = async (userId: string): Promise<boolean> => {
	if (!(await isGodmodeId(userId))) return false;
	return (await prefsOf(userId)).godmode_aura === true;
};

export { lookalikeOfGodmode, vaultedByOther, vaultOf };

// ------------------------------------------------------------ angel badge

export const BADGE_ICONS = ["wing", "halo", "star", "feather", "crown"] as const;

// simple single-path marks, drawn in the badge's colour
const BADGE_PATHS: Record<string, string> = {
	wing: "M21 3c-4 0-8 2-10 5C9 5 6 3 2 3c1 3 3 5 5 6-2 0-3 1-4 2 2 1 4 1 6 0 0 2 1 4 3 4-1 1-3 1-5 1 3 1 6 0 8-2 1-3 1-6-1-8C19 5 20 4 21 3z",
	halo: "M12 3a7 2.5 0 1 0 0 5 7 2.5 0 0 0 0-5zm0 3.2A5.8 1.3 0 1 1 12 5a5.8 1.3 0 0 1 0 1.2zM11 10h2l1 9h-4l1-9z",
	star: "M12 2l2.4 6.2 6.6.4-5.1 4.2 1.7 6.4L12 15.7 6.4 19.2l1.7-6.4L3 8.6l6.6-.4L12 2z",
	feather: "M20 4c-6 0-12 4-14 10l-2 6 6-2C16 16 20 10 20 4zm-4 2c.5 4-1.5 8-5 10 1-4 2-7 5-10zM6 15l3 3-1 1-3-3 1-1z",
	crown: "M3 8l4 4 5-6 5 6 4-4v9H3V8zm2 11h14v2H5v-2z",
};

export function badgeSvg(icon: string, color: string): string {
	const path = BADGE_PATHS[icon] ?? BADGE_PATHS.wing;
	const safe = /^#[0-9a-f]{6}$/i.test(color) ? color : "#e2b719";
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${safe}" d="${path}"/></svg>`;
}

// what the badge looks like now: the root's upload when there is one, else
// the built-in mark in the chosen colour
export function angelBadgeImage(): { body: Uint8Array | string; type: string } {
	const b = settings().superadmins.badge;
	if (b.image_data && b.image_mime) return { body: Buffer.from(b.image_data, "base64"), type: b.image_mime };
	return { body: badgeSvg(b.icon, b.color), type: "image/svg+xml" };
}

// ------------------------------------------------------------- spotlight

export const spotlight = () => settings().superadmins.spotlight;

// ---------------------------------------------------------------- portal

async function membersData(viewer: Viewer) {
	const s = settings().superadmins;
	const granted = await Promise.all(
		s.granted.map(async (name) => {
			const [u] = await sql`select id::text, status, hidden from users where lower(screen_name) = ${name.toLowerCase()} and instance is null`;
			return { name, id: u?.id ?? null, status: u?.status ?? "gone", hidden: !!u?.hidden, approver: approverNameOf(name) };
		}),
	);
	const invites = Object.entries(s.invites).map(([name, inv]) => ({ name, by: inv.by, at: inv.at, status: inv.status }));
	return { root: rootName(), me_root: isRootViewer(viewer), granted, invites, login_gate: s.login_gate, removals: s.removals ?? [] };
}

async function overviewData(viewer: Viewer) {
	const s = settings().superadmins;
	const mine = await pendingForApprover(viewer.id);
	const myOwn = await ownPendingRequests(viewer.id);
	const [u] = await sql`select hidden, joined_display, avatar_url, banner_url, name from users where id = ${viewer.id}::bigint`;
	const prefs = await prefsOf(viewer.id);
	const last = s.broadcasts[viewer.screen_name.toLowerCase()];
	return {
		name: viewer.screen_name,
		display_name: u?.name ?? viewer.name,
		avatar_url: u?.avatar_url ?? null,
		banner_url: u?.banner_url ?? null,
		root: isRootViewer(viewer),
		approver: approverNameOf(viewer.screen_name),
		login_gate: s.login_gate,
		superadmins: allSuperadminNames().length,
		pending_invites: Object.values(s.invites).filter((i) => i.status === "pending").length,
		pending_for_me: mine.length,
		my_pending_logins: myOwn.length,
		hidden: !!u?.hidden,
		peek: prefs.godmode_peek === true,
		joined_display: u?.joined_display ?? null,
		ghost: prefs.godmode_ghost !== false,
		aura: prefs.godmode_aura === true,
		golden_replies: prefs.godmode_golden_replies !== false,
		hide_from: Array.isArray(prefs.godmode_hide_from) ? prefs.godmode_hide_from : [],
		badge: s.badge,
		spotlight: s.spotlight,
		last_broadcast: last ?? null,
		vault: await vaultOf(viewer.id),
		powers: GODMODE_POWER_KEYS.map((key) => ({ key, label: GODMODE_POWERS[key], have: canUse(viewer, key), scope: powerScope(key) })),
	};
}

const portalActions: Record<string, (viewer: Viewer, b: any) => Promise<unknown>> = {
	me: async (viewer) => overviewData(viewer),
	overview: async (viewer) => overviewData(viewer),
	members: async (viewer) => membersData(viewer),

	// membership belongs to the root alone (cole, Dec 13): granted accounts
	// see the list, never the controls
	invite: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin can invite.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		if (!name) fail("Name an account.");
		if (superadminNameHere(name)) fail("That account is already a superadmin account.");
		const s = settings().superadmins;
		if (s.invites[name]?.status === "pending") fail("That account already has an invitation open.");
		const [u] = await sql`select id::text, status, deactivated_at from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		if (u.status === "suspended" || u.deactivated_at) fail("That account can't be invited right now.");
		await mutateSuperadmins((next) => {
			next.invites[name] = { by: viewer.screen_name, at: new Date().toISOString(), status: "pending", shown: false };
		});
		await auditRow(viewer.id, "superadmin_invite", String(u.id), { account: name });
		return { ok: true };
	},
	revoke: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin can revoke.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		if (isRootName(name)) fail("The root superadmin can't be removed.");
		const s = settings().superadmins;
		const wasGranted = s.granted.map((g) => g.toLowerCase()).includes(name);
		const wasInvited = !!s.invites[name];
		if (!wasGranted && !wasInvited) fail("That account isn't a superadmin account and has no invitation.");
		await mutateSuperadmins((next) => {
			next.granted = next.granted.filter((g) => g.toLowerCase() !== name);
			delete next.invites[name];
			delete next.approvers[name];
			next.removals = [{ name, by: viewer.screen_name, at: new Date().toISOString() }, ...(next.removals ?? [])].slice(0, 20);
		});
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (u) await mutateSuperadmins((next) => { if (next.overrides) delete next.overrides[String(u.id)]; });
		if (u && wasGranted) {
			// a kicked account is a normal account again: stealth off, and
			// its vaulted handles drop to the normal 30-day reservation
			// every handle change gets, instead of staying locked forever
			const vault = await vaultOf(String(u.id));
			for (const handle of vault) {
				await sql`insert into handle_listings (id, handle, seller_id, only_user_id, status, expires_at)
					values (${newId()}::bigint, ${handle}, ${u.id}::bigint, ${u.id}::bigint, 'reserved', now() + interval '30 days')
					on conflict do nothing`;
			}
			await sql`update users set hidden = false, preferences = coalesce(preferences, '{}'::jsonb) - 'vault' where id = ${u.id}::bigint`;
		}
		await auditRow(viewer.id, "superadmin_revoke", u?.id ?? null, { account: name, was: wasGranted ? "granted" : "invited" });
		return { ok: true };
	},

	// the angel badge's look: the root's alone, and it changes every
	// godmode account's badge at once
	setBadge: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin can change the badge.", 403);
		const label = typeof b.label === "string" ? b.label.trim() : undefined;
		if (label !== undefined && (!label || [...label].length > 30)) fail("The badge label is 1–30 characters.");
		const color = typeof b.color === "string" ? b.color.trim() : undefined;
		if (color !== undefined && !/^#[0-9a-f]{6}$/i.test(color)) fail("The badge colour is a hex value like #e2b719.");
		const icon = typeof b.icon === "string" ? b.icon : undefined;
		if (icon !== undefined && !(BADGE_ICONS as readonly string[]).includes(icon)) fail("Pick one of the built-in marks.");
		let image: { data: string; mime: string } | null | undefined;
		if (b.clear_image === true) image = null;
		else if (typeof b.image_data === "string" && b.image_data) {
			if (b.image_data.length > Math.ceil((256 * 1024) / 3) * 4 + 4) fail("The badge image is up to 256 KB.");
			const bytes = Buffer.from(b.image_data, "base64");
			const info = sniffImage(bytes);
			if (!info || !["image/png", "image/gif", "image/webp"].includes(info.mime)) fail("The badge image is a PNG, GIF or WebP.");
			image = { data: b.image_data, mime: info.mime };
		}
		await mutateSuperadmins((next) => {
			if (label !== undefined) next.badge.label = label;
			if (color !== undefined) next.badge.color = color;
			if (icon !== undefined) next.badge.icon = icon;
			if (image === null) {
				next.badge.image_data = "";
				next.badge.image_mime = "";
			} else if (image) {
				next.badge.image_data = image.data;
				next.badge.image_mime = image.mime;
			}
		});
		await auditRow(viewer.id, "godmode_badge_set", null, { label, color, icon, image: image === undefined ? undefined : image === null ? "cleared" : "uploaded" });
		return { ok: true, badge: settings().superadmins.badge };
	},

	// one Spotlight per instance; setting a new one replaces the old
	setSpotlight: async (viewer, b) => {
		const postId = String(b.post_id ?? "");
		if (!/^\d{1,19}$/.test(postId)) fail("Name a post by its id.");
		const [p] = await sql`select text from posts where id = ${postId}::bigint and user_id = ${viewer.id}::bigint and trashed_at is null`;
		if (!p) fail("The Spotlight can only be one of your own posts.");
		await mutateSuperadmins((next) => {
			next.spotlight = { post_id: postId, by: viewer.screen_name, at: new Date().toISOString(), text: String(p.text).slice(0, 280) };
		});
		await auditRow(viewer.id, "godmode_spotlight_set", viewer.id, { post: postId });
		return { ok: true };
	},
	clearSpotlight: async (viewer) => {
		const spot = settings().superadmins.spotlight;
		if (!spot) return { ok: true };
		if (spot.by.toLowerCase() !== viewer.screen_name.toLowerCase() && !isRootViewer(viewer)) fail("Only its owner or the root can clear the Spotlight.");
		await mutateSuperadmins((next) => {
			next.spotlight = null;
		});
		await auditRow(viewer.id, "godmode_spotlight_clear", viewer.id, { post: spot.post_id });
		return { ok: true };
	},

	// one broadcast a day (the root exempt): a staff-message row in every
	// local account's notices, which is also what the bell counts
	broadcast: async (viewer, b) => {
		const text = String(b.text ?? "").trim();
		if (!text || [...text].length > 500) fail("A broadcast is 1–500 characters.");
		const key = viewer.screen_name.toLowerCase();
		const last = settings().superadmins.broadcasts[key];
		if (!isRootViewer(viewer) && last && Date.now() - new Date(last).getTime() < 24 * 3600_000) fail("You broadcast in the last day. Tomorrow, or ask the root.");
		const targets = await sql`select id::text from users where instance is null and status <> 'suspended' and deactivated_at is null and id <> ${viewer.id}::bigint`;
		await sql.begin(async (tx) => {
			for (const t of targets)
				await tx`insert into staff_messages (id, user_id, actor_id, kind, body) values (${newId()}::bigint, ${String(t.id)}::bigint, ${viewer.id}::bigint, 'message', ${text})`;
		});
		await mutateSuperadmins((next) => {
			next.broadcasts[key] = new Date().toISOString();
		});
		await auditRow(viewer.id, "godmode_broadcast", viewer.id, { recipients: targets.length, text: text.slice(0, 200) });
		return { ok: true, recipients: targets.length };
	},

	// hard-erase a normal account, the admin panel's delete with godmode's
	// own refusals on top (deleteUser in admin.ts is the pattern)
	smite: async (viewer, b) => {
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text, screen_name, status, deactivated_at from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		if (String(u.id) === String(viewer.id)) fail("You can't smite yourself.");
		if (superadminNameHere(u.screen_name)) fail("A superadmin account can't be smitten.");
		if (settings().money.feed && u.screen_name.toLowerCase() === settings().money.feed.toLowerCase()) fail("The money account can't be smitten.");
		if (u.screen_name.toLowerCase() === "cluck") fail("@cluck can't be smitten.");
		if (String(b.confirm ?? "").toLowerCase() !== u.screen_name.toLowerCase()) fail("Type the handle to confirm.");
		if (u.status === "suspended" && !u.deactivated_at) await retireAccount(String(u.id), `smitten by @${viewer.screen_name}`);
		await sql`delete from users where id = ${String(u.id)}::bigint`;
		await auditRow(viewer.id, "godmode_smite", String(u.id), { screen_name: u.screen_name });
		return { ok: true };
	},

	sessions: async (viewer) => {
		const rows = await sql`select token, ip, user_agent, created_at, last_seen_at, expires_at, impersonator_id::text
			from sessions where user_id = ${viewer.id}::bigint order by last_seen_at desc limit 50`;
		const history = await sql`select ip, country, app, user_agent, created_at from login_events where user_id = ${viewer.id}::bigint order by id desc limit 20`;
		return {
			sessions: rows.map((r: any) => ({ id: r.token, ip: r.ip, user_agent: r.user_agent, created_at: r.created_at, last_seen_at: r.last_seen_at, expires_at: r.expires_at, impersonating: !!r.impersonator_id, current: r.token === viewer.token })),
			history,
		};
	},
	revokeSession: async (viewer, b) => {
		const token = String(b.id ?? "");
		if (!token || token === viewer.token) fail("That's this session. Use revoke-all-others, or sign out.");
		const gone = await sql`delete from sessions where token = ${token} and user_id = ${viewer.id}::bigint returning token`;
		if (!gone.length) fail("No such session.");
		await auditRow(viewer.id, "godmode_session_revoke", viewer.id, {});
		return { ok: true };
	},
	revokeOtherSessions: async (viewer) => {
		const gone = await sql`delete from sessions where user_id = ${viewer.id}::bigint and token <> ${viewer.token} returning token`;
		await auditRow(viewer.id, "godmode_sessions_revoke_others", viewer.id, { count: gone.length });
		return { ok: true, count: gone.length };
	},

	// who looked at my profile (analytics.ts's profile_visits), newest first
	visitors: async (viewer) => {
		const rows = await sql`select v.created_at, u.id::text as visitor_id, u.screen_name, u.name, u.avatar_url
			from profile_visits v join users u on u.id = v.visitor_id
			where v.profile_id = ${viewer.id}::bigint and v.visitor_id <> ${viewer.id}::bigint
			order by v.created_at desc limit 50`;
		return { visitors: rows };
	},

	// any post's tracked numbers, whoever's it is. Profile visits driven by
	// a post aren't recorded per post anywhere, so they aren't shown.
	xray: async (viewer, b) => {
		const postId = String(b.post_id ?? "");
		if (!/^\d{1,19}$/.test(postId)) fail("Name a post by its id.");
		const [p] = await sql`select p.id::text, p.text, p.created_at, p.edit_count, p.hidden, p.trashed_at, u.screen_name as author,
				(select count(*)::int from post_views v where v.post_id = p.id and v.user_id <> p.user_id) as views,
				(select count(*)::int from likes l where l.post_id = p.id) as likes,
				(select count(*)::int from reposts r where r.post_id = p.id) as reposts,
				(select count(*)::int from posts c where c.reply_to_id = p.id) as replies,
				(select count(*)::int from bookmarks bm where bm.post_id = p.id) as bookmarks,
				(select count(*)::int from posts q where q.quote_id = p.id) as quotes
			from posts p join users u on u.id = p.user_id where p.id = ${postId}::bigint`;
		if (!p) fail("No such post.");
		// engagement X-ray (feature 56): the liker and bookmarker lists the
		// tables already keep, surfaced only for a viewer holding the power
		let likers: unknown[] = [];
		let bookmarkers: unknown[] = [];
		if (canUse(viewer, "engagement_xray")) {
			likers = await sql`select u.screen_name, l.created_at from likes l join users u on u.id = l.user_id where l.post_id = ${postId}::bigint order by l.created_at desc limit 100`;
			bookmarkers = await sql`select u.screen_name, bm.created_at from bookmarks bm join users u on u.id = bm.user_id where bm.post_id = ${postId}::bigint order by bm.created_at desc limit 100`;
		}
		return { post: p, likers, bookmarkers };
	},

	// re-date one of my own posts: granted accounts get the past two years,
	// the root anything (the range limit is godmode's own, so root skips it)
	redate: async (viewer, b) => {
		const postId = String(b.post_id ?? "");
		const at = new Date(String(b.at ?? ""));
		if (!/^\d{1,19}$/.test(postId) || Number.isNaN(at.getTime())) fail("Name a post and a date.");
		if (!isRootViewer(viewer)) {
			if (at.getTime() > Date.now()) fail("A post can't be dated in the future.");
			if (at.getTime() < Date.now() - 2 * 365 * 86_400_000) fail("Granted accounts can re-date up to two years back. The root can go further.");
		}
		const gone = await sql`update posts set created_at = ${at.toISOString()}::timestamptz where id = ${postId}::bigint and user_id = ${viewer.id}::bigint returning id`;
		if (!gone.length) fail("That's not one of your posts.");
		await auditRow(viewer.id, "godmode_redate", viewer.id, { post: postId, at: at.toISOString() });
		return { ok: true };
	},

	vaultReserve: async (viewer, b) => {
		const handle = String(b.handle ?? "").trim().replace(/^@/, "");
		const problem = usernameProblem(handle);
		if (problem) fail(problem);
		if (superadminNameHere(handle)) fail("That handle is a superadmin account's.");
		const [taken] = await sql`select 1 from users where lower(screen_name) = lower(${handle})`;
		if (taken) fail("That handle is taken.");
		if (await vaultedByOther(handle, viewer.id)) fail("That handle is in another godmode account's vault.");
		const vault = await vaultOf(viewer.id);
		if (vault.includes(handle.toLowerCase())) fail("It's already in your vault.");
		await setPref(viewer.id, "vault", [...vault, handle.toLowerCase()]);
		await auditRow(viewer.id, "godmode_vault_reserve", viewer.id, { handle });
		return { ok: true, vault: [...vault, handle.toLowerCase()] };
	},
	vaultRelease: async (viewer, b) => {
		const handle = String(b.handle ?? "").trim().replace(/^@/, "").toLowerCase();
		const vault = (await vaultOf(viewer.id)).filter((h) => h !== handle);
		await setPref(viewer.id, "vault", vault);
		await auditRow(viewer.id, "godmode_vault_release", viewer.id, { handle });
		return { ok: true, vault };
	},
	// the swap itself goes through changeUsername, so every integrity check
	// a rename gets applies; the handle given up joins the vault instead of
	// the open pool
	vaultSwap: async (viewer, b) => {
		const handle = String(b.handle ?? "").trim().replace(/^@/, "");
		const vault = await vaultOf(viewer.id);
		if (!vault.includes(handle.toLowerCase())) fail("That handle isn't in your vault.");
		const old = viewer.screen_name;
		const problem = await changeUsername(viewer, handle);
		if (problem) fail(problem);
		const next = vault.filter((h) => h !== handle.toLowerCase());
		if (!next.includes(old.toLowerCase())) next.push(old.toLowerCase());
		await setPref(viewer.id, "vault", next);
		await auditRow(viewer.id, "godmode_vault_swap", viewer.id, { from: old, to: handle });
		return { ok: true, vault: next, screen_name: handle };
	},

	// my own trashed posts: restored within 30 days, then lazily purged
	trash: async (viewer) => {
		await sql`delete from posts where user_id = ${viewer.id}::bigint and trashed_at is not null and trashed_at < now() - interval '30 days'`;
		const rows = await sql`select id::text, text, created_at, trashed_at from posts where user_id = ${viewer.id}::bigint and trashed_at is not null order by trashed_at desc limit 100`;
		return { trash: rows };
	},
	trashRestore: async (viewer, b) => {
		const gone = await sql`update posts set trashed_at = null where id = ${String(b.id ?? "")}::bigint and user_id = ${viewer.id}::bigint and trashed_at is not null returning id`;
		if (!gone.length) fail("No such trashed post.");
		await auditRow(viewer.id, "godmode_trash_restore", viewer.id, { post: String(b.id) });
		return { ok: true };
	},
	trashDelete: async (viewer, b) => {
		const gone = await sql`delete from posts where id = ${String(b.id ?? "")}::bigint and user_id = ${viewer.id}::bigint and trashed_at is not null returning id`;
		if (!gone.length) fail("No such trashed post.");
		await auditRow(viewer.id, "godmode_trash_delete", viewer.id, { post: String(b.id) });
		return { ok: true };
	},

	setPrefs: async (viewer, b) => {
		if (typeof b.ghost === "boolean") await setPref(viewer.id, "godmode_ghost", b.ghost);
		if (typeof b.aura === "boolean") await setPref(viewer.id, "godmode_aura", b.aura);
		if (typeof b.golden_replies === "boolean") await setPref(viewer.id, "godmode_golden_replies", b.golden_replies);
		if (typeof b.hidden === "boolean") {
			await sql`update users set hidden = ${b.hidden} where id = ${viewer.id}::bigint`;
			await auditRow(viewer.id, b.hidden ? "godmode_stealth_on" : "godmode_stealth_off", viewer.id, {});
		}
		return { ok: true };
	},
	setJoined: async (viewer, b) => {
		const raw = String(b.date ?? "").trim();
		const at = raw ? new Date(raw) : null;
		if (at && Number.isNaN(at.getTime())) fail("That's not a date.");
		await sql`update users set joined_display = ${at ? at.toISOString() : null}::timestamptz where id = ${viewer.id}::bigint`;
		await auditRow(viewer.id, "godmode_joined_set", viewer.id, { date: raw || null });
		return { ok: true };
	},
	// my own login approver: the one membership-adjacent thing every
	// superadmin manages for themselves
	setMyApprover: async (viewer, b) => {
		const name = String(b.approver ?? "").trim();
		const problem = await setApprover({ id: viewer.id, screen_name: viewer.screen_name }, viewer.screen_name, name ? name : null);
		if (problem) fail(problem);
		return { ok: true, approver: approverNameOf(viewer.screen_name) };
	},

	// my own badge and counts (feature 6's self-management): the admin
	// panel's setBadge/setUserCounts pointed at myself, without needing
	// the panel. Owner is mine to wear because I'm a superadmin account.
	setMyBadge: async (viewer, b) => {
		const badge = b.badge || null;
		if (badge !== null && !["blue", "business", "government", "government_individual", "owned", "owner"].includes(badge)) fail("Unknown badge.");
		await sql`update users set verified_at = case when ${badge}::text is null then null when verified_type is distinct from ${badge}::text then now() else verified_at end,
			verified_type = ${badge}, shop_verified_until = null where id = ${viewer.id}::bigint`;
		await auditRow(viewer.id, "set_badge", viewer.id, { badge, self: true });
		return { ok: true };
	},
	setMyCounts: async (viewer, b) => {
		const counts: Record<string, number> = {};
		for (const k of ["followers", "following"] as const) {
			if (b[k] === undefined || b[k] === null || b[k] === "") continue;
			const n = Number(b[k]);
			if (!Number.isSafeInteger(n) || n < 0) fail("Counts are whole numbers, 0 or more.");
			counts[k] = n;
		}
		await sql`update users set count_overrides = ${Object.keys(counts).length ? JSON.stringify(counts) : null}::text::jsonb where id = ${viewer.id}::bigint`;
		await auditRow(viewer.id, "set_user_counts", viewer.id, { counts, self: true });
		return { ok: true };
	},

	loginApprovals: async (viewer) => ({ pending: await pendingForApprover(viewer.id), mine: await ownPendingRequests(viewer.id) }),
	decideLogin: async (viewer, b) => {
		const problem = await decideLoginRequest({ id: viewer.id, screen_name: viewer.screen_name }, String(b.id ?? ""), b.approve === true);
		if (problem) fail(problem);
		return { ok: true };
	},

	// post styling: my account default (the root may set any godmode
	// account's), and per-post restyles of my own posts (the root: any
	// godmode account's posts too)
	defaultStyle: async (viewer) => ({ style: cleanPostStyle((await prefsOf(viewer.id)).post_style ?? DEFAULT_POST_STYLE, isRootViewer(viewer)) }),
	setDefaultStyle: async (viewer, b) => {
		let targetId = viewer.id;
		let targetName = viewer.screen_name;
		if (typeof b.name === "string" && b.name.toLowerCase() !== viewer.screen_name.toLowerCase()) {
			if (!isRootViewer(viewer)) fail("Only the root can set another account's default style.");
			if (!superadminNameHere(b.name)) fail("That account isn't a godmode account.");
			const [u] = await sql`select id::text from users where lower(screen_name) = ${b.name.toLowerCase()} and instance is null`;
			if (!u) fail("No such account.");
			targetId = String(u.id);
			targetName = b.name;
		}
		const style = cleanPostStyle(b.style, isRootName(targetName));
		await setPref(targetId, "post_style", style);
		await auditRow(viewer.id, "godmode_default_style_set", targetId, { account: targetName });
		return { ok: true, style };
	},
	myPosts: async (viewer) => {
		const rows = await sql`select id::text, text, created_at, style from posts where user_id = ${viewer.id}::bigint and trashed_at is null order by id desc limit 20`;
		return { posts: rows };
	},
	restylePost: async (viewer, b) => {
		const postId = String(b.post_id ?? "");
		if (!/^\d{1,19}$/.test(postId)) fail("Name a post by its id.");
		const [p] = await sql`select p.user_id::text as user_id, u.screen_name from posts p join users u on u.id = p.user_id where p.id = ${postId}::bigint`;
		if (!p) fail("No such post.");
		if (String(p.user_id) !== String(viewer.id) && !(isRootViewer(viewer) && superadminNameHere(p.screen_name))) fail("You can only restyle your own posts.");
		const style = cleanPostStyle(b.style, isRootName(p.screen_name));
		await sql`update posts set style = ${JSON.stringify(style)}::text::jsonb where id = ${postId}::bigint`;
		await auditRow(viewer.id, "godmode_restyle_post", String(p.user_id), { post: postId });
		return { ok: true, style };
	},

	// profile styling: mine, or (the root) any godmode account's
	profileStyle: async (viewer, b) => {
		const target = await profileTarget(viewer, b);
		const { bg_image_data, banner_anim_data, song_data, ...rest } = target.style;
		return { style: { ...rest, has_bg_image: !!bg_image_data, has_banner_anim: !!banner_anim_data, has_song: !!song_data }, name: target.name, avatar_url: target.avatar_url, banner_url: target.banner_url, display_name: target.display_name };
	},
	setProfileStyle: async (viewer, b) => {
		const target = await profileTarget(viewer, b);
		const style = cleanProfileStyle(b.style, isRootName(target.name));
		// an uploaded background rides in the style object; validate it the
		// way hashflag uploads are validated, and drop it when asked
		if (b.clear_bg_image === true) {
			style.bg_image_data = "";
			style.bg_image_mime = "";
		} else if (typeof b.bg_image_data === "string" && b.bg_image_data) {
			if (b.bg_image_data.length > Math.ceil((512 * 1024) / 3) * 4 + 4) fail("The background image is up to 512 KB.");
			const info = sniffImage(Buffer.from(b.bg_image_data, "base64"));
			if (!info || !["image/png", "image/gif", "image/webp", "image/jpeg"].includes(info.mime)) fail("The background image is a PNG, GIF, WebP or JPEG.");
			style.bg_image_data = b.bg_image_data;
			style.bg_image_mime = info.mime;
		} else if (target.style.bg_image_data) {
			style.bg_image_data = target.style.bg_image_data;
			style.bg_image_mime = target.style.bg_image_mime;
		}
		// an animated banner (feature 53) and a profile song (feature 54)
		// are stored the same way; each is gated on its own power and
		// size-capped for granted accounts — the root's own are exempt
		if (b.clear_banner_anim === true) {
			style.banner_anim_data = "";
			style.banner_anim_mime = "";
		} else if (typeof b.banner_anim_data === "string" && b.banner_anim_data) {
			if (!canUse(viewer, "banner_anim")) fail("The animated banner isn't one of your powers.");
			const cap = isRootName(target.name) ? 16 * 1024 * 1024 : 4 * 1024 * 1024;
			if (b.banner_anim_data.length > Math.ceil(cap / 3) * 4 + 4) fail("That animated banner is too large.");
			const buf = Buffer.from(b.banner_anim_data, "base64");
			const img = sniffImage(buf);
			const mime = img?.mime === "image/gif" ? "image/gif" : buf.subarray(4, 8).toString("latin1") === "ftyp" ? "video/mp4" : buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ? "video/webm" : "";
			if (!mime) fail("An animated banner is a GIF, MP4 or WebM.");
			style.banner_anim_data = b.banner_anim_data;
			style.banner_anim_mime = mime;
		} else if (target.style.banner_anim_data) {
			style.banner_anim_data = target.style.banner_anim_data;
			style.banner_anim_mime = target.style.banner_anim_mime;
		}
		if (b.clear_song === true) {
			style.song_data = "";
			style.song_mime = "";
		} else if (typeof b.song_data === "string" && b.song_data) {
			if (!canUse(viewer, "profile_song")) fail("The profile song isn't one of your powers.");
			const cap = isRootName(target.name) ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
			if (b.song_data.length > Math.ceil(cap / 3) * 4 + 4) fail("That song clip is too large — a short clip is a couple of megabytes at most.");
			const buf = Buffer.from(b.song_data, "base64");
			const head = buf.subarray(0, 4).toString("latin1");
			const mime = head === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) ? "audio/mpeg" : head === "OggS" ? "audio/ogg" : head === "RIFF" ? "audio/wav" : buf.subarray(4, 8).toString("latin1") === "ftyp" ? "audio/mp4" : "";
			if (!mime) fail("A profile song is an MP3, OGG, WAV or M4A clip.");
			style.song_data = b.song_data;
			style.song_mime = mime;
		} else if (target.style.song_data) {
			style.song_data = target.style.song_data;
			style.song_mime = target.style.song_mime;
		}
		await sql`update users set profile_style = ${JSON.stringify(style)}::text::jsonb where id = ${target.id}::bigint`;
		await auditRow(viewer.id, "godmode_profile_style_set", target.id, { account: target.name });
		return { ok: true, style: { ...style, bg_image_data: undefined, banner_anim_data: undefined, song_data: undefined, has_bg_image: !!style.bg_image_data, has_banner_anim: !!style.banner_anim_data, has_song: !!style.song_data } };
	},
};


// ------------------------------------------------------- waves 3 and 4
// Instance Pulse, timeout/shadowban, mood, maintenance, the watchlist,
// personal emoji, follower forensics, follow-all, bulk cleanup, featured
// posts and replies, per-person stealth, avatar gifting and the root's
// managed accounts. Same discipline: godmode-gated here, root-only where
// the order said so, an audit row wherever something changes.

// who must never be timed out, shadowbanned or smitten: godmode accounts,
// the money account and the instance's own @cluck account
async function protectedTarget(name: string): Promise<string | null> {
	if (superadminNameHere(name)) return "That account is a superadmin account.";
	if (name.toLowerCase() === "cluck") return "That account can't be touched.";
	const feed = settings().money.feed;
	if (feed && name.toLowerCase() === feed.toLowerCase()) return "That account can't be touched.";
	return null;
}

export async function applyTimeout(actor: Viewer, name: string, hours: number, reason: string): Promise<void> {
	const target = name.trim().replace(/^@/, "").toLowerCase();
	const refused = await protectedTarget(target);
	if (refused) fail(refused);
	const [u] = await sql`select id::text from users where lower(screen_name) = ${target} and instance is null`;
	if (!u) fail("No local account goes by that handle.");
	if (!(hours > 0) || hours > 24 * 365) fail("Give a timeout length in hours.");
	await sql`update users set timeout_until = now() + make_interval(hours => ${hours}), timeout_reason = ${reason.slice(0, 300) || null} where id = ${u.id}::bigint`;
	await auditRow(actor.id, "godmode_timeout", String(u.id), { account: target, hours, reason: reason.slice(0, 300) });
}

export async function applyShadowban(actor: Viewer, name: string, on: boolean, reason: string): Promise<void> {
	const target = name.trim().replace(/^@/, "").toLowerCase();
	const refused = await protectedTarget(target);
	if (refused) fail(refused);
	const [u] = await sql`select id::text from users where lower(screen_name) = ${target} and instance is null`;
	if (!u) fail("No local account goes by that handle.");
	await sql`update users set shadow_banned = ${on} where id = ${u.id}::bigint`;
	await auditRow(actor.id, on ? "godmode_shadowban" : "godmode_shadowban_lift", String(u.id), { account: target, reason: reason.slice(0, 300) });
}

// the watchlist lives in preferences: accounts by name, keywords as typed
type Watch = { accounts: string[]; keywords: string[] };
const watchOf = async (userId: string): Promise<Watch> => {
	const w = (await prefsOf(userId)).godmode_watch ?? {};
	return { accounts: Array.isArray(w.accounts) ? w.accounts.map(String) : [], keywords: Array.isArray(w.keywords) ? w.keywords.map(String) : [] };
};

// called from post creation: anyone watching the author or a keyword in
// the text gets a notice. Godmode accounts only, and never for your own
// posts. Best-effort by design — a post must never fail over a watcher.
export async function notifyWatchers(authorId: string, authorName: string, text: string): Promise<void> {
	try {
		const rows = await sql`select id::text, screen_name, preferences->'godmode_watch' as watch from users
			where instance is null and id <> ${authorId}::bigint and preferences->'godmode_watch' is not null`;
		const lower = text.toLowerCase();
		for (const r of rows) {
			if (!superadminNameHere(r.screen_name)) continue;
			const w = r.watch ?? {};
			const hit =
				(Array.isArray(w.accounts) && w.accounts.some((a: unknown) => String(a).toLowerCase() === authorName.toLowerCase())) ||
				(Array.isArray(w.keywords) && w.keywords.some((k: unknown) => String(k).length > 1 && lower.includes(String(k).toLowerCase())));
			if (hit)
				await sql`insert into staff_messages (id, user_id, actor_id, kind, body) values (${newId()}::bigint, ${r.id}::bigint, 'message', ${`@${authorName} posted something you're watching: ${text.slice(0, 200)}`}, ${authorId}::bigint)`;
		}
	} catch {}
}

// featuring someone else's post tells them; featuring your own doesn't
async function featurePost(actor: Viewer, postId: string, on: boolean): Promise<void> {
	const [post] = await sql`select p.id::text, p.user_id::text as author_id, p.featured_by::text as featured_by, u.screen_name as author
		from posts p join users u on u.id = p.user_id where p.id = ${postId}::bigint`;
	if (!post) fail("No such post.");
	if (on) {
		if (post.featured_by) fail("That post is already featured.");
		if (!isRootViewer(actor) && String(post.author_id) !== actor.id) {
			const [{ n }] = await sql`select count(*)::int as n from posts where featured_by = ${actor.id}::bigint`;
			if (n >= 25) fail("You already have 25 of other people's posts featured. Unfeature one first.");
		}
		await sql`update posts set featured_by = ${actor.id}::bigint, featured_at = now() where id = ${post.id}::bigint`;
		if (String(post.author_id) !== actor.id) {
			await sql`insert into staff_messages (id, user_id, actor_id, kind, body) values (${newId()}::bigint, ${post.author_id}::bigint, 'message', 'Your post was featured.', ${actor.id}::bigint)`;
			await auditRow(actor.id, "godmode_feature_post", String(post.author_id), { post: postId });
		}
	} else {
		if (!post.featured_by) fail("That post isn't featured.");
		if (!isRootViewer(actor) && post.featured_by !== actor.id) fail("Only the account that featured it (or the root) can unfeature it.");
		await sql`update posts set featured_by = null, featured_at = null where id = ${post.id}::bigint`;
		if (String(post.author_id) !== actor.id) await auditRow(actor.id, "godmode_unfeature_post", String(post.author_id), { post: postId });
	}
}

Object.assign(portalActions, {
	// the instance, live: staff actions from the audit log, new posts,
	// signups, handle sales and logins in one river, newest first. Godmode
	// accounts' own logins are never listed — ghost rules.
	pulse: async () => {
		const godIds = (await sql`select id::text from users where instance is null and lower(screen_name) = any(${sql.array(allSuperadminNames())}::text[])`).map((r: any) => String(r.id));
		const [audits, posts, signups, sales, logins] = await Promise.all([
			sql`select a.created_at, a.action, u.screen_name as actor, a.target from audit_log a left join users u on u.id = a.actor_id order by a.id desc limit 80`,
			sql`select p.created_at, 'post' as action, u.screen_name as actor, p.id::text as target from posts p join users u on u.id = p.user_id order by p.id desc limit 40`,
			sql`select created_at, 'signup' as action, screen_name as actor, id::text as target from users where instance is null order by id desc limit 25`,
			sql`select created_at, 'handle sale' as action, handle as actor, id::text as target from handle_sales order by id desc limit 25`,
			sql`select e.created_at, 'login' as action, u.screen_name as actor, e.user_id::text as target from login_events e join users u on u.id = e.user_id
				where not (e.user_id::text = any(${sql.array(godIds)}::text[])) order by e.id desc limit 40`,
		]);
		const all = [...audits, ...posts, ...signups, ...sales, ...logins]
			.map((r: any) => ({ at: new Date(r.created_at).toISOString(), kind: String(r.action), who: r.actor ?? "", target: r.target ?? "" }))
			.sort((x: any, y: any) => (x.at < y.at ? 1 : -1))
			.slice(0, 200);
		return { events: all };
	},

	timeoutUser: async (viewer, b) => {
		await applyTimeout(viewer, String(b.name ?? ""), Number(b.hours), String(b.reason ?? ""));
		return { ok: true };
	},
	liftTimeout: async (viewer, b) => {
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		await sql`update users set timeout_until = null, timeout_reason = null where id = ${u.id}::bigint`;
		await auditRow(viewer.id, "godmode_timeout_lift", String(u.id), { account: name });
		return { ok: true };
	},
	shadowbanUser: async (viewer, b) => {
		await applyShadowban(viewer, String(b.name ?? ""), b.on !== false, String(b.reason ?? ""));
		return { ok: true };
	},
	moderationStates: async () => {
		const rows = await sql`select screen_name, timeout_until, timeout_reason, shadow_banned from users
			where instance is null and ((timeout_until is not null and timeout_until > now()) or shadow_banned) order by screen_name`;
		return { states: rows.map((r: any) => ({ name: r.screen_name, timeout_until: r.timeout_until, timeout_reason: r.timeout_reason, shadowbanned: r.shadow_banned })) };
	},

	// instance mood + maintenance: the root's alone
	mood: async () => ({ mood: settings().mood, maintenance: { on: settings().operations.maintenance, message: settings().operations.message } }),
	setMood: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets the instance mood.", 403);
		const text = String(b.text ?? "").slice(0, 140);
		const link = String(b.link ?? "").trim();
		if (link && !/^https?:\/\//i.test(link)) fail("The banner link starts with http:// or https://.");
		const accent = String(b.accent ?? "").trim();
		if (accent && !/^#[0-9a-f]{6}$/i.test(accent)) fail("The accent is a hex colour like #e2b719.");
		await setSetting("mood", { text, link, accent });
		await auditRow(viewer.id, "godmode_mood_set", null, { text, accent });
		return { ok: true };
	},
	setMaintenance: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets maintenance mode.", 403);
		const on = b.on === true;
		const message = String(b.message ?? "").slice(0, 300);
		// the instance already has a maintenance switch (operations, the
		// admin panel's own) — godmode drives that one, with its message
		await setSetting("operations", { ...settings().operations, maintenance: on, message: message || settings().operations.message });
		await auditRow(viewer.id, on ? "godmode_maintenance_on" : "godmode_maintenance_off", null, { message });
		return { ok: true };
	},

	watchlist: async (viewer) => ({ watch: await watchOf(viewer.id) }),
	watchAdd: async (viewer, b) => {
		const kind = b.kind === "keyword" ? "keywords" : "accounts";
		const value = String(b.value ?? "").trim().replace(/^@/, "");
		if (!value) fail("Nothing to watch.");
		const watch = await watchOf(viewer.id);
		if (!isRootViewer(viewer) && watch.accounts.length + watch.keywords.length >= 50) fail("That's 50 watched things — the cap for granted accounts.");
		if (kind === "accounts") {
			const [u] = await sql`select 1 from users where lower(screen_name) = ${value.toLowerCase()} and instance is null`;
			if (!u) fail("No local account goes by that handle.");
		}
		if (!watch[kind].some((x) => x.toLowerCase() === value.toLowerCase())) watch[kind].push(value);
		await setPref(viewer.id, "godmode_watch", watch);
		return { watch };
	},
	watchRemove: async (viewer, b) => {
		const kind = b.kind === "keyword" ? "keywords" : "accounts";
		const value = String(b.value ?? "").trim().replace(/^@/, "").toLowerCase();
		const watch = await watchOf(viewer.id);
		watch[kind] = watch[kind].filter((x) => x.toLowerCase() !== value);
		await setPref(viewer.id, "godmode_watch", watch);
		return { watch };
	},

	emojiList: async (viewer) => {
		const rows = await sql`select shortcode from godmode_emoji where user_id = ${viewer.id}::bigint order by shortcode`;
		return { emoji: rows.map((r: any) => ({ shortcode: r.shortcode, url: `/godmode/emoji/${viewer.screen_name}/${r.shortcode}` })) };
	},
	emojiAdd: async (viewer, b) => {
		const shortcode = String(b.shortcode ?? "").trim().toLowerCase();
		if (!/^[a-z0-9_]{2,30}$/.test(shortcode)) fail("A shortcode is 2–30 letters, digits or underscores.");
		if (typeof b.image_data !== "string" || !b.image_data) fail("Pick an image.");
		if (b.image_data.length > Math.ceil((256 * 1024) / 3) * 4 + 4) fail("An emoji image is up to 256 KB.");
		const info = sniffImage(Buffer.from(b.image_data, "base64"));
		if (!info || !["image/png", "image/gif", "image/webp"].includes(info.mime)) fail("An emoji image is a PNG, GIF or WebP.");
		if (!isRootViewer(viewer)) {
			const [{ n }] = await sql`select count(*)::int as n from godmode_emoji where user_id = ${viewer.id}::bigint`;
			if (n >= 20) fail("That's 20 personal emoji — the cap for granted accounts.");
		}
		await sql`insert into godmode_emoji (user_id, shortcode, image_data, image_mime) values (${viewer.id}::bigint, ${shortcode}, ${b.image_data}, ${info.mime})
			on conflict (user_id, shortcode) do update set image_data = excluded.image_data, image_mime = excluded.image_mime`;
		await auditRow(viewer.id, "godmode_emoji_set", viewer.id, { shortcode });
		return { ok: true };
	},
	emojiRemove: async (viewer, b) => {
		await sql`delete from godmode_emoji where user_id = ${viewer.id}::bigint and shortcode = ${String(b.shortcode ?? "").toLowerCase()}`;
		await auditRow(viewer.id, "godmode_emoji_remove", viewer.id, { shortcode: String(b.shortcode ?? "") });
		return { ok: true };
	},

	followers: async (viewer) => {
		const rows = await sql`select u.screen_name, u.name, f.created_at from follows f join users u on u.id = f.follower_id
			where f.followee_id = ${viewer.id}::bigint order by f.created_at desc limit 500`;
		const [{ fresh }] = await sql`select count(*)::int as fresh from follows where followee_id = ${viewer.id}::bigint and created_at > now() - interval '28 days'`;
		const [{ blocked_by }] = await sql`select count(*)::int as blocked_by from blocks where blocked_id = ${viewer.id}::bigint`;
		return {
			followers: rows.map((r: any) => ({ name: r.screen_name, display: r.name, at: new Date(r.created_at).toISOString() })),
			new_28d: fresh,
			blocked_by,
			note: "Lost followers aren't recorded anywhere — follows only leave a row while they exist, so there's no honest lost count.",
		};
	},

	followAll: async (viewer) => {
		const rows = await sql`insert into follows (follower_id, followee_id)
			select ${viewer.id}::bigint, u.id from users u
			where u.instance is null and u.id <> ${viewer.id}::bigint and u.status = 'active' and u.deactivated_at is null
				and not exists (select 1 from blocks b where (b.blocker_id = u.id and b.blocked_id = ${viewer.id}::bigint) or (b.blocker_id = ${viewer.id}::bigint and b.blocked_id = u.id))
			on conflict do nothing returning followee_id`;
		await auditRow(viewer.id, "godmode_follow_all", viewer.id, { count: rows.length });
		return { followed: rows.length };
	},
	unfollowAll: async (viewer) => {
		const keep = (await sql`select id::text from users where instance is null and (lower(screen_name) = any(${sql.array(allSuperadminNames())}::text[]) or lower(screen_name) = 'cluck' or lower(screen_name) = ${settings().money.feed.toLowerCase()})`).map((r: any) => String(r.id));
		const rows = await sql`delete from follows where follower_id = ${viewer.id}::bigint and not (followee_id::text = any(${sql.array(keep)}::text[])) returning followee_id`;
		await auditRow(viewer.id, "godmode_unfollow_all", viewer.id, { count: rows.length, kept: keep.length });
		return { unfollowed: rows.length, kept: keep.length };
	},

	bulkCleanup: async (viewer, b) => {
		const from = b.from ? new Date(String(b.from)) : null;
		const to = b.to ? new Date(String(b.to)) : null;
		const keyword = String(b.keyword ?? "").trim();
		const cond = sql`user_id = ${viewer.id}::bigint and trashed_at is null
			${from && !isNaN(+from) ? sql`and created_at >= ${from.toISOString()}` : sql``}
			${to && !isNaN(+to) ? sql`and created_at <= ${to.toISOString()}` : sql``}
			${keyword ? sql`and text ilike ${"%" + keyword + "%"}` : sql``}`;
		if (b.execute !== true) {
			const [{ n }] = await sql`select count(*)::int as n from posts where ${cond}`;
			return { count: n };
		}
		const rows = await sql`update posts set trashed_at = now() where ${cond} returning id`;
		await auditRow(viewer.id, "godmode_bulk_cleanup", viewer.id, { count: rows.length, keyword: keyword || undefined });
		return { trashed: rows.length };
	},

	featurePost: async (viewer, b) => {
		await featurePost(viewer, String(b.post_id ?? ""), true);
		return { ok: true };
	},
	unfeaturePost: async (viewer, b) => {
		await featurePost(viewer, String(b.post_id ?? ""), false);
		return { ok: true };
	},
	featuredMine: async (viewer) => {
		const rows = await sql`select p.id::text, p.text, p.featured_at, u.screen_name as author from posts p join users u on u.id = p.user_id
			where p.featured_by = ${viewer.id}::bigint order by p.featured_at desc limit 100`;
		return { featured: rows.map((r: any) => ({ id: r.id, text: r.text, author: r.author, at: r.featured_at })) };
	},
	setFeaturedReply: async (viewer, b) => {
		const postId = String(b.post_id ?? "");
		const replyId = String(b.reply_id ?? "");
		const [post] = await sql`select id::text, user_id::text as author_id from posts where id = ${postId}::bigint`;
		if (!post) fail("No such post.");
		if (!replyId) {
			await sql`update posts set featured_reply_id = null where id = ${post.id}::bigint`;
			return { ok: true };
		}
		const [reply] = await sql`select id::text from posts where id = ${replyId}::bigint and reply_to_id = ${post.id}::bigint`;
		if (!reply) fail("That reply isn't a reply to this post.");
		await sql`update posts set featured_reply_id = ${reply.id}::bigint where id = ${post.id}::bigint`;
		if (String(post.author_id) !== viewer.id) await auditRow(viewer.id, "godmode_feature_reply", String(post.author_id), { post: postId, reply: replyId });
		return { ok: true };
	},

	setHideFrom: async (viewer, b) => {
		const names = (Array.isArray(b.names) ? b.names : []).map((n: unknown) => String(n).trim().replace(/^@/, "").toLowerCase()).filter(Boolean).slice(0, 100);
		for (const n of names) {
			const [u] = await sql`select 1 from users where lower(screen_name) = ${n} and instance is null`;
			if (!u) fail(`No local account goes by @${n}.`);
		}
		await setPref(viewer.id, "godmode_hide_from", names);
		await auditRow(viewer.id, "godmode_hide_from_set", viewer.id, { count: names.length });
		return { names };
	},

	// API tokens already exist (/account/api); the portal lists and revokes
	// the account's own, and creation stays on that page
	apiTokens: async (viewer) => {
		const rows = await sql`select id::text, name, scope, created_at, last_used_at from api_tokens where user_id = ${viewer.id}::bigint and client_id is null order by created_at desc`;
		return { tokens: rows.map((r: any) => ({ id: r.id, name: r.name, scope: r.scope, created_at: r.created_at, last_used_at: r.last_used_at })) };
	},
	revokeApiToken: async (viewer, b) => {
		const rows = await sql`delete from api_tokens where id = ${String(b.id ?? "")}::bigint and user_id = ${viewer.id}::bigint returning id`;
		if (!rows.length) fail("No such token.");
		await auditRow(viewer.id, "godmode_api_token_revoke", viewer.id, {});
		return { ok: true };
	},

	// avatar cosmetics for ANY account: the root's gift, removed the same
	// way. Cosmetics only — no badge, check or godmode power comes with it.
	avatarGift: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin gifts avatar styles.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text, profile_style from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		const cur = cleanProfileStyle(u.profile_style ?? {}, false);
		return { name, avatar_url: null, style: { avatar_shape: cur.avatar_shape, avatar_shape_alt1: cur.avatar_shape_alt1, avatar_shape_alt2: cur.avatar_shape_alt2, avatar_overlays: cur.avatar_overlays, crown_style: cur.crown_style, crown_jewel: cur.crown_jewel, crown_jewel_color: cur.crown_jewel_color, halo_color: cur.halo_color, wings_color: cur.wings_color, avatar_morph: cur.avatar_morph, avatar_spin: cur.avatar_spin, avatar_hover: cur.avatar_hover, ring_style: cur.ring_style, ring_color: cur.ring_color } };
	},
	setAvatarGift: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin gifts avatar styles.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text, profile_style from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		if (b.clear === true) {
			await sql`update users set profile_style = null where id = ${u.id}::bigint`;
			await auditRow(viewer.id, "godmode_avatar_gift_clear", String(u.id), { account: name });
			return { ok: true };
		}
		const base = cleanProfileStyle(u.profile_style ?? {}, false);
		const gift = cleanProfileStyle({ ...base, ...(b.style ?? {}) }, false);
		// only the avatar block is the gift; everything else about the
		// recipient's style (which for a godmode account is theirs) stays
		const merged: ProfileStyle = { ...base, avatar_shape: gift.avatar_shape, avatar_shape_alt1: gift.avatar_shape_alt1, avatar_shape_alt2: gift.avatar_shape_alt2, avatar_overlays: gift.avatar_overlays, crown_style: gift.crown_style, crown_jewel: gift.crown_jewel, crown_jewel_color: gift.crown_jewel_color, halo_color: gift.halo_color, wings_color: gift.wings_color, avatar_morph: gift.avatar_morph, avatar_spin: gift.avatar_spin, avatar_hover: gift.avatar_hover, ring_style: gift.ring_style, ring_color: gift.ring_color };
		await sql`update users set profile_style = ${JSON.stringify(merged)}::text::jsonb where id = ${u.id}::bigint`;
		await auditRow(viewer.id, "godmode_avatar_gift_set", String(u.id), { account: name });
		return { ok: true };
	},

	// the Verification Builder: gift any local account a checkmark in a
	// colour and with a sheet text of the granter's choosing (the
	// verification_builder power; the root holds it by the floor, its
	// scope starts at root like avatar_gift's). One badge per account —
	// granting again edits it. The root is never a target: it already
	// has every mark there is.
	builderList: async () => {
		const rows = await sql`select bb.color, bb.label, bb.extras, bb.gift_paid_cents, bb.gift_paid_at, bb.created_at, bb.updated_at, u.screen_name, u.name as display_name, g.screen_name as granted_by
			from builder_badges bb join users u on u.id = bb.user_id left join users g on g.id = bb.granted_by
			order by bb.created_at`;
		return {
			badges: rows.map((r: any) => ({ name: r.screen_name, display_name: r.display_name, color: r.color, label: r.label, extras: r.extras ?? {}, gift_paid_cents: r.gift_paid_cents, gift_paid_at: r.gift_paid_at, granted_by: r.granted_by, created_at: r.created_at, updated_at: r.updated_at })),
		};
	},
	builderGrant: async (viewer, b) => {
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		if (!name) fail("Name an account.");
		if (isRootName(name)) fail("The root account can't be given a badge — it already has every mark.");
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		const color = cleanBuilderColor(b.color);
		const label = cleanBuilderLabel(b.label);
		const extras = cleanBuilderExtras(b.extras);
		const [existing] = await sql`select user_id from builder_badges where user_id = ${u.id}::bigint`;
		await sql`insert into builder_badges (user_id, color, label, granted_by, extras)
			values (${u.id}::bigint, ${color}, ${label}, ${viewer.id}::bigint, ${JSON.stringify(extras)}::text::jsonb)
			on conflict (user_id) do update set color = excluded.color, label = excluded.label, granted_by = excluded.granted_by, extras = excluded.extras, updated_at = now()`;
		await syncBuilderPowers(String(u.id), extras);
		// the coin gift pays once: when the badge is first granted with
		// the extra on, out of the money account (which mints, like its
		// other payments). Editing the badge never pays it again, and a
		// payment that can't go out (money off, no money account) never
		// blocks the badge — the audit row says which happened.
		let gift: { cents: number; paid: boolean; why?: string } | undefined;
		if (!existing && extras.coins) {
			gift = { cents: extras.coins, paid: false };
			try {
				const feed = feature("money") ? await feedAccount() : null;
				if (!feed) gift.why = "no money account to pay it from";
				else if (feed.id === String(u.id)) gift.why = "the holder is the money account";
				else {
					const [row] = await sql`select created_at from builder_badges where user_id = ${u.id}::bigint`;
					const idem = `builder-gift-${u.id}-${Math.floor(new Date(row.created_at).getTime() / 1000)}`;
					await sendMoney(feed.id, name, extras.coins, "A gift with your new checkmark", idem);
					await sql`update builder_badges set gift_paid_cents = ${extras.coins}, gift_paid_at = now() where user_id = ${u.id}::bigint`;
					gift.paid = true;
				}
			} catch (e) {
				gift.why = e instanceof Error ? e.message : "the payment failed";
			}
		}
		await auditRow(viewer.id, existing ? "godmode_builder_badge_update" : "godmode_builder_badge_grant", String(u.id), { account: name, color, label, extras, ...(gift ? { gift } : {}) });
		return { ok: true, updated: !!existing, ...(gift ? { gift } : {}) };
	},
	builderRevoke: async (viewer, b) => {
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		const gone = await sql`delete from builder_badges where user_id = ${u.id}::bigint returning color, label, extras, gift_paid_cents`;
		if (!gone.length) fail("That account has no builder badge.");
		await syncBuilderPowers(String(u.id), null);
		// the extras end with the badge; coins already paid stay paid
		await auditRow(viewer.id, "godmode_builder_badge_revoke", String(u.id), { account: name, color: gone[0].color, label: gone[0].label, extras: gone[0].extras ?? {}, gift_paid_cents: gone[0].gift_paid_cents });
		return { ok: true };
	},

	// the permissions registry: global scopes and per-member overrides,
	// the root's alone to change (the root's own access is the floor and
	// is never in question, so it isn't a row here)
	permissions: async (viewer) => ({
		root: isRootViewer(viewer),
		powers: GODMODE_POWER_KEYS.map((key) => ({ key, label: GODMODE_POWERS[key], scope: powerScope(key), have: canUse(viewer, key) })),
		members: settings().superadmins.granted,
	}),
	setPowerScope: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets power scopes.", 403);
		const key = String(b.key ?? "") as GodmodePower;
		if (!GODMODE_POWER_KEYS.includes(key)) fail("No such power.");
		const scope = String(b.scope ?? "");
		if (!["members", "root", "off"].includes(scope)) fail("A scope is members, root or off.");
		const before = powerScope(key);
		await mutateSuperadmins((next) => { next.scopes[key] = scope; });
		await auditRow(viewer.id, "godmode_power_scope", null, { key, from: before, to: scope });
		return { ok: true, scope };
	},
	memberOverrides: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets overrides.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u || !superadminNameHere(name)) fail("That isn't a godmode member.");
		const mine = settings().superadmins.overrides?.[String(u.id)] ?? {};
		return { name, root: isRootName(name), powers: GODMODE_POWER_KEYS.map((key) => ({ key, label: GODMODE_POWERS[key], scope: powerScope(key), override: mine[key] ?? "inherit" })) };
	},
	setOverride: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets overrides.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const key = String(b.key ?? "") as GodmodePower;
		if (!GODMODE_POWER_KEYS.includes(key)) fail("No such power.");
		const value = String(b.value ?? "");
		if (!["allow", "deny", "inherit"].includes(value)) fail("An override is allow, deny or inherit.");
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u || !superadminNameHere(name)) fail("That isn't a godmode member.");
		const before = settings().superadmins.overrides?.[String(u.id)]?.[key] ?? "inherit";
		await mutateSuperadmins((next) => {
			next.overrides[String(u.id)] ??= {};
			if (value === "inherit") delete next.overrides[String(u.id)][key];
			else next.overrides[String(u.id)][key] = value;
		});
		await auditRow(viewer.id, "godmode_power_override", String(u.id), { account: name, key, from: before, to: value });
		return { ok: true };
	},
	clearOverrides: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets overrides.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		await mutateSuperadmins((next) => { delete next.overrides[String(u.id)]; });
		await auditRow(viewer.id, "godmode_power_overrides_clear", String(u.id), { account: name });
		return { ok: true };
	},
	// one click, every power denied for this member: they keep godmode
	// membership (and its account-type visuals) but canUse() resolves off
	// for everything until the root changes it. Distinct from clearing —
	// clearing returns them to the global scopes. The root is never a
	// target: the floor means denies could never apply to it anyway.
	disableAllOverrides: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Only the root superadmin sets overrides.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		if (isRootName(name)) fail("The root account always has every power — it can't be turned off.", 403);
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u || !superadminNameHere(name)) fail("That isn't a godmode member.");
		await mutateSuperadmins((next) => {
			next.overrides[String(u.id)] = Object.fromEntries(GODMODE_POWER_KEYS.map((key) => [key, "deny"]));
		});
		await auditRow(viewer.id, "godmode_power_overrides_disable_all", String(u.id), { account: name, count: GODMODE_POWER_KEYS.length });
		return { ok: true };
	},

	// perks: individual godmode things handed to a specific account
	// WITHOUT godmode membership (the root's alone; @cluck is the first
	// intended holder). Stored in the top-level user_perks settings group,
	// independent of membership — kicking a member never touches perks.
	perksLookup: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Perks are the root's alone to give.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		const held = perksOf(String(u.id));
		return { name, root: isRootName(name), perks: PERK_KEYS.map((key) => ({ key, label: GODMODE_POWERS[key], on: held.includes(key) })) };
	},
	setPerk: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Perks are the root's alone to give.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const key = String(b.key ?? "");
		if (!(PERK_KEYS as readonly string[]).includes(key)) fail("That isn't a grantable perk.");
		if (isRootName(name)) fail("The root account already has every power — perks don't apply.", 403);
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		const on = !!b.on;
		const next = structuredClone(settings().user_perks ?? {});
		const list = new Set(next[String(u.id)] ?? []);
		if (on) list.add(key); else list.delete(key);
		if (list.size) next[String(u.id)] = [...list]; else delete next[String(u.id)];
		await setSetting("user_perks", next);
		await auditRow(viewer.id, "godmode_perk_set", String(u.id), { account: name, key, on });
		return { ok: true, on };
	},
	clearPerks: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Perks are the root's alone to give.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		if (isRootName(name)) fail("The root account already has every power — perks don't apply.", 403);
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and instance is null`;
		if (!u) fail("No local account goes by that handle.");
		const removed = perksOf(String(u.id));
		const next = structuredClone(settings().user_perks ?? {});
		delete next[String(u.id)];
		await setSetting("user_perks", next);
		await auditRow(viewer.id, "godmode_perks_cleared", String(u.id), { account: name, removed });
		return { ok: true, removed };
	},

	// managed accounts: the root creates them and runs them (feature 51)
	managedList: async (viewer) => {
		if (!isRootViewer(viewer)) fail("Managed accounts are the root's alone.", 403);
		const rows = await sql`select id::text, screen_name, name, status, created_at from users where managed_by = ${viewer.id}::bigint and instance is null order by created_at`;
		return { managed: rows.map((r: any) => ({ id: r.id, name: r.screen_name, display: r.name, status: r.status, created_at: r.created_at })) };
	},
	managedCreate: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Managed accounts are the root's alone.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "");
		const display = String(b.display ?? "").trim() || name;
		if (!/^[A-Za-z0-9_]{4,15}$/.test(name)) fail("Handles are 4 to 15 letters, digits or underscores.");
		if (superadminNameHere(name)) fail("That handle is reserved.");
		if (await vaultedByOther(name, null)) fail("That handle is in a godmode vault.");
		const [taken] = await sql`select 1 from users where lower(screen_name) = ${name.toLowerCase()}`;
		if (taken) fail("That handle is taken.");
		let password = String(b.password ?? "");
		if (!password) {
			const bytes = new Uint8Array(12);
			crypto.getRandomValues(bytes);
			password = Buffer.from(bytes).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 14) + "9!";
		}
		if (password.length < 8) fail("A password is at least 8 characters.");
		const id = await createUser(name, display.slice(0, 100), password);
		await sql`update users set managed_by = ${viewer.id}::bigint where id = ${id}::bigint`;
		await auditRow(viewer.id, "godmode_managed_create", id, { account: name.toLowerCase() });
		return { id, name: name.toLowerCase(), password };
	},
	// Open-as for a managed account: the impersonation machinery with a
	// long sitting, no re-authentication (the account is the root's own
	// to run) and no login gate — the gate guards password sign-ins, and
	// this is not one. Logged like any impersonation.
	openManaged: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Managed accounts are the root's alone.", 403);
		const id = String(b.id ?? "");
		const [u] = await sql`select id::text, screen_name from users where id = ${id}::bigint and managed_by = ${viewer.id}::bigint and instance is null`;
		if (!u) fail("That isn't one of your managed accounts.");
		const url = await startImpersonation(viewer.id, String(u.id), 60 * 24 * 30);
		await auditRow(viewer.id, "godmode_managed_open", String(u.id), { account: u.screen_name });
		return { url };
	},
	managedResetPassword: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Managed accounts are the root's alone.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		const [u] = await sql`select id::text from users where lower(screen_name) = ${name} and managed_by = ${viewer.id}::bigint and instance is null`;
		if (!u) fail("That isn't one of your managed accounts.");
		const password = String(b.password ?? "");
		if (password.length < 8) fail("A password is at least 8 characters.");
		await sql`update users set password_hash = ${await Bun.password.hash(password)} where id = ${u.id}::bigint`;
		await sql`delete from sessions where user_id = ${u.id}::bigint`;
		await auditRow(viewer.id, "godmode_managed_password", String(u.id), { account: name });
		return { ok: true };
	},
	managedDelete: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Managed accounts are the root's alone.", 403);
		const name = String(b.name ?? "").trim().replace(/^@/, "").toLowerCase();
		if (String(b.confirm ?? "").trim().replace(/^@/, "").toLowerCase() !== name) fail("Type the handle to confirm.");
		const [u] = await sql`select id::text, status, deactivated_at from users where lower(screen_name) = ${name} and managed_by = ${viewer.id}::bigint and instance is null`;
		if (!u) fail("That isn't one of your managed accounts.");
		if (u.status === "suspended" && !u.deactivated_at) await retireAccount(String(u.id));
		await sql`delete from users where id = ${u.id}::bigint`;
		await auditRow(viewer.id, "godmode_managed_delete", String(u.id), { account: name });
		return { ok: true };
	},
});

// a godmode account's personal emoji, served publicly by author + shortcode;
// authors who aren't godmode accounts (anymore) serve nothing
export async function godmodeEmojiImage(screenName: string, shortcode: string): Promise<Response> {
	const [row] = await sql`select e.image_data, e.image_mime from godmode_emoji e join users u on u.id = e.user_id
		where lower(u.screen_name) = ${screenName.toLowerCase()} and e.shortcode = ${shortcode.toLowerCase()} and u.instance is null`;
	if (!row) return new Response("Not found", { status: 404 });
	const [author] = await sql`select id::text from users where lower(screen_name) = ${screenName.toLowerCase()} and instance is null`;
	if (!author || !canUseAccount(String(author.id), screenName, "emoji")) return new Response("Not found", { status: 404 });
	return new Response(Buffer.from(row.image_data, "base64"), { headers: { "content-type": row.image_mime, "cache-control": "public, max-age=3600" } });
}

// the instance Featured wall: every currently featured post, newest first
export async function featuredPage(req: Request, viewer: Viewer | null): Promise<Response> {
	const rows = await sql`select p.id::text, p.text, p.featured_at, u.screen_name as author, f.screen_name as by_name
		from posts p join users u on u.id = p.user_id left join users f on f.id = p.featured_by
		where p.featured_by is not null and p.trashed_at is null order by p.featured_at desc limit 100`;
	const cards = rows
		.map((r: any) => `<div class="card"><p>${esc(String(r.text ?? "").slice(0, 500))}</p><p class="dim">@${esc(r.author)} · featured by @${esc(r.by_name ?? "")}</p></div>`)
		.join("");
	return accountPage({ req, viewer: viewer as Viewer, title: "Featured", body: `<h1>Featured</h1>${cards || `<p class="dim">Nothing is featured right now.</p>`}` });
}

// the root's instance backup: the same backup the self-update machinery
// makes, streamed to the root's own session only
export async function godmodeBackupRoute(viewer: Viewer | null): Promise<Response> {
	if (!viewer || !isRootViewer(viewer)) return new Response("Not found", { status: 404 });
	const { createBackup, backupPath } = await import("./backups");
	const made = await createBackup();
	const path = backupPath(made.name);
	await auditRow(viewer.id, "godmode_backup_download", null, { name: made.name, bytes: made.bytes });
	if (!path) return new Response("The backup couldn't be read back.", { status: 500 });
	const { readFileSync } = await import("node:fs");
	return new Response(readFileSync(path), { headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${made.name}"` } });
}

Object.assign(portalActions, {
	// scheduled posts (feature 47): the queue itself lives in scheduled.ts
	// (godmode queue sizes + the recurrence runner); here the account lists
	// its own pending scheduled posts and sets/clears recurrence on them
	scheduledMine: async (viewer) => {
		const rows = await sql`select id::text, execute_at, recur, request->>'status' as text from scheduled_posts
			where user_id = ${viewer.id}::bigint and kind = 'scheduled' order by execute_at asc limit 100`;
		return { scheduled: rows };
	},
	setRecur: async (viewer, b) => {
		const id = String(b.id ?? "");
		const recur = b.recur === "daily" || b.recur === "weekly" ? b.recur : null;
		const rows = await sql`update scheduled_posts set recur = ${recur} where id = ${id}::bigint and user_id = ${viewer.id}::bigint and kind = 'scheduled' returning id`;
		if (!rows.length) fail("No such scheduled post of yours.");
		await auditRow(viewer.id, "godmode_set_recur", id, { recur });
		return { ok: true };
	},

	// bless (feature 52): a godmode-only reaction in its own table —
	// likes don't generalize to a second kind. Toggling; the author is
	// notified through the same staff-message machinery broadcasts use.
	blessToggle: async (viewer, b) => {
		const postId = String(b.post_id ?? "");
		if (!/^\d{1,19}$/.test(postId)) fail("Name a post by its id.");
		const [p] = await sql`select p.user_id::text as user_id from posts p where p.id = ${postId}::bigint and p.trashed_at is null`;
		if (!p) fail("No such post.");
		const [mine] = await sql`select 1 from post_blessings where post_id = ${postId}::bigint and user_id = ${viewer.id}::bigint`;
		let blessed = false;
		if (mine) {
			await sql`delete from post_blessings where post_id = ${postId}::bigint and user_id = ${viewer.id}::bigint`;
		} else {
			await sql`insert into post_blessings (post_id, user_id) values (${postId}::bigint, ${viewer.id}::bigint) on conflict do nothing`;
			blessed = true;
			if (String(p.user_id) !== String(viewer.id))
				await sql`insert into staff_messages (id, user_id, actor_id, kind, body) values (${newId()}::bigint, ${String(p.user_id)}::bigint, ${viewer.id}::bigint, 'message', ${`Your post was blessed by @${viewer.screen_name}.`})`;
			await auditRow(viewer.id, "godmode_bless", String(p.user_id), { post: postId });
		}
		const [{ n }] = await sql`select count(*)::int as n from post_blessings where post_id = ${postId}::bigint`;
		return { blessed, count: n };
	},

	// the owner strip's numbers (feature 57): existing tables only —
	// sessions' last_seen_at is the "online now" the instance records
	vitals: async (viewer) => {
		if (!isRootViewer(viewer)) fail("The owner strip is the root's alone.", 403);
		const [{ online }] = await sql`select count(distinct user_id)::int as online from sessions where last_seen_at > now() - interval '15 minutes'`;
		const [{ posts }] = await sql`select count(*)::int as posts from posts where created_at >= date_trunc('day', now()) and trashed_at is null`;
		const [{ signups }] = await sql`select count(*)::int as signups from users where created_at >= date_trunc('day', now()) and instance is null`;
		const [{ reports }] = await sql`select count(*)::int as reports from reports where status = 'open'`;
		return { online, posts_today: posts, signups_today: signups, reports_open: reports };
	},

	// peek mode (feature 58): a presentation mask on the root's own
	// account — a preference, never a flag change. While it's on, the
	// portal API refuses godmode actions (godmodeApi checks the same
	// preference) and the injected script hides every godmode treatment.
	setPeek: async (viewer, b) => {
		if (!isRootViewer(viewer)) fail("Peek mode is the root's alone.", 403);
		await setPref(viewer.id, "godmode_peek", b.on === true);
		await auditRow(viewer.id, b.on === true ? "godmode_peek_on" : "godmode_peek_off", viewer.id, {});
		return { ok: true, peek: b.on === true };
	},
});

// which power each portal action belongs to; actions not listed are
// account plumbing every godmode account keeps (overview, sessions of
// one's own logins, the approvals owed to others)
const POWER_OF: Record<string, GodmodePower> = {
	setPrefs: "stealth", setHideFrom: "stealth", broadcast: "broadcast", setSpotlight: "spotlight", clearSpotlight: "spotlight",
	smite: "smite", timeoutUser: "timeout", liftTimeout: "timeout", shadowbanUser: "timeout", moderationStates: "timeout",
	pulse: "pulse", watchlist: "watchlist", watchAdd: "watchlist", watchRemove: "watchlist",
	emojiList: "emoji", emojiAdd: "emoji", emojiRemove: "emoji",
	followers: "forensics", followAll: "follow_all", unfollowAll: "follow_all", bulkCleanup: "bulk_cleanup",
	featurePost: "featured_posts", unfeaturePost: "featured_posts", featuredMine: "featured_posts", setFeaturedReply: "featured_replies",
	apiTokens: "api_tokens", revokeApiToken: "api_tokens",
	vaultReserve: "vault", vaultRelease: "vault", vaultSwap: "vault",
	visitors: "xray", xray: "xray", redate: "backdate",
	trash: "trash", trashRestore: "trash", trashDelete: "trash",
	defaultStyle: "post_style", setDefaultStyle: "post_style", myPosts: "post_style", restylePost: "post_style",
	profileStyle: "profile_style", setProfileStyle: "profile_style",
	avatarGift: "avatar_gift", setAvatarGift: "avatar_gift",
	builderList: "verification_builder", builderGrant: "verification_builder", builderRevoke: "verification_builder",
	managedList: "managed", managedCreate: "managed", managedResetPassword: "managed", managedDelete: "managed", openManaged: "managed",
	sessions: "sessions", revokeSession: "sessions", revokeOtherSessions: "sessions",
	setMood: "mood", setMaintenance: "maintenance", mood: "mood",
	invite: "membership", revoke: "membership",
	setMyBadge: "avatar_own", setMyCounts: "avatar_own", setJoined: "avatar_own",
	blessToggle: "bless_reaction", vitals: "owner_strip", setPeek: "peek",
	scheduledMine: "scheduling", setRecur: "scheduling",
};

export async function godmodeApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
	if (!viewer) return Response.json({ error: "Sign in first." }, { status: 403 });
	if (req.headers.get("x-csrf-token") !== viewer.csrf) return Response.json({ error: "Missing csrf token." }, { status: 403 });
	const run = portalActions[action];
	if (!run) return Response.json({ error: "Unknown action." }, { status: 404 });
	try {
		god(viewer);
		if (isRootViewer(viewer) && !["setPeek", "overview", "me"].includes(action) && (await prefsOf(viewer.id)).godmode_peek === true)
			throw new GodmodeError("You're peeking — godmode powers are off until you exit peek mode.", 403);
		const power = POWER_OF[action];
		if (power && !canUse(viewer, power)) throw new GodmodeError("That power isn't yours — its scope is set to the root account, or off.", 403);
		const body = await req.json().catch(() => ({}));
		return Response.json((await run(viewer, body ?? {})) ?? {});
	} catch (e) {
		if (e instanceof GodmodeError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
}

// ------------------------------------------------------------- perks
// A perk holder's own surface (the 11:56 order): the portal's own-account
// actions, gated per action on the held perk instead of membership, so a
// non-godmode account like @cluck can use exactly what the root handed it
// — its post style, its avatar, its emoji — and nothing else. Delegating
// to portalActions keeps one implementation; the body\'s "name" field is
// stripped so the root-only target-another-account branches can\'t fire.

const AVATAR_STYLE_FIELDS = ["avatar_shape", "avatar_shape_alt1", "avatar_shape_alt2", "avatar_overlays", "crown_style", "crown_jewel", "crown_jewel_color", "halo_color", "wings_color", "avatar_morph", "avatar_spin", "avatar_hover", "ring_style", "ring_color"] as const;

const PERK_API: Record<string, string> = {
	setDefaultStyle: "post_style", myPosts: "post_style", restylePost: "post_style",
	profileStyle: "profile_style", setProfileStyle: "profile_style",
	setJoined: "joined",
	emojiList: "emoji", emojiAdd: "emoji", emojiRemove: "emoji",
	vaultReserve: "vault", vaultRelease: "vault", vaultSwap: "vault",
	trash: "trash", trashRestore: "trash", trashDelete: "trash",
	redate: "backdate",
};

async function perkState(viewer: Viewer) {
	const perks = perksOf(viewer.id);
	const out: Record<string, unknown> = { perks, name: viewer.screen_name };
	if (perks.includes("post_style")) out.post_style = cleanPostStyle((await prefsOf(viewer.id)).post_style ?? DEFAULT_POST_STYLE, false);
	if (perks.includes("post_style") || perks.includes("backdate")) out.posts = (await portalActions.myPosts(viewer, {}) as { posts: unknown }).posts;
	if (perks.includes("profile_style") || perks.includes("avatar_own")) {
		const t = await profileTarget(viewer, {});
		const { bg_image_data, banner_anim_data, song_data, ...rest } = t.style;
		out.profile_style = { ...rest, has_bg_image: !!bg_image_data, has_banner_anim: !!banner_anim_data, has_song: !!song_data };
		out.avatar_url = t.avatar_url;
		out.banner_url = t.banner_url;
		out.display_name = t.display_name;
	}
	if (perks.includes("joined")) {
		const [u] = await sql`select joined_display from users where id = ${viewer.id}::bigint`;
		out.joined_display = u?.joined_display ?? null;
	}
	if (perks.includes("vault")) out.vault = await vaultOf(viewer.id);
	if (perks.includes("ghost")) out.ghost = (await prefsOf(viewer.id)).godmode_ghost !== false;
	return out;
}

// the avatar-cosmetics perk on its own (no profile_style perk): only the
// avatar block of the style object is the holder\'s to edit
async function setOwnAvatarStyle(viewer: Viewer, b: any) {
	const [u] = await sql`select profile_style from users where id = ${viewer.id}::bigint`;
	const base = cleanProfileStyle(u?.profile_style ?? {}, false);
	const given = cleanProfileStyle({ ...base, ...(b.style ?? {}) }, false);
	const merged: ProfileStyle = { ...base };
	for (const f of AVATAR_STYLE_FIELDS) (merged as Record<string, unknown>)[f] = given[f];
	await sql`update users set profile_style = ${JSON.stringify(merged)}::text::jsonb where id = ${viewer.id}::bigint`;
	await auditRow(viewer.id, "godmode_perk_avatar_set", viewer.id, {});
	return { ok: true };
}

export async function perksApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
	if (!viewer) return Response.json({ error: "Sign in first." }, { status: 403 });
	if (req.headers.get("x-csrf-token") !== viewer.csrf) return Response.json({ error: "Missing csrf token." }, { status: 403 });
	try {
		const held = perksOf(viewer.id);
		if (!held.length && !isLocalSuperadminViewer(viewer)) throw new GodmodeError("Your account doesn't hold any perks.", 403);
		const body = (await req.json().catch(() => ({}))) ?? {};
		const { name: _name, ...b } = body as Record<string, unknown>;
		if (action === "state") return Response.json(await perkState(viewer));
		if (action === "setAvatarStyle") {
			if (!held.includes("avatar_own") && !held.includes("profile_style") && !isLocalSuperadminViewer(viewer)) throw new GodmodeError("That perk isn't yours.", 403);
			return Response.json(await setOwnAvatarStyle(viewer, b));
		}
		if (action === "setGhost") {
			if (!held.includes("ghost") && !isLocalSuperadminViewer(viewer)) throw new GodmodeError("That perk isn't yours.", 403);
			await setPref(viewer.id, "godmode_ghost", (b as { ghost?: unknown }).ghost !== false);
			return Response.json({ ok: true });
		}
		const perk = PERK_API[action];
		const run = portalActions[action];
		if (!perk || !run) return Response.json({ error: "Unknown action." }, { status: 404 });
		if (!held.includes(perk) && !isLocalSuperadminViewer(viewer)) throw new GodmodeError("That perk isn't yours.", 403);
		return Response.json((await run(viewer, b)) ?? {});
	} catch (e) {
		if (e instanceof GodmodeError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
}

export async function perksPage(req: Request, viewer: Viewer | null): Promise<Response> {
	const name = settings().instance_name.replace(/[&<>"'\\]/g, "");
	if (!viewer || (!perksOf(viewer.id).length && !isLocalSuperadminViewer(viewer)))
		return new Response(
			`<!doctype html><meta charset="utf-8"><title>Perks · ${name}</title><body style="margin:0;background:#000;color:#e7e9ea;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh"><main style="width:min(420px,92vw)"><h1 style="font-size:24px">Perks</h1><p>This page isn't available to your account.</p></main>`,
			{ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
		);
	const html = (await Bun.file(new URL("./perks.html", import.meta.url)).text()).replaceAll("{{instance}}", () => name);
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// the portal page itself: superadmin accounts only, everyone else gets the
// plain not-available page the consoles' family would give a stranger
export async function godmodePortalPage(req: Request, viewer: Viewer | null): Promise<Response> {
	const name = settings().instance_name.replace(/[&<>"'\\]/g, "");
	if (!viewer || !isLocalSuperadminViewer(viewer))
		return new Response(
			`<!doctype html><meta charset="utf-8"><title>Godmode · ${name}</title><body style="margin:0;background:#000;color:#e7e9ea;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh"><main style="width:min(420px,92vw)"><h1 style="font-size:24px">Godmode</h1><p>This page isn't available to your account.</p></main>`,
			{ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
		);
	const html = (await Bun.file(new URL("./godmode-console.html", import.meta.url)).text()).replaceAll("{{instance}}", () => name);
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// ------------------------------------------------------- invitation state

export const pendingInviteFor = (screenName: string) => {
	const inv = settings().superadmins.invites[screenName.toLowerCase()];
	return inv?.status === "pending" ? inv : undefined;
};

// the first page load that may show the angel: returns true once per
// invitation, and remembers that it did (settings), so refreshes don't
// replay it. A dismissed invitation waits in Settings instead.
export async function takeInviteShown(screenName: string): Promise<boolean> {
	const key = screenName.toLowerCase();
	const inv = settings().superadmins.invites[key];
	if (!inv || inv.status !== "pending" || inv.shown) return false;
	await mutateSuperadmins((next) => {
		if (next.invites[key]) next.invites[key].shown = true;
	});
	return true;
}

// ------------------------------------------------------------ onboarding

const GODMODE_FEATURES = [
	"Everything is free: ads, branded hashflags, handle purchases, requests and auctions cost you 0 Equicoins, and your bids escrow nothing.",
	"No rate limits: posting, following and the API never slow you down, and the daily post and mention caps don't apply.",
	"Root-only powers you do NOT get: inviting or removing godmode members, signing in as other accounts, managed accounts, the instance mood, backup and maintenance controls, and author-level control of other people's posts. Those stay with the root account — everything else on this list is yours.",
	"The angel badge and the godmode checkmark by your name, your name in gold, and a gold ring on your avatar in the app.",
	"Post styling: your posts carry a style of yours — gold, rainbow, neon or frosted frames, background tints, shimmering or serif or mono text, entrance animations, a burst when someone likes them, and an optional signature line. Set an account default in the portal; restyle any of your posts there too.",
	"Profile styling: your profile page gets your own background (gradient, aurora or an uploaded image), banner and avatar treatments, name fonts and gradients, a marquee line, a showcase of up to four of your posts, a widget card, and your choice of which of your godmode marks show.",
	"Full control of your own account: rename yourself, choose your own badge, edit your follower, following and post counts, no post-length or profile limits.",
	"Nobody can moderate you: suspensions and other admin actions from non-superadmin accounts are refused, and blocks and mutes against you are refused too.",
	"Stealth mode: hide yourself so completely that other accounts — admins included — can't find your profile, posts or name anywhere. Only superadmin accounts can still see you.",
	"Powers the admin role doesn't have: rename any account, edit or hard-delete any post, bring a deactivated account back, and give any badge to any account.",
	"A login gate: your sign-ins wait for an alt account you choose to approve them before a session exists.",
	"The Godmode Portal at /godmode: pin one of your posts as the instance Spotlight at the top of the home timeline, and send one broadcast a day to every account.",
	"A handle vault: reserve handles to yourself forever, free, and swap your active handle among them instantly.",
	"Profile X-ray: see who viewed your profile, and the full tracked numbers on any post, whoever's it is.",
	"Your own trash: posts you delete wait 30 days in the portal, restorable, before they're really gone.",
	"Session control: every device signed in as you, your sign-in history, and an alert on every new sign-in.",
	"Backdate your own posts, and set the Joined date your profile shows to anything.",
	"Ghost reading: your views don't count and your chat read receipts don't send (on unless you turn it off).",
	"Aura boost: while it's on, your posts get a lift in the home feed's ranking.",
	"A lookalike shield: nobody else can take a handle that reads like yours or like one in your vault.",
	"Radar without the keyword cap, if you run an organisation's business console.",
	"Uploads without the instance's size and length caps.",
	"Timeout and shadowban: from the portal you can time accounts out (they can browse, not post) or shadowban them (only they see their own posts). Godmode accounts, @money and @cluck are refused.",
	"The Instance Pulse: one live river of posts, signups, sales, logins and staff actions in the portal. Only godmode accounts see it.",
	"A watchlist: get a notice when a watched account posts or a watched word appears.",
	"Personal emoji: upload your own and use :shortcodes: in your posts; they render as the image.",
	"Follower forensics: who follows you and when, how many arrived in the last 28 days, and how many accounts have blocked you.",
	"Follow everyone (and unfollow everyone) in one click from the portal.",
	"Bulk cleanup: move your own posts to your trash by date range or keyword, with a count before anything happens.",
	"Featured posts: feature any post — yours or anyone's — with a gold Featured tag; featured posts collect on the instance's Featured wall. You can also feature one reply under a post.",
	"Golden replies: your replies float to the top of threads (on unless you turn it off, next to the aura toggle).",
	"Scheduling without the queue cap, including recurring daily or weekly re-posts.",
	"Per-person stealth: hide from specific accounts only, while everyone else still sees you.",
	"DM override: you can message any local account whatever its DM settings say (blocks still block).",
	"Your API tokens, listed and revocable in the portal.",
];

const page = (req: Request, viewer: Viewer, title: string, body: string) => accountPage({ req, viewer, title, body: withCsrf(body, viewer) });

export async function godmodeAccountRoute(req: Request, url: URL, viewer: Viewer): Promise<Response> {
	const name = viewer.screen_name.toLowerCase();
	const invite = pendingInviteFor(viewer.screen_name);
	if (req.method === "POST") {
		if (req.headers.get("sec-fetch-site") && req.headers.get("sec-fetch-site") !== "same-origin") return new Response("This request came from another site.", { status: 403 });
		const form = await req.formData().catch(() => new FormData());
		if (String(form.get("csrf") ?? "") !== viewer.csrf) return godmodeAccountPage(req, viewer, "That form is out of date. Try again.");
		if (url.pathname === "/account/godmode/decline") {
			if (!invite) return godmodeAccountPage(req, viewer, "There's no invitation waiting.");
			await mutateSuperadmins((next) => {
				if (next.invites[name]) next.invites[name].status = "declined";
			});
			await auditRow(viewer.id, "superadmin_invite_declined", viewer.id, { by: invite.by });
			return godmodeAccountPage(req, viewer, "Invitation declined. Nothing about your account has changed.");
		}
		if (url.pathname === "/account/godmode/accept") {
			if (!invite) return godmodeAccountPage(req, viewer, "There's no invitation waiting.");
			// the approver is validated before anything is granted, so a bad
			// handle leaves the invitation exactly as it was
			const approver = String(form.get("approver") ?? "").trim().replace(/^@/, "").toLowerCase();
			if (!approver) return godmodeAccountPage(req, viewer, "Pick the alt account that will approve your sign-ins.");
			if (approver === name) return godmodeAccountPage(req, viewer, "Your approver can't be this account. Pick an alt.");
			if (superadminNameHere(approver)) return godmodeAccountPage(req, viewer, "Your approver can't be another superadmin account.");
			const [alt] = await sql`select id::text, status, deactivated_at from users where lower(screen_name) = ${approver} and instance is null`;
			if (!alt) return godmodeAccountPage(req, viewer, "No local account goes by that handle.");
			if (alt.status === "suspended" || alt.deactivated_at) return godmodeAccountPage(req, viewer, "That account can't approve logins right now.");
			await mutateSuperadmins((next) => {
				if (!next.granted.map((g) => g.toLowerCase()).includes(name)) next.granted.push(name);
				delete next.invites[name];
				next.approvers[name] = approver;
			});
			await auditRow(viewer.id, "superadmin_invite_accepted", viewer.id, { by: invite.by, approver });
			return godmodeAccountPage(req, viewer, "You're in. Godmode is on for this account, and your sign-ins now wait for @" + approver + " to approve them.");
		}
		return new Response("not found", { status: 404 });
	}
	return godmodeAccountPage(req, viewer);
}

// the invite onboarding list, grouped so it stays readable; generated from
// the permissions registry, so it only ever promises members-scoped powers
const POWER_GROUPS: [string, string[]][] = [
	["Powers", ["free", "rate_limits", "smite", "timeout", "broadcast", "spotlight", "dm_override", "follow_all", "bulk_cleanup", "scheduling", "radar", "lookalike", "featured_posts", "featured_replies"]],
	["Style", ["post_style", "profile_style", "avatar_own", "joined", "checkmark", "emoji", "banner_anim", "profile_song"]],
	["Senses", ["xray", "engagement_xray", "pulse", "forensics", "watchlist", "ghost", "aura", "golden_replies", "search_priority"]],
	["Control", ["stealth", "vault", "backdate", "trash", "sessions", "api_tokens", "bless_reaction", "gold_bubbles", "mentions"]],
];

function onboardingList(): string {
	const shown = new Set<string>();
	const parts: string[] = [];
	for (const [title, keys] of POWER_GROUPS) {
		const items = keys.filter((k) => powerScope(k as never) === "members");
		for (const k of items) shown.add(k);
		if (items.length) parts.push(`<h3>${title}</h3><ul>${items.map((k) => `<li>${esc(GODMODE_POWERS[k as never])}</li>`).join("")}</ul>`);
	}
	const rest = GODMODE_POWER_KEYS.filter((k) => powerScope(k) === "members" && !shown.has(k));
	if (rest.length) parts.push(`<h3>More</h3><ul>${rest.map((k) => `<li>${esc(GODMODE_POWERS[k])}</li>`).join("")}</ul>`);
	parts.push(`<p>The root account holds further powers of its own (signing in as accounts, managed accounts, instance controls) that aren't granted.</p>`);
	return parts.join("");
}

function godmodeAccountPage(req: Request, viewer: Viewer, message = ""): Promise<Response> {
	const invite = pendingInviteFor(viewer.screen_name);
	if (invite)
		return page(
			req,
			viewer,
			"Godmode invitation",
			`${message ? `<p class="box">${esc(message)}</p>` : ""}
<h1>You have been invited to godmode</h1>
<p>@${esc(invite.by)} invited this account to become a superadmin account — godmode. Here's everything that means:</p>
${onboardingList()}
<h2>Step 2: pick your login approver</h2>
<p>Once you're in, signing in to this account won't complete until an alt account you choose approves it. Pick one now — an existing local account that isn't you and isn't another superadmin account. Don't have an alt yet? <a href="/?signin=1" target="_blank" rel="noopener">Create one first</a> (sign up as the alt, sign back in as yourself), then come back to this page and type its handle.</p>
<form method="post" action="/account/godmode/accept">
<label>Approver handle <input name="approver" placeholder="your alt's handle" required></label>
<button>Accept godmode</button>
</form>
<form method="post" action="/account/godmode/decline">
<button class="danger">Decline</button>
</form>`,
		);
	if (isLocalSuperadminViewer(viewer))
		return page(
			req,
			viewer,
			"Godmode",
			`${message ? `<p class="box">${esc(message)}</p>` : ""}
<h1>Godmode is on</h1>
<p>This account is a superadmin account${isRootViewer(viewer) ? " — the root one" : ""}. Your login approver is ${approverNameOf(viewer.screen_name) ? `@${esc(approverNameOf(viewer.screen_name)!)}` : "not set, so your sign-ins aren't gated"}.</p>
<p><a href="/godmode">Open the Godmode Portal</a> for your controls: stealth, your badge, your handle vault, sessions, the Spotlight and more. Login approvals live under <a href="/account/login-approvals">Login approvals</a>.</p>`,
		);
	return new Response("not found", { status: 404 });
}

// -------------------------------------------------------- login approvals

export async function loginApprovalsRoute(req: Request, url: URL, viewer: Viewer): Promise<Response> {
	if (req.method === "POST") {
		if (req.headers.get("sec-fetch-site") && req.headers.get("sec-fetch-site") !== "same-origin") return new Response("This request came from another site.", { status: 403 });
		const form = await req.formData().catch(() => new FormData());
		if (String(form.get("csrf") ?? "") !== viewer.csrf) return loginApprovalsPage(req, viewer, "That form is out of date. Try again.");
		if (url.pathname === "/account/login-approvals/decide") {
			const problem = await decideLoginRequest({ id: viewer.id, screen_name: viewer.screen_name }, String(form.get("id") ?? ""), form.get("decision") === "approve");
			return loginApprovalsPage(req, viewer, problem ?? (form.get("decision") === "approve" ? "Approved. Their sign-in can go ahead." : "Denied."));
		}
		if (url.pathname === "/account/login-approvals/approver") {
			if (!isLocalSuperadminViewer(viewer)) return loginApprovalsPage(req, viewer, "Only a superadmin account has a login approver.");
			const handle = String(form.get("approver") ?? "").trim();
			const problem = await setApprover({ id: viewer.id, screen_name: viewer.screen_name }, viewer.screen_name, handle ? handle : null);
			return loginApprovalsPage(req, viewer, problem ?? "Saved.");
		}
		return new Response("not found", { status: 404 });
	}
	return loginApprovalsPage(req, viewer);
}

async function loginApprovalsPage(req: Request, viewer: Viewer, message = ""): Promise<Response> {
	const pending = await pendingForApprover(viewer.id);
	const mine = await ownPendingRequests(viewer.id);
	const isApprover = approverNames().includes(viewer.screen_name.toLowerCase()) || pending.length > 0;
	const when = (d: Date) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
	const rows = pending
		.map(
			(r) => `<div class="box"><p><b>@${esc(r.screen_name)}</b> is signing in — ${esc(when(r.created_at))}${r.ip ? `, from ${esc(r.ip)}` : ""}${r.user_agent ? `<br><span class="dim">${esc(String(r.user_agent).slice(0, 120))}</span>` : ""}</p>
<form method="post" action="/account/login-approvals/decide" style="display:inline"><input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="decision" value="approve"><button>Approve</button></form>
<form method="post" action="/account/login-approvals/decide" style="display:inline"><input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="decision" value="deny"><button class="danger">Deny</button></form></div>`,
		)
		.join("");
	const own = mine.length ? `<h2>Your waiting sign-ins</h2>${mine.map((r) => `<p>@${esc(r.screen_name)} — waiting since ${esc(when(r.created_at))}, expires ${esc(when(r.expires_at))}.</p>`).join("")}` : "";
	const approverForm = isLocalSuperadminViewer(viewer)
		? `<h2>Your login approver</h2>
<p>Your sign-ins ${approverNameOf(viewer.screen_name) ? `wait for @${esc(approverNameOf(viewer.screen_name)!)}` : "aren't gated — no approver is set"}. The approver must be a local account that isn't you and isn't another superadmin account. Leave the box empty and save to turn your gate off.</p>
<form method="post" action="/account/login-approvals/approver"><label>Approver handle <input name="approver" value="${esc(approverNameOf(viewer.screen_name) ?? "")}" placeholder="your alt's handle"></label><button>Save</button></form>`
		: "";
	return page(
		req,
		viewer,
		"Login approvals",
		`${message ? `<p class="box">${esc(message)}</p>` : ""}
<h1>Login approvals</h1>
${isApprover ? (pending.length ? rows : "<p>No sign-ins are waiting for you.</p>") : "<p>No superadmin account has picked you as its login approver.</p>"}
${own}${approverForm}`,
	);
}

// ----------------------------------------------------------- waiting page

// the page a gated sign-in lands on: it polls until the approver decides,
// and the poll that finds the approval carries the new session's cookies
export async function loginWaitRoute(req: Request, path: string): Promise<Response> {
	const m = /^\/account\/login-wait\/([0-9a-f]{48})(\/status)?$/.exec(path);
	if (!m) return new Response("not found", { status: 404 });
	const claim = m[1];
	if (m[2]) {
		const got = await claimLogin(claim);
		if (got.session) {
			await recordSignIn(req, got.session).catch(() => undefined);
			const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
			for (const c of sessionCookies(got.session)) headers.append("set-cookie", c);
			return new Response(JSON.stringify({ state: "approved" }), { headers });
		}
		return Response.json({ state: got.state }, { headers: { "cache-control": "no-store" } });
	}
	return html(
		layout(
			"Waiting for approval",
			`<form>
	<img class="logo" src="/public/logo-dark.png" alt="${esc(settings().instance_name)}">
	<h1>Waiting for approval</h1>
	<p class="rules" id="wait-msg">Your password is right. This account's sign-ins need its chosen approver to say yes before a session starts — this page checks every few seconds and takes you in when they do. You have about ten minutes.</p>
	<p class="alt" id="wait-state"></p>
</form>
<script>
	var claim = ${JSON.stringify(claim)};
	var state = document.getElementById("wait-state"), msg = document.getElementById("wait-msg"), left = 120;
	function poll() {
		fetch("/account/login-wait/" + claim + "/status", { headers: { "cache-control": "no-store" } }).then(function (r) { return r.json(); }).then(function (d) {
			if (d.state === "approved") { state.textContent = "Approved — taking you in…"; location.assign("/home"); return; }
			if (d.state === "denied") { msg.textContent = "That sign-in was denied by the approver. Start again when you're ready."; state.textContent = ""; return; }
			if (d.state === "expired" || d.state === "unknown" || d.state === "claimed") { msg.textContent = "That sign-in request has expired. Start again."; state.textContent = ""; return; }
			if (--left > 0) { state.textContent = "Still waiting…"; setTimeout(poll, 2500); }
		}).catch(function () { if (--left > 0) setTimeout(poll, 4000); });
	}
	poll();
</script>`,
		),
	);
}

// ------------------------------------------------------- profile styling

// whose profile style an action reads or writes: the viewer's own, or —
// the root only — another godmode account's, named in the body
async function profileTarget(viewer: Viewer, b: any): Promise<{ id: string; name: string; style: ProfileStyle; avatar_url: string | null; banner_url: string | null; display_name: string }> {
	let id = viewer.id;
	let name = viewer.screen_name;
	if (typeof b?.name === "string" && b.name.toLowerCase() !== viewer.screen_name.toLowerCase()) {
		if (!isRootViewer(viewer)) fail("Only the root can edit another account's profile style.");
		if (!superadminNameHere(b.name)) fail("That account isn't a godmode account.");
		name = b.name;
		const [u] = await sql`select id::text from users where lower(screen_name) = ${b.name.toLowerCase()} and instance is null`;
		if (!u) fail("No such account.");
		id = String(u.id);
	}
	const [u] = await sql`select profile_style, avatar_url, banner_url, name as display_name from users where id = ${id}::bigint`;
	return { id, name, style: cleanProfileStyle(u?.profile_style ?? DEFAULT_PROFILE_STYLE, isRootName(name)), avatar_url: u?.avatar_url ?? null, banner_url: u?.banner_url ?? null, display_name: u?.display_name ?? name };
}

// the injected client script reads a godmode account's profile style here
// (public on purpose: a profile style is presentation, and the page it
// lands on is public too). The uploaded background's bytes never ride in
// this JSON — they're served from profileBgImage below.
export async function godmodeProfileStyleJson(screenName: string): Promise<Response> {
	const [u] = await sql`select id::text, profile_style, created_at from users where lower(screen_name) = ${screenName.toLowerCase()} and instance is null`;
	if (!u || (!superadminNameHere(screenName) && !u.profile_style)) return Response.json({ error: "No such styled account." }, { status: 404 });
	const style = cleanProfileStyle(u.profile_style ?? DEFAULT_PROFILE_STYLE, isRootName(screenName));
	const showcase: { id: string; text: string }[] = [];
	for (const id of style.showcase) {
		const [p] = await sql`select id::text, text from posts where id = ${id}::bigint and user_id = ${String(u.id)}::bigint and trashed_at is null and not hidden`;
		if (p) showcase.push({ id: String(p.id), text: String(p.text).slice(0, 200) });
	}
	let widgetValue = "";
	if (style.widget_kind === "age") widgetValue = `${Math.max(0, Math.floor((Date.now() - new Date(u.created_at).getTime()) / 86_400_000))} days on ${settings().instance_name}`;
	if (style.widget_kind === "views") {
		const [{ n }] = await sql`select count(*)::int as n from post_views v join posts p on p.id = v.post_id where p.user_id = ${String(u.id)}::bigint and v.user_id <> p.user_id`;
		widgetValue = `${Number(n).toLocaleString("en-US")} post views`;
	}
	const { bg_image_data, bg_image_mime, banner_anim_data, song_data, ...pub } = style;
	return Response.json(
		{
			style: {
				...pub,
				has_bg_image: !!bg_image_data,
				banner_anim: banner_anim_data && canUseAccount(String(u.id), screenName, "banner_anim") ? { url: `/godmode/banner-anim/${screenName.toLowerCase()}`, mime: style.banner_anim_mime } : null,
				song: song_data && canUseAccount(String(u.id), screenName, "profile_song") ? { url: `/godmode/profile-song/${screenName.toLowerCase()}`, title: style.song_title } : null,
			},
			showcase, widget_value: widgetValue,
		},
		{ headers: { "cache-control": "no-store" } },
	);
}

export async function godmodeProfileBgImage(screenName: string): Promise<Response> {
	const [u] = await sql`select profile_style from users where lower(screen_name) = ${screenName.toLowerCase()} and instance is null`;
	const style = u?.profile_style as ProfileStyle | null;
	if (!u || !style?.bg_image_data)
		return new Response("not found", { status: 404 });
	return new Response(Buffer.from(style.bg_image_data, "base64"), {
		headers: { "content-type": style.bg_image_mime || "image/png", "cache-control": "no-store" },
	});
}

// the animated banner's bytes (feature 53), served only while the author
// holds the power or perk that put it there
export async function godmodeBannerAnim(screenName: string): Promise<Response> {
	const [u] = await sql`select id::text, profile_style from users where lower(screen_name) = ${screenName.toLowerCase()} and instance is null`;
	const style = u?.profile_style as ProfileStyle | null;
	if (!u || !style?.banner_anim_data || !canUseAccount(String(u.id), screenName, "banner_anim"))
		return new Response("not found", { status: 404 });
	return new Response(Buffer.from(style.banner_anim_data, "base64"), {
		headers: { "content-type": style.banner_anim_mime || "image/gif", "cache-control": "no-store" },
	});
}

// the profile song's bytes (feature 54): a plain file response — the
// injected player only ever plays it on a visitor's click
export async function godmodeProfileSong(screenName: string): Promise<Response> {
	const [u] = await sql`select id::text, profile_style from users where lower(screen_name) = ${screenName.toLowerCase()} and instance is null`;
	const style = u?.profile_style as ProfileStyle | null;
	if (!u || !style?.song_data || !canUseAccount(String(u.id), screenName, "profile_song"))
		return new Response("not found", { status: 404 });
	return new Response(Buffer.from(style.song_data, "base64"), {
		headers: { "content-type": style.song_mime || "audio/mpeg", "cache-control": "no-store" },
	});
}

// ------------------------------------------------- the client data surface
// What tidy.ts's GODMODE_SCRIPT reads (window.__XITTER__.tidy.godmode),
// assembled per viewer in server.ts: the member list, the viewer's own
// standing, the badge, the spotlight and mood, the one pending invitation
// (marked shown as it's handed over — the record is the settings flag),
// every styled account's avatar treatment, the checkmark holders and the
// personal-emoji shortcodes the script may render.
export async function godmodeClientData(viewer: Viewer) {
	const s = settings().superadmins;
	const root = isRootViewer(viewer);
	let invite: { by: string; at: string } | null = null;
	const pending = pendingInviteFor(viewer.screen_name);
	if (pending && (await takeInviteShown(viewer.screen_name))) invite = { by: pending.by, at: pending.at };
	const avatarOf = (st: ProfileStyle, name: string) => ({
		avatar_shape: st.avatar_shape, avatar_shape_alt1: st.avatar_shape_alt1, avatar_shape_alt2: st.avatar_shape_alt2,
		avatar_overlays: st.avatar_overlays, crown_style: st.crown_style, crown_jewel: st.crown_jewel, crown_jewel_color: st.crown_jewel_color,
		halo_color: st.halo_color, wings_color: st.wings_color, avatar_morph: st.avatar_morph, avatar_spin: st.avatar_spin, avatar_hover: st.avatar_hover,
		ring_style: st.ring_style, ring_color: st.ring_color, name_font: st.name_font, name_gradient: st.name_gradient, name_from: st.name_from, name_to: st.name_to,
		initial: (name[0] ?? "").toUpperCase(),
	});
	const styles: Record<string, unknown> = {};
	const styled = await sql`select screen_name, profile_style from users where instance is null and profile_style is not null`;
	for (const r of styled) styles[String(r.screen_name).toLowerCase()] = avatarOf(cleanProfileStyle(r.profile_style ?? {}, false), String(r.screen_name));
	for (const n of allSuperadminNames()) if (!styles[n.toLowerCase()]) styles[n.toLowerCase()] = avatarOf(cleanProfileStyle({}, false), n);
	const checkmarks = [...allSuperadminNames()];
	const perkIds = Object.entries(settings().user_perks ?? {}).filter(([, v]) => (v as string[]).includes("checkmark")).map(([k]) => k).filter((k) => /^\d+$/.test(k));
	if (perkIds.length) {
		const rows = await sql`select screen_name from users where id in ${sql(perkIds.map((id) => BigInt(id)))} and instance is null`;
		for (const r of rows) checkmarks.push(String(r.screen_name));
	}
	const emoji: Record<string, string[]> = {};
	const emojiRows = await sql`select u.id::text as author_id, u.screen_name, e.shortcode from godmode_emoji e join users u on u.id = e.user_id where u.instance is null`;
	for (const r of emojiRows) if (canUseAccount(String(r.author_id), String(r.screen_name), "emoji")) (emoji[String(r.screen_name).toLowerCase()] ??= []).push(String(r.shortcode));
	return {
		names: allSuperadminNames(),
		me: isLocalSuperadminViewer(viewer),
		root,
		peek: root && (await prefsOf(viewer.id)).godmode_peek === true,
		bless: canUse(viewer, "bless_reaction"),
		invite,
		badge: { label: s.badge.label, color: s.badge.color },
		spotlight: s.spotlight,
		mood: settings().mood.text ? settings().mood : null,
		styles,
		checkmarks,
		emoji,
	};
}
