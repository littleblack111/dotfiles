import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import net from "node:net";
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
const HANDSHAKE_TIMEOUT_MS = 3_000;
const LEASE_FILE = ".lease.json";
const LEASE_GRACE_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 12;
const MANAGER_VERSION = 7;
const FRESH_REGISTRATION_WINDOW_MS = 60_000;
const FRESH_REGISTRATION_LIMIT = 4;
const REGISTRATION_BLOCK_MS = 5 * 60_000;
const LIMITED_IPS_FILE = "limited-ips.json";
const LIMITED_IP_TTL_MS = 70 * 60_000;
const LIMITED_IP_MIN_TTL_MS = 60_000;
const LIMITED_IP_MAX_TTL_MS = 3 * 60 * 60_000;
const LIMITED_IPS_LIMIT = 128;

function parseRetryAfterMs(response) {
	const header = response?.headers?.get?.("retry-after")?.trim();
	if (!header) return LIMITED_IP_TTL_MS;
	let ms = NaN;
	if (/^\d+(?:\.\d+)?$/.test(header)) {
		ms = Number(header) * 1000;
	} else {
		const date = Date.parse(header);
		if (Number.isFinite(date)) ms = date - Date.now();
	}
	if (!Number.isFinite(ms) || ms <= 0) return LIMITED_IP_TTL_MS;
	return Math.min(LIMITED_IP_MAX_TTL_MS, Math.max(LIMITED_IP_MIN_TTL_MS, Math.round(ms)));
}

function limitKey(ip) {
	const value = typeof ip === "string" ? ip.trim().toLowerCase() : "";
	if (!value.includes(":")) return value;
	const clean = value.split("%")[0];
	const halves = clean.split("::");
	if (halves.length > 2) return value;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	if (head.length + tail.length > 8) return value;
	const full =
		halves.length === 2
			? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
			: [...head, ...Array(8 - head.length).fill("0")];
	if (full.length !== 8 || full.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return value;
	const prefix = full.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":");
	return `${prefix}::/64`;
}

function normalizeProfile(raw) {
	const hasV6 = raw.split(/\r?\n/).some((line) => /^\s*Address\s*=.*:/i.test(line));
	const out = [];
	for (const line of raw.split(/\r?\n/)) {
		const eq = line.indexOf("=");
		if (eq > 0 && !line.trimStart().startsWith("#")) {
			const key = line.slice(0, eq).trim();
			const rest = line.slice(eq + 1).trim();
			if (key === "Address" || key === "DNS" || key === "AllowedIPs") {
				const parts = rest.split(",").map((part) => part.trim()).filter(Boolean);
				const filtered = hasV6 ? parts.filter((part) => part.includes(":")) : parts;
				for (const item of filtered.length > 0 ? filtered : parts) out.push(`${key} = ${item}`);
				continue;
			}
		}
		out.push(line);
	}
	return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readLease(dir) {
	try {
		return JSON.parse(readFileSync(path.join(dir, LEASE_FILE), "utf8"));
	} catch {
		return null;
	}
}

function allocatePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close((error) => (error ? reject(error) : port ? resolve(port) : reject(new Error("failed to allocate port"))));
		});
	});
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
		maxAttempts: Number.isFinite(raw.maxAttempts) ? Math.max(1, raw.maxAttempts) : DEFAULT_MAX_ATTEMPTS,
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

function runCommand(cmd, args, cwd, timeoutMs, extraEnv) {
	return new Promise((resolve, reject) => {
		let child;
		try {
			child = spawn(cmd, args, { cwd, env: extraEnv ? { ...process.env, ...extraEnv } : process.env, stdio: ["ignore", "pipe", "pipe"] });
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

function shouldCleanProcess(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		if (end === -1) return true;
		const ppid = Number(stat.slice(end + 2).split(" ")[1]);
		if (!ppid || ppid === 1 || ppid === process.pid || !existsSync(`/proc/${ppid}`)) return true;
		const comm = readFileSync(`/proc/${ppid}/comm`, "utf8").trim();
		return comm === "systemd" || comm === "init";
	} catch {
		return true;
	}
}

function cleanupOrphans(stateDir) {
	if (existsSync("/proc")) {
		try {
			for (const entry of readdirSync("/proc")) {
				if (!/^\d+$/.test(entry)) continue;
				if (Number(entry) === process.pid) continue;
				try {
					const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
					const executable = (args[0] || "").split("/").pop();
					if (executable !== "wireproxy" || !args.some((arg) => arg.startsWith(stateDir))) continue;
					if (!shouldCleanProcess(Number(entry))) continue;
					process.kill(Number(entry), "SIGTERM");
				} catch {}
			}
		} catch {}
		return;
	}
	try {
		const output = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 2000 });
		for (const line of output.split("\n")) {
			const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
			if (!match) continue;
			const pid = Number(match[1]);
			const ppid = Number(match[2]);
			const command = match[3].split("/").pop();
			const args = match[4] || "";
			if (command !== "wireproxy" || !args.includes(stateDir)) continue;
			if (pid === process.pid) continue;
			if (ppid > 1 && ppid !== process.pid && isProcessAlive(ppid)) continue;
			try {
				process.kill(pid, "SIGTERM");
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
	let rotationPromise = null;
	let generation = 0;
	let closed = false;
	const leaseToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	const retiring = new Map();
	const limitedIpsFile = path.join(stateDir, LIMITED_IPS_FILE);
	const limitedIps = new Map();
	let limitedIpsMtime = 0;
	const badAccounts = new Map();
	const freshRegistrations = [];
	let freshRegistrationBlockedUntil = 0;

	function pruneLimitedIps(now = Date.now()) {
		for (const [key, until] of limitedIps) {
			if (!Number.isFinite(until) || until <= now) limitedIps.delete(key);
		}
		if (limitedIps.size <= LIMITED_IPS_LIMIT) return;
		const keep = [...limitedIps.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, LIMITED_IPS_LIMIT);
		limitedIps.clear();
		for (const [key, until] of keep) limitedIps.set(key, until);
	}

	function loadLimitedIps(force = false) {
		try {
			const mtime = statSync(limitedIpsFile).mtimeMs;
			if (!force && mtime === limitedIpsMtime) return;
			limitedIpsMtime = mtime;
			const parsed = JSON.parse(readFileSync(limitedIpsFile, "utf8"));
			if (!parsed || typeof parsed !== "object") return;
			const now = Date.now();
			for (const [rawIp, until] of Object.entries(parsed)) {
				const ip = limitKey(rawIp);
				const expiresAt = Number(until);
				if (!ip || !Number.isFinite(expiresAt) || expiresAt <= now) continue;
				const current = limitedIps.get(ip) ?? 0;
				if (expiresAt > current) limitedIps.set(ip, expiresAt);
			}
			pruneLimitedIps(now);
		} catch {}
	}

	function saveLimitedIps() {
		const tmpPath = `${limitedIpsFile}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
		try {
			pruneLimitedIps();
			writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(limitedIps)));
			renameSync(tmpPath, limitedIpsFile);
			try {
				limitedIpsMtime = statSync(limitedIpsFile).mtimeMs;
			} catch {}
		} catch {
			try {
				unlinkSync(tmpPath);
			} catch {}
		}
	}

	loadLimitedIps(true);

	const manager = {
		version: MANAGER_VERSION,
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
		markLimited(ip, ttlMs = LIMITED_IP_TTL_MS) {
			const key = limitKey(ip);
			if (!key) return;
			loadLimitedIps(true);
			const now = Date.now();
			const duration = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : LIMITED_IP_TTL_MS;
			const until = Math.max(limitedIps.get(key) ?? 0, now + duration);
			limitedIps.set(key, until);
			saveLimitedIps();
		},
		nextAvailableAt() {
			loadLimitedIps(true);
			pruneLimitedIps();
			const now = Date.now();
			let earliest = null;
			for (const until of limitedIps.values()) {
				if (until > now && (earliest === null || until < earliest)) earliest = until;
			}
			return earliest;
		},
	};

	function isLimitedIp(ip) {
		const key = limitKey(ip);
		if (!key) return false;
		loadLimitedIps();
		const until = limitedIps.get(key);
		if (!until) return false;
		if (until > Date.now()) return true;
		limitedIps.delete(key);
		return false;
	}

	function isBadAccount(dir) {
		const at = badAccounts.get(dir);
		if (!at) return false;
		if (Date.now() - at < 3 * 60_000) return true;
		badAccounts.delete(dir);
		return false;
	}

	function accountFromDir(dir) {
		const accountPath = path.join(dir, "wgcf-account.toml");
		const profilePath = path.join(dir, "wgcf-profile.conf");
		if (!existsSync(accountPath) || !existsSync(profilePath)) return null;
		return { dir, profilePath };
	}

	function runningAccountDirs() {
		const dirs = new Set();
		const addFromArgs = (args) => {
			for (const arg of args) {
				if (!arg.startsWith(`${stateDir}${path.sep}`)) continue;
				const rel = path.relative(stateDir, arg);
				const name = rel.split(path.sep)[0];
				if (name.startsWith("account-")) dirs.add(path.join(stateDir, name));
			}
		};
		if (existsSync("/proc")) {
			try {
				for (const entry of readdirSync("/proc")) {
					if (!/^\d+$/.test(entry)) continue;
					try {
						const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
						const executable = (args[0] || "").split("/").pop();
						if (executable !== "wireproxy") continue;
						addFromArgs(args);
					} catch {}
				}
				return dirs;
			} catch {}
		}
		try {
			const output = execFileSync("ps", ["-axo", "command="], { encoding: "utf8", timeout: 2000 });
			for (const line of output.split("\n")) {
				const args = line.trim().split(/\s+/);
				if (args[0]?.split("/").pop() !== "wireproxy") continue;
				addFromArgs(args);
			}
		} catch {}
		return dirs;
	}

	function leaseIsBusy(lease) {
		if (!lease || lease.token === leaseToken) return false;
		if (lease.pid !== process.pid && isProcessAlive(lease.pid)) return true;
		return Date.now() - Number(lease.at ?? 0) < LEASE_GRACE_MS;
	}

	function tryAcquireLease(dir) {
		const leasePath = path.join(dir, LEASE_FILE);
		for (let attempt = 0; attempt < 2; attempt++) {
			const tmpPath = `${leasePath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
			try {
				writeFileSync(tmpPath, JSON.stringify({ pid: process.pid, token: leaseToken, at: Date.now() }), { flag: "wx" });
				try {
					linkSync(tmpPath, leasePath);
					return true;
				} catch (error) {
					if (error?.code !== "EEXIST") return false;
					const lease = readLease(dir);
					if (lease?.token === leaseToken) return true;
					if (leaseIsBusy(lease)) return false;
					try {
						unlinkSync(leasePath);
					} catch {}
				}
			} finally {
				try {
					unlinkSync(tmpPath);
				} catch {}
			}
		}
		return false;
	}

	function releaseLease(dir) {
		try {
			const lease = readLease(dir);
			if (lease?.token === leaseToken) unlinkSync(path.join(dir, LEASE_FILE));
		} catch {}
	}

	function listPoolAccounts() {
		const busy = runningAccountDirs();
		for (const item of retiring.values()) {
			if (item.accountDir) busy.add(item.accountDir);
		}
		if (active?.accountDir) busy.add(active.accountDir);
		let entries;
		try {
			entries = readdirSync(stateDir).filter((name) => name.startsWith("account-"));
		} catch {
			return [];
		}
		const accounts = [];
		for (const name of entries) {
			const dir = path.join(stateDir, name);
			if (busy.has(dir) || isBadAccount(dir)) continue;
			const account = accountFromDir(dir);
			if (!account) continue;
			const lease = readLease(dir);
			if (leaseIsBusy(lease)) continue;
			accounts.push(account);
		}
		for (let i = accounts.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[accounts[i], accounts[j]] = [accounts[j], accounts[i]];
		}
		return accounts;
	}

	function acquirePoolAccount(exclude) {
		for (const account of listPoolAccounts()) {
			if (exclude?.has(account.dir)) continue;
			if (!tryAcquireLease(account.dir)) continue;
			return account;
		}
		return null;
	}

	async function registerAccount(dir, attempt) {
		const proxyUrl = active?.port ? `http://127.0.0.1:${active.port}` : null;
		const useProxy = proxyUrl && attempt === 2;
		const env = useProxy
			? { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl }
			: undefined;
		await runCommand(wgcf, ["register", "--accept-tos"], dir, 12_000, env);
	}

	async function prepareAccount() {
		const dir = path.join(stateDir, `account-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
		mkdirSync(dir, { recursive: true });
		let lastError = null;
		let registered = false;
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				await registerAccount(dir, attempt);
				registered = true;
				break;
			} catch (error) {
				lastError = error;
				try {
					unlinkSync(path.join(dir, "wgcf-account.toml"));
				} catch {}
				if (attempt < 3 && !/429|too many requests/i.test(error?.message ?? String(error))) {
					await sleep(800 * attempt + Math.floor(Math.random() * 300));
				} else {
					break;
				}
			}
		}
		if (!registered) throw new Error(`prepare account failed: ${lastError?.message ?? lastError}`);
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				await runCommand(wgcf, ["generate"], dir, 10_000);
				const profilePath = path.join(dir, "wgcf-profile.conf");
				if (!existsSync(profilePath)) throw new Error("wgcf generate did not create wgcf-profile.conf");
				return { dir, profilePath };
			} catch (error) {
				lastError = error;
				if (attempt < 2) await sleep(500);
			}
		}
		throw new Error(`prepare account failed: ${lastError?.message ?? lastError}`);
	}

	async function acquireFreshAccount() {
		const now = Date.now();
		if (now < freshRegistrationBlockedUntil) return null;
		while (freshRegistrations.length > 0 && now - freshRegistrations[0] >= FRESH_REGISTRATION_WINDOW_MS) {
			freshRegistrations.shift();
		}
		if (freshRegistrations.length >= FRESH_REGISTRATION_LIMIT) return null;
		freshRegistrations.push(now);
		try {
			const account = await prepareAccount();
			if (tryAcquireLease(account.dir)) return account;
			releaseLease(account.dir);
			throw new Error("new account lease unavailable");
		} catch (error) {
			const message = error?.message ?? String(error);
			if (/429|too many requests/i.test(message)) {
				freshRegistrationBlockedUntil = Date.now() + REGISTRATION_BLOCK_MS;
				manager.log(`WARP registration rate-limited; pausing fresh registrations for ${REGISTRATION_BLOCK_MS / 60_000}m`);
			}
			throw error;
		}
	}

	async function acquireAccount(exclude, preferFresh = false) {
		if (preferFresh) {
			try {
				const fresh = await acquireFreshAccount();
				if (fresh) return fresh;
			} catch (error) {
				const fallback = acquirePoolAccount(exclude);
				if (fallback) return fallback;
				throw new Error(`no WARP account available: ${error?.message ?? error}`);
			}
			const fallback = acquirePoolAccount(exclude);
			if (fallback) return fallback;
			throw new Error("no WARP account available: fresh registration limit reached");
		}
		const pooled = acquirePoolAccount(exclude);
		if (pooled) return pooled;
		try {
			const account = await prepareAccount();
			if (tryAcquireLease(account.dir)) return account;
			throw new Error("new account lease unavailable");
		} catch (error) {
			const fallback = acquirePoolAccount(exclude);
			if (fallback) return fallback;
			throw new Error(`no WARP account available: ${error?.message ?? error}`);
		}
	}

	async function startWireproxy(account, endpoint, port) {
		const profile = normalizeProfile(readFileSync(account.profilePath, "utf8")).replace(
			/^Endpoint = .*/m,
			`Endpoint = ${endpoint}:2408`,
		);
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
		let exited = false;
		child.once("error", () => {
			exited = true;
		});
		child.once("exit", () => {
			exited = true;
		});
		if (!child.pid) return null;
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
				process.kill(old.pid, "SIGKILL");
			} catch {}
			releaseLease(old.accountDir);
			manager.log(`retired wireproxy pid=${old.pid} port=${old.port}`);
		}, RETIRE_MS);
		timer.unref?.();
		retiring.set(old.pid, { timer, port: old.port, accountDir: old.accountDir });
	}

	async function doRotate(reason) {
		if (closed) throw new Error("WARP egress manager closed");
		const old = active;
		const oldIp = old?.ip;
		const preferFresh = !oldIp || isLimitedIp(oldIp);
		let lastError = "";
		const accountLimit = 3;
		const triedAccounts = new Set();
		for (let accountAttempt = 1; accountAttempt <= accountLimit; accountAttempt++) {
			let account;
			try {
				account = await acquireAccount(triedAccounts, preferFresh);
			} catch (error) {
				lastError = error?.message ?? String(error);
				manager.log(`account attempt ${accountAttempt}/${accountLimit} failed: ${lastError}`);
				if (closed) throw new Error("WARP egress manager closed");
				if (lastError.includes("no WARP account available")) break;
				if (accountAttempt < accountLimit) await sleep(Math.min(1000 * accountAttempt, 3000));
				continue;
			}
			if (closed) {
				releaseLease(account.dir);
				throw new Error("WARP egress manager closed");
			}
			triedAccounts.add(account.dir);
			let attempted = false;
			let startedAny = false;
			const candidates = endpoints.slice(0, Math.min(endpoints.length, 5));
			for (const endpoint of candidates) {
				if (closed) {
					lastError = "WARP egress manager closed";
					break;
				}
				let port;
				try {
					port = await allocatePort();
				} catch (error) {
					lastError = error?.message ?? String(error);
					break;
				}
				if (closed) {
					lastError = "WARP egress manager closed";
					break;
				}
				attempted = true;
				const started = await startWireproxy(account, endpoint, port);
				if (!started) continue;
				if (closed) {
					try {
						process.kill(started.pid, "SIGKILL");
					} catch {}
					await sleep(50);
					lastError = "WARP egress manager closed";
					break;
				}
				startedAny = true;
				const alreadyLimited = isLimitedIp(started.ip);
				if ((oldIp && started.ip === oldIp) || alreadyLimited) {
					lastError = `WARP IP ${started.ip} is already limited`;
					manager.log(`endpoint ${endpoint} returned already-limited IP ${started.ip}, trying next`);
					try {
						process.kill(started.pid, "SIGKILL");
					} catch {}
					if (alreadyLimited) {
						badAccounts.set(account.dir, Date.now());
						await sleep(80);
						break;
					}
					await sleep(80);
					continue;
				}
				generation++;
				const current = { ...started, generation };
				active = current;
				if (old) retireActive(old);
				manager.log(`new IP ${oldIp ?? "none"} -> ${current.ip} (${endpoint}, gen ${generation}, ${reason})`);
				return current;
			}
			if (attempted && !startedAny) badAccounts.set(account.dir, Date.now());
			releaseLease(account.dir);
			if (closed) throw new Error("WARP egress manager closed");
			manager.log(`account ${path.basename(account.dir)} failed: ${lastError || "no working endpoint"}`);
		}
		throw new Error(`rotation failed: ${lastError || "no WARP account available"}`);
	}

	function rotateLocked(reason) {
		if (rotationPromise) return rotationPromise;
		rotationPromise = doRotate(reason).finally(() => {
			rotationPromise = null;
		});
		return rotationPromise;
	}

	manager.ensureActive = async function ensureActive(reason) {
		if (closed) throw new Error("WARP egress manager closed");
		if (active) return active;
		await rotateLocked(reason);
		if (!active) throw new Error("no active WARP egress");
		return active;
	};

	manager.ensureRotated = async function ensureRotated(seenGeneration, reason) {
		if (closed) throw new Error("WARP egress manager closed");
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
	};

	manager.cleanup = function cleanup() {
		closed = true;
		for (const [pid, item] of retiring) {
			clearTimeout(item.timer);
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
			releaseLease(item.accountDir);
		}
		retiring.clear();
		if (active) {
			try {
				process.kill(active.pid, "SIGKILL");
			} catch {}
			releaseLease(active.accountDir);
		}
		active = null;
	};

	return manager;
}

function getManager(options) {
	const stateDir = path.resolve(options.stateDir || path.join(os.homedir(), ".local", "share", "opencode-warp-egress"));
	const registry = globalThis[MANAGER_KEY] ?? (globalThis[MANAGER_KEY] = new Map());
	let manager = registry.get(stateDir);
	if (!manager || manager.version !== MANAGER_VERSION) {
		try {
			manager?.cleanup?.();
		} catch {}
		manager = createManager(stateDir);
		registry.set(stateDir, manager);
	}
	return manager;
}

function defaultStateDir() {
	return path.join(os.homedir(), ".local", "share", "opencode-warp-egress");
}

function nextAvailableAt(manager, stateDir) {
	if (typeof manager.nextAvailableAt === "function") return manager.nextAvailableAt();
	try {
		const parsed = JSON.parse(readFileSync(path.join(stateDir || defaultStateDir(), LIMITED_IPS_FILE), "utf8"));
		const now = Date.now();
		const byKey = new Map();
		for (const [rawIp, raw] of Object.entries(parsed)) {
			const key = limitKey(rawIp);
			const until = Number(raw);
			if (!key || !Number.isFinite(until) || until <= now) continue;
			if (until > (byKey.get(key) ?? 0)) byKey.set(key, until);
		}
		let earliest = null;
		for (const until of byKey.values()) {
			if (earliest === null || until < earliest) earliest = until;
		}
		return earliest;
	} catch {
		return null;
	}
}

function formatWait(ms) {
	const seconds = Math.max(1, Math.ceil(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const remainder = seconds % 60;
	return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

async function limitResponseWithHint(response, manager, stateDir) {
	const until = nextAvailableAt(manager, stateDir);
	if (!until) return response;
	const remaining = until - Date.now();
	if (!Number.isFinite(remaining) || remaining <= 0) return response;
	let text;
	try {
		text = await response.clone().text();
	} catch {
		return response;
	}
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		return response;
	}
	const error = body?.error && typeof body.error === "object" ? body.error : body;
	if (!error || typeof error !== "object") return response;
	const existing = typeof error.message === "string" ? error.message.replace(/\s+/g, " ").trim() : "";
	const clock = new Date(until).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
	const hint = `Fastest next WARP IP in ${formatWait(remaining)} (at ${clock}).`;
	error.type = "WarpEgressRateLimited";
	error.message = existing ? `${hint} ${existing}` : `Free usage limit reached. ${hint}`;
	const headers = new Headers(response.headers);
	headers.delete("content-length");
	headers.delete("content-encoding");
	headers.set("content-type", "application/json");
	headers.set("x-should-retry", "false");
	try {
		await response.body?.cancel();
	} catch {}
	return new Response(JSON.stringify(body), {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

async function warpFetch(event, manager, maxAttempts, notify, stateDir) {
	const log = (message) => {
		if (notify) console.error(`[warp-egress] ${message}`);
	};
	const backoff = (attempt) => Math.min(4000, 500 * 2 ** Math.min(attempt - 1, 3)) + Math.floor(Math.random() * 250);
	let lastError = null;
	let blockedGeneration = null;
	let blockReason = "";
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		let state;
		try {
			state = await manager.ensureActive("request");
			if (blockedGeneration !== null) {
				if (state.generation === blockedGeneration) {
					state = await manager.ensureRotated(state.generation, blockReason);
				}
				blockedGeneration = null;
			}
		} catch (error) {
			lastError = error;
			log(`rotation failed (attempt ${attempt}/${maxAttempts}): ${error?.message ?? error}`);
			if (error?.message === "WARP egress manager closed") break;
			if (attempt < maxAttempts) await sleep(backoff(attempt));
			continue;
		}
		let response;
		try {
			response = await fetch(event.request.clone(), { proxy: `http://127.0.0.1:${state.port}` });
		} catch (error) {
			lastError = error;
			log(`request failed via ${state.ip}: ${error?.message ?? error}`);
			blockedGeneration = state.generation;
			blockReason = "network error";
			if (attempt < maxAttempts) await sleep(Math.min(1000, backoff(attempt)));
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
		manager.markLimited?.(state.ip, parseRetryAfterMs(response));
		log(`rate limited (${response.status}) via ${state.ip} attempt ${attempt}/${maxAttempts}: ${detail}`);
		if (attempt >= maxAttempts) {
			event.response = await limitResponseWithHint(response, manager, stateDir);
			return;
		}
		try {
			await response.body?.cancel();
		} catch {}
		blockedGeneration = state.generation;
		blockReason = `upstream ${response.status}`;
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
		let config = loadConfig(file) ?? { enabled: true, targets: DEFAULT_TARGETS, maxAttempts: DEFAULT_MAX_ATTEMPTS, notify: true };
		const applyManagerOptions = (manager) => {
			manager.notify = config.notify !== false;
		};
		await ctx.session.hook("http.request", async (event) => {
			if (!config.enabled || config.targets.length === 0) return;
			const target = config.targets.find((item) => matchesTarget(item, event));
			if (!target) return;
			const manager = getManager(config);
			applyManagerOptions(manager);
			await warpFetch(event, manager, config.maxAttempts, config.notify !== false, config.stateDir);
		});
		if (config.enabled && config.targets.length > 0) {
			const manager = getManager(config);
			applyManagerOptions(manager);
			void manager.warmup().catch((error) => {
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

export { limitKey, normalizeProfile };
