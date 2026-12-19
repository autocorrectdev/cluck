// The league escrow account's durable identity, against a disposable
// database: the account used to be recognised by its "!" password
// hash alone, so when the live account's hash became a real one (it
// was signed into as and given a password) every league flow refused
// to run — "The @escrow name belongs to a real account". The account
// is now identified by its id, recorded in the instance settings when
// it is made or adopted. Run by hand:
//   DATABASE_URL=<redacted>
//     bun scripts/test-league-escrow-db.ts
// The database name must contain "test" — the script refuses anything
// else, like the other database suites.
import assert from "node:assert/strict";
import { sql, migrate } from "../src/db";
import { loadSettings, setSetting, settings } from "../src/settings";
import { escrowAccount, escrowAccountId, MoneyError } from "../src/money";

const database = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(database.hostname) && /test/.test(database.pathname), "Use a disposable local test database.");

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok ${checks} - ${name}`); };

await migrate();
await loadSettings();

const escrowRow = async () => (await sql`select id::text, password_hash, status from users where lower(screen_name) = 'escrow' and instance is null`)[0];
const escrowBalance = async (id: string) => Number((await sql`select balance_cents::bigint as b from money_wallets where user_id = ${id}::bigint`)[0]?.b ?? -1);
const setHash = async (hash: string) => { await sql`update users set password_hash = ${hash} where lower(screen_name) = 'escrow' and instance is null`; };

// 1. Fresh creation: no account, no record — the account is made as
// before (marker hash, suspended, zero wallet) and its id recorded.
assert.equal(await escrowRow(), undefined);
const id1 = await escrowAccount();
const made = await escrowRow();
assert.equal(made.id, id1);
assert.equal(made.password_hash, "!");
assert.equal(made.status, "suspended");
assert.equal(await escrowBalance(id1), 0);
ok("fresh escrow account made with the marker hash, suspended, zero wallet");
assert.equal(settings().escrow_account_id, id1);
await loadSettings();
assert.equal(settings().escrow_account_id, id1, "the recorded id survives a settings reload");
assert.equal(await escrowAccountId(), id1);
ok("the made account's id is recorded in the instance settings");

// 2. The recorded id survives a password change: the live instance's
// failure. The hash becomes a real one; the account is still escrow.
await setHash("$2b$10$arealpasswordhash");
assert.equal(await escrowAccount(), id1);
assert.equal(await escrowAccountId(), id1);
ok("a real password hash on the recorded account breaks nothing");

// 3. Adoption: an unrecorded account with the marker hash is taken
// as the system account and recorded — inside a transaction, the way
// league flows call it. This is the live install's migration path
// once its hash is restored to "!".
await setHash("!");
await setSetting("escrow_account_id", "");
assert.equal(settings().escrow_account_id, "");
const adopted = await sql.begin(async (tx) => escrowAccount(tx as typeof sql));
assert.equal(adopted, id1);
assert.equal(settings().escrow_account_id, id1);
assert.equal(await escrowAccountId(), id1);
ok("an unrecorded marker-hash account is adopted and recorded, inside a transaction");

// 4. Real-account protection: unrecorded, and the name's owner has a
// real hash — never adopted, never hijacked, and the read path sees
// no escrow account at all.
await setSetting("escrow_account_id", "");
await setHash("$2b$10$arealpasswordhash");
await assert.rejects(() => escrowAccount(), (e: unknown) => e instanceof MoneyError && /belongs to a real account/.test((e as Error).message));
assert.equal(await escrowAccountId(), null);
ok("an unrecorded real account named escrow is refused, not hijacked");

// 5. Restoring the marker hash makes the same account adoptable
// again — nobody has to delete or rename anything.
await setHash("!");
assert.equal(await escrowAccount(), id1);
assert.equal(settings().escrow_account_id, id1);
assert.equal(await escrowAccountId(), id1);
ok("restoring the marker hash re-adopts the same account");

console.log(`\n${checks} checks passed.`);
await sql.close();
