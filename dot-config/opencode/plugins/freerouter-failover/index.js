import { existsSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import os from "node:os";
import path from "node:path";

const PROVIDER_ID = "freerouter";
const MODEL_ID = "auto";
const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible";
const DEFAULT_LIMIT = { context: 131072, output: 16384 };

function configPath(options) {
	if (typeof options?.config === "string" && options.config.trim()) return path.resolve(options.config);
	const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	return path.join(base, "opencode", "freerouter.json");
}

function expand(value) {
	return typeof value === "string" ? value.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] ?? "") : undefined;
}

function cloneObject(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? JSON.parse(JSON.stringify(value)) : undefined;
}

function parseVariants(rawVariants, reasoning) {
	const variants = [];
	if (Array.isArray(rawVariants)) {
		for (const item of rawVariants) {
			if (typeof item === "string" && item.trim()) {
				const id = item.trim();
				variants.push({ id, settings: { reasoningEffort: id } });
				continue;
			}
			if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) continue;
			const variant = { id: item.id.trim() };
			const settings = cloneObject(item.settings);
			if (settings) variant.settings = settings;
			const headers = cloneObject(item.headers);
			if (headers) variant.headers = headers;
			const body = cloneObject(item.body);
			if (body) variant.body = body;
			variants.push(variant);
		}
		return variants;
	}
	if (reasoning === true) return ["low", "medium", "high"].map((id) => ({ id, settings: { reasoningEffort: id } }));
	if (reasoning && typeof reasoning === "object" && Array.isArray(reasoning.effort)) {
		for (const value of reasoning.effort) {
			if (typeof value !== "string" || !value.trim()) continue;
			const id = value.trim();
			if (!variants.some((variant) => variant.id === id)) variants.push({ id, settings: { reasoningEffort: id } });
		}
	}
	return variants;
}

function loadEntries(file) {
	if (!existsSync(file)) return [];
	let doc;
	try {
		doc = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		console.error(`[freerouter] invalid config ${file}: ${error.message}`);
		return null;
	}
	const list = Array.isArray(doc) ? doc : Array.isArray(doc?.providers) ? doc.providers : [];
	const defaults = !Array.isArray(doc) && doc?.defaults && typeof doc.defaults === "object" ? doc.defaults : {};
	const entries = [];
	for (const [index, raw] of list.entries()) {
		if (!raw || typeof raw !== "object" || raw.enabled === false) continue;
		const baseURL = expand(raw.baseURL)?.trim().replace(/\/+$/, "");
		const model = typeof raw.model === "string" ? raw.model.trim() : "";
		if (!baseURL || !model) {
			console.error(`[freerouter] skipping entry ${index}: baseURL and model are required`);
			continue;
		}
		const apiKey = expand(raw.apiKey) ?? (typeof raw.apiKeyEnv === "string" ? process.env[raw.apiKeyEnv] ?? "" : undefined);
		const settings = { ...(raw.settings && typeof raw.settings === "object" ? raw.settings : {}), baseURL };
		if (apiKey !== undefined) settings.apiKey = apiKey;
		const limitRaw = raw.limit && typeof raw.limit === "object" ? raw.limit : {};
		const context = Number(raw.context ?? limitRaw.context ?? DEFAULT_LIMIT.context);
		const output = Number(raw.output ?? limitRaw.output ?? DEFAULT_LIMIT.output);
		const indexValue = Number(raw.intelligenceIndex ?? raw.aaIntelligenceIndex);
		const rawCapabilities = raw.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : {};
		const capabilities = {
			tools: typeof rawCapabilities.tools === "boolean" ? rawCapabilities.tools : raw.tools !== false,
			input: Array.isArray(rawCapabilities.input) ? [...rawCapabilities.input] : ["text"],
			output: Array.isArray(rawCapabilities.output) ? [...rawCapabilities.output] : ["text"],
			...(Array.isArray(rawCapabilities.freeform) ? { freeform: [...rawCapabilities.freeform] } : {}),
			...(typeof rawCapabilities.temperature === "boolean" ? { temperature: rawCapabilities.temperature } : {}),
		};
		const reasoning = raw.reasoning ?? rawCapabilities.reasoning ?? defaults.reasoning;
		const variants = parseVariants(raw.variants ?? defaults.variants, reasoning);
		const body = cloneObject(raw.body);
		const pkg = typeof raw.package === "string" && raw.package.trim() ? raw.package.trim() : undefined;
		const compatibility = { ...(cloneObject(defaults.compatibility) ?? {}), ...(cloneObject(raw.compatibility) ?? {}) };
		if (
			(pkg === undefined || pkg === DEFAULT_PACKAGE || pkg.includes("openai-compatible")) &&
			compatibility.maxTokensField === undefined
		) {
			compatibility.maxTokensField = "max_tokens";
		}
		entries.push({
			order: index,
			intelligenceIndex:
				Number.isFinite(indexValue) && (raw.intelligenceIndex !== undefined || raw.aaIntelligenceIndex !== undefined)
					? indexValue
					: undefined,
			key: `${baseURL}|${model}`,
			label: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : model,
			baseURL,
			model,
			settings,
			headers: raw.headers && typeof raw.headers === "object" ? raw.headers : undefined,
			body,
			package: pkg,
			compatibility,
			capabilities,
			variants,
			limit: {
				context: Number.isFinite(context) ? context : DEFAULT_LIMIT.context,
				output: Number.isFinite(output) ? output : DEFAULT_LIMIT.output,
			},
		});
	}
	entries.sort((left, right) => {
		if (left.intelligenceIndex !== right.intelligenceIndex) {
			if (left.intelligenceIndex === undefined) return 1;
			if (right.intelligenceIndex === undefined) return -1;
			return right.intelligenceIndex - left.intelligenceIndex;
		}
		return left.order - right.order;
	});
	return entries.map((entry, index) => ({ ...entry, hiddenID: `fr-${index}` }));
}

function buildModels(entries) {
	const first = entries[0];
	const zeroCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
	const allVariants = [];
	const variantIds = new Set();
	for (const entry of entries) {
		for (const variant of entry.variants) {
			if (variantIds.has(variant.id)) continue;
			variantIds.add(variant.id);
			allVariants.push(variant);
		}
	}
	const variantsFor = (entry) => {
		const own = new Map(entry.variants.map((variant) => [variant.id, variant]));
		return allVariants.map((variant) => structuredClone(own.get(variant.id) ?? variant));
	};
	const models = [
		{
			id: MODEL_ID,
			modelID: first.model,
			providerID: PROVIDER_ID,
			name: "Auto (failover)",
			settings: first.settings,
			...(first.headers ? { headers: first.headers } : {}),
			...(first.body ? { body: first.body } : {}),
			...(first.package ? { package: first.package } : {}),
			compatibility: structuredClone(first.compatibility),
			capabilities: first.capabilities,
			variants: allVariants.map((variant) => structuredClone(variant)),
			time: { released: 0 },
			cost: zeroCost,
			status: "active",
			enabled: true,
			limit: first.limit,
		},
	];
	for (const entry of entries) {
		models.push({
			id: entry.hiddenID,
			modelID: entry.model,
			providerID: PROVIDER_ID,
			name: entry.label,
			settings: entry.settings,
			...(entry.headers ? { headers: entry.headers } : {}),
			...(entry.body ? { body: entry.body } : {}),
			...(entry.package ? { package: entry.package } : {}),
			compatibility: structuredClone(entry.compatibility),
			capabilities: entry.capabilities,
			variants: entry.variants.map((variant) => structuredClone(variant)),
			time: { released: 0 },
			cost: zeroCost,
			status: "active",
			enabled: false,
			limit: entry.limit,
		});
	}
	return models;
}

export default {
	id: "freerouter-failover",
	async setup(ctx) {
		const options = ctx.options ?? {};
		const file = configPath(options);
		const cooldownMs = Number.isFinite(options.cooldownMs) ? options.cooldownMs : 120_000;
		const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : 0;
		const notify = options.notify !== false;

		const loaded = loadEntries(file);
		let entries = loaded ?? [];
		let lastGood = loaded ?? [];
		const pending = new Map();
		const attempted = new Map();
		const lastIndex = new Map();
		const cooldown = new Map();
		const unsupportedReasoning = new Set();
		const retryWithoutReasoning = new Map();
		const lastEntryByKey = new Map();

		function entryKey(index) {
			return entries[index]?.key;
		}

		function findEntryForEvent(event) {
			const byId = entries.find((entry) => entry.hiddenID === event.model.id);
			if (byId) return byId;
			const key = `${event.sessionID}:${event.agent}`;
			const fallback = lastEntryByKey.get(key);
			return entries.find((entry) => entry.key === fallback);
		}

		function isReasoningRejection(status, text) {
			if (status !== 400 && status !== 422) return false;
			if (!/reasoning/i.test(text)) return false;
			return /reasoning[\s_-]*effort|unsupported|not supported|unknown|unrecognized|invalid|not permitted|extra input/i.test(text);
		}

		function chooseStartIndex() {
			const now = Date.now();
			for (let index = 0; index < entries.length; index++) {
				if ((cooldown.get(entryKey(index)) ?? 0) <= now) return index;
			}
			let best = 0;
			let earliest = Infinity;
			for (let index = 0; index < entries.length; index++) {
				const until = cooldown.get(entryKey(index)) ?? 0;
				if (until < earliest) {
					earliest = until;
					best = index;
				}
			}
			return best;
		}

		await ctx.provider.transform((providers) => {
			const parsed = loadEntries(file);
			if (parsed !== null) {
				entries = parsed;
				if (parsed.length > 0) lastGood = parsed;
			} else {
				entries = lastGood;
			}
			if (entries.length === 0) {
				providers.remove(PROVIDER_ID);
				return;
			}
			providers.add({
				info: {
					id: PROVIDER_ID,
					name: typeof options.name === "string" && options.name.trim() ? options.name.trim() : "Free Router",
					activation: "enabled",
					package: DEFAULT_PACKAGE,
					settings: { baseURL: entries[0].baseURL },
				},
				models: buildModels(entries),
			});
		});

		await ctx.session.hook("experimental.model.resolve", async (event) => {
			if (event.model.providerID !== PROVIDER_ID || event.model.id !== MODEL_ID || entries.length === 0) return;
			const key = `${event.sessionID}:${event.agent}`;
			let index;
			if (event.kind === "primary") {
				const pendingIndex = pending.get(key);
				pending.delete(key);
				if (pendingIndex !== undefined && pendingIndex < entries.length) {
					index = pendingIndex;
				} else {
					index = chooseStartIndex();
					attempted.set(key, new Set([index]));
				}
				lastIndex.set(key, index);
			} else {
				index = chooseStartIndex();
			}
			const entry = entries[index];
			if (!entry) return;
			lastEntryByKey.set(key, entry.key);
			const variant =
				event.model.variant !== undefined &&
				!unsupportedReasoning.has(entry.key) &&
				entry.variants.some((item) => item.id === event.model.variant)
					? event.model.variant
					: undefined;
			event.model = {
				providerID: PROVIDER_ID,
				id: entry.hiddenID,
				...(variant !== undefined ? { variant } : {}),
			};
		});

		await ctx.session.hook("http.response", async (event) => {
			if (event.model.providerID !== PROVIDER_ID) return;
			const status = event.response.status;
			if (status !== 400 && status !== 422) return;
			let text = "";
			try {
				text = await event.response.clone().text();
			} catch {
				return;
			}
			if (!isReasoningRejection(status, text)) return;
			const entry = findEntryForEvent(event);
			if (!entry) return;
			const key = `${event.sessionID}:${event.agent}`;
			unsupportedReasoning.add(entry.key);
			retryWithoutReasoning.set(key, entry.hiddenID);
			const headers = new Headers(event.response.headers);
			headers.delete("content-length");
			headers.delete("content-encoding");
			event.response = new Response(text, {
				status: 429,
				statusText: "Retry without reasoning",
				headers,
			});
			if (notify) console.error(`[freerouter] ${entry.label} rejected reasoning settings; retrying without variant`);
		});

		await ctx.session.hook("retry", async (event) => {
			if (event.model.providerID !== PROVIDER_ID || entries.length === 0) return;
			const key = `${event.sessionID}:${event.agent}`;
			let index = entries.findIndex((entry) => entry.hiddenID === event.model.id);
			if (index === -1) index = lastIndex.get(key) ?? -1;
			if (index === -1) return;

			const retryEntry = retryWithoutReasoning.get(key);
			if (retryEntry !== undefined) {
				retryWithoutReasoning.delete(key);
				const retryIndex = entries.findIndex((entry) => entry.hiddenID === retryEntry);
				if (retryIndex !== -1) {
					pending.set(key, retryIndex);
					event.decision = { retry: true, delay: retryDelayMs };
					return;
				}
			}

			const failed = entries[index];
			cooldown.set(failed.key, Date.now() + cooldownMs);
			const tried = attempted.get(key) ?? new Set([index]);
			tried.add(index);
			attempted.set(key, tried);

			const now = Date.now();
			let nextIndex = -1;
			for (let offset = 1; offset <= entries.length; offset++) {
				const candidate = (index + offset) % entries.length;
				if (tried.has(candidate)) continue;
				if ((cooldown.get(entryKey(candidate)) ?? 0) > now) continue;
				nextIndex = candidate;
				break;
			}
			if (nextIndex === -1) {
				for (let offset = 1; offset <= entries.length; offset++) {
					const candidate = (index + offset) % entries.length;
					if (tried.has(candidate)) continue;
					nextIndex = candidate;
					break;
				}
			}
			if (nextIndex === -1) {
				pending.delete(key);
				attempted.delete(key);
				event.decision = { retry: false };
				if (notify) {
					const reason = event.error?.message ?? event.error?.type ?? "error";
					console.error(`[freerouter] all providers failed after ${failed.label}: ${reason}`);
				}
				return;
			}
			pending.set(key, nextIndex);
			event.decision = { retry: true, delay: retryDelayMs };
			if (notify) {
				const reason = event.error?.message ?? event.error?.type ?? "error";
				console.error(`[freerouter] ${failed.label} failed (${reason}), trying ${entries[nextIndex].label}`);
			}
		});

		if (typeof ctx.provider.reload === "function") {
			let reloading = false;
			watchFile(file, { interval: 1000 }, (current, previous) => {
				if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
				if (reloading) return;
				reloading = true;
				void Promise.resolve()
					.then(() => ctx.provider.reload())
					.then(() => (typeof ctx.model.reload === "function" ? ctx.model.reload() : undefined))
					.catch((error) => console.error(`[freerouter] reload failed: ${error?.message ?? error}`))
					.finally(() => {
						reloading = false;
					});
			});
			return () => unwatchFile(file);
		}
	},
};
