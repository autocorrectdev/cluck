// The godmode actions the admin console runs: its Superadmins section is a
// slim summary over the same data the Godmode Portal shows in full, and
// the beyond-admin powers (feature 9) live here because the panel is where
// staff already work. Every action is gated on the superadmin flag through
// isLocalSuperadminViewer — never on a staff-permissions tier — and
// adminApi lets superadmin actors past mayRun to reach them.

import { type Action, AdminError, audit, guard, idOf } from "./admin";
import { sql } from "./db";
import { staffHandleProblem } from "./invites";
import { settings } from "./settings";
import { isLocalSuperadminViewer, perksOf, rootName, superadminNameHere } from "./superadmins";
import { approverNameOf, decideLoginRequest, pendingForApprover } from "./login-gate";
import { applyShadowban, applyTimeout } from "./godmode";
import { canUse } from "./superadmins";
import { forgetHeld } from "./held";
import { newId } from "./ids";

const godOnly = (a: { screen_name: string; instance?: string | null }) => {
	if (!isLocalSuperadminViewer(a)) throw new AdminError("Superadmin accounts only.", 403);
};

export const godmodeActions: Record<string, Action> = {
	// the slim summary: who is in, who is root, what waits — the portal
	// holds the controls
	superadmins: {
		role: "admin",
		run: async (a) => {
			godOnly(a);
			const s = settings().superadmins;
			return {
				root: rootName(),
				granted: s.granted.map((name) => ({ name, approver: approverNameOf(name) })),
				invites: Object.entries(s.invites).map(([name, inv]) => ({ name, by: inv.by, at: inv.at, status: inv.status })),
				login_gate: s.login_gate,
				pending_logins_for_me: (await pendingForApprover(a.id)).length,
			};
		},
	},

	loginApprovals: {
		role: "support",
		run: async (a) => ({ pending: await pendingForApprover(a.id) }),
	},
	decideLoginApproval: {
		role: "support",
		run: async (a, b) => {
			const problem = await decideLoginRequest({ id: a.id, screen_name: a.screen_name }, idOf(b.id, "login request"), b.approve === true);
			if (problem) throw new AdminError(problem);
			return {};
		},
	},

	// set any account's handle to an available one, with changeUsername's
	// checks (invites.ts staffHandleProblem covers format and blocked
	// words) under the rename lock changeUsername's own path uses
	forceRename: {
		role: "admin",
		run: async (a, b) => {
			godOnly(a);
			const id = idOf(b.id);
			const wanted = String(b.screen_name ?? "").trim().replace(/^@/, "");
			const u = await guard(a, id, true);
			if (wanted === u.screen_name) return {};
			const problem = staffHandleProblem(wanted);
			if (problem) throw new AdminError(problem);
			if (superadminNameHere(wanted) && wanted.toLowerCase() !== u.screen_name.toLowerCase()) throw new AdminError("That handle belongs to a superadmin account.");
			await sql.begin(async (tx) => {
				const [taken] = await tx`select 1 from users where lower(screen_name) = lower(${wanted}) and id <> ${id}::bigint`;
				if (taken) throw new AdminError("That handle is taken.");
				await tx`insert into username_changes (user_id, old_name, new_name) values (${id}::bigint, ${u.screen_name}, ${wanted})`;
				await tx`update users set screen_name = ${wanted} where id = ${id}::bigint`;
			});
			forgetHeld();
			await audit(a, "force_rename", id, { from: u.screen_name, to: wanted });
			return {};
		},
	},

	// edit any post's text: the same version-keeping write posts.ts's
	// editPost makes, without its window, count or ownership limits. The
	// edited marker is the schema's own (edit_count / edited_at).
	editPostText: {
		role: "admin",
		run: async (a, b) => {
			godOnly(a);
			const id = idOf(b.id, "post");
			const text = String(b.text ?? "");
			if (!text.trim()) throw new AdminError("The post can't be empty.");
			const done = await sql.begin(async (tx) => {
				const [now] = await tx`select text, created_at, edit_count, edited_at, user_id::text as user_id from posts where id = ${id}::bigint for update`;
				if (!now) return false;
				await tx`insert into post_versions (version_id, post_id, seq, text, created_at)
					values (${newId()}::bigint, ${id}::bigint, ${now.edit_count}, ${now.text}, ${now.edited_at ?? now.created_at})`;
				await tx`update posts set text = ${text}, edit_count = edit_count + 1, edited_at = now() where id = ${id}::bigint`;
				return true;
			});
			if (!done) throw new AdminError("No such post.", 404);
			await audit(a, "edit_post_text", id, { text: text.slice(0, 200) });
			return {};
		},
	},

	// godmode-tier moderation (wave 3): the same actions the portal's
	// People tab runs, on the admin user page
	timeoutUser: {
		role: "admin",
		run: async (a, b) => {
			godOnly(a);
			if (!canUse(a, "timeout")) throw new AdminError("That power is set to the root account.", 403);
			const id = idOf(b.id);
			const u = await guard(a, id, true);
			await applyTimeout(a, u.screen_name, Number(b.hours), String(b.reason ?? ""));
			return {};
		},
	},
	shadowbanUser: {
		role: "admin",
		run: async (a, b) => {
			godOnly(a);
			if (!canUse(a, "timeout")) throw new AdminError("That power is set to the root account.", 403);
			const id = idOf(b.id);
			const u = await guard(a, id, true);
			await applyShadowban(a, u.screen_name, b.on !== false, String(b.reason ?? ""));
			return {};
		},
	},
	userGodmodeState: {
		role: "support",
		run: async (a, b) => {
			godOnly(a);
			const id = idOf(b.id);
			const [u] = await sql`select timeout_until, timeout_reason, shadow_banned, hidden, managed_by::text as managed_by from users where id = ${id}::bigint`;
			if (!u) throw new AdminError("No such account.", 404);
			// perks are visible to godmode actors here (independent of
			// godmode membership — removing one never touches the other)
			return { timeout_until: u.timeout_until, timeout_reason: u.timeout_reason, shadow_banned: u.shadow_banned, hidden: u.hidden, managed_by: u.managed_by, perks: perksOf(id) };
		},
	},

	// bring a deactivated account back: deactivation keeps the row (status
	// plus deactivated_at), and signing in within 30 days already reverses
	// it — this is the same reversal without the wait or the sign-in
	resurrectUser: {
		role: "admin",
		run: async (a, b) => {
			godOnly(a);
			const id = idOf(b.id);
			const [u] = await sql`select screen_name, status, deactivated_at from users where id = ${id}::bigint and instance is null`;
			if (!u) throw new AdminError("No such local account.", 404);
			if (!u.deactivated_at) throw new AdminError("That account isn't deactivated.");
			await sql`update users set status = 'active', deactivated_at = null where id = ${id}::bigint`;
			await audit(a, "resurrect_user", id, { screen_name: u.screen_name });
			return {};
		},
	},
};
