import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import codexUsage from "./index.ts";

const fakeId = "test-account-id";
const claim = "https://api.openai.com/auth";
const makeToken = (payload: unknown) => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake`;
const token = makeToken({ [claim]: { chatgpt_account_id: fakeId } });
const oauth = { source: "OAuth", auth: { apiKey: token, headers: { "X-Do-Not-Send": "secret" } } };

type ModelRegistry = ExtensionCommandContext["modelRegistry"];
type Auth = Awaited<ReturnType<ModelRegistry["getProviderAuth"]>>;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
function command(options: {
	auth?: Auth | Error | null;
	resolveAuth?: () => Promise<Auth>;
	baseUrl?: string;
	activeBaseUrl?: string;
	tui?: boolean;
	provider?: string;
	footer?: boolean;
} = {}) {
	const notices: { message: string; level?: string }[] = [];
	const statuses: (string | undefined)[] = [];
	const events = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => void>();
	let provider = options.provider ?? "anthropic";
	let signedIn = options.auth !== null;
	let requestFooter: (() => void) | undefined;
	let registered: Command | undefined;
	codexUsage({
		registerCommand(name, entry) {
			assert.equal(name, "codex-usage");
			registered = entry;
		},
		on(name, handler) {
			events.set(name, handler as unknown as (event: unknown, ctx: ExtensionCommandContext) => void);
		},
		events: {
			on(channel, listener) {
				assert.equal(channel, "codex-usage:footer-request");
				requestFooter = () => listener(undefined);
				return () => {};
			},
			emit(channel, text) {
				assert.equal(channel, "codex-usage:footer");
				statuses.push(text as string | undefined);
			},
		},
	} as Pick<ExtensionAPI, "registerCommand" | "on" | "events"> as ExtensionAPI);
	assert.ok(registered);
	if (options.footer) {
		requestFooter?.();
		statuses.length = 0;
	}
	const handler = registered.handler;
	const ctx = {
		hasUI: true,
		mode: options.tui ? "tui" : "rpc",
		get model() { return { provider, baseUrl: options.activeBaseUrl }; },
		modelRegistry: {
			isUsingOAuth: () => signedIn,
			getProvider: () => ({ baseUrl: options.baseUrl ?? "https://chatgpt.com/backend-api" }),
			getProviderAuth: async (provider: string) => {
				assert.equal(provider, "openai-codex");
				if (options.resolveAuth) return options.resolveAuth();
				if (options.auth instanceof Error) throw options.auth;
				return signedIn ? options.auth ?? oauth : undefined;
			},
		},
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
	} as unknown as ExtensionCommandContext;
	return {
		run: (args = "") => handler(args, ctx),
		requestFooter: () => requestFooter?.(),
		emit: (name: string) => events.get(name)?.({}, ctx),
		select: (name: string) => { provider = name; events.get("model_select")?.({}, ctx); },
		signOut: () => { signedIn = false; },
		notices,
		statuses,
	};
}

function assertPrivate(message: string) {
	for (const secret of [token, fakeId, "hidden@example.test", "private-user-id"]) {
		assert.ok(!message.includes(secret), "notification must not contain credentials or personal details");
	}
}

test("reads Pi's Codex quota even with another provider selected, and sends only intended headers", async (t) => {
	const used = 28;
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		plan_type: "pro",
		email: "hidden@example.test",
		account_id: fakeId,
		user_id: "private-user-id",
		rate_limit: {
			primary_window: { used_percent: used, limit_window_seconds: 5 * 3600, reset_after_seconds: 2 * 3600 + 14 * 60 },
			secondary_window: { used_percent: 36, limit_window_seconds: 7 * 86400 },
		},
		additional_rate_limits: [{ limit_name: "Additional model", rate_limit: { primary_window: { used_percent: 37 } } }],
		code_review_rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 5400 } },
		credits: { has_credits: true, balance: "12.50" },
	}));
	const { run, notices } = command({ baseUrl: "https://chatgpt.com/backend-api/codex" });
	await run();
	assert.equal(request.mock.callCount(), 1);
	const [url, init] = request.mock.calls[0].arguments as unknown as Parameters<typeof fetch>;
	assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(init?.method, "GET");
	assert.equal(init?.redirect, "manual");
	assert.equal(init?.credentials, "omit");
	assert.ok(init?.signal instanceof AbortSignal);
	const headers = new Headers(init?.headers);
	assert.equal(headers.get("authorization"), `Bearer ${token}`);
	assert.equal(headers.get("chatgpt-account-id"), fakeId);
	assert.deepEqual([...headers.keys()], ["accept", "authorization", "chatgpt-account-id", "user-agent"]);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, "info");
	const message = notices[0].message;
	assert.match(message, new RegExp(`5h window: ${100 - used}% remaining · resets in 2h 14m`));
	assert.match(message, /7d window: 64% remaining/);
	assert.match(message, /Additional model · primary window: 63% remaining/);
	assert.match(message, /Code review · 1h 30m window: 100% remaining/);
	assert.match(message, /Credits: 12\.50/);
	assertPrivate(message);
});

test("shows exhausted and full windows, ignoring missing windows and unsafe labels", async (t) => {
	t.mock.method(globalThis, "fetch", async () => Response.json({
		rate_limit: {
			limit_reached: true,
			primary_window: { used_percent: 105, reset_at: 1 },
			secondary_window: null,
		},
		additional_rate_limits: [{
			limit_name: "\u001b[31munsafe\nlabel",
			rate_limit: { primary_window: { used_percent: -5 } },
		}],
	}));
	const { run, notices } = command();
	await run();
	assert.equal(notices[0].level, "warning");
	assert.match(notices[0].message, /Codex: limit reached/);
	assert.match(notices[0].message, /primary window: 0% remaining · resets now/);
	assert.match(notices[0].message, /Additional quota · primary window: 100% remaining/);
	assert.doesNotMatch(notices[0].message, /secondary|unsafe|\u001b/);
});

test("distinguishes an account without windows from an unrecognized payload", async (t) => {
	const responses = [Response.json({ plan_type: "free", rate_limit: null }), Response.json({ unrelated: true })];
	t.mock.method(globalThis, "fetch", async () => responses.shift());
	const { run, notices } = command();
	await run();
	await run();
	assert.equal(notices[0].level, "warning");
	assert.match(notices[0].message, /No Codex quota windows/);
	assert.doesNotMatch(notices[0].message, /% remaining/);
	assert.equal(notices[1].level, "error");
	assert.match(notices[1].message, /unexpected.*response/i);
});

test("never requests usage with missing, non-OAuth, malformed, or custom endpoint credentials", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected fetch"); });
	for (const options of [
		{ auth: null },
		{ auth: { ...oauth, source: "API key" } },
		{ auth: { ...oauth, auth: { apiKey: "sk-test" } } },
		{ auth: { ...oauth, auth: { apiKey: makeToken({}) } } },
		{ auth: { ...oauth, auth: { apiKey: token, baseUrl: "https://other.example/backend-api" } } },
		{ auth: new Error(`Refresh failed for ${token}`) },
		{ baseUrl: "http://chatgpt.com/backend-api" },
		{ baseUrl: "https://chatgpt.com.example.org/backend-api" },
		{ provider: "openai-codex", activeBaseUrl: "https://custom.example/api" },
	]) {
		const { run, notices } = command(options);
		await run();
		assert.equal(notices.length, 1);
		assert.notEqual(notices[0].level, "info");
		assertPrivate(notices[0].message);
	}
	assert.equal(request.mock.callCount(), 0);
});

test("reports redirects, HTTP failures, non-JSON bodies and network errors without leaking raw details", async (t) => {
	const raw = `Backend detail: ${token} ${fakeId}`;
	const responses = [302, 401, 403, 404, 429, 503, 200].map((status) => new Response(raw, { status }));
	t.mock.method(globalThis, "fetch", async () => {
		const response = responses.shift();
		if (!response) throw new Error(raw);
		return response;
	});
	const { run, notices } = command();
	for (const pattern of [/redirect/i, /401.*\/login/, /403/, /404/, /429/, /503/, /unexpected.*response/i, /Could not reach/]) {
		await run();
		const notice = notices.at(-1)!;
		assert.match(notice.message, pattern);
		assert.notEqual(notice.level, "info");
		assertPrivate(notice.message);
	}
});

test("reports timeouts safely", async (t) => {
	t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
	t.mock.method(globalThis, "fetch", async () => { throw new Error(token); });
	const { run, notices } = command();
	await run();
	assert.match(notices[0].message, /timed out/);
	assertPrivate(notices[0].message);
});

test("times out stalled OAuth resolution and ignores late credentials", async (t) => {
	let deadline = new AbortController();
	const { promise, resolve } = Promise.withResolvers<Auth>();
	t.mock.method(AbortSignal, "timeout", () => deadline.signal);
	const request = t.mock.method(globalThis, "fetch", async () => sample());
	let authCalls = 0;
	const { run, notices } = command({ resolveAuth: async () => { authCalls++; return promise; } });
	const check = run();
	await settle();
	assert.equal(authCalls, 1);
	deadline.abort();
	await check;
	assert.match(notices[0].message, /timed out/);
	resolve(oauth);
	await settle();
	assert.equal(request.mock.callCount(), 0);
	deadline = new AbortController();
	await run();
	assert.equal(request.mock.callCount(), 1);
});

test("passes the deadline to an in-progress HTTP request", async (t) => {
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", () => deadline.signal);
	let requestSignal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
		requestSignal = init.signal!;
		return new Promise<Response>((_resolve, reject) => {
			requestSignal!.addEventListener("abort", () => reject(requestSignal!.reason), { once: true });
		});
	});
	const { run, notices } = command();
	const check = run();
	await settle();
	assert.ok(requestSignal && !requestSignal.aborted);
	deadline.abort();
	await check;
	assert.equal(requestSignal.aborted, true);
	assert.match(notices[0].message, /timed out/);
});

test("reports malformed quotas but keeps usable windows in partial responses", async (t) => {
	const responses = [
		{ plan_type: "pro", rate_limit: { primary_window: { used_percent: "10" } } },
		{ rate_limit: { primary_window: { used_percent: "10" }, secondary_window: null } },
		{ rate_limit: { primary_window: null, secondary_window: null } },
		{ rate_limit: { primary_window: { used_percent: 99.9 }, secondary_window: { used_percent: "10" } } },
	];
	t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
	const { run, notices } = command();
	for (let i = 0; i < 4; i++) await run();
	for (const notice of notices.slice(0, 2)) assert.match(notice.message, /unexpected Codex usage response/);
	assert.match(notices[2].message, /No Codex quota windows/);
	assert.match(notices[3].message, /primary window: <1% remaining/);
	assert.doesNotMatch(notices[3].message, /secondary/);
});

test("rejects an oversized usage body and cancels the reader", async (t) => {
	let cancelled = false;
	const body = new ReadableStream({
		start(controller) { controller.enqueue(new Uint8Array(64 * 1024 + 1)); },
		cancel() { cancelled = true; },
	});
	t.mock.method(globalThis, "fetch", async () => new Response(body));
	const { run, notices } = command();
	await run();
	assert.equal(cancelled, true);
	assert.match(notices[0].message, /unexpected Codex usage response/);
});

test("rejects unknown arguments and avoids overlapping requests", async (t) => {
	const { promise, resolve } = Promise.withResolvers<Response>();
	const request = t.mock.method(globalThis, "fetch", () => promise);
	const { run, notices } = command();
	await run("--unknown");
	assert.match(notices[0].message, /Usage: \/codex-usage/);
	assert.equal(request.mock.callCount(), 0);
	const pending = run();
	await run();
	await settle();
	assert.match(notices[1].message, /already in progress/);
	assert.equal(request.mock.callCount(), 1);
	resolve(Response.json({ plan_type: "free", rate_limit: null }));
	await pending;
});

const settle = () => new Promise<void>((done) => setImmediate(done));
const sample = () => Response.json({
	rate_limit: {
		primary_window: { used_percent: 13, limit_window_seconds: 5 * 3600 },
		secondary_window: { used_percent: 2, limit_window_seconds: 7 * 86400 },
	},
});

test("does not poll until a custom footer opts in", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const request = t.mock.method(globalThis, "fetch", async () => sample());
	const { emit, requestFooter, statuses } = command({ tui: true, provider: "openai-codex" });
	emit("session_start");
	emit("agent_settled");
	t.mock.timers.tick(5 * 60_000);
	await settle(); // Let an incorrectly scheduled check reach fetch before opting in.
	assert.equal(request.mock.callCount(), 0);
	requestFooter();
	await settle();
	assert.equal(request.mock.callCount(), 1);
	assert.match(statuses.at(-1)!, /Codex usage:/);
	requestFooter();
	assert.equal(statuses.at(-1), statuses.at(-2));
	await settle();
	assert.equal(request.mock.callCount(), 1);
	emit("session_shutdown");
});

test("offline mode blocks both manual and automatic checks", async (t) => {
	const previous = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = previous;
	});
	const request = t.mock.method(globalThis, "fetch", async () => sample());
	const { run, emit, notices } = command({ tui: true, provider: "openai-codex", footer: true });
	emit("session_start");
	await run();
	assert.equal(request.mock.callCount(), 0);
	assert.match(notices[0].message, /offline mode/);
});

test("fills the Codex footer on startup, coalesces a manual check, and throttles automatic refreshes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const { promise, resolve } = Promise.withResolvers<Response>();
	let first = true;
	const request = t.mock.method(globalThis, "fetch", async () => {
		if (!first) return sample();
		first = false;
		return promise;
	});
	const { run, emit, statuses, notices } = command({ tui: true, provider: "openai-codex", footer: true });
	assert.equal(request.mock.callCount(), 0);
	emit("session_start");
	const manual = run();
	await settle();
	assert.equal(request.mock.callCount(), 1);
	assert.equal(notices.length, 0);
	resolve(sample());
	await manual;
	const label = "Codex usage: 5h 87% | 7d 98%";
	assert.deepEqual(statuses, [label]);
	assert.match(notices[0].message, /5h window: 87% remaining/);
	emit("agent_settled");
	assert.equal(request.mock.callCount(), 1);
	t.mock.timers.tick(60_000);
	emit("agent_settled");
	await settle();
	assert.equal(request.mock.callCount(), 2);
	t.mock.timers.tick(4 * 60_000);
	await settle();
	assert.equal(request.mock.callCount(), 3);
	assert.equal(notices.length, 1);
	emit("session_shutdown");
});

test("switching off Codex clears a populated footer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	t.mock.method(globalThis, "fetch", async () => sample());
	const { emit, select, statuses } = command({ tui: true, provider: "openai-codex", footer: true });
	emit("session_start");
	await settle();
	const label = statuses.at(-1);
	assert.ok(label?.startsWith("Codex usage:"));

	select("anthropic");
	assert.deepEqual(statuses, [label, undefined]);
	emit("session_shutdown");
});

test("switching off Codex cancels background work, but manual checks still work", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	let backgroundSignal: AbortSignal | null | undefined;
	let defer = true;
	const request = t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
		if (defer) {
			backgroundSignal = init?.signal;
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			});
		}
		return Promise.resolve(sample());
	});
	const { run, emit, select, statuses, notices } = command({ tui: true, footer: true });
	emit("session_start");
	await settle();
	assert.equal(request.mock.callCount(), 0);
	select("openai-codex");
	await settle();
	const switchedSignal = backgroundSignal;
	select("anthropic");
	await settle();
	assert.equal(switchedSignal?.aborted, true);
	assert.deepEqual(statuses, []);
	assert.equal(notices.length, 0);
	t.mock.timers.tick(10 * 60_000);
	emit("agent_settled");
	assert.equal(request.mock.callCount(), 1);
	defer = false;
	await run();
	assert.match(notices[0].message, /87% remaining/);
	assert.deepEqual(statuses, []);

	// Switching away must not cancel an explicit command sharing the background request.
	defer = true;
	select("openai-codex");
	await settle();
	const manual = run();
	select("anthropic");
	assert.equal(backgroundSignal?.aborted, false);
	emit("session_shutdown");
	await manual;
	assert.equal(backgroundSignal?.aborted, true);
	assert.equal(notices.length, 1);
	t.mock.timers.tick(10 * 60_000);
	assert.equal(request.mock.callCount(), 3);
});

test("removing OAuth eligibility clears an existing quota without waiting for cooldown", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const request = t.mock.method(globalThis, "fetch", async () => sample());
	const { emit, signOut, statuses } = command({ tui: true, provider: "openai-codex", footer: true });
	emit("session_start");
	await settle();
	assert.match(statuses.at(-1)!, /Codex usage:/);
	signOut();
	emit("agent_settled");
	assert.equal(statuses.at(-1), undefined);
	assert.equal(request.mock.callCount(), 1);
	emit("session_shutdown");
});

test("background failures clear the footer without notification and wait before retrying", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const responses = [sample(), new Response("backend failure", { status: 503 }), sample()];
	const request = t.mock.method(globalThis, "fetch", async () => responses.shift());
	const { emit, statuses, notices } = command({ tui: true, provider: "openai-codex", footer: true });
	emit("session_start");
	await settle();
	assert.match(statuses[0]!, /Codex usage:/);
	t.mock.timers.tick(60_000);
	emit("agent_settled");
	await settle();
	assert.equal(statuses.at(-1), undefined);
	assert.equal(notices.length, 0);
	t.mock.timers.tick(60_000);
	emit("agent_settled");
	assert.equal(request.mock.callCount(), 2);
	t.mock.timers.tick(4 * 60_000);
	emit("agent_settled");
	await settle();
	assert.equal(request.mock.callCount(), 3);
	assert.match(statuses.at(-1)!, /Codex usage:/);
	emit("session_shutdown");
});
