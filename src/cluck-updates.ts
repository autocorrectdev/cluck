// Admin > Cluck updates: a superadmin drops a shell script (.sh) in the
// panel; this app only saves it and writes a request file. The script
// itself runs OUTSIDE this container, in the checkout on the host, by the
// compose "updater" service (docker/updater.sh), which mounts the
// checkout at /repo and this data directory at /data: it runs the script
// with /repo as its working directory, logs to data/cluck-updates/, and
// rebuilds the app when the script exits 0.
//
// Scripts are trusted-superadmin-only by design: a script here is shell
// code on the host, the same trust as the owner running it by hand. That
// is why submitting one needs a superadmin session, not just the admin
// role, and why the panel asks for the file name typed back.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CLUCK_UPDATES_DIR = process.env.CLUCK_UPDATES_DIR ?? "data/cluck-updates";
export const SCRIPT_REQUEST_FILE = process.env.CLUCK_SCRIPT_REQUEST_FILE ?? "data/cluck-script-request.json";
export const MAX_SCRIPT_BYTES = 10 * 1024 * 1024;

export type ScriptRun = {
	id: string;
	file: string;
	by: string;
	queued_at: string;
	state: "pending" | "running" | "done" | "failed";
	exit_code: number | null;
	started_at: string | null;
	finished_at: string | null;
	head: string | null;
	log_tail: string;
};

const safeName = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);

// light validation only: the right shape of file, not a safety check —
// a superadmin's script is trusted (see the note at the top)
export function scriptProblem(filename: string, content: string): string | null {
	if (!filename || filename !== filename.split(/[\\/]/).pop()) return "That file name isn't usable here.";
	if (!/\.sh$/i.test(filename)) return "The file must be a shell script (.sh).";
	if (!content.length) return "The file is empty.";
	if (Buffer.byteLength(content) > MAX_SCRIPT_BYTES) return `The file is over ${MAX_SCRIPT_BYTES / 1024 / 1024} MB.`;
	const first = content.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
	if (first.startsWith("#!")) return null;
	if (/^(set\b|#|echo\b|cd\b|if\b|for\b|while\b|export\b|[A-Za-z_][A-Za-z0-9_]*=)/.test(first)) return null;
	return "That doesn't look like a shell script: it should start with #!/bin/sh or #!/bin/bash, or plain shell commands.";
}

export function queueScript(by: string, filename: string, content: string): { id: string; file: string } {
	const problem = scriptProblem(filename, content);
	if (problem) throw new Error(problem);
	if (existsSync(SCRIPT_REQUEST_FILE)) throw new Error("Another script is already waiting to run. Wait for it to finish first.");
	mkdirSync(CLUCK_UPDATES_DIR, { recursive: true });
	const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
	const file = `${stamp}-${safeName(filename)}`;
	const id = file.replace(/\.sh$/i, "");
	writeFileSync(join(CLUCK_UPDATES_DIR, file), content);
	writeFileSync(SCRIPT_REQUEST_FILE, JSON.stringify({ id, file, by, queued_at: new Date().toISOString() }, null, "\t"));
	return { id, file };
}

function readJson(path: string): any {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function logTail(id: string): string {
	try {
		const text = readFileSync(join(CLUCK_UPDATES_DIR, `${id}.log`), "utf8");
		return text.split("\n").slice(-200).join("\n").slice(-8000);
	} catch {
		return "";
	}
}

// the newest run the panel knows about: a queued request first, then the
// latest status the updater wrote back
export function cluckUpdateStatus(): { pending: { id: string; file: string; by: string; queued_at: string } | null; last: ScriptRun | null; runs: { id: string; file: string; state: string | null }[] } {
	const pending = existsSync(SCRIPT_REQUEST_FILE) ? readJson(SCRIPT_REQUEST_FILE) : undefined;
	let runs: { id: string; file: string; state: string | null }[] = [];
	try {
		const files = readdirSync(CLUCK_UPDATES_DIR).filter((f) => f.endsWith(".sh")).sort().reverse();
		runs = files.slice(0, 10).map((file) => {
			const id = file.replace(/\.sh$/i, "");
			return { id, file, state: readJson(join(CLUCK_UPDATES_DIR, `${id}.status.json`))?.state ?? null };
		});
	} catch { }
	const newest = pending?.id ?? runs[0]?.id;
	let last: ScriptRun | null = null;
	if (newest) {
		const st = readJson(join(CLUCK_UPDATES_DIR, `${newest}.status.json`));
		last = {
			id: newest,
			file: runs.find((r) => r.id === newest)?.file ?? `${newest}.sh`,
			by: st?.by ?? pending?.by ?? "",
			queued_at: st?.queued_at ?? pending?.queued_at ?? "",
			state: pending?.id === newest ? "pending" : (st?.state ?? "pending"),
			exit_code: st?.exit_code ?? null,
			started_at: st?.started_at ?? null,
			finished_at: st?.finished_at ?? null,
			head: st?.head ?? null,
			log_tail: logTail(newest),
		};
	}
	return { pending: pending ? { id: pending.id, file: pending.file, by: pending.by, queued_at: pending.queued_at } : null, last, runs };
}
