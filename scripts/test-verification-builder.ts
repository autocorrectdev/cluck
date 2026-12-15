// The Verification Builder's input rules (godmode.ts): a badge colour is
// a plain hex value; its text is 1–200 characters, trimmed.
import { expect, test } from "bun:test";
import { BUILDER_LABEL_MAX, cleanBuilderColor, cleanBuilderLabel } from "../src/godmode";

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
