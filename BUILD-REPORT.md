# Cluck Business v1 — build report

Branch `cluck-business-v1` on top of HEAD `520775b` ("merge upstream update").
Commits: `2b3f263` (schema, update check), `4624872` (features).
Nothing was pushed, deployed, or run against a live database.

## Scope changes during the build (cole, Dec 13)

1. The original brief's Feature 7 (admin paste-in "cluckpack" JSON updater) was
   first dropped in favour of .sh-only delivery, then reinstated in a different
   form: the admin page takes an **.sh file**, and the repo's existing
   compose `updater` service runs it in the host checkout. That final design is
   what is built. There is no cluckpack format and no files.tar.gz deliverable;
   the single deliverable is the self-contained install script (below).

## Files changed / added

| File | Change |
|---|---|
| `src/business.ts` (new, ~880 lines) | Business dashboard, jobs, radar, support (org side), handle marketplace + purchase flow, public `/jobs` and `/handles` pages |
| `src/business-admin.ts` (new) | Admin actions: support tickets (list/reply/close), handle marketplace (listings/requests/sales), Cluck updates (status/queue) |
| `src/cluck-updates.ts` (new) | App side of Cluck updates: validate + save an uploaded .sh to `data/cluck-updates/`, write `data/cluck-script-request.json`, read back status/log the updater writes |
| `docker/updater.sh` | Extended: also polls for the script request, runs the script in `/repo` with bash (sh fallback), logs to `data/cluck-updates/<id>.log`, writes `<id>.status.json`, rebuilds the app only on exit 0. Existing git-pull update-request flow untouched |
| `src/schema.sql` | New tables: `jobs`, `radar_searches`, `support_tickets`, `support_ticket_messages`, `handle_listings`, `handle_requests`, `handle_sales` (idempotent, appended) |
| `src/server.ts` | Routes: `/account/business`, `/jobs`, `/handles`; "business" added to the framed settings pages |
| `src/admin.ts` | Registers `businessActions`; read-action list extended |
| `src/admin.html` | New pages: Support tickets, Handle marketplace, Cluck updates (drag-and-drop .sh, typed-name + checkbox confirm, status/log with auto-refresh) |
| `src/staff-permissions.ts` | New permission groups `support_tickets` (support), `handle_marketplace` (admin), `cluck_updates` (admin; running a script additionally requires a superadmin session, checked in the action) |
| `src/tidy.ts` | "Business" entry in the account menu for orgs/managers/affiliates |
| `src/org-manage.ts` | `managedOrg` and `Org` exported (no behaviour change) so the dashboard uses the same org logic |
| `src/update-check.ts` | Update check OFF by default: `startUpdateChecks` returns unless `UPDATE_CHECK=on`; header comment updated |
| `src/admin-tools.ts` | `updateStatus` action no longer triggers a check unless `UPDATE_CHECK=on` |

## How each feature maps to the request

1. **Business Dashboard** (`/account/business`, account-page shell; visible to
   org accounts via `isOrganizationSql` and to managers via org-manage's
   `managedOrg`): overview cards for 7/28/90 days counted from the same event
   union `analytics.ts` uses (post_views = impressions, profile_visits,
   likes/reposts/bookmarks/replies/quotes, follows/unfollows, post_mentions);
   engagement rate = engagements ÷ impressions; inline SVG daily series for
   impressions, engagements, followers; Content tab with per-post counts,
   six sort orders, CSV export; Audience tab with follower-growth series,
   verified/unverified engager split (same split analytics.ts makes) and top
   engagers; rollup across org + affiliates with per-account table. Media
   views are shown as "Not tracked" — the schema records views per post, not
   per media item, so no number is invented. Jobs/Radar/Support/Handles are
   tabs in the dashboard; Affiliates links to the existing
   `/account/organisation` (not forked).
2. **Jobs**: org create/close/reopen/delete; public `/jobs` lists open jobs.
3. **Radar-lite**: max 10 saved keywords per org, 7-day match count + 20
   newest matching local posts (ILIKE over post text; `search.ts`'s
   `postCondition` is viewer/timeline-shaped, so a direct text query is used
   instead — noted here honestly).
4. **Impersonation watch**: pg_trgm `similarity()` on screen_name/name plus a
   punctuation-stripped equality check, affiliates and the org itself
   excluded, profile links plus `/admin#user/<id>` shortcut. Read-only.
5. **Priority support**: org opens tickets (priority stored as `gold`) from
   the dashboard; staff reply/close in Admin > Support tickets; org sees
   replies in its tab; an org reply reopens an answered ticket.
6. **Handle Marketplace**: `handle_listings` / `handle_requests` /
   `handle_sales`. Admin creates listings (reserved names, or a
   deactivated->90-days account's handle — creating that listing *is* the
   release approval; nothing is freed until a sale). Purchase runs in one
   `sql.begin` transaction: wallet debit/credit via `money_wallets`
   (starting balance via `economy()` like `money.ts`'s ensureWallet, plus a
   `money_transfers` row when there is a seller; coins for seller-less
   listings are burned, no transfer row), the deactivated account is first
   renamed to a `gone…` placeholder, the buyer is renamed with the same
   checks `changeUsername` makes (`usernameProblem`, `isReserved`,
   `blockedNameIn`, taken, superadmin) minus the daily-limit and held-handle
   refusals (the listing is the entitlement), `username_changes` is written,
   the buyer's old handle is listed back to them alone for 30 days, and the
   sale is recorded. Unpriced/unapproved listings take requests instead,
   which land in the admin queue; approving a request points a listing at
   the requester only.
7. **Cluck updates (.sh drop page)**: Admin > Cluck updates, admin role to
   view, **superadmin session required to submit** (checked in the action,
   not just the UI), admin CSRF via the panel's normal `x-csrf-token` flow,
   required confirm checkbox + typed filename match, 1 MB cap, light shape
   validation (must be `.sh` and start with a shebang or plain shell). The
   app saves the file to `data/cluck-updates/<timestamp>-<name>.sh` and
   writes `data/cluck-script-request.json`. `docker/updater.sh` polls both
   request files about every 60 s; for a script it removes the request,
   writes a `running` status, runs the script with cwd `/repo` (bash via
   apk, sh fallback), captures output to `<id>.log`, rebuilds the app only
   on exit 0, and writes the final status JSON (state, exit code,
   timestamps, short HEAD). The panel polls and shows state + log tail,
   and hints about the updater profile when nothing has ever run.
   Trust note is stated in code comments, the panel copy, and the README:
   a script here is shell on the host, superadmin-only by design.
8. **Upstream pings off**: see `src/update-check.ts` above. The git
   self-update flow itself is untouched.

## Deliverable

`~/workspace/your_files/cluck-business-v1/install-cluck-business-v1.sh`
(one self-contained bash script; all 13 new/changed files embedded as
base64) + `README.txt`. The script verifies it is in the checkout
(`src/server.ts` + `compose.yaml`), backs up every overwritten file into
`cluck-backup-<timestamp>/` (new files listed in `NEW-FILES.txt`), writes
the files, runs the bundle check the way `self-update.ts` does
(`bun build src/server.ts --target=bun`) — with bun directly when present,
else inside the `oven/bun:1.4.4` image the stack is built from — rolls
back from the backup if the check fails, and prints the final step:
`docker compose --profile updater up -d --build`. It is idempotent
(re-running re-backs-up and rewrites the same files). It also runs
unchanged under the updater later, since it only assumes cwd = checkout
root.

## Verification (what was actually run)

- `bun build src/server.ts --target=bun --outdir …` (the self-update.ts
  bundle check): **passes** with all changes in place (1072 modules).
- `bun run test:unit`: **382 pass, 6 skip, 2 fail** — and the identical
  result (382/6/2, same two network-dependent fetch tests timing out) on
  unmodified HEAD `520775b` in this sandbox, so no regression is
  attributable to this build. The branch run also printed "1 error" in
  its summary where the HEAD run's tail did not show one; pass/fail
  counts are identical.
- `sh -n docker/updater.sh` and `bash -n` on the install script: pass.
- The install script was run end-to-end in a throwaway worktree of
  `520775b`: all 13 files landed byte-identical to the branch, backups
  and `NEW-FILES.txt` were correct, and its built-in bundle check passed.
- **Not tested**: anything needing live PostgreSQL (there is none here) —
  the dashboard/jobs/radar/ticket/handle SQL, the purchase transaction,
  and the schema migration are bundle-verified only, NOT runtime-tested.
  The admin panel pages were not driven in a browser. The updater's
  script-run path was not executed in Docker (no Docker here); it is
  syntax-checked and follows the existing updater's patterns. First live
  run should be watched: install by hand, rebuild, open the dashboard
  and Admin > Cluck updates, and send a harmless test script (e.g. one
  that only echoes) before trusting the pipeline.

## Known limits / decisions

- Handle purchase inserts its own wallet rows inside the transaction
  rather than calling `money.ts`'s `sendMoney` (which resolves a payee by
  handle and announces payments publicly — wrong shape for a sale).
- Radar uses ILIKE substring matching, not the full search query
  language.
- One script at a time: the panel refuses to queue a second while a
  request is waiting.
- The Cluck updates page can be *seen* by admins (status/log), but only
  a superadmin session can submit — matching cole's setup, where his
  staff roles are his own accounts.

---

# Cluck Business v2 — build report (appended Dec 13)

Branch `cluck-business-v1`, new commits on top of `649ff99` (v1 + admin
hotfix): `762c64f` (prices, @money, economy), `30ad11c` (consoles,
marketplace, giveaways), `85f0b76` (routing, /jobs fix, admin pages).
Nothing was pushed or deployed.

## Scope changes during the build (cole, Dec 13)

1. Feature 10 changed twice: giveaway jobs were first specified as a job
   type, then cole corrected it (10:40) — giveaways are standalone at
   `/giveaways`, jobs stay purely jobs. Built standalone.
2. @money (the instance money account = `feedAccount()` in money.ts) is
   unlimited (10:42), ∞ is a display rule everywhere (10:42), and its
   dashboard grew from a summary into a full money console (10:43, twice).
   Admin > Equicoins keeps the summary version only.
3. The admin panel's Handles page was upgraded to a full management
   surface as well (10:48), sharing actions with the /handles console.
4. One simplification inside the paid-request spec: the request fee is
   refunded on withdraw too (the spec allowed either); the console copy
   states the full-refund rule.

## Files changed / added

| File | Change |
|---|---|
| `src/schema.sql` | v2 block: handle_requests +offer/fee/target/expiry & wider status check; handle_sales +commission; new handle_auctions(+bids), org_hashflags, org_profiles, giveaways(+claims) — all idempotent |
| `src/settings.ts` | New `prices` group: hashflag_cents 2500, ads_cpm_cents 500, handle_request_fee_cents 0, handle_sale_commission_pct 0 |
| `src/money.ts` | `isMoneyAccount`/`unlimitedBalance` special case; sendMoney mints from @money (no check, no debit, ledger record kept); `debitWallet`/`creditWallet`/`houseProceeds` (credit feed account else burn) helpers |
| `src/ads.ts` | `priceFor()` base reads central `prices.ads_cpm_cents` |
| `src/economy.ts` (new) | Summary + deep economy stats, ledger explorer, escrow totals/positions — all from real ledger/tables |
| `src/marketplace.ts` (new) | Paid handle requests (admin queue + owner-swap), auctions (escrowed bids, anti-snipe, lazy settlement) |
| `src/giveaways.ts` (new) | Standalone giveaways: escrowed budget, first-come claims, public winners |
| `src/orgbiz.ts` (new) | Console data for orgs, org_profiles spotlight, org hashflags, monthly summary mailer |
| `src/consoles.ts` (new) | The four console APIs + page servers (business/handles/ads/money/giveaways), CSRF-gated like adminApi |
| `src/business-console.html`, `src/handles-console.html`, `src/ads-console.html`, `src/money-console.html`, `src/giveaways.html` (new) | The standalone pages, admin theme |
| `src/business.ts` | Exports for console reuse; `buyListing` takes commission via houseProceeds |
| `src/business-admin.ts` | handleListings read grows stats/auctions/reservations/richer requests; new handleLookup, editHandleListing, removeHandleListing (also releases reservations), createHandleAuction, cancelHandleAuction; paid decideHandleRequest routes to marketplace; orgHashflags/decideOrgHashflag |
| `src/money-admin.ts` | money read returns prices + economy_summary, top balances exclude @money; new savePrices (admin, audited) |
| `src/money-page.ts` | ∞ balance for @money; its Equicoins page redirects to /money-console |
| `src/org-manage.ts` | /account/organisation shows the profile spotlight card |
| `src/server.ts` | /account/business → 302 /business; routes for the four consoles + APIs + /giveaways, above the catch-all; startBusinessSummaries() |
| `src/tidy.ts` | /jobs un-hidden; TOPNAV_SCRIPT top-level navigation for instance pages; Business link → /business; Ads Manager + Giveaways menu entries |
| `src/shell.ts` | Emits TOPNAV_SCRIPT |
| `src/account-page.ts` | Framed-page links to instance top-level pages go via top.location |
| `src/admin.ts` | orgHashflags added to READS |
| `src/admin.html` | Handles page rebuilt as a management surface; Equicoins gains Economy summary + Prices box; Branded hashtags gains the org hashflag queue |

## Feature mapping

1. Business Console /business — consoles.ts `businessApi` + business-console.html; reuses business.ts metrics/daily/contentRows/affiliatesOf/eventsSql; ranges 7/28/90; "Media views: Not tracked" kept; gold-only page for non-orgs.
2. Handles Console /handles — `handlesApi` + handles-console.html; staff tab shares business-admin actions with the admin panel page.
3. Paid requests — marketplace.ts; escrow = offer+fee debited at submit onto the row; admin queue executes at offer (commission via houseProceeds); active-owner accept requires typing an available new handle, swap via the v1 swap discipline; decline/withdraw/expiry refund offer+fee in full (see scope note 4).
4. Auctions — marketplace.ts; bids escrowed, outbid refunded immediately, +5 min anti-snipe inside the last 5, lazy idempotent settlement on read/bid, winner-can't-take → refund + convert to listing, admin cancel refunds all.
5. Ads Manager /ads-manager — `adsApi` over ads.ts unchanged flows; engagements counted from the promoted post's counters; Performance CSV; Billing = balanceOf + payments(). Business Content marks in-campaign posts.
6. Org hashflags — orgbiz.ts; escrow at submit, sniffImage ≤512×512, staff queue in Admin > Branded hashtags, approval inserts the live 30-day hashflags row and captures, rejection refunds; one pending-or-live per org.
7. Summary email — orgbiz.startBusinessSummaries (mail-digest pattern: 5-min interval, re-entrancy guard, mailEnabled gate, 28-day cadence, opt-in only) + send-now action; profile spotlight in org_profiles, shown on /account/organisation.
8. Prices — settings group + savePrices in money-admin (Admin > Equicoins) and moneyApi pricesSave (Money Console): one store, two doors. Wired to hashflags (orgbiz), ads CPM (ads.priceFor), request fee (marketplace), sale commission (marketplace + business.buyListing). In-flight rows keep their recorded amounts.
9. /jobs fix — see below.
10. Giveaways — giveaways.ts + /giveaways page (standalone per scope note 1): org/staff create, budget escrowed, unique (giveaway, account) claims, instant credit with a ledger record, early close refunds unspent, winners listed publicly when ended, poster controls on the page itself; menu + Business Console links.

## The /jobs root cause

The route (`server.ts`, registered above the fallthrough) and the handler
(`jobsPage` in business.ts — no throwing query) were both fine. Every
in-app path to /jobs was broken instead:

1. `src/tidy.ts`'s ALWAYS hide list contained `a[href="/jobs"]` — meant for
   X's own Jobs links — hiding the client's Jobs entry on sight.
2. Account pages render inside the client's Settings frame; the FRAMED
   script in `src/account-page.ts` routes any non-`/account/` link through
   `parent.__xitterGo(...)` into the X client's SPA router, which has no
   `/jobs` screen and renders its own not-found page. The same applied to
   links clicked elsewhere in the client shell.

Fix: `/jobs` removed from the hide list; a capture-phase TOPNAV_SCRIPT
(tidy.ts, emitted by shell.ts next to FORGOT_SCRIPT) forces
`location.assign` for `/jobs`, `/handles`, `/giveaways`, `/business`,
`/ads-manager`, `/money-console`; the FRAMED script uses
`top.location.assign` for the same set.

## @money: infinite balance, ∞ display, and which flows draw on it

- One special case in money.ts: `isMoneyAccount(userId)` (the account
  configured as `settings().money.feed`, resolved by `feedAccount()`).
  `sendMoney` skips the funds check and the wallet debit for it but still
  writes the transfer record, so payouts stay traceable.
- **Flows that draw on the infinite balance:** only payments sent through
  `sendMoney` from the money account — in v2 that is the Money Console's
  Grants (when the actor is @money) and any direct payment @money makes.
  House proceeds go the other way: `houseProceeds` CREDITS @money (sale
  commissions, seller-less sale prices, captured hashflag/auction
  proceeds) when a feed account is configured, and burns otherwise. All
  escrow flows (ads, auctions, requests, giveaways, hashflags) are funded
  by their posters/bidders/orgs, never by @money.
- ∞ surfaces: money-page.ts hero balance and send screen, the Money
  Console header/overview. Admin rankings exclude @money (money-admin top
  balances; economy.ts top lists). The public API (`public-api.ts`) still
  returns the numeric balance for the X client — deliberate, per cole's
  refinement.

## Money console vs admin money actions

money-admin.ts inventory (what exists): totals, biggest balances, per-user
payments history, user lookup, balance adjust (delta, audited), shop
items/requests, settings (transfer toggle, fee, faucet). The Money Console
reuses these handlers where they exist (lookup/history via money.ts
`payments`, adjust via the same `adjust()`, prices via the new shared
`savePrices`) and extends the gate to `viewer is @money OR staff`; actions
taken as @money are recorded with @money as the actor. No freeze/hold
exists in the codebase — none was invented. Escrow force-refund (audited)
is implemented per flow; force-settle is not offered anywhere.

## Dropped metrics (honesty rule)

- Supply-over-time chart: wallets store only current balances; there are
  no balance snapshots, so historical circulation cannot be reconstructed.
- Per-day ad spend in Flows: ad charges are per-view debits recorded as
  campaign counters (`ad_views`/`ads.spent_cents`), never as dated ledger
  rows. Ad spend appears as an all-time burned total instead.
- "Burned" counts seller-less handle sales (their price had nowhere to
  go). Minted = transfers sent by @money; house-received = transfers to
  @money; both are exact ledger sums.

## Verification (what was actually run)

- `bun build src/server.ts` — passes (1078 modules).
- `bun run test:unit` — 382 pass / 6 skip / 2 fail, identical to the
  pre-v2 baseline (the 2 fails are pre-existing network timeouts in the
  URL-fetch tests).
- Inline `<script>` parse checks (`node --check` on extracted scripts):
  admin.html OK, business-console.html OK, handles-console.html OK,
  ads-console.html OK, money-console.html OK, giveaways.html OK. Three
  unescaped apostrophes and one truncated line were caught and fixed by
  this check during the build.
- Update script test-run in a throwaway worktree at `649ff99`: ran end
  to end (backup, write, bun build check, inline-script parse check via
  Bun.Transpiler), and all 25 payload files landed byte-identical to
  HEAD; NEW-FILES.txt listed exactly the 10 new files. The rollback
  block itself is the v1 pattern (generated per-file restore lines) and
  was not force-triggered.
- NOT done: no live Postgres/Docker runtime exists in this sandbox, so
  nothing was runtime-tested — no console was clicked through, no SQL
  ran. The first real run is cole's NAS. Schema changes are idempotent
  and additive; the money/escrow SQL follows the v1 patterns but should
  be watched on first use, especially auction settlement and the
  economy queries on a populated ledger.


# Superadmin fix — build report (appended Dec 13)

Cole's order: @a becomes the superadmin on his instance, and the three
upstream superadmins come off the list on his instance. One commit
(`26b4043`) on top of v2's `85f0b76`, two files changed. Deliverable:
`~/workspace/your_files/cluck-superadmin-fix/update-cluck-superadmin-fix.sh`
+ README.txt, same self-contained pattern as v1/v2.

## Files changed

- `src/superadmins.ts` — the HARDCODED list is now a single entry:
  `screen_name: "a"`, `instance` computed as
  `new URL(PUBLIC_ORIGIN).host.toLowerCase()` (the same expression
  federation.ts uses for INSTANCE_ID, and the one this file already
  used for HERE), `user_id: null` (matches any id — @a's id is not
  known off-server and must not be required), `instance_key: null`.
  meow@xitter.opuadm.com, pozo@xitter.space and tiago@xitter.space
  are gone. The XITTER_TEST_SUPERADMINS override path is untouched
  and still wins when set (verified below).
- `src/auth.ts` — `loadViewer` marks a local viewer as superadmin
  from the list (see next section). One import added
  (`superadminNameHere` from `./superadmins`, which imports only
  `./config`, so no cycle).

## How the actor flag wiring works

Trace of the bug: the admin actor is the auth `Viewer`, passed
straight into `adminApi` and handed to every action as `a`. Its
`superadmin` field came from exactly one place — `loadViewer`'s
`s.superadmin` select, the sessions-table flag that is only ever
set for a federation visit (`acceptTicket` inserts those sessions).
A local sign-in never sets it, so @a's actor had
`superadmin: false` forever, and the three surfaces that read it
all refused or misreported him:

- `submitCluckScript` gate (`src/business-admin.ts`): "Only a
  superadmin can run a script on the server."
- admin `me` action (`src/admin.ts`): reported `superadmin: false`.
- `cluckUpdateStatus` (`src/business-admin.ts`): same false flag to
  the Cluck updates page.

`src/superadmin.ts`'s `isSuperadminViewer` already knew how to
recognise a local superadmin from the list (it is what `guard()` in
admin.ts uses to protect superadmin accounts) — the viewer flag
just never got the same treatment.

The fix, in `loadViewer`, after the row loads:

```ts
if (row && !row.instance) row.superadmin = row.superadmin || superadminNameHere(row.screen_name);
```

Local rows only: remote rows can only load at all when their
session already carries the flag (the query's WHERE clause), so
visits behave exactly as before. `superadminNameHere` is
`superadminOf(HERE, name)` with HERE === INSTANCE_ID, and the new
entry's null user_id makes the match id-independent — the same
semantics as `isSuperadminViewer`'s local branch. Since the viewer
is built per request, @a picks the flag up on his next page load;
no new sign-in is strictly required. `multiViewer`
(`src/accounts.ts`) still hard-strips `superadmin: false` when
acting as another account, deliberately — switching accounts does
not confer it, only @a's own session carries it. All three surfaces
above now read true for @a, and so do the other flag consumers:
`staffGate` no longer permission-restricts him
(`src/staff-access.ts`), his non-read admin actions get the extra
`superadmin_<action>` audit row (`src/admin.ts`), and he can
approve marketplace deliveries of any kind
(`src/money-admin.ts`).

## Side effects found (accepted, not engineered around)

From `superadminNameHere("a")` now being true on his instance:

- `src/account-settings.ts`: @a can no longer change his own
  username ("A superadmin's username can't change."). Noted in the
  README.
- `src/business.ts`: the handle-marketplace rename guard refuses
  to sell or transfer the @a handle. Noted in the README.
- `src/admin.ts` (staff create-account) and `src/invites.ts`
  (`isReserved`): "a" is a reserved handle for new accounts. It is
  taken anyway; no visible change.

From his own instance now being a "superadmin home"
(`isSuperadminHome(INSTANCE_ID)` === true):

- `src/admin.ts`: accepting a new federation key for his own
  instance now requires a superadmin actor — @a qualifies, other
  staff no longer do.
- `src/superadmin.ts`: his instance can't be emergency-defederated
  by broadcast; the superadmin home page (`/federation/superadmin`)
  and the superadmin token API now open to @a locally
  (`localSuperadmin` = list match + role admin), but with
  federation off and no other instances listed, the forms have
  nothing to target. The emergencies feed would serve his own
  issued emergencies instead of 404ing — unreachable with
  federation off.

From the upstream entries being gone (the point of the change —
his instance has federation off, so all of this is belt-and-braces
rather than a behaviour change today):

- `acceptTicket` (`src/superadmin.ts`): `activeHome(issuer)` is
  false for every remote issuer, so no remote superadmin can ever
  be issued a visit session here.
- `pollEmergencies`: the poll set is now just his own instance,
  which it skips — the instance no longer picks up upstream
  emergency defederations.
- `src/federation.ts`: `pinnedHomeKey` for xitter.space /
  xitter.opuadm.com returns undefined (their keys would fall back
  to well-known discovery), and the superadmin-home bypasses in
  `signedFetch` / `verifyIncoming` no longer apply to them.
- `src/impersonate.ts`: remote-superadmin impersonation visits can
  no longer be authorised (`superadminOf` finds nobody).
- The admin panel's federation section now lists the superadmins
  as `a@<his own host>` and reports `superadmin: true` for @a
  (`src/admin.ts`).

## Verification (what was actually run)

- `bun build src/server.ts --target=bun` — passes.
- `bun run test:unit` — 382 pass / 6 skip / 2 fail, and the same
  run on the unmodified tree (git stash) gives identical numbers;
  the 2 fails are the pre-existing network tests in
  `scripts/test-oauth-metadata.ts`. No new failures.
- The list logic was exercised directly with
  `PUBLIC_ORIGIN=https://cluck.example.com`: SUPERADMINS is the
  single `{instance: "cluck.example.com", screen_name: "a",
  user_id: null, instance_key: null}` entry; `superadminOf` matches
  @a with any id and any case; the three upstream entries match
  nothing; `isSuperadminHome` is true for his host and false for
  xitter.space. A second run with
  `FEDERATION_ALLOW_HTTP=1 XITTER_TEST_SUPERADMINS=boss@other.example`
  confirmed the env override still replaces the list.
- No HTML files were touched, so there is no new inline-script
  surface; the update script still runs the standard parse check
  over the existing console/admin pages, and it passed during the
  test run.
- Update script test-run in a throwaway worktree at `85f0b76`
  (node_modules symlinked in so the real check path ran): backup,
  write, bun build check and parse check all passed, and both
  payload files landed byte-identical to HEAD (`26b4043`); the
  backups inside the run's backup folder are byte-identical to the
  `85f0b76` versions. The rollback block is the v1/v2 per-file
  restore pattern and was not force-triggered.
- NOT done: no live Postgres/Docker runtime in this sandbox, so @a
  has not been signed in against a running server here. The first
  real run is cole's NAS; the check to watch is Admin > Cluck
  updates accepting a dropped script while signed in as @a.

## Addendum (Dec 13, later): live rollback on a v1 install, and the fix

- Cole ran the first version of the update script on his NAS,
  which is still on v1+hotfix (tree `649ff99`) — v2 was not
  installed yet. The script backed up and wrote both payload
  files fine, then its check phase failed with
  `ENOENT: no such file or directory, open 'src/ads-console.html'`
  and it rolled everything back. His site was unharmed, still on
  the old code.
- Root cause: the parse check embedded in the script opened a
  fixed list of six HTML pages unconditionally. Only
  `src/admin.html` exists on a v1 tree; `src/ads-console.html`
  and the other console pages are v2-only files, so the read
  threw and the (working-as-designed) rollback fired. The payload
  was never the problem: `src/auth.ts` and `src/superadmins.ts`
  are byte-identical between `649ff99` and `85f0b76`, so the fix
  is valid on both bases.
- The fix (script only — commit `26b4043` unchanged): the parse
  check now skips any listed page that doesn't exist in the
  target tree (`Bun.file(f).exists()` guard) and reports how many
  pages were present and checked. A page that exists but doesn't
  parse still fails the check. The bundle check is unchanged and
  still mandatory; the entry marker check (src/server.ts +
  compose.yaml) already accepted both bases.
- Re-verification, all in throwaway worktrees with real
  `bun install` so the script's local-bun check path ran:
  - At `649ff99` (v1): script completes, exit 0 — "1 of 6 pages
    present and checked"; both payload files byte-identical to
    `26b4043`, backups byte-identical to `649ff99`.
  - At `85f0b76` (v2): script completes, exit 0 — "6 of 6 pages
    present and checked"; payload and backups byte-identical as
    above.
  - Negative test at `649ff99` with a deliberately broken inline
    script in `src/admin.html`: parse check reports the error,
    script exits 1, rollback restores both payload files (empty
    diff against the base afterwards).
- README.txt updated to match: the fix works on v1+hotfix or v2,
  in either install order.

# Updates-cap raise — build report (appended Dec 13)

Cole hit the cap live: with the superadmin fix in, Admin > Cluck
updates accepted him but dropping update-cluck-business-v2.sh
(1,342,913 bytes) 500'd — queueScript threw "The file is over
1 MB." His order: raise the cap, folded into the v2 code.

## Cap inventory (previous builder, verified)

- Exactly one cap: `MAX_SCRIPT_BYTES` in `src/cluck-updates.ts`.
  The rejection copy templates from the constant
  (`` `The file is over ${MAX_SCRIPT_BYTES / 1024 / 1024} MB.` ``),
  so the message follows the number automatically.
- No client-side size check in admin.html's Cluck updates renderer
  (it displays the file size in KB only, states no limit).
- No cap in docker/updater.sh.
- server.ts's 2 MB MAX_API_BODY does not gate the panel:
  /admin/api/* is dispatched to adminApi earlier in route() than
  the serveApi branch. Bun's own body limit is 16 MB, above a
  10 MB script's JSON body.

## Files changed

- `src/cluck-updates.ts` (commit `1a2a904` on cluck-business-v1,
  on top of `26b4043`): `MAX_SCRIPT_BYTES` 1024 * 1024 →
  10 * 1024 * 1024. One line.
- `~/workspace/your_files/cluck-business-v2/update-cluck-business-v2.sh`
  regenerated: payload is now git diff `649ff99..HEAD` — 28 files
  (v2's 25 + superadmin fix's auth.ts/superadmins.ts + the cap
  raise in cluck-updates.ts). Including the superadmin fix is
  intentional and safe: cole's live tree is v1+hotfix+superadmin-fix,
  and those two payload files are identical to what he already runs.
  Script properties kept: marker check, timestamped backup +
  NEW-FILES.txt, bundle check, inline-script parse check (now with
  the exists() guard from the superadmin-fix addendum, so missing
  pages are skipped), auto-rollback, rebuild command printed.
  New size: 1,372,986 bytes — over the old cap, under the new one.
- README.txt in the same package updated: 10 MB cap, package now
  includes the superadmin fix, install by hand this time (the live
  page still enforces 1 MB until this lands), drag-and-drop works
  for future packages after.

## Verification (what was actually run)

- All 28 embedded payloads extracted from the regenerated script
  and compared against `git show HEAD:<path>`: byte-identical, 0
  mismatches. `bash -n` clean.
- Cap logic, via a bun script importing the real module
  (`scriptProblem` / `MAX_SCRIPT_BYTES` from src/cluck-updates.ts):
  MAX_SCRIPT_BYTES = 10485760; a script just over 1 MB passes
  (null); 9 MB passes; just over 10 MB is rejected with exactly
  "The file is over 10 MB."
- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit` = 382 pass / 6 skip / 2 fail — identical to
  baseline (the 2 fails are the pre-existing network-timeout fetch
  tests in test-oauth-metadata.ts).
- Inline-script parse checks (Bun.Transpiler, same method as the
  update script) on all six touched HTML pages: admin.html,
  ads-console.html, business-console.html, giveaways.html,
  handles-console.html, money-console.html — all parse.
- Update script test-runs in throwaway worktrees (real
  `bun install --frozen-lockfile` first, so the script's local-bun
  check path ran; worktrees removed afterwards):
  - At `649ff99` (v1+hotfix): exit 0, checks passed, rebuild
    command printed; all 28 payload files byte-identical to HEAD.
  - At `26b4043` (cole's current live state): exit 0, checks
    passed; all 28 payload files byte-identical to HEAD.
  - Note: the first 26b4043 attempt rolled back because that
    worktree's `bun install` had silently left a corrupt
    node_modules (an empty @anthropic-ai/sdk entry), so the
    script's bundle check failed and the rollback worked exactly
    as designed. After a clean reinstall the run passed. This was
    a test-environment artifact, not a package defect — on the NAS
    the check runs inside Docker with a fresh install.
- Not runtime-tested against a live server/Postgres — first real
  run is the NAS, as with v1/v2. Nothing deployed, nothing pushed.


# Godmode (superadmin accounts) — shipped inside the v2 package

Built Dec 13, 2026 on branch `cluck-business-v1`, commit `c30cc93`, on top of
`1a2a904` (v2 + superadmin fix + 10 MB updates cap). The regenerated v2
package (`update-cluck-business-v2.sh`, payload = `git diff 649ff99..HEAD`,
60 files under `src/`) carries it. **The package README.txt intentionally
says nothing about godmode at all** — cole's order (Dec 13, 11:29): the
patch notes read exactly as if godmode weren't in the package. This report
is the internal record.

## The model

- "Superadmin account" = a local account on the merged list in
  `src/superadmins.ts`: the code-level root entry (the account named by
  `ROOT_SUPERADMIN`, currently `a`, matched against the PUBLIC_ORIGIN host)
  plus names granted at runtime, stored in settings
  (`superadmins.granted`). The root entry can never be removed — the merge
  logic guarantees it.
- One gate for everything: `canUse(viewer, key)` / `canUseAccount(id, name,
  key)` in `superadmins.ts`, resolving through the permissions registry
  (below). No scattered `screen_name === "a"` checks; the only name-keyed
  special cases are the root helpers (`rootName()`, `isRootName()`,
  `isRootViewer()`) and the `@cluck` login-approver preset, both by cole's
  explicit order.
- Every mutation writes an `audit_log` row through the existing patterns
  (`auditRow` in godmode.ts inserts directly; admin actions use admin.ts's
  `audit()`; superadmin actors also get admin.ts's automatic
  `superadmin_<action>` row for non-read admin actions).
- The viewer is rebuilt per request, so grants, kicks and scope changes
  take effect on the target's next request.

## Permissions registry (feature: Dec 13, 11:48 + per-member overrides)

`GODMODE_POWERS` in `superadmins.ts` — 50 keys, each with a plain-language
label used by the portal and the invite onboarding:

free, rate_limits, stealth, post_style, profile_style, avatar_own,
broadcast, spotlight, smite, timeout, watchlist, emoji, backdate, vault,
xray, ghost, aura, golden_replies, search_priority, featured_posts,
featured_replies, dm_override, pulse, forensics, api_tokens, scheduling,
mentions, follow_all, bulk_cleanup, trash, sessions, lookalike, radar,
sign_in_as, managed, membership, mood, backup, maintenance, author_any,
avatar_gift, joined, checkmark, bless_reaction, banner_anim, profile_song,
gold_bubbles, engagement_xray, owner_strip, peek.

- Scope per key in settings (`superadmins.scopes`): `members` | `root` |
  `off`. Defaults: `sign_in_as, managed, membership, mood, backup,
  maintenance, author_any, avatar_gift, owner_strip, peek` default to
  `root` (the five root-only areas cole named — membership, instance
  mood/backup/maintenance, author-permission, managed accounts, getting
  into accounts — plus the wave-5 root surfaces); everything else defaults
  to `members`; nothing defaults to `off`.
- **Floor: root always has every power.** Scopes and overrides only ever
  control what granted members get; nothing can lock @a out, including
  membership management.
- Per-member overrides (settings `superadmins.overrides`, keyed by user
  id): `allow` / `deny` per power. Resolution: root → member override →
  global scope. An `allow` override on a root-default power (e.g.
  sign-in-as) is exactly how @a hands one trusted member that power.
  Kicking a member clears their overrides.
- Portal Permissions tab (root only): global 3-way segmented controls per
  power (audited `godmode_power_scope`), then "Customize per member" with
  Inherit/Allow/Deny per power, "Clear all their overrides", and **"Turn
  off all permissions"** (one confirm → a deny override on every key,
  audited as one `godmode_power_overrides_disable_all` entry; the member
  keeps membership and account-type visuals; reversible via clear-all).
  Neither bulk button renders for the root target.
- The portal Overview powers list and the invite onboarding list are both
  generated from the registry + scopes + the viewer's overrides, so
  neither ever promises a power that's toggled away. The onboarding list
  is grouped (Powers / Style / Senses / Control) and shows only
  members-scoped powers, plus one line that the root holds further powers.
- Angel-badge customization is root-only **by design, not a toggle** —
  it's @a's emblem control, deliberately outside the registry.

## Perks (Dec 13, 11:56) — godmode pieces without membership

Root-only portal tab "Perks": pick any local account by handle, toggle
items on/off; stored in settings `user_perks: { [userId]: string[] }`,
audited (`godmode_perk_set`, and `godmode_perks_cleared` for the
**"Remove all perks"** button; root can't be a target). The grantable set
is the cosmetic/personal subset — `PERK_KEYS`: avatar_own, post_style,
profile_style, joined, checkmark, emoji, vault, backdate, trash, ghost,
banner_anim, profile_song. Anything that acts on other accounts or the
instance is excluded from the checklist entirely.

- Gates consult perks transparently: `canUse`/`canUseAccount` fall back to
  `hasPerk(userId, key)` for non-members, so a perk holder's posts are
  styled, their deletes go to trash, their emoji serve, etc., through the
  same code paths as members.
- The checkmark perk is **visual only**: no verified_type, no
  is_blue_verified change — the injected script draws the radiant gold
  check for names in `tidy.godmode.checkmarks` (godmode names + checkmark
  perk holders).
- Perk holders get a self-edit surface at `/account/perks` (linked from
  the account pages list when the viewer holds any perk): the same
  editors, gated per held perk, delegating to the same portal actions
  with the target-another-account branches unreachable (the request's
  `name` field is stripped server-side).
- Cole's use case: @cluck can hold e.g. post styling + the checkmark
  without being a godmode member.
- **Perks and membership are independent systems**: kicking godmode never
  touches perks; removing perks never touches membership. Perks show on
  the admin user view for godmode actors (`userGodmodeState.perks`).

## Features 1–9 (the original brief)

1. **Free everything** — choke points: `ads.ts` createAd (budget forced
   to 0 before the min-spend check, so the row records 0), `marketplace.ts`
   createRequest (offer and fee zeroed before insert, so refund/settle
   agree), placeBid/settleAuction (a godmode bidder's escrow is recorded
   in the new `handle_auctions.high_escrow_cents` column as 0; outbid
   refunds and settlement use the escrow, so a godmode winner settles at
   0 and the seller/house split is computed on 0), `business.ts`
   buyListing (price 0), `orgbiz.ts` submitOrgHashflag (price 0 recorded
   on the row, so a reject refunds 0). The money layer already no-ops on
   ≤0 amounts, so 0-amount rows in handle_sales/money_transfers are the
   honest ledger record; no fake "free" marker was invented.
2. **No rate limits** — `ratelimit.ts`: `chargePostCost` and `limitApi`
   return early for `canUse(viewer, "rate_limits")` (staff already
   bypassed limitApi; this extends it to role-less godmode accounts).
   Viewer-holding `hit()` sites exempted the same way: money-page.ts (3),
   note-appeals.ts, migration-page.ts, and the 5-renames/day username
   limit in account-settings.ts. `hit()` sites with **no viewer** (auth
   buckets in cap.ts, the chat socket endpoint, federation, migration
   auth, and the password/code buckets inside reauthenticate) still apply
   — documented descope: there is no account context to exempt there.
3. **Sign-in-as** — `impersonate.ts` machinery (already existed — wired):
   the local-superadmin refusal was replaced with a **root-only** gate
   (Dec 13, 11:47 restriction: getting into anyone's account is @a only,
   server-side, not just UI). `startImpersonation()` was extracted so
   managed accounts reuse it. Refuses superadmin targets, keeps the
   reauthentication (password + 2FA), the banner/exit UX, 60-minute
   sittings, and audits start/stop. admin.html's existing sign-in-as UI
   is gated on `me.superadmin_home`, which admin.ts now returns as
   `isRootViewer(a)`.
4. **Owner badge → Angel Badge** — see the angel badge section below.
5. **God-view links** — admin user page links godmode actors to the
   account's money history (Money Console) and business analytics
   (Business Console). Per-account analytics (`/i/account_analytics`) is
   own-account-only in the codebase, so no per-target analytics link
   exists to wire — documented, not rebuilt.
6. **Full self-management** — own username change allowed (the
   account-settings blanket refusal was replaced: renaming *into* a
   superadmin name is refused for non-superadmins; a superadmin renaming
   itself is allowed, with the UI/README warning that renaming @a away
   from "a" stops it matching the root entry — the grant UI is the
   remedy); self-assign any badge incl. Owner (portal My godmode +
   admin setBadge lifted for superadmin actors, "owner" requires a
   superadmin target); own follower/following counts editable
   (`setMyCounts`; the post count has no override field in admin-tools —
   countsOf only supports followers/following — so posts are not
   editable, documented); content limits bypassed at the choke points
   (checkLength early-return, daily caps and mention limits skipped in
   createPost, profile text limits raised in rest.ts updateProfileText,
   boolean feature switches forced on in shell.ts clientSwitches);
   **immunity**: admin.ts `guard()` already refused superadmin targets
   for non-superadmin actors (kept); blocks/mutes against superadmin
   accounts are **refused** in blocks.ts setBlock/setMute (the code
   supports refusal cleanly; a refused block is also the honest signal);
   setRole's last-admin guard no longer blocks a superadmin actor's
   self-edits (their standing comes from the list, not the role).
7. **Stealth** — `users.hidden` + preferences `godmode_hide_from`
   (feature 39). Choke point: `stealthFor(viewerId)` in blocks.ts, folded
   into `outOfView()`, which already feeds timelines, search, follow
   lists, suggestions, likes/reposts lists. Full stealth hides the
   account from every other viewer (guests included); godmode viewers
   always see through it; per-person stealth hides it only from the
   named accounts. Admin user lists additionally exclude hidden and
   godmode accounts for non-superadmin actors (Rule B). **Covered**:
   timelines, profile reads through the user-visibility helpers, people
   search, suggestions, follower/following lists, admin lists. **Not
   covered**: a direct link to a specific post still resolves for someone
   who already has it if the post query doesn't pass through outOfView
   (most do); the hidden account's likes on others' posts stay visible
   and attributed — the codebase has no clean unattributed-like path, so
   per the brief they're left as-is and documented here.
8. **Grant/revoke → invitations** — see the invitation flow below.
   Revoke is the portal's first-class **"Remove from godmode"** action
   (root only): immediate (next request), clears the member's approver/
   gate config and permission overrides, releases each vaulted handle as
   a normal 30-day `reserved` handle_listings row (the same insert shape
   the marketplace uses), turns stealth off, and records the removal in
   settings `superadmins.removals` (last 20, shown in the portal member
   list history). Root can never be kicked; a kicked account can be
   re-invited.
9. **Beyond-admin powers** (godmode-admin.ts, gated on the superadmin
   flag via `godOnly`, bypassing staff-permissions tiers):
   force-rename any account (staffHandleProblem validation + taken check
   + username_changes row in one transaction; the old handle follows the
   normal freed-handle rules — it becomes a held/released handle exactly
   as a voluntary rename's does); edit any post's text (post_versions
   row + edit_count/edited_at bump — the edited marker already existed —
   with no window/count/ownership limits); hard-delete any post (the
   existing admin deletePost path); resurrect a deactivated account
   (deactivation is reversible in the data model — status +
   deactivated_at, and sign-in within 30 days already reverses it — so
   resurrect clears both, audited); grant any badge type to any account
   (setBadge lifted for superadmin actors incl. "owner").
   **Restore of soft-deleted posts: descoped with finding** — posts are
   hard-deleted only upstream; `posts.hidden` is a visibility flag, not
   a deleted state. Godmode accounts' *own* posts get a real trash via
   feature 23 instead.

## Login gate (features 3-refined, Dec 13, 11:24) + login alerts (24)

- Any superadmin account with an approver set is gated; no approver = no
  gate. **@a's approver is preset to `cluck`** in the settings defaults
  (`superadmins.approvers: { a: "cluck" }`). @cluck's own login is not
  gated (it's not a superadmin account). Master switch:
  `superadmins.login_gate` (default on). A gone/suspended approver lifts
  the gate rather than locking the account out.
- `login_requests` table (id, user_id, approver_id, claim, status
  pending/approved/denied/expired/claimed, ip, user_agent, created_at,
  expires_at ≈10 min, decided_at/by). One choke point:
  `holdSession()` in login-gate.ts — every proven sign-in path passes
  through it: password (passwordStep, used by the old /sessions flow,
  OAuth, and the onboarding dialog), the direct /login form, the second
  factor (answerChallenge), and passkeys. It destroys the just-minted
  session row and returns a claim; a second sign-in while one is
  outstanding joins the existing claim instead of expiring the first
  waiting page.
- The waiting page `/account/login-wait/<claim>` polls; on approval,
  `claimLogin` mints the real session in that response (no live token is
  ever stored in a row) and records the sign-in. Deny/expiry → plain
  failure message. Existing sessions are untouched; the gate guards
  password sign-ins only, so impersonation/Open-as is never blocked.
- Approval surfaces (one data source, three doors): the standalone
  `/account/login-approvals` page (linked from the account pages list
  when the viewer is someone's approver — **no admin role needed**), the
  portal's Login approvals tab, and the admin console's slim Superadmins
  section. The approver is set/changed by the account itself (portal /
  approvals page) or by root; validation: local, not self, not another
  superadmin.
- The onboarding sign-in dialog has no waiting page of its own: a gated
  sign-in there returns a field message carrying the waiting-page URL.
  After a gated OAuth sign-in is claimed, the app flow restarts signed
  in. Both documented here per the honesty rule.
- **Recovery** (also in BUILD-REPORT because the package README is
  silent): if an approver is lost, root @a resets anyone's approver from
  the portal; if @a's own approver is lost, flip `superadmins.login_gate`
  to false in the `settings` table (the row with key `superadmins`,
  JSON value) and restart the server, or clear `approvers.a` the same
  way — then sign in and set a new approver.
- **Login alerts (24)**: `recordSignIn` (login-history.ts) — the single
  hook every completed sign-in passes through, including claimed gated
  logins — sends the account a staff-message notice on every sign-in,
  with a distinct "new device or address" wording when no earlier
  login_events row matches the same ip + user-agent. Gated on the
  `sessions` power.
- Audit: `login_gate_request`, `login_gate_approve`, `login_gate_deny`,
  `login_approver_set`, `login_approver_clear`.

## Invitation flow + angel animation (Dec 13, 11:26)

- Inviting (root only — Dec 13, 11:28: granted members see the member
  list but no invite/revoke controls) creates a pending invitation in
  settings (`superadmins.invites`), not a grant. Accepting through
  onboarding activates it. Revoke cancels pending invites and kicks
  active members alike.
- On the invitee's next page load, the injected script flies an inline
  SVG angel down to center screen, holding a sign reading exactly
  **"You have been invited to godmode"**, with a "Get started" button and
  a dismiss X. Shown state is recorded server-side in the invite record
  (`takeInviteShown` via the tidy data surface), so it shows at most
  once per pending invite; dismissing doesn't decline — the invite stays
  reachable from the account pages list ("Godmode invitation").
  prefers-reduced-motion: the card appears centered, no flight.
- Onboarding at `/account/godmode` (consoles' visual family): step 1 is
  the grouped registry-generated powers list; step 2 (required) picks
  the login approver (validated: exists, local, not self, not another
  superadmin). The create-an-alt path is the documented manual step —
  the signup flow can't return cleanly, so the page says: create the
  alt, sign back in, come back, type the handle (the link opens signup
  in a new tab). Accept validates the approver *before* granting, then
  grants + saves approver + clears the invite in one settings mutation,
  audited. Decline marks the invite declined; the inviter sees outcomes
  in the portal's Superadmins tab.

## Godmode Portal (/godmode) + design pass

Standalone console in the consoles family (own page `godmode-console.html`,
served by `godmodePortalPage`; non-superadmins get the standard
not-available page). Entry points: the account pages list (tidy.ts
menuLinks, superadmin viewers only) and a link from the admin console.
Tabs: Overview / Superadmins / Login approvals / My godmode / Post style /
Profile style / Handle vault / X-ray / Danger / Instance Pulse / People /
My emoji / Featured / Instance (root) / Managed accounts (root) /
Permissions (root) / Perks (root). The admin console keeps a slim
Superadmins section (summary + pending approvals + portal link) over the
same actions — no duplicate logic.

Design (Dec 13, 11:49): dark luxe within the console family — deep
charcoal radial backdrop, glass cards (translucent surfaces + backdrop
blur), gold gradient hairline borders and layered shadows, gold gradient
title/stat text, a gradient nav hairline with a gold active-tab bar,
220 ms tab fade/slide, cards lift on hover, custom gold switches and
segmented controls, the current angel badge image in the header next to
"Godmode", mono for handles/ids. Overview is the throne room: hero card
with the member's avatar (gold ring), badge, Root/Member standing,
approver status, and the effective-powers count with pills. CSS + inline
SVG only, no external assets; all motion respects prefers-reduced-motion.

## Angel badge (feature 4 evolved, Dec 13, 11:31) + special checkmark (28)

- Every godmode account carries verified_type `owner`; model.ts's
  verificationInfo uses the badge label from settings as its sheet text,
  and badgeList adds the angel badge (served at `/public/godmode-badge`)
  as a custom-badge-style entry, ordered/hidden per the account's
  profile style badge arrangement.
- Root-only customization (portal Superadmins tab): icon from a built-in
  set (wing, halo, star, feather, crown — single-path SVGs), an uploaded
  image (sniffImage, PNG/GIF/WebP, ≤256 KB), label text (default
  "Godmode"), color (default gold #e2b719). Stored centrally in settings
  (`superadmins.badge`); applies to all godmode accounts at once.
  Granted members don't see the controls.
- The **special checkmark (28)** is separate: the fixed account-type
  mark. Server-side, godmode accounts report verified with the owner
  type; the distinct radiant look is drawn by the injected script
  (gold halo check span) for names in `tidy.godmode.checkmarks`.
  **Client limitation (documented as with feature 4)**: surfaces the
  pinned client renders purely from its own badge assets show the owner
  type through the closest existing path; the radiant styling and the
  angel image ride the injection layer and the badge URL respectively.

## Client injection (features 2, 10, 11 + everything visual)

One script, `GODMODE_SCRIPT` in tidy.ts, appended to shell.ts's
BOOT_SCRIPTS for signed-in viewers, reading `window.__XITTER__.tidy.godmode`
(built by `godmodeClientData` in godmode.ts: names, me/root/peek flags,
badge, spotlight, mood, per-account styles, checkmarks, the viewer's own
emoji map, pending invite). It transpiles clean under Bun.Transpiler
(verified by extraction) and every behavior honors prefers-reduced-motion.

- **Profile click animation (feature 2)**: capture-phase click listener —
  clicks on links to a godmode account's profile play a ~1 s golden ring
  burst + sparkles around the avatar; navigation is never blocked.
  Covered wherever profile links/avatars render in the client (timeline
  avatars/names, profile headers, search results, lists) because it keys
  on the href, not the surface.
- **Golden identity (10)**: godmode display names get an animated gold
  gradient (or the account's chosen name font/gradient from its profile
  style); avatars get the ring/shape/overlays from the avatar system.
- **Post styling system (11, upgraded Dec 13, 11:36)**: `posts.style`
  jsonb, stamped at creation from the author's account default
  (`users.preferences.post_style`, cleaned by post-style.ts), serialized
  as `xitter_style` on the post object. Options: frame
  none/gold/rainbow/neon/frosted; background none/gold tint/dark
  gradient/accent tint; text normal/shimmer-gold/serif/mono; entrance
  fade/slide/rise-glow/none (IntersectionObserver); golden particle
  burst on liking a godmode post; signature line (escaped; 80 chars
  granted, 500 root). Portal Post style tab: default picker with live
  preview + per-post Restyle list. Root can restyle any godmode
  account's default and posts. **Composer picker: descoped with
  finding** — the compose request has no clean field to carry a style
  through; portal restyle is the path.
- **Spotlight (12)**: settings value (post id + by + at + text snapshot);
  injected dismissible card at the top of /home; one per instance, new
  replaces old; owner or root clears.
- **Mood banner (34)**: part of the same injected layer (below).

## Profile styling + avatar system (Dec 13, 11:38–11:42)

`users.profile_style` jsonb, cleaned by `cleanProfileStyle` in
profile-style.ts with safe defaults; served to the injection layer by the
public JSON route `/godmode/profile-style/<name>.json` (data bytes never
inlined; background image via `/godmode/profile-bg/<name>`).

- Page background: none / two-color gradient / animated aurora / uploaded
  image (validated ≤512 KB, dimmed). Banner: plain / shine sweep /
  parallax / gradient overlay, plus the wave-5 animated banner (53).
  Display name font + optional animated gradient with pickable stops.
  Bio: accent links + optional scrolling marquee (escaped, fixed speed).
  Showcase row: up to 4 post ids, renders only still-visible posts.
  Intro animation: none / banner sweep + avatar drop-in / golden reveal.
  Widget card: custom title/body or a live stat (account age in days /
  total views). Badge arrangement: which of angel badge / godmode check
  show, and their order — the holder can hide both; root still sees true
  status in the portal (model.ts applies arrangement in the badgeList /
  is_blue_verified paths).
- **Avatar system**: one `avatar_shape` setting (19 clip-path shapes:
  circle, squircle, rounded, rectangle, pill, arch, teardrop, triangle,
  diamond, parallelogram, pentagon, hexagon, octagon, shield, star,
  starburst, heart, flower, crescent — several are polygonal
  approximations at small sizes, heart/flower/crescent/teardrop/arch
  most visibly), applying **everywhere the avatar appears** (timelines,
  posts, replies, lists, search) because the injection keys on the
  author, not the page. Overlays (stackable inline SVG): halo (gentle
  bob), angel wings (behind), crown. Effects: clip-path morph to 1–2
  picked alternates, slow spin, hover pop; ring styles none/solid/
  double/dashed/animated gradient with a validated hex color — this one
  ring system replaces wave 1's separate shimmer ring (its defaults are
  the wave-1 look: solid, #e2b719).
- **Crown + effects are personal** (Dec 13, 11:42): crown style
  classic/spiky/tiara; crown jewel = gem/star/heart/bolt or the account's
  own initial, with a jewel color picker; halo and wings tints per user
  (default gold). Grouped under "My avatar" in the editor with a big live
  preview; root can override from the Superadmins side like other styles.
- **Avatar gifting** (Dec 13, 11:42): root can apply the avatar block of
  a profile style to ANY account (portal Instance tab, handle lookup →
  Avatar style; actions avatarGift/setAvatarGift, audited
  `godmode_avatar_gift_set`/`_clear`). Rendering applies to any account
  that HAS a style set (the profile-style JSON gate was relaxed from
  godmode-only to style-presence). Recipients can't edit or remove it
  themselves — unless they hold the avatar_own **perk**, which is the
  self-edit side of the same system. Badges/check/stealth never leak to
  recipients: only the avatar block is merged.
- Coverage honesty: injection reaches the pinned client's profile page
  and every avatar the client renders; server-rendered surfaces get the
  badge/verified-type treatment via model.ts, but profile backgrounds,
  marquees, showcases and intro animations are injection-only.

## Waves 1–2 (features 10–29 not covered above)

- **13 Broadcast**: one staff_messages row per eligible local account
  (non-suspended, non-deactivated) in one transaction — that's the
  machinery the notices/bell actually reads. One per day per account;
  root exempt. Portal button + confirm + last-broadcast time; audited.
- **14 Limit exemptions round two**: media size caps skipped where a
  viewer/uploader is available (media.ts INIT, GIF-proxy, and assembled
  image finalize) through the rate_limits power; boolean feature
  switches forced on in shell.ts clientSwitches (valued switches keep
  their values). **No server-side video *duration* cap exists** in this
  codebase (only size + transcode settings) — nothing to exempt;
  documented here.
- **15 Smite**: portal Danger tab; typed-handle confirmation; refuses
  superadmin accounts, @money (via settings money.feed), @cluck, and
  self. Uses the admin deleteUser pattern (retireAccount for a
  suspended-not-deactivated account, then `delete from users`; FK
  cascades do the rest — the deepest deletion the existing machinery
  supports; rows in tables without cascades to users, e.g. audit_log,
  keep their actor references nulled by FK design).
- **16 Sessions**: portal My godmode lists own sessions (device/ip/last
  seen as recorded in the sessions table) with revoke-one and
  revoke-all-others, plus own login history from login_events.
- **17 Profile theme: DROPPED** (Dec 13, 11:31 — profile themes already
  exist; godmode accounts use them normally).
- **18 Backdating**: portal re-date of own existing posts (granted: past
  only, ≤2 years; root: anything). **New-post backdating via the
  composer: descoped with finding** — createPost has no clean
  created_at override path (ids are time-ordered; a forged timestamp
  would fight the id ordering), portal re-date is the path.
- **19 Handle vault**: handles stored in preferences `vault`; reserve is
  free and permanent (no expiry), swap goes through changeUsername's
  integrity path with the vacated handle landing in the vault.
  Availability checks respect other accounts' vaults in changeUsername,
  sign-up (invites.ts checkSignup), and marketplace renames
  (`vaultedByOther` in godmode-guards.ts, a leaf module so invites.ts
  can use it without an import cycle).
- **20 Profile X-ray**: portal visitors list from profile_visits (most
  recent first) + per-post X-ray (views, likes, reposts, replies,
  bookmarks, quotes, edit count, hidden/trashed state). Profile visits
  *driven by a specific post* aren't recorded per post — not shown,
  documented. Wave 5 added likers/bookmarkers (56).
- **21 Ghost reading**: `ghostReading()` — post views (postsByIds skips
  writing post_views rows) and profile visits (graphql.ts skips the
  profile_visits insert) aren't counted; toggle in the portal, default
  on, through the `ghost` power (so perk holders ghost too). **Chat
  read receipts: descoped with finding** — XChat messages are sealed
  encrypted events; receipts are client-built events the server relays
  but doesn't originate, so there's no server receipt to suppress.
- **22 Radar unlimited**: the v1 cap of 10 is skipped for godmode orgs
  in both enforcement sites (business.ts radar_add, consoles.ts
  radarAdd) via the `radar` power. **Match notifications: descoped
  with finding** — Radar is saved-search only; no match-scanning
  machinery exists to hook.
- **23 Self trash**: posts.ts deletePost sends a godmode account's own
  posts to `posts.trashed_at` instead of hard-deleting; timelines
  exclude trashed posts at the central select; the portal Trash section
  restores or hard-deletes, and lazily purges anything older than 30
  days on read. Non-godmode deletion unchanged.
- **25 Aura boost**: ranking.ts rankedFeed — authors with the aura
  preference on (and the `aura` power) get a ×1.6 factor in the per-post
  scoring CTE, alongside the existing social/topic/affinity factors.
  Default off.
- **26 Lookalike shield**: `lookalikeOfGodmode` (godmode-guards.ts) —
  foldGlyphs + separator-drop + leet swaps (0→o, 1→l, 3→e, 4→a, 5→s,
  7→t, @→a, $→s) against godmode handles and all vaulted handles;
  wired into changeUsername and sign-up for non-godmode accounts.
- **27 DM edit/unsend: descoped with finding** — XChat messages are
  sealed encrypted events the server only stamps; server-side edit or
  unsend of message content is infeasible. Never attempted on other
  people's messages either.
- **29 Custom joined date**: `users.joined_display` override used by
  model serialization (legacyUser + GraphQL user created_at); the real
  created_at never changes. No range limit for anyone (cosmetic).

## Wave 3 (features 30–40)

- **30 Instance Pulse**: portal tab assembling one river (latest 200,
  manual refresh) from audit_log (80) + posts (40) + signups (25) +
  handle_sales (25) + login_events (40, godmode accounts' logins
  excluded per ghost/stealth). Only godmode sees it.
- **31 DM override**: `mayMessage()` in chat.ts — a godmode sender
  (through `dm_override`) returns true before the recipient's
  allow_dms_from refusal; blocks still block (checked earlier). The
  same function now also enforces timeouts for timed-out senders (32).
  Injection: conversations with godmode accounts in the inbox get the
  gold edge + float first; a conversation whose header handle is
  godmode gilds the conversation surface. **Per-bubble attribution in
  group chats not attempted** (see 55).
- **32 Timeout + Shadowban**: **shadowban already existed — wired**:
  `users.shadow_banned` (admin setShadowBan, blocks.ts shadowedFor,
  search/users exclusions) is the same column the godmode actions write.
  Timeout is new: `users.timeout_until` + `timeout_reason`, enforced
  lazily at action time (posts.ts createPost refuses with error 326;
  chat mayMessage refuses). Both refuse godmode/@money/@cluck targets
  (`protectedTarget`), both audited with reason + duration, active
  states listed with lift buttons in the portal People tab and on the
  admin user page (userGodmodeState).
- **33 Heaven lounge: descoped with finding** — chat.ts has no room
  concept at all (DM-pair based); there is nothing to gate.
- **34 Instance mood (root)**: settings `mood` {text, link, accent};
  injected dismissible banner for every signed-in user + the accent on
  injected surfaces (the injected theme only — stock client chrome
  isn't reachable; documented). Audited.
- **35 Watchlist**: preferences `godmode_watch` {accounts, keywords},
  cap 50 for granted, root exempt; `notifyWatchers()` runs from
  createPost for every author (watchers watch normal accounts too) and
  notifies via staff_messages.
- **36 Custom emoji**: `godmode_emoji` table; upload validated like
  hashflags (sniffImage PNG/GIF/WebP ≤256 KB), cap 20 for granted, root
  exempt; served at `/godmode/emoji/<name>/<code>` gated on the
  author's current `emoji` power (so revoking the power unpublishes
  them); the injected renderer replaces `:shortcode:` in the author's
  own posts only — others typing the code get plain text. Server-
  rendered post bodies have no shared text-render helper to hook —
  injection is the surface; documented.
- **37 Follower forensics**: followers list with follow timestamps
  (follows.created_at), CSV export, new-follower count over 28 days,
  blocked-by count (count-only, from the blocks table). **Lost-follower
  count: not recorded anywhere** — follows rows vanish on unfollow; the
  action returns an explicit note saying so instead of a fake number.
- **38 API tokens: already existed — wired**: `api_tokens` (SHA-256
  hashes, read/write scopes, last_used_at) with its own /account/api
  page. The portal lists + revokes the account's own personal tokens
  (client_id null); creation stays on /account/api, which the portal
  links to.
- **39 Per-person stealth**: see feature 7 (preferences
  `godmode_hide_from`, ≤100 validated names; full stealth wins when
  both are set).
- **40 Featured reply**: `posts.featured_reply_id`; portal set/clear
  (validates the reply belongs to the post); the injection floats the
  featured reply to the top of the thread with the gold tag
  (best-effort DOM move). The post's author can't remove someone else's
  feature — unfeature is godmode-only; audited on others' posts.

## Wave 4 (features 41–48)

- **41 Follow everyone**: one insert-select — respects blocks both ways
  (NOT EXISTS either direction), skips suspended/deactivated; reports
  the count. Unfollow-all keeps godmode accounts + @cluck + @money
  followed (helper/settings-derived keep-list).
- **42 Golden replies**: `replies()` in posts.ts orders godmode authors'
  replies first (authors resolved through the `golden_replies` power +
  their toggle, default on), then by id. The recursive tree read
  (repliesBelow) feeds the client's own tree assembly, which re-orders
  by reply links — the float applies to the direct-replies list the
  server orders; documented.
- **43 Search priority**: searchUsers orders godmode matches first
  (merged-list membership), ahead of exact-handle and follower-count
  keys; the godmode check shows via the owner verified type. **No
  separate "Godmode" result group** — the search UI has no grouping
  concept; first-position only, documented.
- **44 Bulk cleanup**: portal tool — count preview by date range and/or
  keyword, then execute through self-trash (trashed_at), with one audit
  summary entry.
- **45 Instance backup (root)**: **already existed — wired**:
  backups.ts `createBackup()` (pg_dump custom format into the backups
  dir). `/godmode/backup` awaits a fresh backup and streams it to the
  signed-in root session only, audited. Contents = exactly what the
  existing machinery makes: the database dump, no media/data dirs.
- **46 Maintenance mode (root)**: **already existed — wired**: the
  instance's own `operations.maintenance` + `operations.message`
  settings, gated in server.ts. The portal action drives that switch
  (no parallel setting); the server gate gained a godmode exemption so
  godmode accounts keep full access while everyone else gets the
  maintenance page.
- **47 Scheduling unleashed**: scheduled.ts — queue cap tiers through
  the `scheduling` power (normal 100 / godmode members 1000 / root
  unlimited); recurrence is new: `scheduled_posts.recur` ('daily' |
  'weekly'), settable at creation (vars.recur, godmode only) or from
  the portal's Scheduled posts box (My godmode tab: list + per-post
  repeat select); the runner re-queues one period out after a
  successful post, based on the later of the original time and now, so
  a runner outage doesn't replay a backlog.
- **48 Mention alerts+: already existed — documented**: quote-post
  notifications already exist (notifications.ts unions quote posts with
  reason 'quote'), and notification entries are individual — no
  batching/grouping exists in this codebase to exempt godmode accounts
  from. Nothing to change.

## Features 49–51 + the root-only restriction

- **49 Featured posts**: `posts.featured_by` / `featured_at` (+ index);
  gold "Featured" tag via injection (`xitter_featured` on the post
  object) and the instance wall at `/featured` (newest feature first,
  trashed posts excluded). Portal tool by post id is the guaranteed
  path; the injection also tags featured posts in timelines. Featuring
  someone else's post notifies its author (staff_messages) and is
  audited; featured state survives edits; the author can't unfeature a
  godmode-set feature; the feature dies with the post (FK ON DELETE SET
  NULL). Granted accounts are capped at 25 concurrent features of
  *others'* posts; own posts uncapped; root uncapped. **Profile
  Featured strip: not built** — profiles have no section mechanism to
  hang it on; the /featured wall + the tag are the surfaces, documented.
- **50 Root author permission**: at the shared checks in posts.ts —
  editPost (root edits any post; audit `godmode_root_edit_post`),
  deletePost (root hard-deletes any post; `godmode_root_delete_post`),
  setPinned (root pins any post onto *its author's* profile;
  `godmode_root_pin_post`), setPinnedReply (pin/unpin a reply in any
  conversation; `godmode_root_pin_reply`), setReplyHidden (hide/show
  replies in any conversation; `godmode_root_hide_reply`), and the
  portal's restyle/re-date (root acts on any godmode post). Granted
  godmode keeps feature 9's admin-style edit-any-post with its audit
  trail — the distinction stands: root = author-level (the author's own
  controls just work), granted = admin-style. Post *visibility*
  (posts.hidden) is an admin-console action, not an author check, so it
  stays admin-style for everyone. Every root author-level action on
  someone else's post writes an audit entry.
- **51 Managed accounts (root)**: `users.managed_by` (FK + partial
  index). Portal Managed accounts tab: create via auth.ts `createUser`
  (no email verification; password set in the form or generated and
  shown once), Open-as via startImpersonation with a 30-day sitting
  (no approval, no time limit; the login gate never applies — it guards
  password sign-ins only), reset password (sets the hash, deletes the
  account's sessions, audited), delete (typed-handle confirm,
  retireAccount pattern, audited). managed_by shows only in the portal
  and to godmode actors in admin. A managed account's godmode invite is
  completed the honest way: @a opens the managed account's session and
  accepts from inside it. Cole's @patches use case is exactly this.
- **Restriction (Dec 13, 11:47)**: sign-in-as and Open-as are root-only,
  server-side. Granted godmode = everything except (1) inviting/kicking
  members, (2) instance mood/backup/maintenance, (3) author-permission
  on any post, (4) managed accounts, (5) getting into accounts.

## Wave 5 (features 52–58)

- **52 Bless reaction**: parallel table `post_blessings` (likes don't
  generalize to a second kind). Portal action blessToggle through the
  `bless_reaction` power; the post object carries `xitter_bless:
  {count, mine}`; godmode viewers get a halo bless button in the post
  action group (injected), everyone sees the gold count chip; the
  author is notified ("Your post was blessed by @name") and it's
  audited.
- **53 Animated banner**: profile_style gains banner_anim data/mime —
  GIF via sniffImage, MP4/WebM via magic bytes; caps 4 MB granted /
  16 MB root-target; served at `/godmode/banner-anim/<name>` gated on
  the author's current `banner_anim` power; the injection swaps the
  profile banner (img for GIF, muted looping video otherwise). Also a
  grantable perk.
- **54 Profile song**: profile_style song data/mime/title; sniffed
  audio (MP3/Ogg/WAV/M4A); caps 2 MB / 8 MB; served at
  `/godmode/profile-song/<name>` under the same gate pattern; the
  injection adds a play/pause chip — an Audio element is only created
  on first click, never autoplay. Also a grantable perk.
- **55 Gold chat bubbles**: conversation-level only — inbox rows for
  godmode conversations get the gold edge + float first, and an open
  conversation with a godmode account gilds the conversation surface.
  **Per-bubble tinting descoped with finding**: XChat bubbles are sealed
  client-rendered events; per-message author attribution isn't reliably
  in the DOM the injection can key on.
- **56 Engagement X-ray**: the portal xray action adds likers +
  bookmarkers (latest 100 each, from the existing likes/bookmarks
  tables) when the viewer has the `engagement_xray` power; the console
  X-ray tab renders both lists.
- **57 Owner strip (root)**: portal action `vitals` (owner_strip
  power): online now = distinct user_id in sessions with last_seen_at
  within 15 min; posts today; signups today; reports open. The
  injection renders the strip at the top of /home for root only,
  refreshes every 60 s, and carries the "Peek as a regular user"
  button.
- **58 Peek mode (root)**: preference `godmode_peek`. Presentation mask
  only — the account's server-side flag is never touched. While
  peeking: godmodeApi refuses every godmode action except
  setPeek/overview/me ("You're peeking — godmode powers are off until
  you exit peek mode."), and the injected script does nothing but hide
  godmode/perks/invitation links and render the exit chip (the mask's
  one visible control, by design). **Documented limit**: the admin
  console is a separate staff surface outside the mask.

## Rule B — unlisted

Godmode accounts never appear in public counts, member lists, or
"accounts on this instance" surfaces: admin user lists exclude them
(and hidden accounts) for non-superadmin actors, and public surfaces
only ever meet them through the visibility helpers above. They're
listed inside the Godmode Portal and to superadmin actors. (The
max_godmode cap from the 11:29 message was removed at 11:31 — there is
no cap and no invite refusal at a count.)

## Rename warning

If @a renames itself away from "a", it stops matching the code-level
root entry. The portal and this report carry the warning; the remedy is
the grant UI (root grants the new name first, or settings are edited
server-side). Nothing silently prevents the rename — cole's order.

## Verification

- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit`: **382 pass / 6 skip / 2 fail — exactly the
  baseline** (the 2 fails are the pre-existing oauth-metadata network
  tests, confirmed identical on a pristine 1a2a904 worktree; the sandbox
  has no live network for them). One fixture update was needed:
  scripts/test-conversation-publication.ts's SQL mock now models
  createPost's widened author select (timeout enforcement) and the
  author-name lookup — the test's own assertions are unchanged.
- Parse checks pass for every touched/new HTML file (admin.html,
  godmode-console.html, perks.html) and for the extracted GODMODE_SCRIPT.
- The regenerated package was test-run in throwaway worktrees at BOTH
  649ff99 and 1a2a904: the script's own bundle check (bun build + parse
  check) passed and **all 60 payload files landed byte-identical to
  HEAD** in both runs.
- SQL review by eye caught and fixed three real bugs before commit: a
  missing comma in the central post select, two staff_messages inserts
  using a nonexistent `created_by` column (the column is `actor_id` —
  one would have silently swallowed watchlist notifications), and three
  audit inserts using `target_id` (the column is `target`).
- **Not runtime-tested against a live Postgres/Docker** — no database
  in the sandbox. First real run is cole's NAS, as with v1/v2. Nothing
  deployed, nothing pushed.

---

# Conferences trap fix (Dec 13, 2026)

Commit `b474309` on `cluck-business-v1`, on top of `53fa529`. Package:
`~/workspace/your_files/cluck-conferences-fix/update-cluck-conferences-fix.sh`
(payload = git diff 53fa529..HEAD, 3 files) + README.txt.

## The problem

The pinned X client's Conferences screen (X's video meetings) has no
backend here — a repo-wide grep for "conference" returns zero hits, and
the client bundle is per-instance (downloaded on the NAS), so the exact
client route can't be read from local code. The screen is full-screen
with no sidebar and no way back; cole landed on it after the v2 install
and the client kept reopening on it in new tabs.

## Route evidence

- Client SPA routes fall through to the shell at the end of `route()`
  in src/server.ts; the existing pre-shell redirects sit at ~lines
  586–592, before `getViewer`. The conferences 302 lives there.
- `API_PREFIX` (src/server.ts line 153:
  `^\/(i\/api\/|i\/jfapi\/|i\/media\/|1\.1\/|2\/|v2\/|graphql\/|fleets\/|live_pipeline\/)`)
  was re-verified programmatically: it matches neither `/i/conferences`
  nor `/conferences`, so the redirect can't shadow an API route.
- Home target `/home` is the codebase's own (used at server.ts lines
  ~638 and ~776 for the same kind of bounce).
- Covered route set, per the fallback in the brief: `/i/conferences`
  and `/conferences`, each exact or one-or-more segments deeper. The
  matcher requires the trailing slash for subpaths, so lookalikes
  (`/conferencesx`, `/conferences-foo`, a profile named like one) are
  untouched.

## Files changed

- `src/tidy.ts` — new exported `isConferencesPath` matcher (one
  definition shared by the server redirect and described for the
  injected copies); `links("/i/conferences", "/conferences")` added to
  the `ALWAYS` hide list; `"Conferences"` added to `tidyData()`'s
  menuItems text hides; TOPNAV_SCRIPT bounces clicks on those links to
  `/home` (the /jobs-fix listener, same capture handler);
  TIDY_SCRIPT's `ownScreens()` bounces the route itself via
  `location.replace("/home")` for SPA navigation that never reaches
  the server.
- `src/server.ts` — imports `isConferencesPath`; one redirect line in
  the pre-shell block: `if (isConferencesPath(p)) return
  Response.redirect("/home", 302);` — before `getViewer`, so even a
  signed-out stuck tab bounces.
- `src/invites.ts` — `"conferences"` added to the RESERVED handle
  list (it already held `"jobs"` for exactly this reason), so the bare
  path the redirect claims can't become a profile.
- `scripts/test-conferences.ts` — new unit tests (not shipped in the
  update package, matching prior packages' src-only payloads).

No conferencing functionality was built; nothing else changed.

## Verification

- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit`: **386 pass / 6 skip / 2 fail**. The 4 extra
  passes over the 382 baseline are the new conferences tests
  (matcher exact/subpath cases, lookalike and neighbour rejections,
  injected scripts carry the bounce, hide CSS + reserved name). The
  2 fails are the pre-existing `scripts/test-oauth-metadata.ts`
  network tests, identical to baseline.
- TIDY_SCRIPT and TOPNAV_SCRIPT were extracted from the built module
  and transpiled with Bun.Transpiler: both parse as browser JS. No
  HTML files were touched, so the HTML parse-check surface is the
  package's own tolerant check (below).
- Update script test-run in a throwaway worktree at `53fa529` (with
  node_modules linked in so the script's local-bun check path ran,
  not the skip path): backups taken, all 3 payload files written,
  bundle build + inline-script parse check green ("All inline scripts
  parse."), and afterwards every payload file compared **byte-identical
  to HEAD** and every backup **byte-identical to 53fa529**. Worktree
  removed.
- Not runtime-tested against a live server/Postgres — the redirect
  was verified by the matcher unit tests plus the routing inspection
  above. First real run is cole's NAS. Nothing deployed, nothing
  pushed.

---

# Conferences trap — the real fix (v2, Dec 13, 2026)

Commit `a531f28` on `cluck-business-v1`, on top of `b474309`. Package:
`~/workspace/your_files/cluck-conferences-fix-v2/update-cluck-conferences-fix-v2.sh`
(payload = git diff b474309..HEAD, 1 source file) + README.txt.
The v1 package (redirect + hide + reserved name) stays in place; it
treated the symptom. This section records the cause.

## Root cause

`clientSwitches()` in src/shell.ts (lines ~196–206 at b474309), added
by the godmode build as feature 14:

```ts
if (user && superadminNameHere(user.screen_name))
	for (const [k, v] of Object.entries(merged))
		if (v && typeof v === "object" && v.value === false) merged[k] = { value: true };
```

Every boolean client feature switch that was off got flipped on for
superadmin viewers at boot. The pinned X client's switches gate
surfaces Xitter has no backend for; the set includes the switches
gating X's Conferences surface, so a superadmin's client booted with
Conferences enabled and routed into it — a full-screen page with no
navigation and no way back, which the client then kept reopening.

## Evidence trail

- Started immediately after the v2 (godmode) install — the flip
  shipped in c30cc93.
- Only after logging into @a: the flip is keyed on
  `superadminNameHere(user.screen_name)`; no other account gets it.
- Every device, phone included: the switches are computed server-side
  per boot in `initialState()`, so no browser state is involved.
- Cache clearing changed nothing (cole tried, Chrome): consistent
  with a server-computed boot payload, not a service-worker copy.
  The earlier "client cache purge" plan was cancelled on this
  evidence and never built.
- /admin unaffected: the admin console doesn't consume client feature
  switches.
- v1's server redirect verified live on the NAS (curl to
  /i/conferences → 302 /home) yet useless: Conferences is reached by
  internal client routing once its switch is on, not by a fresh
  navigation the server can intercept.

## The fix

- src/shell.ts: the blanket-flip block and its comment are removed
  entirely; the now-unused `superadminNameHere` import went with it.
  Superadmin viewers get the same merged switches as everyone else
  (build + ownSwitches + admin overrideSwitches + longPostSwitches).
  No denylist was substituted — unknown takeover surfaces among
  hundreds of client flags are exactly the risk. Per-switch enabling
  remains available via Admin > Feature switches overrides
  (overrideSwitches), the supported path. The comment above
  clientSwitches records why the flip was removed, dated.
- clientSwitches is now exported for testing.

## Registry / copy check

No wording change was needed: the godmode registry
(GODMODE_POWERS in src/superadmins.ts) has no feature-switches key,
and no portal or onboarding copy anywhere promises "all feature
switches on" — repo-wide grep finds the promise only in the removed
shell.ts comment and in media.ts's unrelated feature-14 comment
(upload caps, which run through canUse(viewer, "rate_limits"), a
separate server-side mechanism this fix does not touch). No registry
key was removed, so no stored scopes/overrides are affected.

## Verification

- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit`: 390 pass / 6 skip / 2 fail — baseline was
  386 pass; the +4 are the new scripts/test-client-switches.ts tests
  (superadmin gets no false switch flipped; superadmin, regular and
  signed-out viewers get identical switches; valued switches keep
  their values; long-post switches still land). The 2 fails are the
  pre-existing test-oauth-metadata.ts network tests, unchanged.
- No HTML files were touched, so no inline-script extraction applied
  to the change itself; the update script still runs the standard
  tolerant parse check over all console pages at install time.
- Update script test-ran in a throwaway worktree at b474309 via the
  real local-bun check path: bundle build + parse checks green,
  payload src/shell.ts landed byte-identical to HEAD (a531f28), and
  the backup copy was byte-identical to b474309's src/shell.ts.
- Not runtime-tested against a live server — first real run is
  cole's NAS, as with every package. Nothing deployed, nothing
  pushed.

---

# FYP / portal wire defects — fix (Dec 13, 2026)

Commit `859c192` on `cluck-business-v1`, on top of `717fb5b` (code base
`a531f28`). Package:
`~/workspace/your_files/cluck-fyp-fix/update-cluck-fyp-fix.sh`
(payload = git diff a531f28..859c192 over src/, 3 files) + README.txt.
The regression tests are repo-only, matching prior packages' src-only
payloads.

## Symptoms (cole's live instance, after the v2 install)

- For You timeline: "Something went wrong. Try reloading." for every
  account; Following feed likewise; Suggested accounts sidebar never
  loads. NAS app log: PostgresError 42601, `syntax error at or near
  "$9"` (position 1068) and `at or near "$22"` (position 5154).
- Every Godmode Portal tab: "something went wrong."

## Defect 1 — the timeline/suggestions killer (the logged 42601s)

`stealthFor` in `src/blocks.ts` (line 32), added in v2 for godmode
stealth, ended with:

```sql
... not in ${sql.array(names.length ? names : [""], "TEXT")}::text[])
```

Bun binds `sql.array(...)` as ONE parameter, so on the wire this is
`... not in $6 ::text[]` — a bare parameter as the right operand of IN.
PostgreSQL's grammar requires a parenthesised list or subquery there:
42601, every time. Proved by capturing the real SQL text with a
fake-PostgreSQL wire server (see Tests): the exact `rankedFeed` query
carries the illegal token twice, and `outOfView("999")` alone builds the
same malformed text.

`stealthFor` rides inside `outOfView()`, which is embedded in the
queries behind: the For You timeline (`rank()` in `src/ranking.ts` via
`homeHidden`), the Following/home feed (`feed()` in `src/posts.ts`),
suggested accounts (`suggestedUsers` in `src/users.ts`), user search,
followers/following lists, likes/reposts lists, the boosted-post pick
and global-pin check in `src/graphql.ts`, notes, lists, topics, and
`src/ads.ts`. Trigger: every such request, for every account, since
the v2 install — not data-dependent. (The aura-boost fragment in
ranking.ts, the other suspect, wire-captures clean:
`d.original_author = any($48::BIGINT[])`.)

Fix (one line, the codebase's proven pattern, cf. `users.ts:223`):
`<> all(${sql.array(names.length ? names : [""], "TEXT")})`.

## Defect 2 — same mistake in the admin console

`src/admin.ts` line 438 (the `users` action's `godClause`) had the
identical bare-array-after-IN construction. It only fires for staff
viewers who are not local superadmins (the clause is empty for @a),
which is why cole's own admin use worked. Same one-line fix. A grep of
every `sql.array` use in `src/` confirms these two were the only bare
ones after IN; all others sit under `any(...)`/`all(...)`/`unnest(...)`
or in value positions. The godmode checkmark query
(`id in ${sql(perkIds.map(BigInt))}`) wire-captures as `id in ($1, $2)`
— valid, untouched.

## Defect 3 — Godmode Portal: missing imports, not SQL

`src/godmode.ts` line 86 was only a re-export:

```ts
export { lookalikeOfGodmode, vaultedByOther, vaultOf } from "./godmode-guards";
```

A re-export creates no local binding, but godmode.ts calls `vaultOf`
(lines 162, 210, 398, 406, 416, 1306) and `vaultedByOther` (397, 1071)
locally — ReferenceError at runtime, API 500, "Something went wrong."
in the console. `bun build` can't catch it (transpile-only, no scope
check) and no unit test called these actions. Broken endpoints:
`overview`/`me` (Overview tab, plus the My godmode, Post style and
Superadmins views that also call overview), the Handle vault actions
(`vaultReserve`/`vaultRelease`/`vaultSwap`), Superadmins `revoke`,
Managed accounts `managedCreate`, and the perks page state
(`perkState`, @cluck's /account/perks). A sweep of the portal actions'
SQL against the capture server found no Defect-1 pattern there — the
portal breakage is entirely this import bug.

Fix (one line): a real import
(`import { lookalikeOfGodmode, vaultedByOther, vaultOf } from "./godmode-guards";`)
with the re-export kept for `account-settings.ts`/`business.ts`, which
import those names from `./godmode`. No import cycle: godmode-guards
imports only db/fold/superadmins.

## Tests

`scripts/test-sql-wire.ts` (bun:test) drives `scripts/wire-probe.ts`
in a child process. The child is necessary: the unit suite shares one
process across files and `src/db.ts` pins DATABASE_URL at first load,
so the probe gets its own process where a fake PostgreSQL wire server
(minimal protocol: startup, Parse/Bind/Describe/Execute/Sync, empty
results, one zero row for top-level counts, whose callers destructure)
is the database. The probe drives the real paths — `outOfView`,
`rankedFeed`, `suggestedUsers`, the admin `users` action via
`adminApi` as non-root staff, and `godmodeApi("overview")` as the root
— and reports every captured Parse text + Bind count. The tests assert
no captured query matches `/\bin\s+\$\d+/i`, bind counts equal the
highest placeholder, both APIs answer 200, and the fixed
`<> all(` text is present in the stealth and admin queries.

Negative test: with the three fixes stashed, all 5 tests fail —
overview with the exact `ReferenceError: vaultOf is not defined` at
godmode.ts:162 — and pass again with the fixes restored.

## Verification

- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit`: **395 pass / 6 skip / 2 fail** — the 390
  baseline plus the 5 new wire tests; the 2 fails are the pre-existing
  `test-oauth-metadata.ts` network tests, unchanged.
- Update script test-runs in throwaway worktrees at `a531f28`
  (removed afterwards):
  - Positive (node_modules linked in, so the local-bun check path
    ran): exit 0, bundle build + parse check green ("All inline
    scripts parse."), all 3 payload files byte-identical to HEAD
    (`859c192`), all backups byte-identical to `a531f28`,
    NEW-FILES.txt empty (no new files), rebuild command printed.
  - Negative (no bun/docker on PATH, so the check phase cannot run):
    exit 1, auto-rollback fired, all 3 files byte-identical to
    `a531f28` afterwards.
- Not runtime-tested against a live Postgres/Docker — first real run
  is cole's NAS, as with every package. Nothing deployed, nothing
  pushed.

# Angel badge glitches — fix, folded into the FYP package (Dec 13, 2026)

Commit `c4a547a` on top of `859c192`. Per cole's instruction ("do that
fix in the other fix"), the combined installer in
`~/workspace/your_files/cluck-fyp-fix/` was regenerated: its payload is
now the full `a531f28..c4a547a` src diff (5 files — the three FYP files
plus `src/server.ts` and `src/tidy.ts`), and the README was rewritten to
cover all five bugs. Installing it over the earlier FYP package lands
the same final files.

## Symptoms (cole's screenshot of @a's profile, Dec 13 12:51 MST)

- Next to @a's display name: a broken-image icon where the Angel Badge
  belongs (no wings). The godmode checkmark beside it renders fine.
- In the header of @a's "admin test" post: a gold-ringed, glowing pill
  shape containing the same broken-image icon and purple "Godmo…" text,
  overlapping the name row between the other badges and the
  "@a · Nov 27" line.

## Root cause 1 — the badge picture 404s: route shadowing (src/server.ts)

The badge is not a file: `angelBadgeImage()` (src/godmode.ts) returns
the root's uploaded icon when one is set, else `badgeSvg()`'s built-in
gold wing. model.ts points every badge `<img>` (and the portal's logo)
at `${PUBLIC_ORIGIN}/public/godmode-badge`, and server.ts had a route
for exactly that path — but it sat at old line 614, AFTER the generic
public-folder handler at line 603:

    if (p.startsWith("/public/") && !p.startsWith("/public/steam/")) return servePublic(p);

`servePublic("godmode-badge")` matches none of its generated-name
patterns (badge-N.png, sticker, hashflag, card, flag) and then fails
its extension whitelist `/^[\w.-]+\.(png|svg|ico|webp|webm|mp4)$/` —
no extension — so it answered 404 "not found" and the dedicated route
below was unreachable dead code. Every other badge kind works because
its name fits a servePublic pattern (custom badges) or is a real file
(flags, globe). PUBLIC_ORIGIN itself is fine
(the instance's own PUBLIC_ORIGIN in compose.yaml, reachable from the
owner's browser; the custom badges that share it render).

Fix: the godmode-badge route moved above the `/public/` handler, with
a comment saying why it must sit there. It needs no viewer, so running
before `getViewer` changes nothing else. Uploaded custom icons still
work — `angelBadgeImage()` already prefers the upload; it was the
serving, not the selection, that was broken.

## Root cause 2 — the pill: treatAvatar dresses the badge as an avatar (src/tidy.ts)

The "Godmo…" fragment is the badge `<img>`'s alt text (its description
is the badge label, "Godmode") — not the profile marquee (inserted
under the bio; none shows in the screenshot) and not a post signature
(`.xg-sig` renders under the post text). Three signatures in the
screenshot point at GODMODE_SCRIPT's `treatAvatar`: the gold ring and
glow (`.xg-ring-*` box-shadow), the elliptical clip (`SHAPE_CLIP`
clip-path on the img), and the hue-shifted purple text (the
ring-gradient `xg-hue` filter animation on the img).

Mechanism: with the default arrangement (`badges_order: "angel-first"`
in profile-style.ts), the angel is first in model.ts's `badgeList`, so
it rides the client's native `affiliates_highlighted_label` slot inside
the author's name link — an `<img>` inside `a[href='/a']`, exactly what
treatAvatar's selector collects. treatAvatar's only guard was
`img.closest("[data-testid='UserName']")`, but the pinned client
spells that row `User-Name` — badges.ts, decor.ts and
font-settings.ts all handle both spellings; GODMODE_SCRIPT handled one.
So in post headers the badge picture was wrapped in `.xg-av`, ringed
and clip-pathed; being broken (root cause 1), the browser painted its
icon + alt text into the clipped, ringed box. (In the profile header
the same 404'd slot `<img>` shows as the plain broken icon floating
above the row — the client's own rendering of a broken badge at its
slot size.)

Fix, all inside treatAvatar's skip, features untouched:
- the name-row skip now matches both spellings,
  `[data-testid='UserName'],[data-testid='User-Name']`;
- the badge's own URL (`/public/godmode-badge`) is never treated;
- a picture inside a link that carries text is never treated (an
  avatar's link holds the picture alone; the name link carries the
  name) — this covers the badge wherever the client nests it.

## Tests (scripts/test-godmode-badge.ts, 6 tests)

- Route order: the badge route's index in src/server.ts precedes the
  `/public/` handler's.
- `angelBadgeImage()` with default settings returns the built-in wing
  as `image/svg+xml` containing the default gold; `badgeSvg` honours
  mark + colour and falls back to the gold wing on unknown input.
- GODMODE_SCRIPT still parses (`new Function`).
- A linkedom harness (the test-conversation-cards.ts pattern) runs the
  real GODMODE_SCRIPT over a synthetic post — avatar link holding only
  the picture, name link carrying the name text + badge `<img>` — once
  per name-row spelling. Asserts the badge `<img>` is left exactly
  where it was (no `.xg-av` ancestor, still inside the link, no
  clip-path) while the real avatar still gets its `.xg-av` wrapper,
  solid ring and circle clip.

Negative test: with both fixes stashed, the route-order test and the
`User-Name` DOM case fail (the badge IS avatar-treated — reproducing
the pill), the `UserName` case still passes (the old skip worked for
that spelling), and all 6 pass again with the fixes restored.

## Verification

- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit`: **401 pass / 6 skip / 2 fail** — the 395
  baseline plus the 6 new tests; the 2 fails are the pre-existing
  `test-oauth-metadata.ts` network tests, unchanged.
- Combined update script test-runs in throwaway worktrees at
  `a531f28` (removed afterwards):
  - Positive (node_modules linked in, local-bun check path): exit 0,
    bundle + parse checks green (8 inline scripts across the console
    pages), all 5 payload files byte-identical to HEAD (`c4a547a`),
    all backups byte-identical to `a531f28`, NEW-FILES.txt empty,
    rebuild command printed.
  - Negative (no bun/docker on PATH): exit 1, auto-rollback restored
    all 5 files byte-identical to `a531f28`.
- What could NOT be verified here: the live client's exact DOM and the
  badge's rendered appearance. The DOM test uses a synthetic post built
  to the pinned client's known shapes (both name-row spellings are the
  ones the codebase itself handles elsewhere), and the negative run
  reproduces the bug under the `User-Name` shape. First real render is
  cole's browser after the rebuild, as with every package. Nothing
  deployed, nothing pushed.

---

# Family Ping Pong League — build report (appended Dec 13)

Branch `cluck-business-v1`, commit `880a884` on top of `7b4a0db`.
Deliverable: `~/workspace/your_files/cluck-league/update-cluck-league.sh`
(562,933 bytes, under the 10 MB cap) + `README.txt`. Payload = the 8
changed files under `src/`; `scripts/test-league.ts` stays in the repo
only, like earlier packages' tests. Nothing was pushed or deployed.

Scope notes (cole, Dec 13, in order — the later ones override):
1. The original ask: Sports tab, Betting tab, player profiles, matches,
   live scoring, pool betting, member allowlist with affiliated
   accounts, minimal commissioner tools.
2. Added: tournament mode, prop bets, handicaps, doubles, wooden spoon
   + auto awards + MVP/Trash Talk voting.
3. Added: custom awards, prize records, member-created games and
   member-created custom bets.
4. **Correction (19:20) overriding #3's permissions**: ONLY the league
   (commissioner) creates games, bet markets of any kind, custom
   awards and prizes. Member-created games and member-created custom
   bets were removed before any code shipped — no member-facing create
   path exists; every create/settle/award endpoint calls
   `needCommissioner` server-side. (Confirmed again at 19:22 for
   prizes and awards specifically, including the tournament-creator
   case: `created_by` fields never confer rights.)
5. Affiliation structure: affiliated/listed accounts get access;
   roster players additionally get the player dashboard. Spectators
   (listed, not roster) have the same view + wagering rights.

## Files changed / added

| File | Change |
|---|---|
| `src/league-math.ts` (new) | All pure logic: game/match validation, ladder swap + replay, standings/streaks/form/nemesis/H2H, parimutuel pool payouts, seed odds, access resolution, bracket plan + seed order + next-slot, wooden spoon, prop definitions, custom-bet auto rules, handicap start scores, team keys, doubles partner records, even splits |
| `src/league.ts` (new) | DB + API + page servers: access assembly, dashboard/match/player/betting/tournament data, match lifecycle (create/report/scorekeeper/finish/cancel/correct), pool settlement + unwind, tournament creation/advancement/auto-awards, awards, prizes, votes, `sportsApi`/`bettingApi`/`leaguePage` |
| `src/sports.html` (new) | The Sports tab: dashboard, match page (tale of the tape, scorekeeper, markets, commissioner tools), player profile, tournament bracket, commissioner panel |
| `src/betting.html` (new) | The Betting tab: open matches with every market, My Bets, my record, leaderboard |
| `src/schema.sql` | League block, idempotent: `league_meta`, `league_members`, `league_players`, `league_tournaments` (+entrants jsonb), `league_matches`, `league_bets` (+custom_bet_id), `league_awards` (+def_id), `league_award_defs`, `league_custom_bets`, `league_prizes`, `league_vote_windows`, `league_votes` |
| `src/server.ts` | Routes for /sports (+ match/player/tournament subpaths), /sports/api/*, /betting, /betting/api/*, above the catch-all |
| `src/tidy.ts` | `/sports` + `/betting` in TOPNAV_SCRIPT's top-level list; Sports and Betting entries in the account menu |
| `src/account-page.ts` | Framed-page top-level list gains /sports and /betting (the /jobs fix pattern) |
| `scripts/test-league.ts` (new) | 33 unit tests over league-math |

## Permission model (as corrected)

- **Commissioner** = root @a (`isRootViewer`) or an account with the
  admin role. Creates matches, tournaments, winner/prop/custom bet
  markets, award definitions, awards, prizes; manages members, roster
  and handicaps; cancels matches; corrects results; opens/closes
  votes; settles or voids manual custom markets. All enforced in
  `sportsApi`/`bettingApi` via `needCommissioner` — not UI hiding.
- **Members** view everything league-side and place bets. Reporting a
  result / scorekeeping is allowed for the commissioner, the match's
  creator, or a player in the match (score entry is not game
  creation).
- **Non-members** (and signed-out visitors past the sign-in prompt)
  get a denial page from `leaguePage` and an error from every API
  action; no league data is rendered or returned to them.

## Access resolution order (league-math.resolveAccess)

1. Root or admin role → commissioner.
2. Viewer's id is in `league_members` → member.
3. The account that manages the viewer (`users.managed_by`, the
   godmode managed-accounts link) is a member → "alt-of-member".
4. A member's `managed_by` is the viewer → "member-is-alt".
5. A godmode login-approver pair (settings `superadmins.approvers`,
   resolved name→id) joins the viewer and a member in either
   direction → "approver-link".
Otherwise denied. All set-membership tests in SQL use `= any(sql.array(...))`
or exists-subqueries — never a bare array parameter after IN (the v2
FYP lesson). Roster players are members with `isPlayer` set (adding a
player auto-adds the member row); other members are spectators.

## Rules implemented, exactly

- **Ladder**: derived, never stored — `replayLadder` replays every
  finished singles result, in finish order, over the roster's joining
  order. Swap rule: a winner ranked below the loser takes the loser's
  spot; the loser and everyone between shift down one; a winner
  already above doesn't move.
- **Standings**: computed from finished matches (tournament matches
  count — they are matches). Doubles results compute under team keys
  in a separate table; doubles never touch the singles ladder.
- **Pools**: parimutuel. Winners split the total pool in proportion
  to stake, floored to cents; leftover cents go one each to the
  largest fractional remainders (ties: larger stake, then earlier
  bet), so a pool always pays out exactly. If nobody backed the
  winner, every stake refunds. Losers get 0. Bet placement escrows via
  `debitWallet` inside the match-row lock; settlement credits via
  `creditWallet`; `league_bets` rows are the record (no
  money_transfers rows — the pool has no single sender account, the
  same reason auction escrows don't write them).
- **Odds display**: from the pool split (`total / side stake`); before
  any money is in, seeded from ladder positions (strength = field −
  position, probabilities proportional, decimal = reciprocal) and
  labelled "seeded odds" in the UI.
- **Betting closes** when a match goes live (placeBet requires
  status `scheduled`, checked again inside the transaction).
- **Props** (data-driven in `PROPS`, each its own pool): decider
  (all `bestOf` games played), sweep (winner drops no game), total
  games over/under `gamesNeeded + 0.5`. A prop whose settle returns
  null refunds its pool (none of the three can, with validated games;
  the path exists for future props).
- **Custom markets** (league-created): two labelled sides, own pool.
  Two optional auto rules settle from the scores at finish
  (`margin_game`: some game decided by N+ points; `total_points`:
  match total over a line; side A = yes/over). Without one, the
  commissioner settles by hand after the match or voids (refund).
  An auto rule that can't decide (missing number) voids the market.
- **Handicaps**: per-player roster value (0–10), snapshotted onto the
  match at creation (singles: the player's; doubles: the sum of the
  team's, overridable per match). Scorekeeper games start on the
  handicap; stored game scores are the actual table scores (head
  start included), so game validation needs no handicap knowledge.
- **Result correction** (commissioner): all bets on the match refund —
  settled payouts are clawed back first (wallet floor is zero, so the
  clawback takes what's there; Equicoins are play money), stakes
  return, bets end `refunded` and never re-settle. Tournament guard:
  only while the tournament is still open and the next-round match
  hasn't started; a merely-created next match is refunded, deleted,
  and re-created from the corrected winner.
- **Tournament**: bracket size = next power of two; standard seed
  order (1 meets last, etc.); slots past the field are byes for the
  top seeds. Next-round matches are created as soon as both feeders
  resolve (two byes create a round-2 match immediately). The final
  finishing marks the tournament finished and auto-awards Champion,
  Finalist and Wooden Spoon.
- **Wooden spoon**: among entrants who lost the first match they
  played (never won one), the worst game differential across the
  tournament; ties → worst point differential → highest seed number.
  Nobody qualifies → no spoon awarded.
- **Voting**: one vote per member per window, changeable while open;
  tallies hidden until close; close awards the winner (ties → earliest
  first vote, then side key). Awards: "MVP", "Best Trash Talk".
- **Prizes**: attached to a tournament or a match by the league;
  records only, except an optional Equicoin amount, which is debited
  from the prize creator's wallet at award time and credited to the
  winner (split evenly across a doubles team, remainder cents to the
  first-listed members). Winner defaults to the match winner /
  tournament champion; the league can name another side explicitly.
- **Custom awards**: definitions (name, description, ≤8-char emoji
  glyph — stored text, not the image-based custom-badge machinery,
  which is admin-run and the wrong shape here) created by the league;
  instances land in `league_awards` and render in trophy cases with
  giver + date + note. `canGiveAward` (creator-or-commissioner) is
  kept in league-math and unit-tested, but since definition creation
  is itself commissioner-only after the 19:20 correction, in practice
  only the commissioner can give one.
- **Match conversation**: one post by the match's creator at creation
  (inserted directly, archive-import shape, source `league`), result
  announced as a reply when the match finishes; the match page lists
  the post and its replies.

## Judgment calls (simpler option taken, per instructions)

- One league per instance; the name lives in `league_meta` (default
  "Family Ping Pong League"), not settings.
- Betting record lives on roster players' profiles; a non-roster
  member's record shows in the Betting tab's "Your record" box
  (the simpler consistent split the brief offered).
- Scorekeeping polls (5 s refresh on live views) — the codebase's
  only socket is the encrypted chat channel, the wrong tool here.
- Live-bet odds don't shift mid-match because betting closes at
  live; prop bets and live in-game odds stay January items, as do
  the bracket generator's extras (this build's bracket IS the
  generator from the follow-up brief — it shipped, priority #1).
- Tournament matches can't be cancelled (bracket integrity);
  correcting is the escape hatch.
- `@money` placing a bet debits its wallet like anyone's (the
  infinite-balance rule is a sendMoney/display rule; the league never
  needs the house to bet).

## Verification (what was actually run)

- `bun build src/server.ts --target=bun` — passes.
- `bun run test:unit` — **434 pass / 6 skip / 2 fail**, against the
  pre-build baseline of 401 / 6 / 2 measured on the untouched tree:
  +33 new league tests, zero regressions; the 2 fails are the same
  pre-existing oauth network timeouts.
- `scripts/test-league.ts` covers: game validation, the ladder swap
  and replay, standings/streak/form, nemesis/H2H, pool payouts
  (proportional split, remainder cents, one-sided refund), void
  refunds, seed odds, access resolution (commissioner, direct,
  alt-of-member, member-is-alt, approver both directions, denial),
  bracket pairings and byes (fields of 8 and 5), next-slot mapping,
  the wooden spoon rule, all three props from game scores, custom
  auto rules (incl. the null/refund path), handicap start scores,
  doubles team records by partner, award permission, even splits.
- Inline-script parse checks (Bun.Transpiler) on all 8 console/league
  pages incl. the new sports.html and betting.html — all parse.
- Update script test-run in a throwaway worktree at `7b4a0db` (cole's
  live base, node_modules symlinked in): exit 0, bundle + parse
  checks passed (10 scripts), all 8 payload files byte-identical to
  HEAD `880a884`, NEW-FILES.txt lists exactly the 4 new files, and
  the 4 modified files were backed up. The rollback block is the
  established per-file pattern and was not force-triggered.
- NOT done: no live Postgres/Docker in this sandbox, so nothing was
  runtime-tested — no page was clicked through and no SQL ran against
  a real database. First live run is cole's NAS or the temp PC
  instance; watch the first match report + settlement and the first
  tournament advancement.

# The league role — build report (appended Dec 13)

Cole asked for a dedicated "league" role so the league account (@DFPP)
can hold commissioner powers without full instance Admin. Deliverable:
`~/workspace/your_files/cluck-league-role/update-cluck-league-role.sh`
+ `README.txt`. Payload = the 20 changed files under `src/` plus
`scripts/make-admin.ts`; `scripts/test-league.ts` stays in the repo
only, like earlier packages' tests. Nothing pushed or deployed.

## What the role is

- `users.role` gains a fourth value, **league** (label "League").
  `src/schema.sql` widens the `users_role_check` constraint with the
  same pg_constraint-guarded do-block pattern as `verified_type`.
- In the league, a league-role account is a commissioner, exactly like
  an admin: `league-math.commissionerRole(role)` (admin or league)
  feeds `resolveAccess`'s `isAdmin` from `league.ts`. Root @a is
  unchanged. Members, players, spectators and the access resolution
  order are unchanged.
- Everywhere else the role is nothing. The design rule, written into
  `staff-permissions.ts` next to the new helpers: "staff" is always
  `isStaffRole(role)` (admin/moderator/support) — never `!!role` or
  `role is not null`, which would hand a league account whatever the
  check guards. League is in no RANK (server or client), no
  PERMISSIONS entry and not GRANTABLE, so `mayRun`/`allows` answer
  false for it by construction.

## Assigning it

- Admin console: user page → Staff role dropdown → **League** (the
  option carries a one-line explanation under the select). Only admins
  see the dropdown, as before; `setRole` validation now goes through
  `isAssignableRole` (staff roles, league, or none).
- Or `bun scripts/make-admin.ts <name> league` (usage line updated).
- The Users list filter gains a "League" option, and its "Staff"
  filter now matches staff roles only.

## The no-leak audit (every place role is checked)

Checked: admin.ts, admin-tools.ts, staff-access.ts,
staff-permissions.ts, auth.ts, superadmins.ts, superadmin.ts,
godmode*.ts, server.ts, admin.html, and a repo-wide sweep for
`role is not null`, `!!role`, `!viewer.role` and role enumerations.
Places where a bare non-null role would have leaked power to a
league account, and how each was closed:

| Place | What league would have got | Fix |
|---|---|---|
| `server.ts` /admin page + /admin/flags.json | The panel HTML itself (served to any role) | Both gated on `isStaffRole` |
| `server.ts` per-request `markStaff()` | The staff flag on every request → `staffViewer` visibility (below) | Only staff roles are marked |
| `server.ts` maintenance mode | Bypass (any role carried on) | League waits like everyone else |
| `admin.ts` `adminApi` entry | Past the "Staff only" gate (every action then denied by `mayRun`, but the gate itself was role-truthy) | Entry requires `isStaffRole` or a local superadmin |
| `staff-access.ts` `staffViewer` | Seeing hidden posts, suspended profiles and circle posts app-wide (`role is not null` in SQL) | SQL restricted to the three staff roles |
| `notes.ts` (3 spots) | Automatic Community Notes writing access (`role is not null`) | Staff roles enumerated in SQL |
| `claude-mod.ts` (3 queries) | Exemption from AI moderation auto-hiding ("staff posts are only ever filed") | Queries select the role only for staff roles; league content is judged like anyone's |
| `consoles.ts` Money Console | Full entry (economy overview, accounts, grants) via `staff = !!viewer.role` | `isStaffRole` |
| `consoles.ts` Handles Console | The staff request queue and the staff-only marketplace actions | `isStaffRole` |
| `consoles.ts` + `giveaways.ts` | Posting giveaways (orgs/admins only) and closing anyone's giveaway | `isStaffRole` in `canPostGiveaway` and the close flag |
| `ratelimit.ts` (2 spots) | No post-cost charging and no API rate limits (any role skipped both) | `isStaffRole` |
| `archive-import.ts` (2 spots) | Skipping the new-account age gate and the staff approval queue for X archive imports | `isStaffRole` |
| `account-settings.ts`, `rest.ts` | Dodging the blocked-word suspension on renames/profile edits (staff are only refused) | `isStaffRole` |
| `media.ts` | Skipping an upload rate limit on one INIT path | `isStaffRole` |
| `admin-tools.ts` Security page | Listed as staff: "staff without 2FA" and the staff-sessions list | Both queries restricted to staff roles |
| `admin-tools.ts` blockedNameAccounts | Skipped by the bulk suspension (staff protection) and flagged `staff: true` | `isStaffRole` |
| `admin.ts` user directory | League accounts matched the "Staff" filter | "Staff" matches staff roles only; league has its own filter |
| `admin.ts` `rankOf` | `RANK["league"]` was `undefined`, making guard comparisons accidental | `?? 0` with a comment: unranked roles rank 0 — staff can act on them, they act on nobody |

Places audited and left alone, with the reason:

- `staff-permissions.ts` RANK / PERMISSIONS / GRANTABLE and
  admin.html's RANK / `can()`: league is absent from all of them, so
  every check already answers no; admin.html's Staff permissions page
  iterates GRANTABLE (moderator/support), so league can't be granted
  permissions either. A comment in admin.html records that league's
  absence from its RANK is deliberate.
- `superadmin.ts` / `superadmins.ts` / godmode: keyed on the
  superadmin list and `role === "admin"` by name — league never
  matches. `superadmin.ts`'s remote-role cleanup strips league from
  remote copies too, consistent with league.ts rejecting remote
  accounts.
- Explicit enumerations (`money-page.ts`, `note-appeals.ts`,
  `consoles.ts` coin grants, `money-admin.ts`): name admin/moderator
  directly — league excluded by construction.
- `account-settings.ts` deactivation: staff can't deactivate; a league
  account now CAN, like any normal account (the block was a staff
  protection, not a power, and league is not staff).
- `consoles.ts` business console `me`: echoes the viewer's own role
  back for display; org powers come from org membership, not role.
- Communities/delegation/org roles are separate systems that never
  read `users.role`.

## Tests

- `bun run test:unit` — **439 pass / 6 skip / 2 fail** against the
  434 / 6 / 2 pre-build baseline: +5 new tests, zero regressions; the
  2 fails are the same pre-existing oauth network timeouts.
- The new tests (in `scripts/test-league.ts`, "the league role"):
  commissionerRole + resolveAccess wiring (league = commissioner;
  moderator/support/plain = not, and a non-member moderator is denied
  outright); `isStaffRole`/`isAssignableRole` (league assignable,
  unknown roles refused); `mayRun` false for a league role across
  panel actions at every floor (incl. setRole and settings) and
  `allows` false for every permission; and a source check pinning the
  server.ts/admin.ts gates and the league.ts wiring so a future
  `!!viewer.role` can't quietly reopen them.
- Inline-script parse checks (Bun.Transpiler) on all 10 console/league
  pages — all parse (admin.html included).
- `bun build src/server.ts --target=bun` — passes.
- NOT done: no live Postgres/Docker in this sandbox, so the schema
  constraint widening and the setRole round-trip were not run against
  a real database; first live run is the NAS install. Watch: assign
  League to @DFPP in the panel, confirm @DFPP can create a match and
  that /admin gives it the client's not-found page.

## Verification of the test-run (Dec 13)

- Update script test-run in a throwaway worktree at `064f1f1` (the
  pre-build HEAD an install applies onto, node_modules symlinked in):
  exit 0, bundle + parse checks passed (10 scripts), all 20 payload
  files byte-identical to HEAD `a53f2be`, NEW-FILES.txt empty (no new
  files), and the 20 old files were backed up under
  `backups/league-role-<timestamp>/`. The rollback block is the
  established per-file pattern and was not force-triggered.


# Multi-league, public sports, and the betting upgrade — build report (appended Dec 13)

Cole's evening additions, all folded into the SAME package as the
league role above: `update-cluck-league-role.sh` now carries 22 payload
files (the role's 20, plus the rewritten `src/sports.html` and
`src/betting.html`). One package, as ordered. Nothing pushed or
deployed; no live Postgres in this sandbox, so — like the builds
above — the SQL was written idempotently and bundle/test-verified
only. First live run is the NAS install.

## The model change: many leagues, public by default

- **A `leagues` table** (id, name, sport, public, outsider_betting,
  show_biggest_bets, bio, created_by). Every league table gained a
  `league_id`: members, players, tournaments, matches, award defs,
  vote defs, vote windows, prizes, awards. Bets, custom markets and
  market closures scope through their match. The member/player primary
  keys widened from `(user_id)` to `(league_id, user_id)` in a
  pg_constraint-guarded do-block (runs once, skips itself after).
- **Migration:** the old single league becomes league 1. Its name is
  carried from `league_meta` exactly once (schema_steps-guarded, so a
  later rename is never overwritten on restart); `league_meta` is
  legacy now and nothing reads it. All pre-existing rows default to
  league 1. If an account named **@DFPP** exists, it is seeded as
  league 1's operator (insert-select, on conflict do nothing).
- **Public viewing (the privacy rule, stated plainly):** a league is
  PUBLIC by default — any signed-in account can open the Sports tab,
  browse the directory, and view a public league's games, tournaments,
  standings and player stats. An operator can flip the league PRIVATE
  at any time: then it vanishes from the directory for non-members and
  every read answers with the old data-free denial ("This league is
  private…"), page and API alike. The family league starts public;
  cole can flip it.
- **Participation stays per-league:** playing, voting and wagering
  need membership in THAT league (allowlist + affiliation, unchanged),
  except where the outsider-betting toggle says otherwise (below).
- **Commissioner is now per-league** (`league-math.isLeagueCommissioner`):
  root @a and instance admins run every league; an account with the
  **league role** runs exactly the leagues where it is on the
  **operator list** (`league_operators`). The rule is conjunctive —
  role without listing is nothing, listing without the role is
  nothing. Operators are managed per league in League settings.
- **Creating a new league** is root/admin only (the Sports directory
  shows the form to them alone); the creator is recorded as the new
  league's first operator and its built-in vote types are seeded.

## The Sports tab is a directory

`/sports` is now a league directory: leagues grouped by sport, each
card with sport, name, bio snippet, player count, games played, live
count, and the latest finished tournament with its champion.
"Your leagues" (member/player/operator/commissioner) surfaces first.
Private leagues appear only for their own people. A league's home is
`/sports/league/<id>`; match and tournament URLs are unchanged (the
league is read off the row), player profiles are
`/sports/league/<id>/player/<handle>` with the bare
`/sports/player/<handle>` route kept, resolving to the player's first
league.

## Per-league settings (League settings tab, operators only)

- **Sport type:** presets + custom. Only Ping Pong is a preset
  (🏓, best of 5, games to 11); any other name is a custom sport with
  the same generic format defaults. The sport drives the header
  emoji/name, the league title (a league still carrying its
  sport-derived default name — `Family <Sport> League` — is renamed
  with the sport; a hand-renamed league keeps its name), the
  match-post title emoji, and match/tournament creation defaults.
  Nothing in the UI hard-codes "ping pong" except the preset itself.
- **Bio:** the league's about text. **No character limit** (cole,
  Dec 13, 19:53): the setBio action stores the text whole — no slice,
  no length check; the column is plain `text`. Other fields keep
  their caps.
- **Visibility toggle** (public/private, above).
- **Outsider betting toggle** (default OFF): on a PUBLIC league, any
  signed-in account may place bets (normal escrow/settlement). Off =
  members only. A private league never takes outsider bets regardless
  — enforced server-side in placeBet, which re-derives the league from
  the match and checks `member || (public && outsiderBetting)`.
- **Biggest-bets toggle** (default OFF): when on, the league's public
  pages and the Betting tab carry a "Biggest bets" list (bettor,
  market, side, amount, status; top 10 by amount). When off, public
  views stay aggregate-only. Turning it on makes bettor identities and
  stakes public for that league — the operator's explicit call.

## Public betting, Kalshi-style

- A public league's markets are publicly viewable in aggregate: the
  question, both sides, **implied probability** per side, total pool
  as volume, and market state. Bettor identities/stakes are never in
  the aggregate payload (pools are computed from amounts grouped by
  side; the bettor leaderboard is members-only even in public
  leagues, and a player's betting record is visible only to the
  player and league members). Private leagues' betting is hidden
  entirely — the visibility toggle governs betting too.
- **Implied % conversion:** a side's percentage is its share of the
  pool (`side stake / total pool × 100`), rounded by largest
  remainder so the sides sum to exactly 100 (`league-math.impliedPercents`).
  Before any money is in, the winner market shows the **opening
  line**: the ladder-seeded odds expressed as a percentage split of
  the seeds' strengths (`seedPercents`), labelled "opening line" in
  the UI. Decimal odds are still in the payload for the match page.
- **Layout:** market cards on the Betting tab and on a league's
  Betting tab (in /sports) and match pages: question phrased as a
  question ("Will @dad beat @cole?"), headline number = the leading
  side's implied %, both sides priced as % with bars, volume in
  Equicoins (the pages' existing $ formatting), state/result chips.
  Non-members on a public league see the same cards read-only, with a
  members-only note where the bet button would be.
- A probability-over-time sparkline was considered and **skipped**:
  bet timestamps exist, but the chart wasn't worth the package risk;
  noted here per the brief.

## Betting controls (Betting tab → League controls, operators only)

- Every control is server-side commissioner-checked against the
  match's league (`marketClose`/`marketOpen`/`marketVoid`, the
  `controls` payload, and the shared custom-market functions).
- Create a custom market on any match straight from the tab (pick
  match, question, sides, optional auto-settle) — no match-page trip.
- Close/reopen betting per match (all markets: `league_matches.betting_closed`)
  or per market (`league_market_closures`, keys `winner` / `prop:<key>`
  / `custom:<id>`); void a market (open stakes refunded, market
  closed); settle manual custom markets on finished matches.
- Overview: open money total, per-market pools, and who bet what
  (bettor, market, side, amount, status, payout) — members'-eyes data
  that only reaches commissioners here.
- **No tournament required — verified, not assumed:** winner pools and
  props were already implicit per scheduled match in `poolsForMatch`
  (nothing in pool creation, placement or settlement references
  `tournament_id`); placeBet now additionally enforces the closure
  state per market. A standalone league-created game takes the full
  market set, and the Betting tab lists standalone and tournament
  matches together.

## Votes are data; awards can have pictures

- **Custom vote types:** `league_vote_defs` per league; MVP and Best
  Trash Talk are seeded built-ins (league 1 via schema, new leagues at
  creation). Operators create types (title → slug key, collisions get
  `_2`, `_3`…), open/close windows against any def; members vote once,
  changeable until close; tallies hidden until close; at close the
  winner gets the award under the def's title in their trophy case.
  The old `league_vote_windows.award` check constraint is dropped
  (guarded) — the def table is the list now.
- **Award pictures:** an operator uploads a picture per award
  definition (raw-body POST to `/sports/api/awardImage/<defId>`,
  CSRF-checked like the JSON API, commissioner-checked against the
  def's league). Constraints mirror branding.ts: PNG/JPEG/WebP magic
  bytes, raster only, 2 MB cap; bytes live in the def row
  (`image_data bytea`). Served at `/public/league-award/<defId>` by an
  exact route in server.ts placed above the /public/ folder handler —
  the godmode-badge lesson (the folder handler rejects extensionless
  names). Instances reference the definition, so replacing a picture
  updates the trophy case, award lists and announcements everywhere;
  the emoji glyph remains the fallback.

## Tabs, strip, avatars, colors, stat lines

- **Tab redesign:** /sports league view tabs — Dashboard, Matches,
  Players, Tournaments, Awards & Prizes, Votes, Betting, League
  settings (operators only, hidden otherwise) — and /betting tabs —
  Open markets, My Bets, Leaderboard, League controls (operators
  only). Tab state is the URL hash, with a hashchange listener, the
  way admin.html routes. Admin-console patterns reused: the pill tab
  bar with the active tab filled (admin's `data-tab` button groups),
  section `.box` panels, `.table`-style th/td tables, pill chips, and
  the toast. The Home link sits in a header bar on both pages,
  mirroring perks.html's `← Back to {{instance}}` → /home pattern (the
  other consoles have no home route; the league pages now do:
  `← Home` → /home, next to Sports/Betting links).
- **Score/bet strip:** slim strip at the top of /sports league pages
  and /betting: live games with current score, next fixtures, and the
  biggest open pool, linking to match pages. **Pages-only, decided:**
  a home-timeline strip for members was NOT built — tidy.ts injects
  CSS/JS into X's client, and bolting a data-fed strip onto the
  timeline risks breaking the client for everyone (and can't be
  verified in this sandbox); the strip ships where it can be checked,
  on the league's own pages. Non-members never see a private league's
  strip (the data rides the per-league payloads, which are gated).
- **Avatars:** player profile pictures (existing `avatar_url`)
  face-off style on game rows, strip, dashboard, bracket and seeds;
  doubles show both partners.
- **Player colors:** hex on the player record (`league_players.color`),
  set by the player in their profile editor or by the league in
  settings; validated server-side (`isHexColor`); distinct roster
  defaults by joining order. Used as the accent (border/bar/button
  tint — never body-text background) in the scorekeeper buttons, the
  strip/scorebug side, match cards, bracket entries and the tale of
  the tape. Doubles partners keep their own colors.
- **Player stat line (X-style), all derived:** matches W/L and win %,
  games W/L, points for/against, average points per game, point
  differential, current and longest streaks, tournament history
  (entries, titles, finals, best finish per event), and a game-by-game
  recent log (`league-math.playerStats`). Singles and doubles lines
  stay separate; the doubles line aggregates the player's team
  standings. Public within the instance as league stats; the player's
  betting record and profile editing stay owner/member-only.
- **Tournament descriptions:** plain text on the tournament
  (set at creation, editable after via `tournamentEdit`), shown in
  the bracket header and the league's tournament list; 2000-char cap,
  escaped like all user text here. (The uncapped field is the league
  bio, not this.)

## Tests

- `bun run test:unit` — **453 pass / 6 skip / 2 fail** against the
  439 / 6 / 2 league-role baseline (+14, zero regressions; the 2 fails
  are the same pre-existing oauth network timeouts). New coverage in
  `scripts/test-league.ts`: the per-league commissioner matrix
  (role×operator, moderator excluded), public/private view rule,
  two-league standings separation at the math level, sport presets,
  vote-key slugs, color validation/defaults, market keys + open-state
  matrix, implied % summing to 100 and the opening line favouring the
  higher seed, the full stat line (points/average/differential/
  streaks/recent log), the award image path, and source checks pinning
  the new wiring (home links on both pages, sport-driven title,
  placeBet's outsider gate, commissioner-gated controls, bio stored
  without a slice, schema toggles defaulting off). The league-role
  source check was re-pinned to the isLeagueCommissioner wiring.
- Inline-script parse checks on sports.html, betting.html and
  admin.html pass; `bun build src/server.ts --target=bun` passes.
- NOT runtime-tested: no live Postgres/Docker in this sandbox. The
  DB-level behaviours the brief asked tests for (two leagues
  coexisting in one database, a non-member betting in league B being
  refused while viewing its stats, the private toggle hiding a league
  from a live directory query, an outsider bet landing when the toggle
  is on) are enforced by construction — every query is league-scoped
  and every action re-checks that league's access — and are pinned at
  the pure-function level above; they were not executed against a
  database here. First live run is the NAS install; watch: schema
  migration on the existing league tables, @DFPP operating league 1,
  and one outsider-bet attempt with the toggle off and on.

## Verification of the test-run (Dec 13, multi-league package)

- Update script test-run in a throwaway worktree at `064f1f1` (the
  pre-build HEAD an install applies onto, node_modules symlinked in):
  exit 0, bundle + parse checks passed (10 inline scripts), all 22
  payload files byte-identical to HEAD `3b846b0`, NEW-FILES.txt empty
  (sports.html and betting.html already exist at the base), and the 22
  old files were backed up under `backups/league-role-<timestamp>/`.
  Package: `update-cluck-league-role.sh`, 1,433,012 bytes — one
  package in `~/workspace/your_files/cluck-league-role/`, under the
  10 MB upload cap. The rollback block is the established per-file
  pattern and was not force-triggered.

## League account bio over 160 (Dec 13, league-bio fix)

Cole, setting @DFPP's profile bio: "it wont let me make a bio over 160."
The league ENTITY's bio was already uncapped (`setBio` in league.ts);
the cap he hit is the ACCOUNT profile bio in `updateProfileText`
(src/rest.ts), which allowed 160 for everyone except godmode viewers
(`isLocalSuperadminViewer` → 100_000). When cole said "make leagues bio
size infinite," this is the bio he meant.

- **Server** (src/rest.ts, src/staff-permissions.ts): the bio limit is
  now `bioLimitFor(viewer.role, noLimits)` — godmode's 100_000 for
  godmode viewers (unchanged) and for accounts with the league role;
  160 for everyone else, staff roles included. Scoped to the bio only:
  a league account's name, location and website keep the ordinary caps
  (location 30, website 100 still keyed on the godmode flag alone).
  `bioLimitFor`, `BIO_LIMIT` and `BIO_LIMIT_RAISED` live in
  staff-permissions.ts next to the other role rules.
- **Client finding — the dialog DOES cap, and only through the DOM.**
  Checked against the pinned client build (fetched fresh into a
  throwaway worktree, build aae434cee7a3; `bundle.SettingsProfile`):
  the profile form renders the bio as
  `maxLength:160, multiline:!0, name:"description"`, and the shared
  text-input component forwards `maxLength` straight onto the DOM
  textarea. Nothing else enforces it: `_handleChangeDescription` stores
  `e.currentTarget.value` whole (no slicing), and `_handleSubmit`
  validates only the birthdate. So the browser's own maxlength
  attribute was the whole client-side gate.
- **Client fix** (src/tidy.ts, src/shell.ts): `tidyData` gains a
  `leagueBio` flag (shell passes `user?.role === "league"`), and
  TIDY_SCRIPT — only when the flag is set — lifts any
  `textarea[name="description"]` to `maxLength` 100000 as the tidy
  observer runs. That covers typing and pasting, in the settings form
  and anywhere else the editor renders. Non-league viewers get the
  untouched dialog (and the server would refuse them anyway).
- **Tests** (`scripts/test-league-bio.ts`, +10): `bioLimitFor` for
  every role × godmode combination; `updateProfileText` itself —
  a league viewer's 500-char bio passes the gate, a normal account and
  moderator/support/admin accounts still get "description is limited
  to 160 characters.", godmode's 500-char bio still passes, exactly
  160 still passes, and a league account's over-long location/website
  are still refused (rejection paths return before any database write,
  so they run in the no-database unit suite; an accepted bio proceeds
  to the write, which is where the suite stops it). Source pins hold
  the rest.ts wiring and the tidy/shell flag path. Full suite:
  **463 pass / 6 skip / 2 fail** against the 453 / 6 / 2 baseline —
  +10, zero regressions (the 2 fails are the pre-existing oauth
  network timeouts).
- **Package:** `update-cluck-league-bio.sh` in
  `~/workspace/your_files/cluck-league-bio/` (payload: src/rest.ts,
  src/staff-permissions.ts, src/tidy.ts, src/shell.ts), with the
  established checks plus a parse of TIDY_SCRIPT itself.

## Verification Builder: gifted checkmarks (Dec 14)

Cole: "build something for godmode that is a verification builder
with this style of badge that can gift other users checkmark accounts
(like a teal checkmark, also let them decide what is said here as an
example: This account is Premium because it's an affiliate of @DFPP
on Cluck!). It can gift any user a checkmark for any reason, make it
the X style checkmarks and add a color picker." Commit `0e90160`.

- **The power** (src/superadmins.ts): new registry key
  `verification_builder` ("Verification Builder (gift custom
  checkmarks)"), added to ROOT_DEFAULT_POWERS next to `avatar_gift` —
  root-scoped by default, openable to members from the Permissions
  tab; the root holds it by the floor, as always. Portal actions
  `builderList` / `builderGrant` / `builderRevoke` are mapped to it
  in POWER_OF (src/godmode.ts), and every change writes an audit row.
  The root account is refused as a target (it already has every mark).
- **Storage** (src/schema.sql): new table `builder_badges` — user_id
  PK (one badge per account; granting again upserts), color (hex
  check), label (1–200 chars), granted_by, timestamps. The name is
  NOT `custom_badges`: that table already exists and means the image
  badges worn after a name. Validators `cleanBuilderColor` /
  `cleanBuilderLabel` live in godmode.ts and mirror the SQL checks.
- **How it reaches the client** (src/users.ts, src/model.ts):
  userCols gains a subquery that rides the badge onto every user
  object as `builder_badge`, through the same path as the other badge
  data. model.ts: `isVerified` counts a builder badge on its own (so
  the client draws its seal in posts, profiles, lists, hover cards —
  everywhere a checkmark renders), `verifiedSince` takes the gift
  date, and `verificationInfo` returns the granter's own text as the
  whole sheet (no stock line, no "Learn more" appended), with
  @handles in the text linked like the affiliate line links the
  organisation. Display precedence: the builder badge's colour and
  text win over the account's own verified_type story; the underlying
  verified_type itself is untouched, and accounts without a builder
  badge serialize exactly as before.
- **The colour** (src/badges.ts): the client draws the seal in its
  own blue or gold; the colour travels through the existing badges
  endpoint as a `custom` field, and BADGES_SCRIPT repaints the seal
  (color + path fill, !important) wherever it draws the extras, with
  the stale-repaint cleanup in forget() following the translator
  globe's pattern. An account whose ONLY mark is a builder badge now
  also gets an endpoint entry (previously the endpoint only answered
  for accounts with extra badges, a gold globe, or hidden labels).
- **The tab** (src/godmode-console.html): "Verification Builder" in
  the portal nav. Grant/edit form (handle, colour picker + hex field
  kept in sync, label up to 200 chars, live preview with the X seal
  filled in the chosen colour), then the list of granted badges with
  edit and revoke. No holder-side surface: the gifted account just
  wears it; /account/perks is untouched.
- **Tests:** full suite **470 pass / 6 skip / 2 fail** against the
  463 / 6 / 2 baseline — +7, zero regressions (the 2 fails are the
  pre-existing oauth network tests). New: test-checkmarks.ts gains
  builder-alone-verified, sheet-text-with-linked-handles, and
  precedence-over-affiliate cases; test-verification-builder.ts pins
  the colour/label validators (hex normalisation, the 200-char cap
  counted in characters, not bytes).
- **Package:** `update-cluck-verification-builder.sh` in
  `~/workspace/your_files/cluck-verification-builder/` (830,590
  bytes, under the 10 MB upload cap), README.txt alongside. Payload
  base is `6461905` — the range `6461905..0e90160` minus
  BUILD-REPORT.md — chosen deliberately: HEAD already contained the
  league-bio fix (commits 4bc14bc + e5fe549), but its standalone
  package was never a confirmed install (cole: "wrap that in the
  next build we do"), so this package's 15 full-file payloads include
  the four bio-fix files (src/rest.ts, src/staff-permissions.ts,
  src/shell.ts, src/tidy.ts) alongside the builder's files, and the
  README says the bio fix rides along. The word "godmode" appears in
  neither the README nor the installer's prose (payload file names
  aside).
- **Not proven here:** the seal repaint against the real client (the
  client build is pinned and fetched per instance; the repaint follows
  the translator-globe precedent but only a live page proves the
  client's seal takes the fill), and the DB behaviours (grant upsert,
  revoke, the sheet on a real profile) — schema and queries follow
  codebase conventions and the bundle builds, but nothing ran against
  a live Postgres. First live check after install: grant a badge to a
  test account, hard-refresh, confirm the coloured seal in a post and
  on the profile, tap it for the sheet text, then revoke and confirm
  the account is back to its old state.

## Verification of the test-run (Dec 14, verification-builder package)

- Update script test-run in a throwaway worktree at `6461905` (the
  payload base an install applies onto, node_modules symlinked in):
  exit 0, bundle check passed, parse check passed (12 scripts: the 10
  console pages' inline scripts plus the badges and tidy page
  scripts), all 15 payload files byte-identical to HEAD `0e90160`,
  NEW-FILES.txt lists exactly the two files the base lacks
  (scripts/test-league-bio.ts, scripts/test-verification-builder.ts),
  and the 13 pre-existing files were backed up under
  `backups/verification-builder-<timestamp>/`.
- The rollback path was exercised for real on the first attempt: a
  double-escaped regex in the generated parse-check script failed the
  check, the installer restored the old files by itself and exited 1,
  and the worktree came back clean. The generator was fixed (the
  parse-check source is now embedded from a real file instead of an
  escaped string) and the rerun above is with the shipped package.

## Verification of the test-run (Dec 13, league-bio package)

- Update script test-run in a throwaway worktree at `6461905` (the
  pre-build HEAD an install applies onto, node_modules symlinked in):
  exit 0, bundle check passed, parse check passed (11 scripts: the 10
  console pages' inline scripts plus TIDY_SCRIPT itself, which this
  package parses as an extra guard), all 4 payload files
  byte-identical to HEAD `4bc14bc`, NEW-FILES.txt empty (all four
  files exist at the base), and the 4 old files were backed up under
  `backups/league-bio-<timestamp>/`. Package:
  `update-cluck-league-bio.sh`, 227,335 bytes — one package in
  `~/workspace/your_files/cluck-league-bio/`, under the 10 MB upload
  cap. The rollback block is the established per-file pattern and was
  not force-triggered.
- First live check after the NAS install: sign in as @DFPP, edit the
  profile, paste a bio over 160 characters and save; then confirm a
  normal account's editor still stops at 160.

## Gifted-checkmark colour fix, badge extras, custom events, Instance Pulse fix (Dec 14)

Four deliveries in one package (payload = the diff from the
Verification Builder HEAD `03b6935` to this build's HEAD), because
they landed together: commits `f73378a` (colour fix), `e995b28`
(extras), `3dcf86a` (custom events), `b503cb1` (pulse).

### The flicker and the blue sheet seal — root cause

The gifted seal had two painters on two clocks, and one surface no
painter reached:

- The theme script's `paintChecks` (src/themes/client.ts) runs on a
  ~150 ms tick and paints every `svg[data-testid="icon-verified"]`
  the viewer's accent colour — the default blue `#1d9bf0` resolves
  even with no custom theme, so this fired for every viewer. It never
  skipped seals the badges script had stamped `data-xitter-custom`.
- The badges script (src/badges.ts) repainted gifted seals the gift
  colour behind a 120 ms debounce, and its MutationObserver watched
  only childList/characterData — a client re-render that merely reset
  a seal's inline styles (no node changes) went unnoticed until some
  unrelated change triggered a scan.
- The verification sheet's seal lives in the modal layer (`#layers`),
  outside every container the badges scan walks, so nothing ever
  painted it; the theme script's blue won there permanently.

### The fix

- `paintChecks` now skips any seal carrying `data-xitter-custom`
  (the same shape as its existing keptCheck skip for gold/grey
  seals). The badges script is the gifted seal's only painter.
- The badges script paints through a value-guarded `paintSeal`: it
  writes color/fill only when they differ, so a repair pass can't
  loop on its own mutations. The observer now also watches `style`
  attribute changes; every mutation callback first runs a synchronous
  repair pass over all stamped seals (a microtask — before the
  browser paints, so a client style-reset never reaches the screen),
  and full scans are scheduled on requestAnimationFrame instead of
  the 120 ms timer.
- The sheet: a capture-phase click listener records whose seal was
  tapped (the account of the enclosing name box); a new sheet pass
  paints loose seals inside `#layers`/`[role="dialog"]` for that
  account, falling back to the profile path's account on profile
  pages, and queues the badges fetch when the account is unknown.
- Surfaces now carrying the colour: timeline, profile header, user
  cells/lists, hover cards, the side-nav account switcher (all via
  the existing container scan), and the verification sheet (new).
  Non-holders are untouched: no badge, no `custom` payload entry, no
  behaviour change; ordinary blue/gold seals serialize and render
  exactly as before.
- Verified by construction and tests, NOT on a live client — only
  cole's install proves the repaint and the sheet colour in the real
  renderer. First live check: grant a badge to a test account,
  hard-refresh, watch a gifted seal in the timeline (steady, no
  flicker), open its sheet (gift colour, not blue), revoke (original
  check back).

### Badge extras (grant-form checkboxes, stored per badge)

`builder_badges` gains `extras` (jsonb), `gift_paid_cents`,
`gift_paid_at`. The console's grant/edit form gains an Extras
section; the badge list shows the extras and the gift's paid state;
audit rows record the extras and the gift outcome. Revoking deletes
the row — every extra ends with it, except coins already paid.

- LONG BIO: the holder gets the raised bio limit. The badge now
  rides the session viewer too (auth.ts `viewerCols` gained the same
  subquery `userCols` has, extras included), so rest.ts reads
  `viewer.builder_badge?.extras?.bio` into the existing `bioLimitFor`
  call — no new query, and the no-database suite's "rejections never
  touch the DB" contract holds. The tidy editor lift's flag is
  renamed `leagueBio` → `longBio` and is fed by the league role OR
  the badge extra.
- EQUICOIN GIFT: an amount the granter types (parsed with money.ts
  `parseAmount` semantics, stored as cents). Paid once — on the
  insert path of a grant only, never on edit — by the money account
  through `sendMoney` with a per-grant idempotency key. A payment
  that can't go out (money off, no money account, holder IS the
  money account) never blocks the badge; `gift_paid_*` and the audit
  row say what happened.
- RADAR + UPLOAD BOOST: the gates are `canUse`'s keyword caps
  ("radar" in business.ts's saved-search cap; "rate_limits" in
  media.ts's upload caps), and `canUse` is synchronous and
  settings-shaped, so the badge's powers are mirrored into a new
  settings group `builder_powers` (userId → keys) by the grant,
  edit and revoke actions (`syncBuilderPowers`); `canUse`'s
  non-member branch now unions `hasPerk(...) || hasBuilderPower(...)`
  with `BUILDER_POWER_KEYS = ["radar", "rate_limits"]`. The badge row
  stays the source of truth; provenance stays separate from
  `user_perks` (whose key list is cosmetic-only by design), so a
  revoke takes back exactly what the badge gave.
- GLOW SEAL: per-badge (cole corrected a brief central-control
  amendment back to per-badge the same evening). The badges endpoint
  carries `glow: true` on the `custom` payload; the page script sets
  `data-xitter-glow` and a stylesheet animates a drop-shadow pulse in
  the seal's own colour — filter only, never fill, with a
  prefers-reduced-motion off switch, so it cannot reintroduce the
  flicker.
- CUSTOM HASHFLAG — DROPPED, not built: hashflags (src/hashflags.ts)
  are instance-global per hashtag and asset-based (an emoji image or
  Lottie served to everyone via /1.1/hashflags.json); there is no
  per-author rendering path in the client and the spec's text-only
  input has no asset to serve. Inventing a gate would have meant a
  new client rendering system, so the extra was dropped rather than
  faked.

### Custom events (leagues)

Cole's ask, corrected twice the same evening: not match markets —
free-standing joke/prop events ("will X kiss Y"), created by the
league, bet on like the match pools, Kalshi-style in presentation.

- PERMISSIONS, verified end to end first (the fourth addition's
  step 1): root @a and instance admins already run every league —
  `leagueAccess` passes `isRootViewer` separately into
  `resolveAccess`, which grants commissioner before any membership
  check, and admins via `isLeagueCommissioner`; a league-role
  account is commissioner only where it operates; the Betting
  controls tab shows iff the same `access.commissioner` is true, and
  every market action re-checks `needCommissioner` server-side. No
  gap existed at either layer for match markets; the events use the
  identical path. Ordinary members still create nothing.
- MODEL: `league_events` (question, status setup/open/closed/
  settled/void, winner), `league_event_outcomes` (key/label/
  position — outcomes are added over the event's life, so bets name
  the key), `league_event_snapshots` (implied % per outcome + pool
  total). Bets ride `league_bets` with a new `event_id` column and
  `match_id` nullable; side = the outcome key. Settlement pays
  through the existing `poolPayouts`, voiding through
  `refundOutcomes`, pools summarise through `poolSummary`, escrow
  through `debitWallet`/`creditWallet` — no parallel money code.
  Wagering access is the match rule (member, or public league with
  outsider betting on). The schema block sits at the END of
  schema.sql: the tables reference `leagues`, which the file only
  creates in its later multi-league section — the first harness
  migrate from empty caught the forward reference (on the live
  database, where `leagues` exists, it would have applied fine; a
  fresh install would have failed).
- LIFECYCLE: created in setup (no betting; opening needs ≥2
  outcomes), opened by hand, closed/reopened by hand, settled on a
  chosen outcome or voided with full refunds. Outcomes can be added
  in setup, open or closed; after settlement they are fixed. A
  snapshot is recorded when betting opens, on every bet, and when
  an outcome is added while open/closed.
- PRESENTATION (cole's three Kalshi references): the Open markets
  tab is a card grid — matches and events together; each card has
  the title, leading outcomes with multiplier + % pill, the pool,
  and a sparkline where history exists (events only; match markets
  have no snapshot history, so their cards ship clean rather than
  inventing data). An event's page: outcome rows (multiplier + %
  pill, colour-keyed to the chart), the implied-% history chart
  rendered server-side as inline SVG (`eventChartSvg` in
  league-math; All/1D/1H tabs appear only when those windows of the
  recorded history have a line in them), and a bet slip — outcome
  toggles, big amount, quick chips (10/50/100/500/Max), the balance,
  and a live payout-if-right estimate from `estimatePayout`
  (league-math: the settlement split with the new stake counted in
  both totals; unit tests pin it against `poolPayouts` on fixed
  pools). Desktop shows graph + slip side by side; on mobile the
  page is graph-first, tapping an outcome row opens the slip as a
  pay page (outcome preselected, big amount, on-screen keypad,
  slide-to-buy — only a completed slide places the bet, a short one
  snaps back), and back returns to the graph with its state intact.
  Match markets keep their existing inline bet rows on their own
  page — they don't render through the event component, so the
  chart and slip are events-only for now (follow-up, not a second
  chart system).
- PROOF: the unit suite covers the permission composition, outcome
  keys, the estimate against settlement, pool percentages, and the
  chart; the database harness (below) ran the whole lifecycle
  against the real API.

### Instance Pulse — (a) proven and fixed

Cole's symptom: opening the tab "just says something went wrong" —
the action throws. Proven with a scratch PostgreSQL 16 and the real
`godmodeApi`: the pulse action's logins stream joins `login_events`
to `users` and selected a bare `created_at`; both tables have that
column, so Postgres refused the query ("column reference
\"created_at\" is ambiguous") and the portal showed its generic
error. The other four streams qualify their timestamps or read one
table. Fix: the stream selects `e.created_at` (one word). The same
harness then returns 200 with all five streams merged, newest
first.

### Instance Pulse — (b) suspicious, not proven broken

- The audit's prime suspect is CLEARED by the harness run: the pulse
  action's two `sql.array(...)` calls (and unfollowAll's two) use
  the codebase's cast form `sql.array(...)::text[]` and executed
  fine. They are not the bare-after-IN form that broke the FYP.
- Soft spots, noted not fixed: the console paints the river once and
  never refreshes despite the "live river" framing, and the
  per-stream limits (80/40/25/25/40) make the merged river a sample,
  not a complete log. Neither throws; changing either is a product
  call, not a repair.

### Found by the events harness: placeBet's balance deadlock

`placeBet` read the post-bet balance via `balanceOf` on the shared
pool, inside the bet transaction. `balanceOf` first upserts the
wallet (`ensureWallet`); the upsert's speculative insert waits on
the wallet row lock the bet transaction itself holds (debitWallet's
select-for-update) — a cross-connection deadlock that only the 10 s
lock timeout breaks, on every bet. Proven live on the event path
(identical lines); both `placeBet` and `placeEventBet` now read the
balance on the transaction. Whether this ever fired on the NAS is
unknown — the league DB layer had never been live-tested — but at
family scale it would have hit the Christmas tournament's first bet.

### Tests

Unit suite: 498 pass / 6 skip / 2 fail, against the 470/6/2 baseline
(the 2 fails are the pre-existing oauth network tests). New: extras
validation + power mapping (test-verification-builder), a badge
with extras keeping its sheet (test-checkmarks), badge long-bio
gate + rewired tidy/rest pins (test-league-bio), and
test-league-events (permissions, outcome keys, estimate vs
settlement, pool percentages, chart). Database harness (scratch
PostgreSQL 16, migrate from empty): pulse threw before the fix and
returned 200 after; the events run passed all 30 checks (creation
permissions incl. root on a foreign league and a non-operator
league-role denial, setup refusing bets, open/bet/escrow balances,
late outcome with pools untouched, close, settle paying the whole
1100¢ pool to the winning 300¢ stake, void refunding in full, the
market payload carrying the chart, and a match bet landing).

## Verification of the test-run (Dec 14, verification-builder-fix package)

- Update script test-run in a throwaway worktree at `03b6935` (the
  Verification Builder HEAD an install applies onto, node_modules
  symlinked in): exit 0, bundle check passed, parse check passed
  (13 scripts: the 10 console pages' inline scripts plus the badges,
  tidy and theme page scripts), all 19 payload files byte-identical
  to this build's HEAD, NEW-FILES.txt lists exactly the one file the
  base lacks (scripts/test-league-events.ts), and the 18 pre-existing
  files were backed up under
  `backups/verification-builder-fix-<timestamp>/`. Package:
  `update-cluck-verification-builder-fix.sh`, 1,139,395 bytes — in
  `~/workspace/your_files/cluck-verification-builder/`, under the
  10 MB upload cap.
- Database verification (scratch PostgreSQL 16, local, thrown away):
  migrate from empty (this caught the schema forward reference and
  the placeBet deadlock before either shipped), the pulse harness
  (threw before, 200 after), and the events harness (30/30 checks —
  see the entry above). None of this ran on the NAS; the live checks
  are cole's: after the rebuild, (1) a gifted seal holds its colour
  in the timeline and its sheet shows the gift colour, (2) a badge
  granted with extras shows them in the list and the coin gift lands
  once, (3) Instance Pulse opens with its river, (4) a custom event
  can be created in setup, opened, bet on, and settled, and a match
  bet lands without a ten-second stall.

## Betting tab crash hotfix, prop-market deletion, auto-props toggle (Dec 14)

One package (commit `f09343f`, payload = the diff from `81ebe43`):
the crash fix cole hit minutes after installing the fix package,
plus two league features he asked for in the same breath.

### The crash — root cause

Live on the Betting tab: "Cannot read properties of undefined
(reading 'per')". The object is the match card in the markets grid
(`tabMarkets` → `matchCard` in src/betting.html); the state is ANY
league with a scheduled match; the payload path is
`bettingData` → `matches[].pools.winner`.

`poolsForMatch` sends the winner pool itself as `pools.winner`
(`{ total, seeded, per, open }`) — and every other reader honours
that: the match page's `poolsCards` passes `pool: pools.winner`,
the Sports page's match view does the same, the controls tab hands
`x.pools.winner` to `marketRow` as the pool. The card grid was the
one place written as if the winner arrived wrapped: it read
`pools.winner.pool.per` (and `.pool.total` for the footer).
`pools.winner.pool` is undefined, so the first match card threw and
the grid — the Betting tab's home view — never rendered.

The suspected setup-state custom event is cleared by the audit:
`shapeEvent` attaches `poolSummary(...)` in every lifecycle state
(setup included — zero bets and zero outcomes summarise to
`{ total: 0, seeded: false, per: [] }`), and `controlsData`'s events
do the same. No server payload was missing a pool; the one wrong
dereference was the whole bug.

### The fix, both sides

- Client: `matchCard` reads `pools.winner` as the pool it is. Every
  other pool read on src/betting.html and src/sports.html is
  defensive now — `(o.pool && o.pool.per) || []`,
  `(ev.pool && ev.pool.total) || 0`, the same shape throughout
  (market cards, event card/page/slip, controls rows) — so a single
  malformed entry degrades to an empty market instead of taking the
  tab down.
- Server: league.ts gains `emptyPool()` (`poolSummary([], [])`),
  `ensurePool` (fills a missing `.pool` on market/event objects) and
  `ensurePools` (the same for a match's three families; the winner
  entry IS the pool, so it is checked for the pool's own fields).
  Applied at the assembly points — `poolsForMatch`'s return,
  `shapeEvent`, `controlsData`'s events — so the contract "every
  market object carries a pool" is enforced where payloads are
  built, not just hoped for. Pools that exist are returned
  untouched: no pool math or displayed number changes anywhere.

### Prop-market deletion (League controls)

Props are definitions (league-math's PROPS), synthesised per match
by `poolsForMatch`; their per-match record is the new
`league_market_removals` table (mirrors `league_market_closures`).
A removal row makes the prop absent from every payload — match
page, league page, controls, betting data — not closed, not voided.

- New betting API action `marketDelete`, same permission path as
  `marketVoid` (getMatch + the match's league commissioner check).
  It refuses the winner market and non-prop keys outright.
- In the transaction (match row locked): it counts EVERY bet ever
  placed on that prop for that match; any bet at all refuses with
  "That market already has bets on it — void it instead to refund
  them. Only a market with no bets can be deleted." Zero bets: the
  removal row is inserted and any closure row for the market is
  cleaned up. Audit `league_market_delete`.
- `placeBet` refuses a prop the league deleted ("That market has
  been deleted by the league."), so an invisible market can't take
  money through the API either.
- Client: prop rows in the controls tab gain a Delete button next
  to Close/Void (`data-mdelete`, wired like `data-mvoid`).

### Auto-props league toggle

Cole's Dec 13 league settings gain a sibling: `leagues.auto_props`
(default true — existing behaviour). Because props are synthesised
at read time, a read-time gate would have stripped props from
existing matches on flip, which cole's spec forbids; instead
`createMatchTx` reads the league's flag once and stamps it onto
the match as `league_matches.props_enabled`, and `poolsForMatch`
offers the three props only where the stamp is on. All match
creation (one-off, rematch, tournament rounds) flows through
`createMatchTx`, so the stamp is universal. `placeBet` also refuses
prop bets on a no-props match ("That market isn't offered on this
match."). The toggle rides the existing settings surface:
`leagueMeta.autoProps`, the `setToggles` action, and a checkbox in
the Sports League settings tab next to outsider betting / biggest
bets.

### Tests

- Unit suite: 506 pass / 6 skip / 2 fail vs the 498/6/2 baseline —
  the 2 fails are the pre-existing oauth network tests in
  test-oauth-metadata.ts. The +8 are scripts/test-league-pools.ts:
  the empty pool's shape, poolSummary's math pinned (totals, odds,
  implied percentages, refunded stakes excluded), and the ensure
  helpers fed a setup-state event and a pool-less match, asserting
  well-formed pools out and untouched numbers for real pools.
- Database harness (scratch PostgreSQL 16, migrate from empty,
  thrown away; scripts/test-league-markets-db.ts, standalone like
  the other DB suites): 11/11 — a fresh match is stamped
  props_enabled and seeds all three props; deleting an empty prop
  removes it from the match payload, controlsData and bettingData;
  a bet on the deleted prop is refused; deleting a prop holding a
  bet is refused pointing at Void, market and bet intact; a
  non-commissioner is denied and the winner market is undeletable;
  the toggle off gives a new match the winner market only, leaves
  the existing match's markets exactly as they were, refuses prop
  bets on the no-props match, and turning it back on restores props
  for later matches.

### Verification of the test-run (Dec 14, betting-pool-fix package)

- Update script test-run in a throwaway worktree at `81ebe43` (the
  HEAD cole's install applies onto, node_modules symlinked in):
  exit 0, bundle check passed, parse check passed (13 scripts: the
  10 console pages' inline scripts plus the badges, tidy and theme
  page scripts), all 6 payload files byte-identical to HEAD
  `f09343f`, NEW-FILES.txt lists exactly the two new test scripts,
  and the 4 pre-existing files were backed up under
  `backups/betting-pool-fix-<timestamp>/`. Package:
  `update-cluck-betting-pool-fix.sh`, 517,015 bytes — in
  `~/workspace/your_files/cluck-verification-builder/`, under the
  10 MB upload cap, alongside README-betting-pool-fix.txt.
- Not proven until cole's live install: the Betting tab rendering
  in the real client, the Delete button's round trip, and the
  settings toggle in the Sports page. First live checks are in the
  README: Betting tab loads with match cards; delete an untouched
  prop from League controls and watch it vanish; the auto-props
  checkbox sits in League settings, starting checked.

## League pots: opening lines, seeding, escrow, cash out, unlimited money (Dec 14)

One package (commit `93239dd`, payload = the diff from `f0dbe24`):
cole's 21:50 asks (opening-line override, dashboard polish, pot
seeding, unlimited-money flag) plus the same evening's additions —
voided-event linger, creator/admin event deletion, mobile Sports /
Betting nav, betting in the money history, the escrow account
decision, the mobile pay-page payout preview, and cash out with the
Your-position panel. Cole's steer over all of it: "just make it work
like Kalshi" — Kalshi's user-facing behaviour decided every open
choice; the plumbing stays parimutuel.

### Opening-line override

`league_matches.line_a` / `line_b` (nullable ints). `cleanLine` in
league-math.ts validates: whole numbers, each 0–100, sum exactly
100. Set at creation (sports.html create form gained A%/B% inputs;
sportsApi `createMatch` validates and passes through `createMatchTx`)
or from League controls (`matchLine` action, betting.html) on a
scheduled match; `clear: true` removes it. `poolsForMatch`'s new
`openingLine()` helper returns the override only while the winner
market holds no bettor stakes and the match is scheduled — then the
pool takes over exactly as before. `matchLine` refuses once any
winner-market bet exists ("Bets are already in on the winner market —
the pool sets the price now."). shapeMatch exposes `line` so the
controls can show and edit it.

### Pot seeding

New table `league_market_seeds` (match_id / event_id nullable FKs
with cascade, `market_key` — 'winner' | 'prop:<key>' |
'custom:<id>' | 'event', seeded_by, amount_cents, status
active/paid/returned, resolved_at). `marketSeed` action
(commissioners, audited as `league_market_seed`): the seed is drawn
from the acting account inside the market's own transaction pattern
— `escrowIn` with idem `seed:<seedId>` — and refused unless the
market is open for betting (winner: `bettingOpenFor`; props/customs:
status open; events: status 'open'). `poolPayouts` gained a `bonus`
parameter: winners split stakes + seed pro-rata (largest-remainder,
as before); when the winning side has no backers the outcomes are
refunds and the bonus is NOT distributed — `resolveSeedsTx` then
returns it to the seeder (`seedback:` transfer) instead of marking
it paid. Voids return seeds in full via `returnSeedsTx`, wired into
match market voids, whole-match refunds, event voids, settlement
unwind, and event deletion. `poolSummary` gained `houseCents`: the
displayed pool total includes active seeds while per-side cents and
percentages stay stake-only (a seed has no side); odds price off the
enlarged total. Controls list each market's seeds ("league seed"
lines) and the "(incl. $X league seed)" total.

### The escrow account (cole's decision: yes)

Inspection finding first: before this build, bets moved NO ledger
rows at all — placeBet debited the wallet silently, settlement
credited silently — which is why payment history showed nothing.
Now all league money routes through a dedicated system account
(`escrowAccount()` in money.ts): screen name `escrow`, name
"Betting escrow", password_hash '!' (the non-login marker; creation
refuses if a real account owns the name), status 'suspended' so it
can never be resolved as a session account. Its wallet is created
at 0 explicitly — `ensureWallet` hands every new wallet the
instance starting balance, which would have broken the invariant
by exactly that grant (the harness caught this: escrow read 600
against 100 of holds). Stakes move bettor → escrow at placement
(idem `bet:<betId>`), escrow → winners at settlement (`payout:`),
escrow → bettors at void (`refund:`), seeds in/out as `seed:` /
`seedback:`. Locking follows the placeBet deadlock lesson: in every
flow the bettor/seeder wallet row locks before the escrow row, and
balances are read on the transaction only. The invariant — escrow
balance = Σ open stakes + Σ active seeds — is asserted at 12 points
in the DB harness. `escrowAccountId()` (non-creating) lets the
economy summary and the Money Console's richest list exclude it,
the way they already exclude @money; its balance stays IN the
circulation totals (it is real coins in transit, unlike @money's).

### Betting in the money history

`betTransferStates(transferIds)` (league.ts) derives each league
transfer's state LIVE from the bet/seed rows — never a stored label:
a `bet:` transfer reads open / won / lost / refunded / cashed from
its bet row, `payout:` / `refund:` are terminal kinds, `seed:` /
`seedback:` read the seed's status, `cashout:` carries the position's
total stake. Three surfaces annotate from it: the Equicoins page
activity feed (money-page.ts — HOLD while live, then "Bet won ·
returned $X" style resolutions), the Money Console account history,
and the Ads billing history (both consoles.ts, rendered as a pill in
money-console.html / ads-console.html). The entries only annotate
the single escrow movement, so a history total still reconciles
with balance + outstanding holds; the harness pins balance deltas
at every step (stake leaves once, payout lands once, void restores
exactly).

### Unlimited-money flag

`users.unlimited_money` generalises the @money special case rather
than forking it: `hasUnlimitedMoney(userId, db)` = the flag OR
isMoneyAccount, and `sendMoney` / `debitWallet` consult it (an
unlimited account skips both the balance check and the debit —
money_wallets has a balance ≥ 0 CHECK, so skipping the debit is the
only shape that works; credits still land normally). Admin console:
`setUnlimitedMoney` action (Accounts permission group, audited as
`set_unlimited_money`), a "Unlimited money" checkbox in the user
page's Access box beside Never-sensitive. Money Console's account
view now reports `unlimited` from the same helper. @DFPP ships
flagged via a schema_steps-guarded block (`dfpp_unlimited_money`):
it fires once, when the step first runs with a @DFPP present, so an
admin's later toggle survives restarts — the harness proves both
directions (delete step → migrate → flagged; unflag → migrate →
still unflagged).

### Cash out

Bets snapshot their side's implied % at placement
(`league_bets.entry_pct`): the pool's % if money is down, else the
opening line (override, ladder split, or 100 ÷ sides for events).
Price (league-math `cashOutPrice`): stake × (current % ÷ blended
entry %), blended = stake-weighted entry across the position
(`blendedEntryPct`), capped at stake × current odds (the win
payout), floored at 0. Pure parimutuel EV is always the stake, so
the counterparty is the league: `cashOutTx` credits the bettor from
the house and reassigns the bets (`bettor_id` → house,
`cashed_out_from`, `cash_out_cents` spread pro-rata, `cashed_out_at`)
in one transaction; escrow is untouched (the stake stays held, only
ownership moves), so the invariant holds. House choice: the @money
feed account when the instance has one, else the league's first
operator — on cole's instance that's @DFPP either way it resolves
in practice (no feed account is configured, so the operator path is
what runs). A later void refunds the CURRENT owner (the house);
settlement pays the house. Refused once betting closes, settles or
voids. The Your-position panel (betting.html match + event pages,
sports.html match page) shows staked per outcome, current %,
cash-out value and +/−, with the button in cole's format: "Cash
Out, +$12.34" / "Cash Out, −$5.00". Money history shows the
`cashout:` transfer with the position's stake, labelled "Cash out —
<market>" with the +/− on the Equicoins page.

### Event lifecycle

`league_events.voided_at` is stamped by the void path;
`bettingData` filters out events voided over an hour ago at read
time (falling back to settled_at for pre-existing voids). Settled
events are unaffected. controlsData deliberately does NOT filter —
commissioners keep the delete path for vanished events. Deletion
(`eventDelete`, audited): creator OR root/admin only — a league
operator who didn't create the event is refused, which the harness
pins. In one transaction: open/closed events refund every stake and
return every seed through the void helpers first, then the row is
deleted (bets and seeds cascade); setup/settled/void events just
delete. The Delete button shows on the event page and in controls
exactly when the payload's `canDelete` says the viewer qualifies.

### Mobile nav and dashboard polish

tidy.ts: Sports and Betting moved from `where: "both"` to
`where: "nav"` — they were duplicated across the More menu and the
settings rows but absent from the one surface phone users navigate
by. Surfaces gained: the tidy-injected sidebar (desktop) and the
mobile drawer, both fed by navLinks(). Surfaces unchanged: the
legacy shell menu already includes nav entries, so the old client
keeps them; nothing is duplicated anywhere now. Betting cards
(betting.html): 264px-min grid, larger padding/radius, hover lift,
a 30px leading-% headline on match and event cards, outcome rows
aligned label / multiplier / % pill, hairline footer, sparklines
capped to card width. Presentation only — no data, routing or
click-target changes. The mobile pay-page payout preview was
verified already present: the bet slip's preview line (estimate off
the pool including the bet's own effect) updates on input, keypad
and chip taps and rides inside the slip that becomes the mobile pay
screen, so that steer needed no change.

### Tests

- Unit suite: 521 pass / 6 skip / 2 fail vs the 506/6/2 baseline —
  the 2 fails are the pre-existing oauth network tests in
  test-oauth-metadata.ts. The +15 are scripts/test-league-pots.ts:
  cleanLine accept/refuse pins, lineOdds, poolPayouts with a seed
  (pro-rata split incl. the largest-remainder cent, no-backer
  refund leaving the seed undistributed, bonus 0 = old behaviour),
  poolSummary houseCents (total and odds lift, stakes and % don't),
  and the cash-out price pins (36→64 raw 1.78×, the win-payout cap
  binding at 1.5625×, 64→36 at 0.5625×, unmoved line returns the
  stake, blended entry weighting). scripts/test-league-pools.ts
  expectations gained the pool's new houseCents field.
- Database harness (scratch PostgreSQL 16, migrate from empty,
  thrown away; scripts/test-league-pots-db.ts): 44/44 — the DFPP
  schema-step grant and its non-reapplication; line create /
  display / change / clear-to-ladder / refuse-after-bet; unlimited
  seeding beyond balance with no debit; seed + two-sided bets →
  settlement paying stakes + seed pro-rata with the HOLD resolving
  to won/lost + a payout entry; no-winning-backers returning stakes
  and seed; void returning a normal account's seed and stakes; prop
  void; seed-after-close refused; insufficient-balance refused with
  nothing moved; flag on → seed succeeds, flag off → refused again;
  voided event present at +59 min, gone from bettingData at +61,
  still in controlsData; creator deletes, non-creator operator
  refused, admin deletes another's, open-event deletion refunds
  stakes and seed first, settled-event deletion; entry_pct
  snapshots (25 from the override line, 50 mid-pool); the position
  panel's numbers (blended 37.5%, cash-out capped at the 3000¢ win
  payout, +1000¢); cash out crediting once, moving ownership to the
  house, paying the house at settlement, refunding the house on
  void, refused after close; event cash out 500¢ → 670¢. The escrow
  invariant (escrow balance = open stakes + active seeds) is
  asserted after every money-moving step.
- Neighbouring suites re-run against the same scratch database:
  test-league-markets-db.ts 11/11, test-money-api, test-money-move
  and test-money-shop all pass — the escrow rerouting didn't move
  any existing balance behaviour.

### Verification of the test-run (Dec 14, league-pots package)

- Update script test-run in a throwaway worktree at `f0dbe24` (the
  HEAD cole's install applies onto, node_modules symlinked in):
  exit 0, the script's own bundle check passed, parse check passed
  (13 scripts: the 10 console pages' inline scripts plus the
  badges, tidy and theme page scripts), all 19 payload files
  byte-identical to HEAD `93239dd`, NEW-FILES.txt lists exactly the
  two new test scripts, and the 17 pre-existing files were backed
  up under `backups/league-pots-<timestamp>/`. Package:
  `update-cluck-league-pots.sh`, 1,556,790 bytes — in
  `~/workspace/your_files/cluck-verification-builder/`, under the
  10 MB upload cap, alongside README-league-pots.txt.
- Not proven until cole's live install: @DFPP arriving flagged (the
  schema step fires on his existing database, where @DFPP exists —
  the harness proves the mechanism on a scratch one); the escrow
  account's first creation under live traffic; the Your-position
  panel and cash-out round trip in the real client; the HOLD labels
  on the real Equicoins page; Sports/Betting in the phone drawer;
  and the seeded-pool numbers on a live match. First live checks
  are in the README.

## Mobile nav drawer, durable escrow identity, honest empty-side estimate (Dec 19)

One package (commit `07934d3`, payload = the diff from `c990b53`):
three fixes cole hit live the same day — Sports/Betting missing
from the phone's navigation, all league betting refused by the
escrow marker check, and a custom event's empty side previewing a
272589x payout on an $11 bet.

### Mobile nav: the drawer gets the side bar's entries

Root cause, read out of src/tidy.ts: TIDY_SCRIPT's `navLinks()`
injects the `where: "nav"` links by cloning
`a[data-testid="AppTabBar_Profile_Link"]` inside
`header[role="banner"] nav` — the desktop side bar. A phone's
layout has no such bar, the template lookup comes back empty, and
the function silently returns; the league-pots build's claim that
"nav" reached the mobile drawer was never true in the code.

Fix: a sibling `drawerLinks()` in TIDY_SCRIPT, called from `tidy()`
right after `navLinks()`. It finds the drawer's own Profile entry —
an `AppTabBar_Profile_Link` NOT inside the side bar's nav — or,
failing that, a Bookmarks anchor outside the side bar, and clones
the same nav items in before it, reusing the link data, icons and
`leave()` wiring (so /sports and /betting still full-load via
TOPNAV_SCRIPT's TOP list). An entry alone in a row wrapper takes
the wrapper along (the menus' shape), so copies stack as their own
rows. Clones are marked `data-xitter-drawer`; `navLinks`' existing-
entry lookup now ignores drawer-marked copies, so the two paths
can't adopt each other's work, and each drawer gets each entry at
most once no matter how often tidy() runs. The drawer only exists
in the DOM while open; tidy() runs on every mutation, so the
injection lands when it opens and re-lands if the client rebuilds
it. Any unrecognised shape and the function quietly does nothing —
no throw, no half-injected drawer. The stale comment in
`menuLinks()` that claimed the side bar "is the client's drawer on
a phone" was corrected.

### Escrow: identity by recorded id, not by password hash

`escrowAccount()` recognised the league escrow account by
screen_name 'escrow' + `password_hash === "!"`. On the live
instance the account was signed into as (godmode) and its profile
picture changed; a real password hash replaced the "!" at some
point in that life, so the check threw "The @escrow name belongs
to a real account, so league money can't run through it." and
every league money flow stopped.

Fix (src/money.ts, src/settings.ts): a new instance setting,
`escrow_account_id`, records the account's id when it is made or
adopted, and that record is the identity from then on:

- a recorded id whose account is still named escrow IS the escrow
  account, whatever its hash says — the live failure, fixed;
- no record + an account named escrow with hash "!": adopted (id
  recorded, zero wallet ensured) — the migration path for the live
  install once its hash is set back to "!" one time (the README
  carries the one psql command);
- no record + an account named escrow with any other hash: the
  existing refusal, unchanged — a real account is never hijacked;
- no account named escrow: created as before (hash "!", suspended,
  zero wallet), id recorded. The creation path also gained the
  hash check on the re-selected row, so an account that registers
  the name mid-creation is refused rather than adopted.

`escrowAccountId()` (the rankings-exclusion read path) uses the
same identity: recorded id first, then the old name+"!" lookup.
Recording goes through `setSetting`, so it survives restarts via
the settings table and updates the in-memory settings at once; a
record left dangling by a rolled-back creation falls through to
the name rules and re-records, by construction of the lookup
order. Settlement, pools and wallet mechanics are untouched.

### Empty-side payout estimate: say it depends on the pool

`slipPreview` in src/betting.html (the one preview shared by the
desktop slip and the mobile pay page) computed
`(poolTotal + stake) * stake / (side + stake)` unconditionally;
with `side = 0` that returns the whole pool for any stake — the
$11 bet on the empty "Yes" side of a ~$3M pool previewed
"$2,998,481.58 (272589.23x)". With no stakes on the chosen side
the line now reads "Payout if right — no bets on this side yet,
so it depends on the pool at close". Staked sides preview exactly
as before; league-math's `estimatePayout` and all settlement math
are unchanged (the estimate function was always honest math — the
dishonesty was presenting it as a multiplier on an empty side).

### Tests

- Unit suite: 528 pass / 6 skip / 2 fail against the 521/6/2
  baseline (the 2 fails are the pre-existing oauth-metadata ones).
  New: `scripts/test-mobile-nav.ts` (4 tests — drawerLinks
  extracted from TIDY_SCRIPT as shipped and executed against
  linkedom documents: row-wrapped drawer, bare-anchor drawer,
  desktop-only document left alone, Bookmarks fallback template;
  dedupe on a second run asserted) and
  `scripts/test-league-estimate.ts` (3 tests — the shipped
  slipPreview executed with stubbed helpers: the reported empty-
  side case, a staked side's unchanged "$35.75 (3.25x)", empty
  amount).
- New DB harness `scripts/test-league-escrow-db.ts` (scratch
  PostgreSQL 16): 6/6 — fresh creation (marker hash, suspended,
  zero wallet, id recorded and surviving a settings reload);
  recorded id surviving a real password hash, via both
  escrowAccount and escrowAccountId; adoption of an unrecorded
  marker-hash account inside a transaction, the way league flows
  call it; an unrecorded real-hash account refused with the
  existing MoneyError and invisible to escrowAccountId; restoring
  "!" re-adopting the same account.
- Neighbouring suites re-run against the same scratch server:
  test-league-pots-db.ts 44/44 (the escrow invariant — balance =
  open stakes + active seeds — asserted throughout),
  test-league-markets-db.ts 11/11, and test-money-api,
  test-money-move, test-money-shop all pass (each after the
  migrate-first step those suites expect).

### Verification of the test-run (Dec 19, mobile-nav-fix package)

- Update script test-run in a throwaway worktree at `c990b53`
  (the HEAD cole's install applies onto, node_modules symlinked
  in): exit 0, the script's own bundle check passed, parse check
  passed (13 scripts: the 10 console pages' inline scripts plus
  the badges, tidy and theme page scripts), all 7 payload files
  byte-identical to HEAD `07934d3`, NEW-FILES.txt lists exactly
  the three new test scripts, and the 4 pre-existing files were
  backed up under `backups/mobile-nav-fix-<timestamp>/`. A second
  run with the checks forced to fail (no node_modules, no docker)
  rolled back cleanly: exit 1, new files removed, no tracked file
  modified. betting.html's inline script also passes
  `node --check`. Package: `update-cluck-mobile-nav-fix.sh`,
  305,555 bytes — in `~/workspace/your_files/cluck-mobile-nav-fix/`,
  under the 10 MB upload cap, alongside README-mobile-nav-fix.txt.
- Not proven until cole's live install: the drawer entries in the
  real client on his phone (the drawer exists only there — the
  harness proves the injection logic against both known drawer
  shapes, not the live DOM); the adoption round trip on the live
  database after he sets the hash back to "!" once; and the
  empty-side line on the real pay page. First live checks are in
  the README.

---

# The full build goes public — v2.0.0 "Chick" (Dec 23)

On Dec 23 the owner ordered the complete local build published to the
public GitHub repository (autocorrectdev/cluck), superseding the Dec 20
scoping that had kept everything past Business v1 off GitHub. A follow-up
order the same morning scrubbed his personal config from the pushed tree
first (below). Godmode and every feature stayed in, at his word.

## What was pushed

- All 42 local commits from the upstream merge base (520775b) to the
  scrub commit, replayed onto the remote main (which held only v1.0.1)
  through the GitHub Git Database API — blobs, trees, commits preserving
  messages, authors and dates — then the ref moved with force=false.
  Remote tip: 17fc4ff0. Final tree SHA 19980a74, verified identical to
  the local tree before the ref moved.
- Release v2.0.0 "Chick" published on the new main:
  https://github.com/autocorrectdev/cluck/releases/tag/v2.0.0
  (v1.x "Hatch", v2.x "Chick", v3.x "Pullet", v4.x "Full Roost".)

## The scrub (owner's personal config only)

Removed from the pushed tree, replaced with neutral defaults; the
running instance keeps its real config:

- compose.yaml: PUBLIC_ORIGIN no longer hardcodes the owner's NAS
  address — it now comes from the environment with a localhost default.
- scripts/test-godmode-badge.ts: the badge fixture URL uses
  cluck.example.com instead of the owner's host.
- src/schema.sql: league 1 seeds as "League 1" instead of the family's
  league name; src/sports.html's create-league placeholder, the admin
  role help, the Sports nav description and the league header comments
  no longer name the family league. The same phrases were scrubbed from
  every historical commit that introduced them (including the code
  fallback name in the first league commit), so they appear in no
  replayed tree. The README and these notes keep the owner's own
  published wording about the original instance's league.
- Nothing else personal was in the tree to remove: a full scan found no
  personal emails, no tailnet or LAN addresses, no instance-name
  override (the default is upstream's), and no tokens, keys or
  passwords anywhere in the tracked files. .env was never tracked.
- Honest caveat: the NAS address in compose.yaml had already shipped
  publicly with v1.0.1 on Dec 20, so it still exists in those older
  commits on GitHub. This push removed it from every new commit and
  from the current tree; erasing it from the v1.0.1-era history would
  take a separate history rewrite, which was not ordered.

## The update checker (new in this push)

Admin → Cluck updates gains an "Updates from GitHub" box. The server
(src/release-updates.ts) asks GitHub for the latest published release of
autocorrectdev/cluck (CLUCK_RELEASE_REPO overrides), compares its tag
with the running version and caches the answer in
data/cluck-release-update.json. A newer release is shown with its notes
and two choices: "Send this update" (superadmin session required;
audited) runs the panel self-update when this checkout is an allowed
git checkout of the repo, otherwise writes the updater request file the
docker updater service polls — and "Not now" (any admin; audited),
which records the tag as dismissed so it stops being offered until a
newer release ships. Tests: scripts/test-release-updates.ts, 8 checks.
Suite after everything: 536 pass / 6 skip / 2 fail (the 2 fails are the
pre-existing oauth network tests; the full-tree baseline before the
feature was 528 / 6 / 2). package.json version is now 2.0.0.

# League ballots — v2.1.0 "Chick" (Dec 24)

Cole's order, the day before the Christmas tournament: "add voting
where you can't vote for yourself and the league can set a lot of
stuff for it" — plus the follow-up: attach @ tags to each vote and
each option. A vote window is now a ballot. Local commit `45c857b`;
nothing here was deployed to the NAS by this build — the instance
picks it up through the usual update path.

## What a ballot is

The existing vote windows (defs, windows, the def's award at close)
gained the league's settings, all set when the operator opens one
(`voteOpen`, commissioner-gated as before):

- **Candidates**: a list of user ids picked from the league's
  members, validated server-side against `league_members` (at least
  two, all members). No list = every member is a candidate.
- **Results visibility**: `live` (counts, percentages and voter tags
  show while voting runs) or `until_close` (the default, and the old
  behaviour). The league operator always sees results.
- **Auto-close**: an optional `closes_at`. A due ballot settles
  lazily on the next read or vote attempt — the auction lazy-
  settlement pattern, no scheduler — through the same
  `finalizeVoteWindowTx` the commissioner's close button uses, so
  both paths settle identically (and the auto-close is audited).

Schema (idempotent, appended): `league_vote_windows` gains
`candidates jsonb`, `show_results text` (checked 'live' /
'until_close'), `closes_at timestamptz`, `winners jsonb`;
`league_votes` gains `voter_handle text`.

## The rules, enforced server-side

One pure check, `ballotVoteProblem` in league-math.ts, judged in the
`vote` action from loaded rows:

- members only (the action's `member()` gate, plus the check);
- **exactly one vote per member** — a second vote is refused with
  "You've already voted". The old change-my-vote upsert
  (`on conflict … do update`) is gone; the insert is plain and the
  (window_id, voter_id) primary key is the backstop;
- **never for yourself** — choice == voter is refused with "You
  can't vote for yourself.", and the UI marks your own row instead
  of offering a button;
- the choice must be on the ballot (the candidate list, or any
  member when there's no list);
- no voting on a closed ballot or past its auto-close time.

Every vote records the voter's handle next to their id
(`league_votes.voter_handle`, written from the session's
screen_name), so votes are attributable: results list, under each
candidate, the @ tags of everyone who voted for them. Options are
likewise shown by @ (candidate rows carry name + @handle). The
voter-tag query in dashboardData is scoped to the windows this
viewer may see results for (`ballotResultsVisible`) — a hidden
ballot's tags are never in the payload at all.

## Results and ties

Counts and percentages per candidate come from `tallyBallot`.
Closing records the whole winner set on the window: **a tie at the
top stays a tie** — every tied candidate is stored in `winners` and
highlighted as a tied winner, and the def's award goes out only on
a single outright winner. This replaces the old close, which broke
ties silently by earliest vote. (Windows closed before this build
have no `winners`; the payload falls back to the tally for those.)

## UI

The Sports Votes tab is rebuilt: candidate rows (avatar, name, @,
percentage bar, voter @ tags, a per-row Vote button, "✓ Your vote"
on your choice, "That's you — you can't vote for yourself." on your
own row) and an open-a-ballot form for the operator — ballot picker,
candidate checkboxes from the member list (payload `members` now
carries ids), the results-visibility select, and an optional
auto-close datetime. Rows are full-width tap targets; the tournament
is played on phones.

## Verification

- `bun build src/server.ts --target=bun` passes; sports.html's
  inline script parses (Bun.Transpiler).
- `bun run test:unit` — **553 pass / 6 skip / 2 fail**, the 2 fails
  the pre-existing oauth network tests, against the 536 / 6 / 2
  v2.0.0 baseline. New: `scripts/test-league-ballots.ts`, 17 checks —
  the pure rule matrix (self-vote, second vote, non-member, closed /
  past auto-close, off-ballot choice), the visibility rule, tallies
  and honest ties, and source pins (the vote insert carries
  voter_handle and no change-my-vote upsert remains; voteOpen /
  voteClose stay commissioner-gated; the tag query is scoped to
  visible windows; the schema columns; the page's @ tags and
  self-vote note).
- NOT runtime-tested against a live Postgres — as with every league
  build here, the SQL follows the established patterns and is
  bundle/test verified only. First live run is the NAS install;
  watch the first ballot opened and voted on at the tournament.

## The push

The feature commit was replayed onto remote main through the Git
Database API (base: remote tip `51f27807`, tree `5feffd08` — verified
equal to local `2922cdd`'s tree before starting). Replayed code
commit: `95513db8`, tree `98df70df`, verified equal to the local
feature tree. This record commit rides on top the same way, then the
ref moves with force=false. Release **v2.1.0** ("Chick" series)
published on the new main:
https://github.com/autocorrectdev/cluck/releases/tag/v2.1.0
package.json version is now 2.1.0. Scrub: the diff was grepped for
the owner's addresses, domains, emails and family league name before
committing — clean; the new code is generic.
