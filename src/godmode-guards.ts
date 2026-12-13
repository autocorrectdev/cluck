// The godmode guards other modules ask at their own choke points: the
// handle vault and the lookalike shield. Kept in a leaf module (no imports
// from godmode.ts) so sign-up and handle code can use them without a cycle.

import { sql } from "./db";
import { foldGlyphs } from "./fold";
import { allSuperadminNames } from "./superadmins";

async function prefsOf(userId: string): Promise<Record<string, any>> {
	const [u] = await sql`select preferences from users where id = ${userId}::bigint`;
	return (u?.preferences ?? {}) as Record<string, any>;
}

export const vaultOf = async (userId: string): Promise<string[]> => {
	const v = (await prefsOf(userId)).vault;
	return Array.isArray(v) ? v.map((h) => String(h).toLowerCase()) : [];
};

// a handle sitting in another godmode account's vault is taken, for
// everyone but its owner — wired into the availability checks in held.ts's
// callers (changeUsername, sign-up, handle requests)
export async function vaultedByOther(handle: string, userId: string | null): Promise<boolean> {
	const name = handle.toLowerCase();
	const rows = await sql`select 1 from users where instance is null and preferences->'vault' ? ${name}
		${userId ? sql`and id <> ${userId}::bigint` : sql``} limit 1`;
	return rows.length > 0;
}

// ------------------------------------------------------- lookalike shield

// handles are compared folded the way names.ts folds them, with separators
// dropped and the usual leet swaps undone: a0b, a.b and a_b all read as aob/a b
const lookalikeForm = (name: string) =>
	foldGlyphs(name.toLowerCase())
		.replace(/[._\- ]+/g, "")
		.replace(/0/g, "o")
		.replace(/1/g, "l")
		.replace(/3/g, "e")
		.replace(/4/g, "a")
		.replace(/5/g, "s")
		.replace(/7/g, "t")
		.replace(/@/g, "a")
		.replace(/\$/g, "s");

// the godmode handle (or vaulted handle) this name is a lookalike of, if any
export async function lookalikeOfGodmode(name: string): Promise<string | null> {
	const form = lookalikeForm(name);
	if (!form) return null;
	for (const g of allSuperadminNames()) if (lookalikeForm(g) === form && g !== name.toLowerCase()) return g;
	const vaults = await sql`select preferences->'vault' as vault from users where instance is null and preferences->'vault' is not null`;
	for (const row of vaults)
		for (const h of (row.vault ?? []) as string[]) if (lookalikeForm(String(h)) === form && String(h).toLowerCase() !== name.toLowerCase()) return String(h);
	return null;
}

