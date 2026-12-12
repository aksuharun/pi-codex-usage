export type Notice = { message: string; level: "info" | "warning" | "error"; footer?: string };
export const badResponse = "ChatGPT returned an unexpected Codex usage response.";
const MAX_ADDITIONAL_QUOTAS = 20;
const LOW_QUOTA_PERCENT = 15;

type Fields = Record<string, unknown>;
type Window = { title: string; remaining: number; resetAt?: number; resetAfter?: number };
type Bucket = { name: string; status?: string; windows: Window[] };
type Quota = { plan?: string; main?: Bucket; extra: Bucket[]; credits?: string; truncated: boolean };

export function record(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function displayLabel(value: unknown): string | undefined {
	const text = typeof value === "string" ? value.trim() : "";
	return /^[a-z0-9][a-z0-9 _().+/-]{0,63}$/i.test(text) ? text : undefined;
}

function duration(seconds: number): string {
	const parts: string[] = [];
	let remaining = Math.ceil(seconds);
	for (const [unit, size] of [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]] as const) {
		const count = Math.floor(remaining / size);
		if (count > 0) parts.push(`${count}${unit}`);
		remaining %= size;
		if (parts.length === 2) break;
	}
	return parts.join(" ") || "0s";
}

function parseWindow({ value, kind }: { value: unknown; kind: "primary" | "secondary" }): Window[] {
	const window = record(value);
	const used = number(window?.used_percent);
	if (used === undefined) return [];
	const length = number(window?.limit_window_seconds) ?? 0;
	return [{
		title: length > 0 ? duration(length) : kind,
		remaining: Math.max(0, Math.min(100, 100 - used)),
		resetAt: number(window?.reset_at),
		resetAfter: number(window?.reset_after_seconds),
	}];
}

function explicitlyEmptyWindows(fields: Fields): boolean {
	const primary = fields.primary_window;
	const secondary = fields.secondary_window;
	return (primary === null && secondary == null) || (secondary === null && primary === undefined);
}

function parseBucket({ name, value }: { name: string; value: unknown }): Bucket | undefined {
	const fields = record(value);
	if (!fields) return;
	const status = fields.limit_reached === true ? "limit reached" : fields.allowed === false ? "not allowed" : undefined;
	const windows = (["primary", "secondary"] as const).flatMap((kind) => parseWindow({ value: fields[`${kind}_window`], kind }));
	if (!status && !windows.length && !explicitlyEmptyWindows(fields)) return;
	return { name, status, windows };
}

function parseCredits(value: unknown): string | undefined {
	const fields = record(value);
	if (fields?.unlimited === true) return "unlimited";
	if (fields?.has_credits !== true) return;
	const balance = fields.balance;
	if (typeof balance === "string" && /^\d{1,12}(?:\.\d{1,6})?$/.test(balance) && balance === balance.trim()) return balance;
	if (typeof balance === "number" && Number.isFinite(balance) && balance >= 0) return String(balance);
}

function parseAdditional(value: unknown): Bucket[] {
	const item = record(value);
	if (!item) return [];
	const name = displayLabel(item.limit_name) ?? displayLabel(item.metered_feature) ?? "Additional quota";
	const bucket = parseBucket({ name, value: item.rate_limit });
	return bucket ? [bucket] : [];
}

function parseQuota(payload: unknown): Quota | undefined {
	const fields = record(payload);
	if (!fields) return;
	const main = parseBucket({ name: "Codex", value: fields.rate_limit });
	const review = parseBucket({ name: "Code review", value: fields.code_review_rate_limit });
	const additional = Array.isArray(fields.additional_rate_limits) ? fields.additional_rate_limits : [];
	const extra = [...(review ? [review] : []), ...additional.slice(0, MAX_ADDITIONAL_QUOTAS).flatMap(parseAdditional)];
	const credits = parseCredits(fields.credits);
	if (!(main || extra.length || credits !== undefined || fields.rate_limit === null)) return;
	return { plan: displayLabel(fields.plan_type), main, extra, credits, truncated: additional.length > MAX_ADDITIONAL_QUOTAS };
}

const localResetTime = new Intl.DateTimeFormat(undefined, {
	month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

function resetLabel({ window, now }: { window: Window; now: number }): string {
	const at = window.resetAt ?? 0;
	const after = window.resetAfter ?? -1;
	const absolute = new Date(at > 0 ? at * 1000 : NaN);
	const fallback = Number.isNaN(absolute.getTime());
	const reset = fallback ? new Date(after >= 0 ? now + after * 1000 : NaN) : absolute;
	if (Number.isNaN(reset.getTime())) return "";
	const seconds = (reset.getTime() - now) / 1000;
	return seconds <= 0 ? " · resets now" : ` · resets in ${duration(seconds)} (${localResetTime.format(reset)})`;
}

function percentage(remaining: number) {
	return remaining > 0 && remaining < 0.5 ? "<1%" : `${Math.round(remaining)}%`;
}

function renderBucket({ bucket, kind, now }: { bucket: Bucket; kind: "main" | "extra"; now: number }): string[] {
	const prefix = kind === "main" ? "" : `${bucket.name} · `;
	return [
		...(bucket.status ? [`${bucket.name}: ${bucket.status}`] : []),
		...bucket.windows.map((window) => `${prefix}${window.title} window: ${percentage(window.remaining)} remaining${resetLabel({ window, now })}`),
	];
}

function renderFooter(bucket?: Bucket): string | undefined {
	if (!bucket) return;
	const labels = bucket.windows.map((window) => `${window.title} ${percentage(window.remaining)}`);
	if (bucket.status) labels.unshift(bucket.status);
	if (labels.length) return `Codex usage: ${labels.join(" | ")}`;
}

function formatQuota(quota: Quota): Notice {
	const now = Date.now();
	const lines = [quota.plan ? `Codex usage (${quota.plan})` : "Codex usage"];
	if (quota.main) lines.push(...renderBucket({ bucket: quota.main, kind: "main", now }));
	for (const bucket of quota.extra) lines.push(...renderBucket({ bucket, kind: "extra", now }));
	const buckets = quota.main ? [quota.main, ...quota.extra] : quota.extra;
	const hasWindow = buckets.some((bucket) => bucket.windows.length > 0);
	const warning = !hasWindow || buckets.some((bucket) => bucket.status || bucket.windows.some((window) => window.remaining <= LOW_QUOTA_PERCENT));
	if (!hasWindow) lines.push("No Codex quota windows reported for this account.");
	if (quota.truncated) lines.push("Some additional quotas were omitted.");
	if (quota.credits !== undefined) lines.push(`Credits: ${quota.credits}`);
	return { message: lines.join("\n"), level: warning ? "warning" : "info", footer: renderFooter(quota.main) };
}

export function summarize(payload: unknown): Notice {
	const quota = parseQuota(payload);
	return quota ? formatQuota(quota) : { message: badResponse, level: "error" };
}
