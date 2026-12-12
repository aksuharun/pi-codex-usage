import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkUsage, hasOfficialOrigin, PROVIDER } from "./usage.ts";
import type { Notice } from "./quota.ts";

const FOOTER_EVENT = "codex-usage:footer";
const FOOTER_REFRESH_MS = 5 * 60_000;
const TURN_COOLDOWN_MS = 60_000;

export default function codexUsage(pi: ExtensionAPI) {
	let footerText: string | undefined;
	let footerRequested = false;
	let sessionContext: ExtensionContext | undefined;

	function publishFooter(text?: string) {
		if (footerText === text) return;
		footerText = text;
		pi.events.emit(FOOTER_EVENT, text);
	}

	let pending: { controller: AbortController; manual: boolean; result: Promise<Notice> } | undefined;
	let manualInFlight = false;
	let stopped = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let nextAutomatic = 0;

	function canShowFooter(ctx: ExtensionContext) {
		return footerRequested && ctx.mode === "tui" && process.env.PI_OFFLINE === undefined && ctx.model?.provider === PROVIDER &&
			hasOfficialOrigin(ctx.model.baseUrl);
	}

	function hasFooterOAuth(ctx: ExtensionContext) {
		const model = ctx.model;
		return model && ctx.modelRegistry.isUsingOAuth(model);
	}

	function refresh({ ctx, trigger }: { ctx: ExtensionContext; trigger: "command" | "footer" }): Promise<Notice> {
		const manual = trigger === "command";
		if (pending && !pending.controller.signal.aborted) {
			pending.manual ||= manual;
			return pending.result;
		}
		const controller = new AbortController();
		const result = checkUsage({ ctx, stop: controller.signal }).then((notice) => {
			if (!controller.signal.aborted && timer && canShowFooter(ctx)) {
				// Unavailable data stays hidden. Back off on failures instead of retrying after every turn.
				nextAutomatic = Date.now() + (notice.footer ? TURN_COOLDOWN_MS : FOOTER_REFRESH_MS);
				publishFooter(hasFooterOAuth(ctx) ? notice.footer : undefined);
			}
			return notice;
		}).finally(() => {
			if (pending?.controller === controller) pending = undefined;
		});
		pending = { controller, manual, result };
		return result;
	}

	function refreshFooter(ctx: ExtensionContext) {
		if (!timer || !canShowFooter(ctx)) return;
		if (!hasFooterOAuth(ctx)) {
			publishFooter();
			if (pending && !pending.manual) pending.controller.abort();
			nextAutomatic = 0;
			return;
		}
		if (Date.now() >= nextAutomatic) void refresh({ ctx, trigger: "footer" });
	}

	function stopFooter() {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
		publishFooter();
	}

	function syncFooter(ctx: ExtensionContext) {
		if (!canShowFooter(ctx)) {
			stopFooter();
			if (pending && !pending.manual) pending.controller.abort();
			return;
		}
		if (!timer) {
			nextAutomatic = 0;
			timer = setInterval(() => refreshFooter(ctx), FOOTER_REFRESH_MS).unref();
		}
		refreshFooter(ctx);
	}

	const stopListening = pi.events.on("codex-usage:footer-request", () => {
		footerRequested = true;
		if (sessionContext) syncFooter(sessionContext);
		pi.events.emit(FOOTER_EVENT, footerText);
	});

	pi.on("session_start", (_event, ctx) => {
		sessionContext = ctx;
		syncFooter(ctx);
	});
	pi.on("model_select", (_event, ctx) => syncFooter(ctx));
	pi.on("agent_settled", (_event, ctx) => refreshFooter(ctx));
	pi.on("session_shutdown", () => {
		stopped = true;
		stopListening();
		sessionContext = undefined;
		pending?.controller.abort();
		stopFooter();
	});

	pi.registerCommand("codex-usage", {
		description: "Show remaining ChatGPT Codex usage and reset times",
		async handler(args, ctx) {
			if (!ctx.hasUI || stopped) return;
			if (args.trim()) return ctx.ui.notify("Usage: /codex-usage", "warning");
			if (process.env.PI_OFFLINE !== undefined) return ctx.ui.notify("Codex usage is unavailable in offline mode.", "warning");
			if (manualInFlight) return ctx.ui.notify("Codex usage check is already in progress.", "info");
			manualInFlight = true;
			try {
				const result = await refresh({ ctx, trigger: "command" });
				if (!stopped) ctx.ui.notify(result.message, result.level);
			} finally {
				manualInFlight = false;
			}
		},
	});
}
