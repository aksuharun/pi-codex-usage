import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { record, summarize, badResponse, type Notice } from "./quota.ts";

export const PROVIDER = "openai-codex";
const ORIGIN = "https://chatgpt.com";
// Unofficial endpoint; keep the credential destination fixed.
const USAGE_URL = `${ORIGIN}/backend-api/wham/usage`;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const loginHint = "Sign in to OpenAI Codex with ChatGPT OAuth in Pi using /login.";

const timedOut = { message: "Codex usage check timed out after 10 seconds.", level: "error" } as const;
const unreachable = { message: "Could not reach ChatGPT to check Codex usage.", level: "error" } as const;

export function hasOfficialOrigin(baseUrl: string | undefined): boolean {
	if (baseUrl === undefined) return true;
	try {
		const url = new URL(baseUrl);
		return url.protocol === "https:" && url.origin === ORIGIN && !url.username && !url.password;
	} catch {
		return false;
	}
}

function accountIdFromToken(token: string): string | undefined {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts.every((part) => part && !/[^\w-]/.test(part))) return undefined;
	try {
		// Decode only for account routing, as Pi does. ChatGPT validates the token.
		const payload = record(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
		const id = record(payload?.["https://api.openai.com/auth"])?.chatgpt_account_id;
		return typeof id === "string" && id && !/[^\w-]/.test(id) ? id : undefined;
	} catch {
		return undefined;
	}
}

function httpFailure(response: Response): Notice {
	const status = response.status;
	if (status >= 300 && status < 400) return { message: "ChatGPT unexpectedly redirected the Codex usage request.", level: "error" };
	if (status === 401) return { message: `ChatGPT rejected the Codex login (HTTP 401). ${loginHint}`, level: "error" };
	if (status === 403) return { message: "ChatGPT denied access to Codex usage (HTTP 403). Check your workspace access or network.", level: "error" };
	if (status === 404 || status === 410) return { message: `The Codex usage endpoint is no longer available (HTTP ${status}).`, level: "error" };
	if (status === 429) return { message: "ChatGPT rate-limited the usage check (HTTP 429). Try again shortly.", level: "warning" };
	return { message: `Codex usage check failed (HTTP ${status}).`, level: "error" };
}

async function readUsageJson(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing usage response body");
	const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
	let length = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
			if (length + value.byteLength > MAX_RESPONSE_BYTES) {
				void reader.cancel().catch(() => {});
				throw new Error("Usage response exceeds size limit");
			}
			bytes.set(value, length);
			length += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
}

async function requestUsage({ token, accountId, signal }: {
	token: string; accountId: string; signal: AbortSignal;
}): Promise<Notice> {
	let response: Response;
	try {
		response = await fetch(USAGE_URL, {
			method: "GET",
			redirect: "manual",
			credentials: "omit",
			cache: "no-store",
			signal,
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"chatgpt-account-id": accountId,
				"User-Agent": "pi-codex-usage",
			},
		});
	} catch {
		return unreachable;
	}
	if (!response.ok) {
		void response.body?.cancel().catch(() => {});
		return httpFailure(response);
	}
	try {
		return summarize(await readUsageJson(response));
	} catch {
		return signal.aborted ? unreachable : { message: badResponse, level: "error" };
	}
}

async function resolveAuth({ ctx, signal }: { ctx: ExtensionContext; signal: AbortSignal }) {
	signal.throwIfAborted();
	let onAbort: () => void = () => {};
	const cancelled = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const pending = Promise.resolve().then(() => {
			signal.throwIfAborted();
			return ctx.modelRegistry.getProviderAuth(PROVIDER);
		});
		return await Promise.race([pending, cancelled]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

function hasOfficialConfiguration(ctx: ExtensionContext): boolean {
	const model = ctx.model;
	if (model?.provider === PROVIDER && !hasOfficialOrigin(model.baseUrl)) return false;
	return hasOfficialOrigin(ctx.modelRegistry.getProvider(PROVIDER)?.baseUrl);
}

export async function checkUsage({ ctx, stop }: { ctx: ExtensionContext; stop: AbortSignal }): Promise<Notice> {
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const signal = AbortSignal.any([stop, timeout]);
	const customEndpoint = { message: "Codex usage is unavailable for custom Codex endpoints.", level: "warning" } as const;
	try {
		if (!hasOfficialConfiguration(ctx)) return customEndpoint;
		// Resolve once through Pi so it can refresh OAuth normally. No local credential-file reads.
		const resolved = await resolveAuth({ ctx, signal });
		signal.throwIfAborted();
		if (resolved?.source !== "OAuth" || !resolved.auth.apiKey) return { message: loginHint, level: "warning" };
		if (!hasOfficialOrigin(resolved.auth.baseUrl)) return customEndpoint;
		const accountId = accountIdFromToken(resolved.auth.apiKey);
		if (!accountId) return { message: `Could not resolve the Codex account. ${loginHint}`, level: "error" };
		const notice = await requestUsage({ token: resolved.auth.apiKey, accountId, signal });
		return timeout.aborted ? timedOut : notice;
	} catch {
		return timeout.aborted ? timedOut : { message: `Could not resolve Pi's Codex login. ${loginHint}`, level: "error" };
	}
}
