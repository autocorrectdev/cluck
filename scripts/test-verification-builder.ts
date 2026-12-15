// The Verification Builder's input rules (godmode.ts): a badge colour is
// a plain hex value; its text is 1–200 characters, trimmed; its extras
// keep only the switches that were on, with the coin gift in cents.
import { expect, test } from "bun:test";
import { BUILDER_LABEL_MAX, builderPowerKeys, cleanBuilderColor, cleanBuilderExtras, cleanBuilderLabel } from "../src/godmode";

test("colours are hex, normalised to lower case", () => {
	expect(cleanBuilderColor("#14B8A6")).toBe("#14b8a6");
	expect(cleanBuilderColor("  #e2b719 ")).toBe("#e2b719");
});

test("colours that aren't hex are refused", () => {
	for (const bad of ["teal", "#12345", "#1234567", "14b8a6", "", "#gggggg", null, undefined, 42]) {
		expect(() => cleanBuilderColor(bad)).toThrow();
	}
});

test("labels are trimmed and capped", () => {
	expect(cleanBuilderLabel("  Premium, because reasons. ")).toBe("Premium, because reasons.");
	expect(cleanBuilderLabel("x".repeat(BUILDER_LABEL_MAX))).toHaveLength(BUILDER_LABEL_MAX);
	expect(() => cleanBuilderLabel("x".repeat(BUILDER_LABEL_MAX + 1))).toThrow();
	expect(() => cleanBuilderLabel("   ")).toThrow();
	expect(() => cleanBuilderLabel("")).toThrow();
	expect(() => cleanBuilderLabel(null)).toThrow();
});

test("the label cap counts characters, not bytes", () => {
	expect(cleanBuilderLabel("é".repeat(BUILDER_LABEL_MAX))).toHaveLength(BUILDER_LABEL_MAX);
	expect(() => cleanBuilderLabel("é".repeat(BUILDER_LABEL_MAX + 1))).toThrow();
});

test("extras keep only the switches that were on", () => {
	expect(cleanBuilderExtras(undefined)).toEqual({});
	expect(cleanBuilderExtras(null)).toEqual({});
	expect(cleanBuilderExtras({})).toEqual({});
	expect(cleanBuilderExtras({ bio: true, radar: true, upload: true, glow: true })).toEqual({ bio: true, radar: true, upload: true, glow: true });
	expect(cleanBuilderExtras({ bio: false, glow: "yes", radar: 1 })).toEqual({});
	expect(cleanBuilderExtras({ bio: true, anything: "else" })).toEqual({ bio: true });
});

test("extras that aren't an object are refused", () => {
	for (const bad of ["bio", 42, true, ["bio"]]) {
		expect(() => cleanBuilderExtras(bad)).toThrow();
	}
});

test("the coin gift is stored in cents", () => {
	expect(cleanBuilderExtras({ coins: "5" })).toEqual({ coins: 500 });
	expect(cleanBuilderExtras({ coins: "5.50" })).toEqual({ coins: 550 });
	expect(cleanBuilderExtras({ coins: "$5.25" })).toEqual({ coins: 525 });
	expect(cleanBuilderExtras({ coins: 250 })).toEqual({ coins: 250 });
	// an empty or zero gift is no gift at all, not an error
	expect(cleanBuilderExtras({ coins: "" })).toEqual({});
	expect(cleanBuilderExtras({ coins: 0 })).toEqual({});
});

test("coin gifts that aren't amounts are refused", () => {
	for (const bad of ["abc", "1.234", "-5", 5.5, -100, Number.MAX_SAFE_INTEGER + 1, {}]) {
		expect(() => cleanBuilderExtras({ coins: bad })).toThrow();
	}
});

test("the power extras map to their gates", () => {
	expect(builderPowerKeys({})).toEqual([]);
	expect(builderPowerKeys({ bio: true, glow: true, coins: 100 })).toEqual([]);
	expect(builderPowerKeys({ radar: true })).toEqual(["radar"]);
	expect(builderPowerKeys({ upload: true })).toEqual(["rate_limits"]);
	expect(builderPowerKeys({ radar: true, upload: true })).toEqual(["radar", "rate_limits"]);
});
