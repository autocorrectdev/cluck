import { expect, test } from "bun:test";
import { clientSwitches } from "../src/shell";
import type { User } from "../src/auth";

// Regression test for the Conferences trap (Dec 13, 2026): godmode's blanket
// flip (feature 14) forced every false boolean client switch true for
// superadmin viewers, switching on client surfaces with no backend here —
// Conferences stranded the root account on every device. Superadmins now get
// the same merged switches as everyone; Admin > Feature switches overrides
// are the supported way to turn a specific switch on.

const root = { screen_name: "a", verified_type: null } as unknown as User;
const regular = { screen_name: "someone", verified_type: null } as unknown as User;

const config = {
	some_off_feature: { value: false },
	some_on_feature: { value: true },
	a_limit: { value: 168 },
	a_label: { value: "follow_button" },
};

test("a superadmin viewer does not get false boolean switches flipped on", () => {
	const merged = clientSwitches(config, root) as Record<string, { value: unknown }>;
	expect(merged.some_off_feature.value).toBe(false);
	expect(merged.some_on_feature.value).toBe(true);
});

test("superadmin and regular viewers get the same switches", () => {
	expect(clientSwitches(config, root)).toEqual(clientSwitches(config, regular));
	expect(clientSwitches(config, root)).toEqual(clientSwitches(config, null));
});

test("valued switches keep their values for a superadmin viewer", () => {
	const merged = clientSwitches(config, root) as Record<string, { value: unknown }>;
	expect(merged.a_limit.value).toBe(168);
	expect(merged.a_label.value).toBe("follow_button");
});

test("the long-post switches still land for every viewer", () => {
	const merged = clientSwitches(config, root) as Record<string, { value: unknown }>;
	expect(merged.longform_notetweets_consumption_enabled.value).toBe(true);
	expect(typeof merged.longform_notetweets_max_weighted_character_length.value).toBe("number");
});
