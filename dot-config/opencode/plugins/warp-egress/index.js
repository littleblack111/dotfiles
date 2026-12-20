import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const KNOWN_ENDPOINTS = [
	"162.159.192.1",
	"162.159.192.4",
	"162.159.192.5",
	"162.159.192.6",
	"162.159.192.8",
	"162.159.192.9",
	"162.159.192.10",
	"162.159.195.1",
	"162.159.195.6",
	"162.159.195.8",
	"162.159.195.9",
	"162.159.195.10",
	"188.114.96.4",
	"188.114.96.5",
	"188.114.96.9",
	"188.114.97.4",
	"188.114.97.5",
	"188.114.97.6",
	"188.114.97.7",
	"188.114.97.10",
	"188.114.98.2",
	"188.114.98.3",
	"188.114.98.4",
	"188.114.98.7",
	"188.114.98.8",
	"188.114.99.1",
	"188.114.99.2",
	"188.114.99.6",
	"188.114.99.7",
];
const DEFAULT_TARGETS = [{ providerID: "opencode", modelID: "deepseek-v4.1-flash-free" }];
const MANAGER_KEY = Symbol.for("opencode.warp-egress.managers");
const TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
const RETIRE_MS = 120_000;
const HANDSHAKE_TIMEOUT_MS = 2_300;

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveBinary(name, candidates) {
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return name;
}

function configPath(options) {
	if (typeof options?.config === "string" && options.config.trim()) return path.resolve(options.config);
	const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	return path.join(base, "opencode", "warp-egress.json");
}

function loadConfig(file) {
	let raw = {};
	if (existsSync(file)) {
		try {
			raw = JSON.parse(readFileSync(file, "utf8"));
		} catch (error) {
			console.error(`[warp-egress] invalid config ${file}: ${error.message}`);
			return null;
		}
	}
	const targets = Array.isArray(raw.targets)
		? raw.targets.filter(
				(target) =>
					target &&
					typeof target === "object" &&
					(target.providerID !== undefined || target.modelID !== undefined || target.urlPrefix !== undefined),
			)
		: DEFAULT_TARGETS;
	return {
		enabled: raw.enabled !== false,
		targets,
		maxAttempts: Number.isFinite(raw.maxAttempts) ? Math.max(1, raw.maxAttempts) : 4,
		stateDir: typeof raw.stateDir === "string" && raw.stateDir.trim() ? raw.stateDir.trim() : undefined,
		notify: raw.notify !== false,
	};
}

function matchesTarget(target, event) {
	if (!target || !event?.request || !event?.model) return false;
	const model = event.model;
	if (typeof target.providerID === "string" && target.providerID !== model.providerID) return false;
	if (typeof target.modelID === "string" && target.modelID !== model.id) return false;
	if (typeof target.urlPrefix === "string" && !String(event.request.url ?? "").startsWith(target.urlPrefix)) return false;
	return Boolean(target.providerID || target.modelID || target.urlPrefix);
}

function runCommand(cmd, args, cwd, timeoutMs) {
	return new Promise((resolve, reject) => {
		let child;
		try {
			child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			reject(error);
			return;
		}
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (callback) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			callback();
		};
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
			finish(() => reject(new Error(`${cmd} ${args[0] ?? ""} timed out`)));
		}, timeoutMs);
		child.stdout?.on("data", (data) => {
			stdout += data.toString();
		});
		child.stderr?.on("data", (data) => {
			stderr += data.toString();
		});
		child.on("error", (error) => finish(() => reject(error)));
		child.on("close", (code) => {
			finish(() => {
				if (code === 0) {
					resolve(stdout);
					return;
				}
				const detail = (stderr || stdout).trim().split("\n").slice(-2).join(" | ");
				reject(new Error(`${cmd} ${args[0] ?? ""} exited ${code}${detail ? `: ${detail}` : ""}`));
			});
		});
	});
}

async function traceViaProxy(port, timeoutMs) {
	try {
		const res = await fetch(TRACE_URL, {
			proxy: `http://127.0.0.1:${port}`,
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return null;
		const text = await res.text();
		const ip = text.match(/^ip=(.+)$/m)?.[1]?.trim();
		const warp = text.match(/^warp=(.+)$/m)?.[1]?.trim();
		return ip && warp === "on" ? ip : null;
	} catch {
		return null;
	}
}

function isOrphanProcess(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		if (end === -1) return true;
		const ppid = Number(stat.slice(end + 2).split(" ")[1]);
		return !ppid || ppid === 1 || !existsSync(`/proc/${ppid}`);
	} catch {
		return true;
	}
}

function cleanupOrphans(stateDir) {
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			if (Number(entry) === process.pid) continue;
			try {
				const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
				const executable = (args[0] || "").split("/").pop();
				if (executable !== "wireproxy" || !args.some((arg) => arg.startsWith(stateDir))) continue;
				if (!isOrphanProcess(Number(entry))) continue;
				process.kill(Number(entry), "SIGTERM");
			} catch {}
		}
	} catch {}
}

function createManager(stateDir) {
	const wgcf = resolveBinary("wgcf", [
		process.env.WGCF_BIN,
		path.join(os.homedir(), ".local", "bin", "wgcf"),
		"/opt/homebrew/bin/wgcf",
		"/usr/local/bin/wgcf",
	]);
	const wireproxy = resolveBinary("wireproxy", [
		process.env.WIREPROXY_BIN,
		path.join(os.homedir(), ".local", "bin", "wireproxy"),
		"/opt/homebrew/bin/wireproxy",
		"/usr/local/bin/wireproxy",
	]);
	mkdirSync(stateDir, { recursive: true });
	cleanupOrphans(stateDir);

	const endpointFile = path.join(stateDir, "last-endpoint.txt");
	const endpoints = [...KNOWN_ENDPOINTS];
	if (existsSync(endpointFile)) {
		const saved = readFileSync(endpointFile, "utf8").trim();
		const index = endpoints.indexOf(saved);
		if (index > 0) {
			endpoints.splice(index, 1);
			endpoints.unshift(saved);
		}
	}

	let active = null;
	let standby = null;
	let standbyPromise = null;
	let rotationPromise = null;
	let generation = 0;
	let nextPort = 27100 + Math.floor(Math.random() * 200);
	const retiring = new Map();
	const manager = {
		notify: true,
		get active() {
			return active;
		},
		get generation() {
			return generation;
		},
		log(message) {
			if (manager.notify) console.error(`[warp-egress] ${message}`);
		},
	};

	function allocatePort() {
		for (let index = 0; index < 800; index++) {
			const port = nextPort++;
			if (nextPort > 27999) nextPort = 27100;
			if (active?.port === port) continue;
			let used = false;
			for (const item of retiring.values()) {
				if (item.port === port) {
					used = true;
					break;
				}
			}
			if (!used) return port;
		}
		throw new Error("no free local port for wireproxy");
	}

	async function prepareAccount() {
		const dir = path.join(stateDir, `account-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
		mkdirSync(dir, { recursive: true });
		try {
			await runCommand(wgcf, ["register", "--accept-tos"], dir, 20_000);
			await runCommand(wgcf, ["generate"], dir, 15_000);
		} catch (error) {
			throw new Error(`prepare account failed: ${error?.message ?? error}`);
		}
		const profilePath = path.join(dir, "wgcf-profile.conf");
		if (!existsSync(profilePath)) throw new Error("wgcf generate did not create wgcf-profile.conf");
		return { dir, profilePath };
	}

	async function ensureStandby() {
		if (standby) return standby;
		if (!standbyPromise) {
			standbyPromise = prepareAccount()
				.then((account) => {
					standby = account;
					return account;
				})
				.catch((error) => {
					manager.log(`standby account failed: ${error?.message ?? error}`);
					return null;
				})
				.finally(() => {
					standbyPromise = null;
				});
		}
		return standbyPromise;
	}

	async function takeAccount(preferFresh) {
		if (!preferFresh) {
			const pending = standby ?? (standbyPromise ? await standbyPromise : null);
			if (pending) {
				if (standby === pending) standby = null;
				void ensureStandby();
				return pending;
			}
		}
		const account = await prepareAccount();
		void ensureStandby();
		return account;
	}

	async function startWireproxy(account, endpoint, port) {
		const profile = readFileSync(account.profilePath, "utf8").replace(/^Endpoint = .*/m, `Endpoint = ${endpoint}:2408`);
		const profilePath = path.join(account.dir, `profile-${port}.conf`);
		const wireproxyConfig = path.join(account.dir, `wireproxy-${port}.conf`);
		const logPath = path.join(stateDir, `wireproxy-${port}.log`);
		writeFileSync(profilePath, profile);
		writeFileSync(wireproxyConfig, `WGConfig = ${profilePath}\n\n[http]\nBindAddress = 127.0.0.1:${port}\n`);
		writeFileSync(logPath, "");
		const logFd = openSync(logPath, "a");
		let child;
		try {
			child = spawn(wireproxy, ["--config", wireproxyConfig], { stdio: ["ignore", logFd, logFd] });
		} finally {
			closeSync(logFd);
		}
		if (!child.pid) return null;
		let exited = false;
		child.once("exit", () => {
			exited = true;
		});
		let trigger = null;
		const triggerHandshake = () => {
			if (trigger) return;
			trigger = traceViaProxy(port, 2000).finally(() => {
				trigger = null;
			});
		};
		const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
		let handshake = false;
		while (Date.now() < deadline && !exited && child.exitCode === null) {
			triggerHandshake();
			try {
				if (readFileSync(logPath, "utf8").includes("Received handshake response")) {
					handshake = true;
					break;
				}
			} catch {}
			await sleep(80);
		}
		let ip = null;
		if (handshake) {
			for (let attempt = 0; attempt < 4; attempt++) {
				ip = await traceViaProxy(port, 900);
				if (ip) break;
				await sleep(100);
			}
		}
		if (!ip) {
			try {
				child.kill("SIGKILL");
			} catch {}
			await Promise.race([
				new Promise((resolve) => child.once("exit", resolve)),
				sleep(500),
			]);
			const failedIndex = endpoints.indexOf(endpoint);
			if (failedIndex >= 0) {
				endpoints.splice(failedIndex, 1);
				endpoints.push(endpoint);
			}
			manager.log(`endpoint ${endpoint} failed (handshake=${handshake})`);
			return null;
		}
		const index = endpoints.indexOf(endpoint);
		if (index > 0) {
			endpoints.splice(index, 1);
			endpoints.unshift(endpoint);
		}
		try {
			writeFileSync(endpointFile, endpoint);
		} catch {}
		return {
			port,
			pid: child.pid,
			ip,
			endpoint,
			since: new Date().toISOString(),
			accountDir: account.dir,
		};
	}

	function retireActive(old) {
		const timer = setTimeout(() => {
			retiring.delete(old.pid);
			try {
				process.kill(old.pid, "SIGTERM");
			} catch {}
			manager.log(`retired wireproxy pid=${old.pid} port=${old.port}`);
		}, RETIRE_MS);
		timer.unref?.();
		retiring.set(old.pid, { timer, port: old.port });
	}

	async function doRotate(reason) {
		const old = active;
		const oldIp = old?.ip;
		let lastError = "";
		for (let accountAttempt = 0; accountAttempt < 2; accountAttempt++) {
			let account;
			try {
				account = await takeAccount(accountAttempt > 0);
			} catch (error) {
				lastError = error?.message ?? String(error);
				manager.log(`account attempt ${accountAttempt + 1} failed: ${lastError}`);
				continue;
			}
			const candidates = endpoints.slice(0, Math.min(endpoints.length, 5));
			for (const endpoint of candidates) {
				const port = allocatePort();
				const started = await startWireproxy(account, endpoint, port);
				if (!started) continue;
				generation++;
				const current = { ...started, generation };
				active = current;
				if (old) retireActive(old);
				manager.log(`new IP ${oldIp ?? "none"} -> ${current.ip} (${endpoint}, gen ${generation}, ${reason})`);
				void ensureStandby();
				return current;
			}
			lastError = `no working endpoint for ${account.dir}`;
		}
		throw new Error(`rotation failed: ${lastError || "unknown error"}`);
	}

	function rotateLocked(reason) {
		if (rotationPromise) return rotationPromise;
		rotationPromise = doRotate(reason).finally(() => {
			rotationPromise = null;
		});
		return rotationPromise;
	}

	manager.ensureActive = async function ensureActive(reason) {
		if (active) return active;
		await rotateLocked(reason);
		if (!active) throw new Error("no active WARP egress");
		return active;
	};

	manager.ensureRotated = async function ensureRotated(seenGeneration, reason) {
		if (active && active.generation !== seenGeneration) return active;
		if (rotationPromise) {
			try {
				await rotationPromise;
			} catch (error) {
				if (active && active.generation !== seenGeneration) return active;
				throw error;
			}
			if (active && active.generation !== seenGeneration) return active;
		}
		return rotateLocked(reason);
	};

	manager.warmup = async function warmup() {
		await manager.ensureActive("warmup");
		void ensureStandby();
	};

	manager.cleanup = function cleanup() {
		for (const item of retiring.values()) clearTimeout(item.timer);
		retiring.clear();
		try {
			if (active?.pid) process.kill(active.pid, "SIGTERM");
		} catch {}
		active = null;
	};

	return manager;
}

function getManager(options) {
	const stateDir = path.resolve(options.stateDir || path.join(os.homedir(), ".local", "share", "opencode-warp-egress"));
	const registry = globalThis[MANAGER_KEY] ?? (globalThis[MANAGER_KEY] = new Map());
	let manager = registry.get(stateDir);
	if (!manager) {
		manager = createManager(stateDir);
		registry.set(stateDir, manager);
	}
	return manager;
}

async function warpFetch(event, manager, maxAttempts, notify) {
	const log = (message) => {
		if (notify) console.error(`[warp-egress] ${message}`);
	};
	let lastError = null;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		let state;
		try {
			state = await manager.ensureActive("request");
		} catch (error) {
			lastError = error;
			log(`no WARP egress: ${error?.message ?? error}`);
			break;
		}
		let response;
		try {
			response = await fetch(event.request.clone(), { proxy: `http://127.0.0.1:${state.port}` });
		} catch (error) {
			lastError = error;
			log(`request failed via ${state.ip}: ${error?.message ?? error}`);
			if (attempt >= maxAttempts) break;
			try {
				await manager.ensureRotated(state.generation, "network error");
			} catch (rotateError) {
				lastError = rotateError;
				log(`rotation after network error failed: ${rotateError?.message ?? rotateError}`);
				break;
			}
			continue;
		}
		let limited = response.status === 429;
		let detail = "";
		if (!limited && response.status >= 400 && response.status < 500) {
			try {
				const text = await response.clone().text();
				if (/FreeLimit|free\s+(usage\s+)?limit|hourly\s+free\s+limit|rate[\s_-]?limit|too\s+many\s+requests|usage\s+limit|quota\s+exceeded/i.test(text)) {
					limited = true;
					detail = text.replace(/\s+/g, " ").slice(0, 180);
				}
			} catch {}
		}
		if (!limited) {
			if (notify && response.status >= 400) log(`upstream status ${response.status} via ${state.ip}`);
			event.response = response;
			return;
		}
		if (!detail) {
			try {
				detail = (await response.clone().text()).replace(/\s+/g, " ").slice(0, 180);
			} catch {}
		}
		log(`rate limited (${response.status}) via ${state.ip} attempt ${attempt}/${maxAttempts}: ${detail}`);
		if (attempt >= maxAttempts) {
			event.response = response;
			return;
		}
		try {
			await manager.ensureRotated(state.generation, `upstream ${response.status}`);
		} catch (rotateError) {
			lastError = rotateError;
			log(`rotation after rate limit failed: ${rotateError?.message ?? rotateError}`);
			event.response = response;
			return;
		}
	}
	event.response = new Response(
		JSON.stringify({ error: { message: `WARP egress failed: ${lastError?.message ?? lastError ?? "unknown error"}` } }),
		{ status: 502, headers: { "content-type": "application/json" } },
	);
}

export default {
	id: "warp-egress",
	async setup(ctx) {
		const options = ctx.options ?? {};
		const file = configPath(options);
		let config = loadConfig(file) ?? { enabled: true, targets: DEFAULT_TARGETS, maxAttempts: 4, notify: true };
		let startupManager = null;
		const applyManagerOptions = (manager) => {
			manager.notify = config.notify !== false;
		};
		await ctx.session.hook("http.request", async (event) => {
			if (!config.enabled || config.targets.length === 0) return;
			const target = config.targets.find((item) => matchesTarget(item, event));
			if (!target) return;
			const manager = getManager(config);
			applyManagerOptions(manager);
			await warpFetch(event, manager, config.maxAttempts, config.notify !== false);
		});
		if (config.enabled && config.targets.length > 0) {
			startupManager = getManager(config);
			applyManagerOptions(startupManager);
			void startupManager.warmup().catch((error) => {
				if (config.notify !== false) console.error(`[warp-egress] warmup failed: ${error?.message ?? error}`);
			});
		}
		watchFile(file, { interval: 1000 }, (current, previous) => {
			if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
			const parsed = loadConfig(file);
			if (!parsed) return;
			config = parsed;
			if (config.enabled && config.targets.length > 0) {
				const manager = getManager(config);
				applyManagerOptions(manager);
				void manager.ensureActive("config").catch(() => {});
			}
		});
		return () => unwatchFile(file);
	},
};
