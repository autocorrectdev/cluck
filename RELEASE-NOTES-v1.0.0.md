# Cluck v1.0.0 — "First Hatch"

The first public release of **Cluck**, a flavor of [Xitter](https://github.com/xittered/xitter).

Cluck is Xitter, seasoned: the same self-hosted social platform — the real X-style client, your own server, your own Postgres — forked and rebuilt around one idea: a small, invite-only community that runs its own corner of the internet and answers to nobody upstream. No federation, no update pings, no phone home. One instance, one community, one address.

## Highlights — what Cluck adds

- **Business accounts.** A business dashboard, a handle marketplace where names are listed, bought and transferred, and an ads console for running promoted posts.
- **Verification Builder.** Badges are built, not just handed out: a colour, a custom label, and per-badge extras — longer bio, Equicoin gifts, radar unlocks, upload boosts, a profile glow — gifted to accounts by staff.
- **Leagues.** A league system for private communities: commissioners and managed accounts, games and schedules, standings, tournaments, handicaps and doubles. Only the league creates games and markets.
- **Betting.** Pool-style (parimutuel) betting on league games — markets, opening lines, seeded pots, cash-out against your share of the pool — with stakes held by a dedicated escrow account ("Holdings") whose balance is always exactly the open stakes plus active seeds. The original Cluck instance runs a family ping pong league on it.
- **Godmode.** A superadmin tier above the admin panel: 51 powers, including the Verification Builder and the Money Console, held by designated godmode accounts — with a single root account above them that outranks every other account on the instance.
- **Invite-only, by design.** Registration stays closed unless an admin invites you. Cluck is built for people who already know each other.

## The base

Everything Xitter does is here and working: posting, replies, quotes, reposts, polls, scheduled threads, media with optional compression, profiles, lists, communities, a ranked For You feed, search and trends, end-to-end encrypted DMs with key backup, Community Notes, Equicoins and the Equicoin shop, a public JSON API and OAuth connected apps, account migration between instances, and a full admin and moderation toolkit. The complete list is in the [README](README.md).

## Getting it running

Docker Compose is the short path:

```sh
git clone https://github.com/autocorrectdev/cluck
cd cluck
docker/env.sh                  # writes .env with fresh secrets; edit PUBLIC_ORIGIN, HOST_PORT, mail keys there
docker compose up -d --build
docker compose exec app bun scripts/create-user.ts <name> <password> "<display name>"
docker compose exec app bun scripts/make-admin.ts <name>
```

`PUBLIC_ORIGIN` is the one address the whole instance answers to — it is printed into links, emails and embeds, and the client rewrites its API calls to it — so set it once, correctly, before the first start.

## Notes

- The reference Cluck instance runs with federation **off**. The federation machinery is in the code for operators who want it; the flavor is in leaving it off.
- Back up the database. The database *is* the instance.
- `client/` — X's own client bundle — is downloaded per instance during setup and is never part of this repository or this release.

## License

Cluck is free software under the **GNU Affero General Public License v3 (AGPL-3.0-only)**, inherited from Xitter. If you run a modified Cluck for other people, you must offer them its source — the signed-out home page links to it. Upstream gets the credit for the foundation; see the [README](README.md) for the full story.
