// Paid handle requests and handle auctions (Cluck Business v2), shared by
// the Handles console and the admin panel's handles page.
//
// Money discipline, the same as ads.ts: an offer or a bid is debited the
// moment it is made and the amount lives on its row, so a price change in
// Admin > Equicoins never moves money already in flight. Decline, withdraw,
// expiry and being outbid all refund in full (the request fee too — the
// consoles say so; there is no kept-fee asymmetry). A sale pays the seller
// minus the price list's commission; the commission goes to the money
// account when one is configured, and is burned when there isn't one
// (money.ts houseProceeds).

import { sql } from "./db";
import { newId } from "./ids";
import { usernameProblem } from "./invites";
import { creditWallet, debitWallet, formatCents, houseProceeds, MoneyError } from "./money";
import { canUse } from "./superadmins";
import { renameInTx } from "./business";
import { settings } from "./settings";
import type { Viewer } from "./auth";

export class MarketError extends Error {}

const DAY = 86_400_000;
const isId = (v: unknown): v is string => typeof v === "string" && /^\d{1,19}$/.test(v);
const cents = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

// move `handle` to `to`, freeing it from a deactivated owner first (the
// v1 placeholder treatment from buyListing) and reserving the handle `to`
// gives up back to them for 30 days. Returns the handle `to` gave up.
async function transferHandle(tx: typeof sql, sourceUserId: string | null, handle: string, to: { id: string; screen_name: string }): Promise<string> {
	if (sourceUserId) {
		const [src] = await tx`select id::text, screen_name from users where id = ${sourceUserId}::bigint`;
		if (src && src.screen_name.toLowerCase() === handle.toLowerCase()) {
			let candidate = `gone${String(src.id).slice(-10)}`;
			while ((await tx`select 1 from users where lower(screen_name) = lower(${candidate})`).length) candidate = `${candidate}x`.slice(0, 15);
			await tx`insert into username_changes (user_id, old_name, new_name) values (${src.id}::bigint, ${src.screen_name}, ${candidate})`;
			await tx`update users set screen_name = ${candidate} where id = ${src.id}::bigint`;
		}
	}
	const old = to.screen_name;
	const problem = await renameInTx(tx, to, handle);
	if (problem) throw new MarketError(problem);
	if (old.toLowerCase() !== handle.toLowerCase())
		await tx`insert into handle_listings (id, handle, seller_id, only_user_id, status, expires_at)
			values (${newId()}::bigint, ${old}, ${to.id}::bigint, ${to.id}::bigint, 'reserved', now() + interval '30 days') on conflict do nothing`;
	return old;
}

async function refundRequest(tx: typeof sql, r: any) {
	await creditWallet(tx, String(r.requester_id), Number(r.offer_cents) + Number(r.fee_cents));
}

// pending requests past their 30 days refund and expire; run lazily on reads
export async function expireRequests() {
	const due = await sql`select id::text from handle_requests where status = 'pending' and expires_at is not null and expires_at < now() limit 50`;
	for (const d of due)
		await sql.begin(async (tx) => {
			const [r] = await tx`select * from handle_requests where id = ${d.id}::bigint and status = 'pending' for update`;
			if (!r) return;
			await refundRequest(tx, r);
			await tx`update handle_requests set status = 'expired' where id = ${r.id}::bigint`;
		}).catch(() => undefined);
}

export type RequestInput = { handle?: unknown; listingId?: unknown; offerCents?: unknown; note?: unknown };

export async function createRequest(viewer: Viewer, input: RequestInput) {
	let offer = cents(input.offerCents ?? 0);
	if (offer === null) throw new MarketError("The offer is a whole number of cents, 0 or more.");
	let fee = settings().prices.handle_request_fee_cents;
	// godmode accounts pay nothing: the request is recorded at 0/0, so the
	// refund and settle paths (which read this row) agree it cost nothing
	if (canUse(viewer, "free")) { offer = 0; fee = 0; }
	let handle = "";
	let listingId: string | null = null;
	let targetUserId: string | null = null;
	let adminQueue = true;
	if (isId(input.listingId)) {
		listingId = input.listingId;
		const [l] = await sql`select handle, source_user_id::text from handle_listings where id = ${listingId}::bigint and status in ('listed', 'reserved')`;
		if (!l) throw new MarketError("That listing is gone.");
		handle = String(l.handle);
		targetUserId = l.source_user_id ?? null;
	} else {
		handle = String(input.handle ?? "").trim().replace(/^@/, "");
		const problem = usernameProblem(handle);
		if (problem) throw new MarketError(problem);
		const [taken] = await sql`select id::text, status, deactivated_at from users where lower(screen_name) = lower(${handle}) and instance is null`;
		if (taken) {
			if (String(taken.id) === viewer.id) throw new MarketError("That's your own handle.");
			const releasable = taken.deactivated_at && new Date(taken.deactivated_at) < new Date(Date.now() - 90 * DAY);
			if (releasable) targetUserId = String(taken.id);
			else if (!taken.deactivated_at && taken.status !== "suspended") {
				// an active account's handle: the offer goes to its owner
				targetUserId = String(taken.id);
				adminQueue = false;
			} else throw new MarketError("That handle can't be released: its account is suspended, or hasn't been deactivated for 90 days yet.");
		}
	}
	const id = newId();
	await sql.begin(async (tx) => {
		if (offer + fee > 0) await debitWallet(tx, viewer.id, offer + fee, "this request");
		await tx`insert into handle_requests (id, listing_id, handle, requester_id, note, offer_cents, fee_cents, target_user_id, expires_at)
			values (${id}::bigint, ${listingId}::bigint, ${handle}, ${viewer.id}::bigint, ${String(input.note ?? "").slice(0, 500)}, ${offer}, ${fee}, ${targetUserId}::bigint, now() + interval '30 days')`;
	});
	return { id, adminQueue };
}

// an admin deciding a queued request (deactivated / unregistered / listing).
// Paid approvals execute the sale at the offered price; unpaid ones keep
// v1's behaviour — a listing only the requester can take.
export async function decideAdminRequest(adminId: string, id: string, approve: boolean) {
	return sql.begin(async (tx) => {
		const [r] = await tx`select * from handle_requests where id = ${id}::bigint for update`;
		if (!r) throw new MarketError("No such request.");
		if (r.status !== "pending") throw new MarketError("That request was already decided.");
		if (!approve) {
			await refundRequest(tx, r);
			await tx`update handle_requests set status = 'denied', decided_at = now(), decided_by = ${adminId}::bigint where id = ${id}::bigint`;
			return "denied";
		}
		const offer = Number(r.offer_cents);
		if (offer <= 0) {
			await tx`update handle_requests set status = 'approved', decided_at = now(), decided_by = ${adminId}::bigint where id = ${id}::bigint`;
			if (r.listing_id) await tx`update handle_listings set only_user_id = ${r.requester_id}::bigint, approved = true where id = ${r.listing_id}::bigint and status in ('listed', 'reserved')`;
			else {
				const [taken] = await tx`select id::text from users where lower(screen_name) = lower(${r.handle})`;
				const [dupe] = await tx`select 1 from handle_listings where lower(handle) = lower(${r.handle}) and status in ('listed', 'reserved')`;
				if (!dupe)
					await tx`insert into handle_listings (id, handle, source_user_id, only_user_id, approved, status, created_by)
						values (${newId()}::bigint, ${r.handle}, ${taken?.id ?? null}::bigint, ${r.requester_id}::bigint, true, 'listed', ${adminId}::bigint)`;
			}
			return "approved";
		}
		const [requester] = await tx`select id::text, screen_name, status, deactivated_at from users where id = ${r.requester_id}::bigint`;
		if (!requester || requester.status === "suspended" || requester.deactivated_at) throw new MarketError("The requester can't take a handle right now; deny it to refund them.");
		const old = await transferHandle(tx, r.target_user_id ? String(r.target_user_id) : null, String(r.handle), requester);
		// a deactivated or unregistered owner can't be paid: the offer is the
		// house's, to the money account when there is one, burned otherwise
		await houseProceeds(tx, String(r.requester_id), offer, `Handle request: @${r.handle}`, `handle-req-house-${r.id}`);
		if (r.listing_id) await tx`update handle_listings set status = 'sold' where id = ${r.listing_id}::bigint`;
		await tx`insert into handle_sales (id, listing_id, handle, buyer_id, seller_id, price_cents, old_handle, commission_cents)
			values (${newId()}::bigint, ${r.listing_id}::bigint, ${String(r.handle)}, ${r.requester_id}::bigint, null, ${offer}, ${old}, ${offer})`;
		await tx`update handle_requests set status = 'executed', decided_at = now(), decided_by = ${adminId}::bigint where id = ${id}::bigint`;
		return "executed";
	});
}

// the owner of an active handle accepts an offer by first moving to a new
// handle of their own; the swap and the payment happen together
export async function acceptRequest(owner: Viewer, id: string, newHandleRaw: unknown) {
	const newHandle = String(newHandleRaw ?? "").trim().replace(/^@/, "");
	const problem = usernameProblem(newHandle);
	if (problem) throw new MarketError(problem);
	return sql.begin(async (tx) => {
		const [r] = await tx`select * from handle_requests where id = ${id}::bigint for update`;
		if (!r || String(r.target_user_id ?? "") !== owner.id || r.status !== "pending") throw new MarketError("That offer isn't waiting on you.");
		if (String(r.handle).toLowerCase() !== owner.screen_name.toLowerCase()) throw new MarketError("That offer is for a handle you no longer have.");
		const [requester] = await tx`select id::text, screen_name, status, deactivated_at from users where id = ${r.requester_id}::bigint`;
		if (!requester || requester.status === "suspended" || requester.deactivated_at) throw new MarketError("The buyer can't take a handle right now.");
		const offer = Number(r.offer_cents);
		// the owner moves first, which frees the handle for the buyer
		const moved = await renameInTx(tx, owner, newHandle);
		if (moved) throw new MarketError(moved);
		const old = await transferHandle(tx, null, String(r.handle), requester);
		const commission = Math.floor((offer * settings().prices.handle_sale_commission_pct) / 100);
		if (offer > 0) {
			await creditWallet(tx, owner.id, offer - commission);
			await tx`insert into money_transfers (id, sender_id, recipient_id, amount_cents, note, idem, federation_status)
				values (${newId()}::bigint, ${r.requester_id}::bigint, ${owner.id}::bigint, ${offer - commission}, ${`Handle purchase: @${r.handle}`}, ${`handle-req-${r.id}`}, 'complete')`;
			await houseProceeds(tx, String(r.requester_id), commission, `Handle sale commission: @${r.handle}`, `handle-req-comm-${r.id}`);
		}
		await tx`insert into handle_sales (id, handle, buyer_id, seller_id, price_cents, old_handle, commission_cents)
			values (${newId()}::bigint, ${String(r.handle)}, ${r.requester_id}::bigint, ${owner.id}::bigint, ${offer}, ${old}, ${commission})`;
		await tx`update handle_requests set status = 'executed', decided_at = now(), decided_by = ${owner.id}::bigint where id = ${id}::bigint`;
		return `You are now @${newHandle}, and @${r.handle} went to the buyer for ${formatCents(offer)}.`;
	});
}

export async function declineRequest(owner: Viewer, id: string) {
	return sql.begin(async (tx) => {
		const [r] = await tx`select * from handle_requests where id = ${id}::bigint for update`;
		if (!r || String(r.target_user_id ?? "") !== owner.id || r.status !== "pending") throw new MarketError("That offer isn't waiting on you.");
		await refundRequest(tx, r);
		await tx`update handle_requests set status = 'declined', decided_at = now(), decided_by = ${owner.id}::bigint where id = ${id}::bigint`;
		return "declined";
	});
}

export async function withdrawRequest(viewer: Viewer, id: string) {
	return sql.begin(async (tx) => {
		const [r] = await tx`select * from handle_requests where id = ${id}::bigint for update`;
		if (!r || String(r.requester_id) !== viewer.id || r.status !== "pending") throw new MarketError("That request isn't yours to withdraw.");
		await refundRequest(tx, r);
		await tx`update handle_requests set status = 'withdrawn' where id = ${id}::bigint`;
		return "withdrawn";
	});
}

// ---------------------------------------------------------------- auctions

export async function createAuction(adminId: string, handleRaw: unknown, startRaw: unknown, hoursRaw: unknown) {
	const handle = String(handleRaw ?? "").trim().replace(/^@/, "");
	const problem = usernameProblem(handle);
	if (problem) throw new MarketError(problem);
	const start = cents(startRaw);
	if (!start || start <= 0) throw new MarketError("The starting bid is an amount over $0.");
	const hours = Number(hoursRaw);
	if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30) throw new MarketError("An auction runs 1 to 720 hours.");
	let sourceUserId: string | null = null;
	const [taken] = await sql`select id::text, deactivated_at from users where lower(screen_name) = lower(${handle}) and instance is null`;
	if (taken) {
		if (!taken.deactivated_at || new Date(taken.deactivated_at) > new Date(Date.now() - 90 * DAY)) throw new MarketError("Only handles of accounts deactivated over 90 days can be auctioned.");
		sourceUserId = String(taken.id);
	}
	const [dupe] = await sql`select 1 from handle_listings where lower(handle) = lower(${handle}) and status in ('listed', 'reserved')`;
	if (dupe) throw new MarketError("That handle is already listed.");
	const [live] = await sql`select 1 from handle_auctions where lower(handle) = lower(${handle}) and status = 'open'`;
	if (live) throw new MarketError("That handle is already at auction.");
	const id = newId();
	await sql`insert into handle_auctions (id, handle, source_user_id, start_cents, ends_at, created_by)
		values (${id}::bigint, ${handle}, ${sourceUserId}::bigint, ${start}, now() + make_interval(hours => ${hours}), ${adminId}::bigint)`;
	return { id };
}

async function settleAuctionTx(tx: typeof sql, a: any) {
	if (a.high_bidder_id) {
		const winnerId = String(a.high_bidder_id);
		const amount = Number(a.high_bid_cents);
		// what the winner actually put up: a godmode bid escrows 0 while
		// its face amount still orders the auction (high_escrow_cents)
		const escrow = a.high_escrow_cents == null ? amount : Number(a.high_escrow_cents);
		const [winner] = await tx`select id::text, screen_name, status, deactivated_at, instance from users where id = ${winnerId}::bigint`;
		if (winner && !winner.instance && !winner.deactivated_at && winner.status !== "suspended") {
			const old = await transferHandle(tx, a.source_user_id ? String(a.source_user_id) : null, String(a.handle), winner).catch(() => null);
			if (old !== null) {
				await houseProceeds(tx, winnerId, escrow, `Handle auction: @${a.handle}`, `handle-auction-${a.id}`);
				await tx`insert into handle_sales (id, handle, buyer_id, seller_id, price_cents, old_handle, commission_cents)
					values (${newId()}::bigint, ${String(a.handle)}, ${winnerId}::bigint, null, ${escrow}, ${old}, ${escrow})`;
				await tx`update handle_auctions set status = 'settled', settled_at = now() where id = ${a.id}::bigint`;
				return;
			}
		}
		// the winner can't take it: their escrow comes back and the handle
		// becomes a normal listing at the winning price
		await creditWallet(tx, winnerId, escrow);
		await tx`update handle_auction_bids set refunded = true where auction_id = ${a.id}::bigint and bidder_id = ${winnerId}::bigint and not refunded`;
	}
	await tx`insert into handle_listings (id, handle, price_cents, source_user_id, approved, status, created_by)
		values (${newId()}::bigint, ${String(a.handle)}, ${a.high_bid_cents ?? a.start_cents}::bigint, ${a.source_user_id}::bigint, true, 'listed', ${a.created_by}::bigint) on conflict do nothing`;
	await tx`update handle_auctions set status = 'listed', settled_at = now() where id = ${a.id}::bigint`;
}

// ended auctions settle the first time anything looks at them
export async function settleAuctions() {
	const due = await sql`select id::text from handle_auctions where status = 'open' and ends_at <= now() limit 50`;
	for (const d of due)
		await sql.begin(async (tx) => {
			const [a] = await tx`select * from handle_auctions where id = ${d.id}::bigint and status = 'open' for update`;
			if (a) await settleAuctionTx(tx, a);
		}).catch(() => undefined);
}

export async function placeBid(viewer: Viewer, auctionId: string, amountRaw: unknown) {
	const amount = cents(amountRaw);
	if (!amount || amount <= 0) throw new MarketError("Bid a whole number of cents over $0.");
	await settleAuctions();
	return sql.begin(async (tx) => {
		const [a] = await tx`select * from handle_auctions where id = ${auctionId}::bigint for update`;
		if (!a || a.status !== "open") throw new MarketError("That auction is over.");
		if (new Date(a.ends_at) <= new Date()) throw new MarketError("That auction just ended.");
		const floor = a.high_bid_cents ? Number(a.high_bid_cents) + 1 : Number(a.start_cents);
		if (amount < floor) throw new MarketError(`Bid at least ${formatCents(floor)}.`);
		if (a.high_bidder_id && String(a.high_bidder_id) === viewer.id) throw new MarketError("You're already the high bidder.");
		const godFree = canUse(viewer, "free");
		if (!godFree) await debitWallet(tx, viewer.id, amount, "this bid");
		if (a.high_bidder_id) {
			await creditWallet(tx, String(a.high_bidder_id), a.high_escrow_cents == null ? Number(a.high_bid_cents) : Number(a.high_escrow_cents));
			await tx`update handle_auction_bids set refunded = true where auction_id = ${a.id}::bigint and bidder_id = ${String(a.high_bidder_id)}::bigint and not refunded`;
		}
		await tx`insert into handle_auction_bids (id, auction_id, bidder_id, amount_cents) values (${newId()}::bigint, ${a.id}::bigint, ${viewer.id}::bigint, ${amount})`;
		// a bid inside the last five minutes buys five more minutes
		const extend = new Date(a.ends_at).getTime() - Date.now() < 5 * 60_000;
		await tx`update handle_auctions set high_bid_cents = ${amount}, high_bidder_id = ${viewer.id}::bigint, high_escrow_cents = ${godFree ? 0 : amount}
			${extend ? sql`, ends_at = now() + interval '5 minutes'` : sql``} where id = ${a.id}::bigint`;
		return { high: amount, extended: extend };
	});
}

export async function cancelAuction(adminId: string, auctionId: string) {
	return sql.begin(async (tx) => {
		const [a] = await tx`select * from handle_auctions where id = ${auctionId}::bigint for update`;
		if (!a || a.status !== "open") throw new MarketError("That auction isn't open.");
		if (a.high_bidder_id) {
			await creditWallet(tx, String(a.high_bidder_id), a.high_escrow_cents == null ? Number(a.high_bid_cents) : Number(a.high_escrow_cents));
			await tx`update handle_auction_bids set refunded = true where auction_id = ${a.id}::bigint and not refunded`;
		}
		await tx`update handle_auctions set status = 'cancelled', settled_at = now() where id = ${a.id}::bigint`;
		return "cancelled";
	});
}

export { MoneyError };
