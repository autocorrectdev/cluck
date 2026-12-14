// Standalone giveaways (/giveaways): an org or an admin posts one, the
// budget (amount per winner x winners) is escrowed from the poster's wallet
// at posting, and the first signed-in accounts to catch it claim a slot and
// are paid instantly. One claim per account, enforced by the unique
// constraint on giveaway_claims; no self-claims, no suspended accounts.
// Winners are listed publicly once a giveaway ends — that's the fun of it.

import { sql } from "./db";
import { newId } from "./ids";
import { creditWallet, debitWallet, MoneyError } from "./money";
import { isOrganizationSql } from "./users";
import { isStaffRole } from "./staff-permissions";
import type { Viewer } from "./auth";

export class GiveawayError extends Error {}

export async function canPostGiveaway(viewer: Viewer): Promise<boolean> {
	if (isStaffRole(viewer.role)) return true;
	const [u] = await sql`select ${isOrganizationSql(sql`u`)} as org from users u where u.id = ${viewer.id}::bigint`;
	return !!u?.org;
}

export async function createGiveaway(viewer: Viewer, input: { title?: unknown; text?: unknown; amountCents?: unknown; winners?: unknown }) {
	if (!(await canPostGiveaway(viewer))) throw new GiveawayError("Giveaways are for organisations and admins.");
	const title = String(input.title ?? "").trim().slice(0, 120);
	if (!title) throw new GiveawayError("Give the giveaway a title.");
	const amount = Number(input.amountCents);
	if (!Number.isSafeInteger(amount) || amount <= 0) throw new GiveawayError("The amount per winner is a whole number of cents over $0.");
	const winners = Number(input.winners);
	if (!Number.isInteger(winners) || winners < 1 || winners > 1000) throw new GiveawayError("Winners are 1 to 1000.");
	const total = amount * winners;
	const id = newId();
	await sql.begin(async (tx) => {
		await debitWallet(tx, viewer.id, total, "this giveaway");
		await tx`insert into giveaways (id, poster_id, title, text, amount_cents, winners, total_cents)
			values (${id}::bigint, ${viewer.id}::bigint, ${title}, ${String(input.text ?? "").slice(0, 2000)}, ${amount}, ${winners}, ${total})`;
	});
	return { id };
}

export async function claimGiveaway(viewer: Viewer, giveawayId: string) {
	if (!/^\d{1,19}$/.test(giveawayId)) throw new GiveawayError("Choose a giveaway.");
	return sql.begin(async (tx) => {
		const [me] = await tx`select status, deactivated_at, instance from users where id = ${viewer.id}::bigint`;
		if (!me || me.instance || me.deactivated_at || me.status === "suspended") throw new GiveawayError("Your account can't claim right now.");
		const [g] = await tx`select * from giveaways where id = ${giveawayId}::bigint for update`;
		if (!g || g.status !== "open") throw new GiveawayError("That giveaway is over.");
		if (String(g.poster_id) === viewer.id) throw new GiveawayError("You can't claim your own giveaway.");
		if (Number(g.claimed_count) >= Number(g.winners)) throw new GiveawayError("All the slots are gone.");
		const inserted = await tx`insert into giveaway_claims (id, giveaway_id, user_id, amount_cents)
			values (${newId()}::bigint, ${g.id}::bigint, ${viewer.id}::bigint, ${Number(g.amount_cents)}) on conflict do nothing returning id`;
		if (!inserted.length) throw new GiveawayError("You already claimed this one.");
		await creditWallet(tx, viewer.id, Number(g.amount_cents));
		// the claim is a payment from the poster in the ledger, like any other
		await tx`insert into money_transfers (id, sender_id, recipient_id, amount_cents, note, idem, federation_status)
			values (${newId()}::bigint, ${g.poster_id}::bigint, ${viewer.id}::bigint, ${Number(g.amount_cents)}, ${`Giveaway: ${String(g.title).slice(0, 100)}`}, ${`giveaway-${g.id}-${viewer.id}`}, 'complete')`;
		const claimed = Number(g.claimed_count) + 1;
		await tx`update giveaways set claimed_count = ${claimed}, status = ${claimed >= Number(g.winners) ? "closed" : "open"},
			closed_at = ${claimed >= Number(g.winners) ? new Date() : null} where id = ${g.id}::bigint`;
		return { amount: Number(g.amount_cents), remaining: Number(g.winners) - claimed };
	});
}

export async function closeGiveaway(viewer: Viewer, giveawayId: string, staff = false) {
	if (!/^\d{1,19}$/.test(giveawayId)) throw new GiveawayError("Choose a giveaway.");
	return sql.begin(async (tx) => {
		const [g] = await tx`select * from giveaways where id = ${giveawayId}::bigint for update`;
		if (!g || g.status !== "open") throw new GiveawayError("That giveaway is already closed.");
		if (!staff && String(g.poster_id) !== viewer.id) throw new GiveawayError("Only its poster can close it.");
		const unspent = Number(g.total_cents) - Number(g.claimed_count) * Number(g.amount_cents);
		await creditWallet(tx, String(g.poster_id), unspent);
		await tx`update giveaways set status = 'closed', closed_at = now() where id = ${g.id}::bigint`;
		return { refunded: unspent };
	});
}

export async function giveawayLists(viewer: Viewer | null) {
	const rows = (await sql`select g.*, u.screen_name as poster, u.name as poster_name,
		${viewer ? sql`exists (select 1 from giveaway_claims c where c.giveaway_id = g.id and c.user_id = ${viewer.id}::bigint)` : sql`false`} as claimed
		from giveaways g join users u on u.id = g.poster_id order by g.status = 'closed', g.id desc limit 100`) as any[];
	const winners = (await sql`select c.giveaway_id::text, c.amount_cents, c.created_at, u.screen_name from giveaway_claims c join users u on u.id = c.user_id
		join giveaways g on g.id = c.giveaway_id where g.status = 'closed' order by c.id`) as any[];
	const byGiveaway = new Map<string, any[]>();
	for (const w of winners) {
		const list = byGiveaway.get(w.giveaway_id) ?? [];
		list.push(w);
		byGiveaway.set(w.giveaway_id, list);
	}
	return rows.map((g) => ({
		id: String(g.id), title: g.title, text: g.text, poster: g.poster, posterName: g.poster_name,
		amount: Number(g.amount_cents), winners: Number(g.winners), claimed: Number(g.claimed_count),
		remaining: Number(g.winners) - Number(g.claimed_count), status: g.status, createdAt: g.created_at,
		mine: !!viewer && String(g.poster_id) === viewer.id, claimedByMe: !!g.claimed,
		winnerList: byGiveaway.get(String(g.id)) ?? [],
	}));
}

export { MoneyError };
