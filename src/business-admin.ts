// The admin panel's Cluck Business actions: priority support tickets from
// gold organisations, and the handle marketplace (listings, requests,
// sales). Registered into admin.ts's actions like admin-tools.ts's are;
// the same role rules apply.

import { type Action, AdminError, audit, idOf } from "./admin";
import { sql } from "./db";
import { newId } from "./ids";
import { usernameProblem } from "./invites";
import { formatCents, parseAmount } from "./money";
import { cancelAuction, createAuction, decideAdminRequest, MarketError } from "./marketplace";
import { cluckUpdateStatus, queueScript } from "./cluck-updates";
import { applyReleaseUpdate, checkReleaseUpdate, dismissReleaseUpdate } from "./release-updates";
import { decideOrgHashflag, orgHashflagQueue, BizError } from "./orgbiz";

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export const businessActions: Record<string, Action> = {
	supportTickets: { role: "support", run: async () => {
		const tickets = await sql`select t.id::text, t.subject, t.priority, t.status, t.created_at, t.updated_at,
			o.screen_name as org_handle, o.name as org_name,
			(select count(*)::int from support_ticket_messages m where m.ticket_id = t.id) as messages
			from support_tickets t join users o on o.id = t.org_id order by t.status = 'closed', t.updated_at desc limit 100`;
		const detail = await sql`select m.id::text, m.ticket_id::text, m.staff, m.body, m.created_at, u.screen_name
			from support_ticket_messages m left join users u on u.id = m.author_id
			where m.ticket_id in (select id from support_tickets order by updated_at desc limit 20) order by m.id`;
		return { tickets, messages: detail };
	} },
	replySupportTicket: { role: "support", run: async (a, b) => {
		const id = idOf(b.id, "ticket id");
		const body = text(b.body, 5000);
		if (!body) throw new AdminError("Write a reply first.");
		const [t] = await sql`select status from support_tickets where id = ${id}::bigint`;
		if (!t) throw new AdminError("No such ticket.", 404);
		if (t.status === "closed") throw new AdminError("That ticket is closed.");
		await sql.begin(async (tx) => {
			await tx`insert into support_ticket_messages (id, ticket_id, author_id, staff, body) values (${newId()}::bigint, ${id}::bigint, ${a.id}::bigint, true, ${body})`;
			await tx`update support_tickets set status = 'answered', updated_at = now() where id = ${id}::bigint`;
		});
		await audit(a, "support_ticket_reply", id);
		return {};
	} },
	closeSupportTicket: { role: "support", run: async (a, b) => {
		const id = idOf(b.id, "ticket id");
		const rows = await sql`update support_tickets set status = 'closed', updated_at = now() where id = ${id}::bigint returning id`;
		if (!rows.length) throw new AdminError("No such ticket.", 404);
		await audit(a, "support_ticket_close", id);
		return {};
	} },

	handleListings: { role: "admin", run: async () => {
		const listings = await sql`select l.id::text, l.handle, l.price_cents, l.approved, l.status, l.created_at, l.expires_at,
			s.screen_name as seller, o.screen_name as only_for, src.screen_name as source
			from handle_listings l left join users s on s.id = l.seller_id left join users o on o.id = l.only_user_id left join users src on src.id = l.source_user_id
			order by l.status = 'sold', l.id desc limit 100`;
		const requests = await sql`select r.id::text, r.handle, r.note, r.status, r.created_at, r.listing_id::text, r.offer_cents, r.fee_cents, r.expires_at,
			u.screen_name as requester, t.screen_name as target, (t.id is not null and t.deactivated_at is null) as target_active
			from handle_requests r join users u on u.id = r.requester_id left join users t on t.id = r.target_user_id order by r.status <> 'pending', r.id desc limit 100`;
		const sales = await sql`select s.id::text, s.handle, s.price_cents, s.commission_cents, s.old_handle, s.created_at, b.screen_name as buyer, v.screen_name as seller
			from handle_sales s join users b on b.id = s.buyer_id left join users v on v.id = s.seller_id order by s.id desc limit 200`;
		const [stats] = await sql`select
			(select count(*)::int from handle_listings where status = 'listed') as live_listings,
			(select count(*)::int from handle_listings where status = 'reserved') as reserved,
			(select count(*)::int from handle_auctions where status = 'open') as active_auctions,
			(select count(*)::int from handle_requests where status = 'pending') as pending_requests,
			(select coalesce(sum(price_cents), 0)::bigint from handle_sales) as sales_all,
			(select coalesce(sum(price_cents), 0)::bigint from handle_sales where created_at > now() - interval '30 days') as sales_30,
			(select coalesce(sum(commission_cents), 0)::bigint from handle_sales) as commission_all,
			(select coalesce(sum(commission_cents), 0)::bigint from handle_sales where created_at > now() - interval '30 days') as commission_30`;
		const auctions = await sql`select a.id::text, a.handle, a.start_cents, a.high_bid_cents, a.status, a.ends_at, a.created_at,
			u.screen_name as high_bidder,
			(select json_agg(json_build_object('bidder', bu.screen_name, 'amount', bb.amount_cents, 'at', bb.created_at, 'refunded', bb.refunded) order by bb.id desc)
				from handle_auction_bids bb join users bu on bu.id = bb.bidder_id where bb.auction_id = a.id) as bids
			from handle_auctions a left join users u on u.id = a.high_bidder_id order by a.status <> 'open', a.ends_at desc limit 50`;
		const reservations = await sql`select l.id::text, l.handle, l.expires_at, l.created_at, o.screen_name as only_for, s.screen_name as seller
			from handle_listings l left join users o on o.id = l.only_user_id left join users s on s.id = l.seller_id
			where l.status = 'reserved' order by l.expires_at limit 100`;
		// accounts deactivated over 90 days: their handles may be listed, but
		// only once an admin approves the release (creating the listing is it)
		const deactivated = await sql`select id::text, screen_name, name, deactivated_at from users
			where instance is null and deactivated_at is not null and deactivated_at < now() - interval '90 days'
				and not exists (select 1 from handle_listings l where l.source_user_id = users.id and l.status in ('listed', 'reserved'))
			order by deactivated_at limit 100`;
		const num = (rows: any[]) => rows.map((r) => ({ ...r, price_cents: r.price_cents == null ? null : Number(r.price_cents) }));
		return {
			listings: num(listings as any[]), requests: (requests as any[]).map((r) => ({ ...r, offer_cents: Number(r.offer_cents), fee_cents: Number(r.fee_cents) })),
			sales: (sales as any[]).map((r) => ({ ...r, price_cents: Number(r.price_cents), commission_cents: Number(r.commission_cents) })), deactivated,
			stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, Number(v)])),
			auctions: (auctions as any[]).map((r) => ({ ...r, start_cents: Number(r.start_cents), high_bid_cents: r.high_bid_cents == null ? null : Number(r.high_bid_cents), bids: (r.bids ?? []).map((b: any) => ({ ...b, amount: Number(b.amount) })) })),
			reservations,
		};
	} },
	handleLookup: { role: "admin", run: async (a, b) => {
		const handle = text(b.handle, 15).replace(/^@/, "");
		if (!handle) throw new AdminError("Type a handle.");
		const [owner] = await sql`select id::text, screen_name, name, status, deactivated_at, verified_type from users where lower(screen_name) = lower(${handle})`;
		const [listing] = await sql`select l.id::text, l.price_cents, l.status, l.expires_at, o.screen_name as only_for from handle_listings l
			left join users o on o.id = l.only_user_id where lower(l.handle) = lower(${handle}) and l.status in ('listed', 'reserved') order by l.id desc`;
		const [auction] = await sql`select a.id::text, a.high_bid_cents, a.ends_at, u.screen_name as high_bidder from handle_auctions a
			left join users u on u.id = a.high_bidder_id where lower(a.handle) = lower(${handle}) and a.status = 'open'`;
		const history = await sql`select s.id::text, s.price_cents, s.commission_cents, s.old_handle, s.created_at, byr.screen_name as buyer, v.screen_name as seller
			from handle_sales s join users byr on byr.id = s.buyer_id left join users v on v.id = s.seller_id where lower(s.handle) = lower(${handle}) order by s.id desc limit 20`;
		let state = "available";
		if (listing?.status === "reserved") state = "reserved";
		else if (listing) state = "listed";
		else if (auction) state = "in auction";
		else if (owner && !owner.deactivated_at && owner.status !== "suspended") state = "active";
		else if (owner && owner.deactivated_at && new Date(owner.deactivated_at) < new Date(Date.now() - 90 * 86_400_000)) state = "deactivated pool";
		else if (owner) state = "held (deactivated under 90 days, or suspended)";
		return { handle, state, owner: owner ?? null, listing: listing ?? null, auction: auction ? { ...auction, high_bid_cents: auction.high_bid_cents == null ? null : Number(auction.high_bid_cents) } : null,
			history: (history as any[]).map((r) => ({ ...r, price_cents: Number(r.price_cents), commission_cents: Number(r.commission_cents) })) };
	} },
	editHandleListing: { role: "admin", run: async (a, b) => {
		const id = idOf(b.id, "listing id");
		const priceText = text(b.price, 20);
		const price = priceText ? parseAmount(priceText) : null;
		if (priceText && (price == null || price <= 0)) throw new AdminError("The price must be an amount like 25 or 25.50.");
		const rows = await sql`update handle_listings set price_cents = ${price} where id = ${id}::bigint and status in ('listed', 'reserved') returning handle`;
		if (!rows.length) throw new AdminError("No such live listing.", 404);
		await audit(a, "handle_listing_edit", id, { price_cents: price });
		return {};
	} },
	removeHandleListing: { role: "admin", run: async (a, b) => {
		const id = idOf(b.id, "listing id");
		// deleting the row is the whole undo: a listed handle simply stops
		// being for sale (its owner, if any, keeps it), and a reserved one is
		// released from its 30-day hold early
		const rows = await sql`delete from handle_listings where id = ${id}::bigint and status in ('listed', 'reserved') returning handle, status`;
		if (!rows.length) throw new AdminError("No such live listing.", 404);
		await audit(a, rows[0].status === "reserved" ? "handle_reservation_release" : "handle_listing_remove", id, { handle: rows[0].handle });
		return {};
	} },
	createHandleAuction: { role: "admin", run: async (a, b) => {
		try {
			const out = await createAuction(a.id, b.handle, b.startCents, b.hours);
			await audit(a, "handle_auction_create", out.id, { handle: text(b.handle, 15) });
			return out;
		} catch (e) {
			if (e instanceof MarketError) throw new AdminError(e.message);
			throw e;
		}
	} },
	cancelHandleAuction: { role: "admin", run: async (a, b) => {
		const id = idOf(b.id, "auction id");
		try {
			await cancelAuction(a.id, id);
			await audit(a, "handle_auction_cancel", id);
			return {};
		} catch (e) {
			if (e instanceof MarketError) throw new AdminError(e.message);
			throw e;
		}
	} },
	createHandleListing: { role: "admin", run: async (a, b) => {
		const handle = text(b.handle, 15).replace(/^@/, "");
		const problem = usernameProblem(handle);
		if (problem) throw new AdminError(problem);
		const priceText = text(b.price, 20);
		const price = priceText ? parseAmount(priceText) : null;
		if (priceText && (price == null || price <= 0)) throw new AdminError("The price must be an amount like 25 or 25.50.");
		const sourceId = typeof b.source_user_id === "string" && b.source_user_id ? idOf(b.source_user_id, "account id") : null;
		let sellerId: string | null = null;
		if (sourceId) {
			const [src] = await sql`select id::text, screen_name, deactivated_at from users where id = ${sourceId}::bigint`;
			if (!src) throw new AdminError("No such account.", 404);
			if (src.screen_name.toLowerCase() !== handle.toLowerCase()) throw new AdminError("That account's handle is different.");
			if (!src.deactivated_at || new Date(src.deactivated_at) > new Date(Date.now() - 90 * 86_400_000))
				throw new AdminError("Only accounts deactivated over 90 days can have their handle released.");
		} else {
			const [taken] = await sql`select id::text from users where lower(screen_name) = lower(${handle})`;
			if (taken) throw new AdminError("An account already has that handle.");
		}
		const [dupe] = await sql`select 1 from handle_listings where lower(handle) = lower(${handle}) and status in ('listed', 'reserved')`;
		if (dupe) throw new AdminError("That handle is already listed.");
		const id = newId();
		await sql`insert into handle_listings (id, handle, price_cents, seller_id, source_user_id, approved, status, created_by)
			values (${id}::bigint, ${handle}, ${price}, ${sellerId}::bigint, ${sourceId}::bigint, true, 'listed', ${a.id}::bigint)`;
		await audit(a, "handle_listing_create", id, { handle, price_cents: price, source_user_id: sourceId });
		return { id };
	} },
	decideHandleRequest: { role: "admin", run: async (a, b) => {
		const id = idOf(b.id, "request id");
		const approve = b.decision === "approve";
		if (!approve && b.decision !== "deny") throw new AdminError("Choose approve or deny.");
		// a paid request executes (or refunds) through the marketplace, which
		// is also what the Handles console's admin queue calls
		const [paid] = await sql`select offer_cents from handle_requests where id = ${id}::bigint`;
		if (paid && Number(paid.offer_cents) > 0) {
			try {
				const out = await decideAdminRequest(a.id, id, approve);
				await audit(a, "handle_request_decide", id, { decision: out, paid: true });
				return {};
			} catch (e) {
				if (e instanceof MarketError) throw new AdminError(e.message);
				throw e;
			}
		}
		const out = await sql.begin(async (tx) => {
			const [r] = await tx`select * from handle_requests where id = ${id}::bigint for update`;
			if (!r) throw new AdminError("No such request.", 404);
			if (r.status !== "pending") throw new AdminError("That request was already decided.");
			await tx`update handle_requests set status = ${approve ? "approved" : "denied"}, decided_at = now(), decided_by = ${a.id}::bigint where id = ${id}::bigint`;
			if (!approve) return "denied";
			// approving makes (or points) a listing only the requester can take;
			// pricing stays the admin's call, so it goes up unpriced unless a
			// listing with a price already exists
			if (r.listing_id) {
				await tx`update handle_listings set only_user_id = ${r.requester_id}::bigint, approved = true where id = ${r.listing_id}::bigint and status in ('listed', 'reserved')`;
			} else {
				const [taken] = await tx`select id::text, deactivated_at from users where lower(screen_name) = lower(${r.handle})`;
				const [dupe] = await tx`select 1 from handle_listings where lower(handle) = lower(${r.handle}) and status in ('listed', 'reserved')`;
				if (!dupe) await tx`insert into handle_listings (id, handle, source_user_id, only_user_id, approved, status, created_by)
					values (${newId()}::bigint, ${r.handle}, ${taken?.id ?? null}::bigint, ${r.requester_id}::bigint, true, 'listed', ${a.id}::bigint)`;
			}
			return "approved";
		});
		await audit(a, "handle_request_decide", id, { decision: out });
		return {};
	} },
	orgHashflags: { role: "support", run: async () => ({ org_hashflags: await orgHashflagQueue() }) },
	decideOrgHashflag: { role: "admin", run: async (a, b) => {
		const id = idOf(b.id, "submission id");
		try {
			const out = await decideOrgHashflag(id, b.approve === true, a.id);
			await audit(a, "org_hashflag_decide", id, { decision: out });
			return { result: out };
		} catch (e) {
			if (e instanceof BizError) throw new AdminError(e.message);
			throw e;
		}
	} },
	cluckUpdateStatus: { role: "admin", run: async (a) => ({ superadmin: !!a.superadmin, ...cluckUpdateStatus(), release: await checkReleaseUpdate(false) }) },
	checkReleaseUpdate: { role: "admin", run: async () => ({ release: await checkReleaseUpdate(true) }) },
	dismissReleaseUpdate: { role: "admin", run: async (a) => {
		const release = dismissReleaseUpdate(a.screen_name);
		await audit(a, "cluck_release_dismiss", release.latest?.tag ?? "", {});
		return { release };
	} },
	applyReleaseUpdate: { role: "admin", run: async (a) => {
		// sending a release is running the repository's code on the host:
		// superadmins only, like sending a script
		if (!a.superadmin) throw new AdminError("Only a superadmin can send an update to the server.", 403);
		const release = await applyReleaseUpdate(a.screen_name);
		await audit(a, "cluck_release_apply", release.latest?.tag ?? "", { via: release.applied?.via ?? "" });
		return { release };
	} },
	submitCluckScript: { role: "admin", run: async (a, b) => {
		// a script here is shell code on the host: superadmins only
		if (!a.superadmin) throw new AdminError("Only a superadmin can run a script on the server.", 403);
		const filename = text(b.filename, 120);
		const content = typeof b.content === "string" ? b.content : "";
		if (text(b.confirm_name, 120) !== filename) throw new AdminError("Type the file name back exactly to confirm.");
		if (b.confirm !== true) throw new AdminError("Tick the confirm box first.");
		const queued = queueScript(a.screen_name, filename, content);
		await audit(a, "cluck_script_queue", queued.id, { file: queued.file });
		return queued;
	} },
};
