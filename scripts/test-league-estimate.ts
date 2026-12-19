import { expect, test } from "bun:test";

// The event bet slip's payout preview (src/betting.html's slipPreview,
// shared by the desktop slip and the mobile pay page): with no money
// on the chosen side, the parimutuel split divides the whole pool by
// the new stake alone, and an $11 bet on an empty side of a big pool
// previewed as "Payout if right ≈ $2,998,481.58 (272589.23x)". The
// preview now says the payout depends on the pool at close instead.
// This runs the function exactly as the page ships it, with the page's
// own helpers stubbed, so the shipped text is what's asserted.
const html = await Bun.file(new URL("../src/betting.html", import.meta.url)).text();

function slipPreviewSource(): string {
	const start = html.indexOf("function slipPreview(ev) {");
	expect(start).toBeGreaterThan(-1);
	const end = html.indexOf("function positionPanel", start);
	expect(end).toBeGreaterThan(start);
	return html.slice(start, end);
}

function preview(amtValue: string, sideCents: number, poolTotal: number): string {
	const pay = { textContent: "unset" };
	const err = { textContent: "" };
	const amt = { value: amtValue };
	const $ = (sel: string) => (sel === "#slip-pay" ? pay : sel === "#slip-err" ? err : amt);
	const SLIP = { outcome: "yes" };
	const centsOf = (_ev: unknown, _key: string) => sideCents;
	const usd = (c: number) => "$" + (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
	const S = { data: { balance: 100_000_000 } };
	const slipPreview = new Function("$", "SLIP", "centsOf", "usd", "S", `${slipPreviewSource()}\nreturn slipPreview;`)($, SLIP, centsOf, usd, S) as (ev: unknown) => void;
	slipPreview({ pool: { total: poolTotal } });
	return pay.textContent;
}

test("an empty side previews as pool-dependent, never a giant multiplier", () => {
	// the reported case: an $11 bet, nothing on the side, a ~$3M pool
	const text = preview("11", 0, 299_847_058);
	expect(text).toContain("no bets on this side yet");
	expect(text).toContain("depends on the pool at close");
	expect(text).not.toContain("≈");
	expect(text).not.toContain("272589");
	expect(text).not.toContain("2,998,481");
});

test("a staked side still previews the split and its multiplier", () => {
	const text = preview("11", 30_000, 100_000);
	expect(text).toContain("Payout if right ≈ $35.75 (3.25x)");
	expect(text).toContain("the pool moves until close");
});

test("no stake typed yet previews nothing", () => {
	expect(preview("", 30_000, 100_000)).toBe("");
});
