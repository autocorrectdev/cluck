// Driver for scripts/test-sql-wire.ts — not a test itself. Runs in its own
// process so src/db.ts is first evaluated here, with DATABASE_URL pointing
// at the fake PostgreSQL server below: the unit suite shares one process
// across files, and whichever file loads db.ts first would otherwise pin
// the real (absent) database for this one too.
//
// The fake speaks just enough wire protocol for Bun's SQL client, records
// the exact Parse text and Bind count of every query the real code paths
// issue, and answers everything with an empty result — except a top-level
// count, which always answers one row in PostgreSQL and whose callers
// destructure it (`const [{ total }] = ...`), so it gets one row of zeroes.
//
// Prints one line: WIRE-RESULT {json} with, per path, the captured queries,
// the response status where there is one, and the error if the path threw.

type Capture = { query: string; binds: number };
const captured: Capture[] = [];

const maxParam = (query: string) => {
	let max = 0;
	for (const m of query.matchAll(/\$(\d+)/g)) max = Math.max(max, Number(m[1]));
	return max;
};

// ------------------------------------------------------------ wire helpers

const i32 = (n: number) => {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setInt32(0, n);
	return b;
};
const i16 = (n: number) => {
	const b = new Uint8Array(2);
	new DataView(b.buffer).setInt16(0, n);
	return b;
};
const cstr = (s: string) => new Uint8Array([...new TextEncoder().encode(s), 0]);
const cat = (...parts: Uint8Array[]) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
};
const frame = (type: string, body: Uint8Array) => cat(new Uint8Array([type.charCodeAt(0)]), i32(body.length + 4), body);

const paramStatus = (name: string, value: string) => frame("S", cat(cstr(name), cstr(value)));

const isCountQuery = (query: string) => /^\s*select\s+count\s*\(/i.test(query);
const COUNT_COLUMNS = ["total", "count", "n"];
const rowDescription = () =>
	frame(
		"T",
		cat(
			i16(COUNT_COLUMNS.length),
			...COUNT_COLUMNS.map((name) => cat(cstr(name), i32(0), i16(0), i32(20), i16(8), i32(-1), i16(0))),
		),
	);
const countRow = () => frame("D", cat(i16(COUNT_COLUMNS.length), ...COUNT_COLUMNS.map(() => cat(i32(1), new Uint8Array([0x30])))));

type Conn = {
	buf: Uint8Array;
	started: boolean;
	statements: Map<string, { query: string }>;
	portals: Map<string, Capture>;
};

function startup(socket: { write: (data: Uint8Array) => unknown }) {
	socket.write(frame("R", i32(0))); // AuthenticationOk
	for (const [k, v] of [
		["server_version", "16.0"],
		["server_encoding", "UTF8"],
		["client_encoding", "UTF8"],
		["standard_conforming_strings", "on"],
		["integer_datetimes", "on"],
		["DateStyle", "ISO, MDY"],
		["TimeZone", "UTC"],
	] as const)
		socket.write(paramStatus(k, v));
	socket.write(frame("K", cat(i32(1), i32(1)))); // BackendKeyData
	socket.write(frame("Z", new Uint8Array([0x49]))); // ReadyForQuery, idle
}

function drain(socket: { write: (data: Uint8Array) => unknown; end: () => unknown }, c: Conn) {
	for (;;) {
		if (!c.started) {
			if (c.buf.length < 8) return;
			const len = new DataView(c.buf.buffer, c.buf.byteOffset).getInt32(0);
			if (c.buf.length < len) return;
			const code = new DataView(c.buf.buffer, c.buf.byteOffset).getInt32(4);
			c.buf = c.buf.slice(len);
			if (code === 80877103 || code === 80877104) {
				socket.write(new Uint8Array([0x4e])); // 'N': no SSL / no GSS
				continue;
			}
			startup(socket);
			c.started = true;
			continue;
		}
		if (c.buf.length < 5) return;
		const type = String.fromCharCode(c.buf[0]);
		const len = new DataView(c.buf.buffer, c.buf.byteOffset).getInt32(1);
		if (c.buf.length < 1 + len) return;
		const body = c.buf.slice(5, 1 + len);
		c.buf = c.buf.slice(1 + len);
		handle(socket, c, type, body);
		if (type === "X") return;
	}
}

function handle(socket: { write: (data: Uint8Array) => unknown; end: () => unknown }, c: Conn, type: string, body: Uint8Array) {
	const view = new DataView(body.buffer, body.byteOffset);
	const readCstr = (at: number) => {
		let end = at;
		while (end < body.length && body[end] !== 0) end++;
		return { text: new TextDecoder().decode(body.slice(at, end)), next: end + 1 };
	};
	switch (type) {
		case "P": {
			// Parse: name, query, param type count + oids
			const name = readCstr(0);
			const query = readCstr(name.next);
			c.statements.set(name.text, { query: query.text });
			socket.write(frame("1", new Uint8Array(0)));
			return;
		}
		case "B": {
			// Bind: portal, statement, format codes, params, result formats
			const portal = readCstr(0);
			const stmt = readCstr(portal.next);
			let at = stmt.next;
			const formats = view.getInt16(at);
			at += 2 + formats * 2;
			const binds = view.getInt16(at);
			at += 2;
			for (let i = 0; i < binds; i++) {
				const n = view.getInt32(at);
				at += 4 + (n > 0 ? n : 0);
			}
			const query = c.statements.get(stmt.text)?.query ?? "";
			c.portals.set(portal.text, { query, binds });
			socket.write(frame("2", new Uint8Array(0)));
			return;
		}
		case "D": {
			// Describe: 'S' wants the parameter list first; both kinds then get
			// the row description (a count's one row, NoData for the rest)
			if (body[0] === 0x53) {
				const name = readCstr(1);
				const query = c.statements.get(name.text)?.query ?? "";
				const count = maxParam(query);
				const oids: Uint8Array[] = [];
				for (let i = 0; i < count; i++) oids.push(i32(0));
				socket.write(frame("t", cat(i16(count), ...oids)));
				socket.write(isCountQuery(query) ? rowDescription() : frame("n", new Uint8Array(0)));
				return;
			}
			const portal = readCstr(1);
			const query = c.portals.get(portal.text)?.query ?? "";
			socket.write(isCountQuery(query) ? rowDescription() : frame("n", new Uint8Array(0)));
			return;
		}
		case "E": {
			// Execute: record what this portal's statement actually asked
			const portal = readCstr(0);
			const hit = c.portals.get(portal.text);
			if (hit) captured.push(hit);
			if (hit && isCountQuery(hit.query)) {
				socket.write(countRow());
				socket.write(frame("C", cstr("SELECT 1")));
			} else socket.write(frame("C", cstr("SELECT 0")));
			return;
		}
		case "Q": {
			const query = readCstr(0);
			captured.push({ query: query.text, binds: maxParam(query.text) });
			socket.write(frame("T", i16(0)));
			socket.write(frame("C", cstr("SELECT 0")));
			socket.write(frame("Z", new Uint8Array([0x49])));
			return;
		}
		case "S":
			socket.write(frame("Z", new Uint8Array([0x49])));
			return;
		case "C":
			socket.write(frame("3", new Uint8Array(0)));
			return;
		case "X":
			socket.end();
			return;
		default:
			return; // Flush and anything else: nothing to say
	}
}

const server = Bun.listen({
	hostname: "127.0.0.1",
	port: 0,
	socket: {
		open(socket) {
			(socket as any).data = { buf: new Uint8Array(0), started: false, statements: new Map(), portals: new Map() } satisfies Conn;
		},
		data(socket, data) {
			try {
				const c = (socket as any).data as Conn;
				c.buf = cat(c.buf, new Uint8Array(data));
				drain(socket as any, c);
			} catch {
				// a confused fake server must fail the query, never hang it
				try {
					(socket as any).write(frame("E", cat(cstr("SERROR"), cstr("CXX000"), cstr("Mfake postgres failure"), new Uint8Array([0]))));
					(socket as any).write(frame("Z", new Uint8Array([0x49])));
				} catch {}
			}
		},
		close() {},
		error() {},
	},
});

// ------------------------------------------------------------ drive the paths

process.env.DATABASE_URL = `postgres://xitter:xitter@127.0.0.1:${server.port}/xitter`;

const { sql } = await import("../src/db");
const { outOfView } = await import("../src/blocks");
const { rankedFeed } = await import("../src/ranking");
const { suggestedUsers } = await import("../src/users");
const { adminApi } = await import("../src/admin");
const { godmodeApi } = await import("../src/godmode");

type PathResult = { queries: Capture[]; status?: number; error?: string };
const results: Record<string, PathResult> = {};

const drive = async (name: string, fn: () => Promise<{ status?: number } | unknown>) => {
	const before = captured.length;
	try {
		const out = (await fn()) as { status?: number } | undefined;
		results[name] = { queries: captured.slice(before), ...(typeof out?.status === "number" ? { status: out.status } : {}) };
	} catch (e) {
		results[name] = { queries: captured.slice(before), error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
	}
};

const post = (url: string, csrf: string) =>
	new Request(url, { method: "POST", headers: { "x-csrf-token": csrf, "content-type": "application/json" }, body: "{}" });

await drive("outOfView", () => sql`select 1 as one where 1 not in ${outOfView("999")}`);
await drive("rankedFeed", () => rankedFeed("999", { asOf: "1900000000000000000", offset: 0, limit: 20 }));
await drive("suggestedUsers", () => suggestedUsers("999", 5));
await drive("adminUsers", () =>
	adminApi(post("http://localhost/admin/api", "tok"), "users", { id: "2", screen_name: "staffer", name: "Staff Er", role: "admin", csrf: "tok", token: "t", instance: null } as any),
);
await drive("godmodeOverview", () =>
	godmodeApi(post("http://localhost/godmode/api", "tok"), { id: "1", screen_name: "a", name: "A", role: "admin", csrf: "tok", token: "t", instance: null } as any, "overview"),
);

console.log(`WIRE-RESULT ${JSON.stringify(results)}`);
try {
	await sql.close();
} catch {}
server.stop(true);
process.exit(0);
