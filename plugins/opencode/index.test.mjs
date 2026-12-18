import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { Agent, createServer, globalAgent, request as httpRequest } from "node:http";
import { connect, Socket } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { make as makeAI, Media } from "@opencode/ai";
import * as OpenAI from "@opencode/ai/providers/openai";
import { Model } from "@opencode/plugin";
import plugin, * as bridgeModule from "./index.ts";
import { isPrivateGroup, privateGroupRecords, supportsPrivateGroupNSS } from "./private-group.ts";

const placeholder = { token: "synthetic.fixture.signature", account_id: "subswapper-proxy" };
// Never let the caller's integration environment turn synthetic tests into
// reads of an installed placeholder or calls to a running proxy.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("SUBSWAPPER_")) delete process.env[key];
}
function secretEqual(actual, expected, message = "credential must match the synthetic fixture") {
  assert.equal(actual === expected, true, message);
}
async function rejectsSafely(promise, accepts = () => true) {
  let matched = false;
  try { await promise; } catch (error) { matched = accepts(error); }
  assert.equal(matched, true, "operation must reject with the expected safe error");
}
async function server(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}
async function fixture(t, handler = (_, response) => response.end("synthetic response"), inventory) {
  assert.equal(Object.keys(process.env).some(key => key.startsWith("SUBSWAPPER_")), false, "fixture must not inherit Subswapper environment");
  const directory = await mkdtemp(join(tmpdir(), "subswapper-opencode-test-"));
  await chmod(directory, 0o700);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const proxy = await server(t, (r, w) => {
    assert.equal(r.headers["x-subswapper-bridge"] === undefined, true, "upstream must not receive the bridge capability header");
    if (inventory && r.url === "/backend-api/codex/models?client_version=2.2.6") return inventory(w);
    if (r.url === "/backend-api/codex/models?client_version=2.2.6") { secretEqual(r.headers.authorization, `Bearer ${placeholder.token}`); w.setHeader("content-type", "application/json"); w.end(JSON.stringify({ models: [{ slug: "gpt-synthetic", supported_reasoning_levels: [{ effort: "high" }] }] })); return; }
    handler(r, w);
  });
  const path = join(directory, "tokens", "codex", "proxy-placeholder.json");
  await mkdir(join(directory, "tokens", "codex"), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(placeholder), { mode: 0o600 });
  const config = join(directory, "config.json");
  await writeFile(config, JSON.stringify({ state_path: join(directory, "state.json"), services: [
    { name: "codex", kind: "codex", proxy_listen: proxy.slice(7) },
  ] }), { mode: 0o600 });
  return { directory, path, config, baseURL: `${proxy}/backend-api/codex`, endpoint: `${proxy}/backend-api/codex/responses` };
}
async function harness(t, options, overrides = [], { storageEntries = [], claudeCatalog = [], providerHeaders = {}, probe, onRead } = {}) {
  // Do not start a real Claude installation from any synthetic routing test.
  t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    if (probe) child.stdin.once("data", async chunk => {
      const models = await probe();
      if (!models) return child.emit("error", new Error("synthetic runtime failure"));
      child.stdout.write(JSON.stringify({ type: "control_response", response: {
        request_id: JSON.parse(chunk).request_id, subtype: "success", response: { models },
      } }) + "\n");
    });
    else queueMicrotask(() => child.emit("error", new Error("synthetic missing Claude executable")));
    return child;
  });
  const hooks = new Map();
  const provider = { settings: { transport: "websocket", encoding: "gzip", retained: true }, headers: providerHeaders };
  const claudeProvider = { activation: "disabled" };
  const models = new Map([["claude-agent", claudeCatalog]]);
  const storage = new Map(storageEntries);
  const cleanup = await plugin.setup({ options, provider: {
    async transform(callback) { callback({
      get(id) { return { provider: { id }, models: new Map((id === "claude-agent" ? claudeCatalog : []).map(model => [model.id, model])) }; },
      update(id, update) { assert.equal(["openai", "claude-agent"].includes(id), true); update(id === "openai" ? provider : claudeProvider); },
      models: { set(id, inventory) { models.set(id, inventory); } },
    }); },
  }, model: { async transform(callback) { models.set("openai", [...(models.get("openai") ?? []), ...overrides]); callback({
    list() { return models.get("openai") ?? []; },
    remove(id, modelID) { models.set(id, models.get(id).filter(model => model.id !== modelID)); },
    update(id, modelID, callback) { callback(models.get(id).find(model => model.id === modelID)); },
  }); } }, storage: { async get(key) { onRead?.(key); return storage.get(key); }, async set(key, value) { storage.set(key, value); } }, session: {
    async hook(name, callback, options) { assert.deepEqual(options, { providerID: "openai" }); hooks.set(name, callback); },
  } });
  if (cleanup) t.after(cleanup);
  return { hooks, provider, claudeProvider, models, storage };
}
function request(endpoint, raw = '\n{ "instructions": "keep", "stream": true, "tools": [], "max_output_tokens":123 }\n', signal) {
  return new Request(endpoint, { method: "POST", headers: { authorization: "Bearer dummy", "content-type": "application/json", "x-keep": "yes" }, body: raw, signal });
}
async function nativeDispatch(request) {
  // The real SDK conversion drops Request.redirect. Exercise that boundary,
  // not a direct fetch of the hook's original Web Request.
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const response = yield* HttpClient.execute(HttpClientRequest.fromWeb(request));
    return { status: response.status, body: yield* response.text, headers: response.headers };
  }).pipe(Effect.provide(FetchHttpClient.layer))));
}

// Each peer scan starts by reading /proc/self/net/tcp. Hold every scan there
// until released; `fail` makes the next N held scans throw instead.
function holdPeerReads(t) {
  const events = new EventEmitter();
  const held = [];
  let scans = 0, open = false, failures = 0;
  const originalOpen = fsPromises.open, originalRead = fsPromises.readFile;
  const wait = async path => {
    if (path !== "/proc/self/net/tcp") return;
    scans++;
    const fails = failures > 0 && failures--;
    events.emit("scan");
    if (!open) await new Promise(resolve => held.push(resolve));
    if (fails) throw Object.assign(new Error("synthetic peer read failure"), { code: "EIO" });
  };
  const openMock = t.mock.method(fsPromises, "open", async (...args) => { await wait(args[0]); return originalOpen(...args); });
  const readMock = t.mock.method(fsPromises, "readFile", async (...args) => { await wait(args[0]); return originalRead(...args); });
  syncBuiltinESMExports();
  const release = () => { open = true; for (const resolve of held.splice(0)) resolve(); };
  t.after(() => { release(); openMock.mock.restore(); readMock.mock.restore(); syncBuiltinESMExports(); });
  return {
    get scans() { return scans; },
    get held() { return held.length; },
    release,
    releaseOne() { held.shift()?.(); },
    hold() { open = false; },
    fail(count) { failures = count; },
    until(count) { return new Promise(resolve => { if (scans >= count) resolve(); else events.on("scan", () => { if (scans >= count) resolve(); }); }); },
  };
}
function overridePeerQueue(t, limits) {
  const saved = { ...bridgeModule.peerQueueLimits };
  Object.assign(bridgeModule.peerQueueLimits, limits);
  t.after(() => Object.assign(bridgeModule.peerQueueLimits, saved));
}
// One fresh TCP connection per call, so every request needs its own peer scan.
function statelessStatus(baseURL, path = "/decisions") {
  return new Promise((resolve, reject) => {
    const connection = httpRequest(baseURL + path, { method: "POST", agent: false, headers: { "content-type": "application/json" } }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.once("end", () => resolve({ status: response.statusCode, retry: response.headers["x-should-retry"] ?? null, body }));
      response.once("error", reject);
    });
    connection.once("error", reject);
    connection.end("{}");
  });
}
// Records the bridge's test-only queue events. `until` also matches past events.
function observePeerQueue(t) {
  const events = [];
  const emitter = new EventEmitter();
  bridgeModule.peerQueueTesting.observe = event => { events.push(event); emitter.emit("event"); };
  t.after(() => { bridgeModule.peerQueueTesting.observe = undefined; });
  const matches = filter => events.filter(event => Object.entries(filter).every(([key, value]) => event[key] === value));
  return {
    matches,
    until(filter, count = 1) {
      return new Promise(resolve => {
        const check = () => {
          const found = matches(filter);
          if (found.length < count) return false;
          emitter.off("event", check); resolve(found[count - 1]); return true;
        };
        if (!check()) emitter.on("event", check);
      });
    },
  };
}
function fakePeerClock(t, start = 0) {
  const saved = bridgeModule.peerQueueTesting.now;
  const clock = { now: start };
  bridgeModule.peerQueueTesting.now = () => clock.now;
  t.after(() => { bridgeModule.peerQueueTesting.now = saved; });
  return clock;
}
// Collects raw HTTP/1.1 responses from one socket, in order.
function rawResponses(client) {
  let text = "";
  const events = new EventEmitter();
  client.on("data", chunk => { text += chunk; events.emit("data"); });
  // Fixed-length bodies have no trailing newline, so a status line can follow mid-line.
  const statuses = () => [...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map(match => Number(match[1]));
  return {
    statuses,
    until(count) {
      return new Promise(resolve => {
        const check = () => { if (statuses().length < count) return false; events.off("data", check); resolve(statuses()); return true; };
        if (!check()) events.on("data", check);
      });
    },
    closed: new Promise(resolve => client.once("close", () => resolve(text))),
  };
}
async function rawClient(t, baseURL) {
  const client = connect(Number(new URL(baseURL).port), "127.0.0.1");
  t.after(() => client.destroy());
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  return client;
}
const rawRequest = (path = "/decisions", close = false) => `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n${close ? "Connection: close\r\n" : ""}\r\n{}`;
// One raw stateless request on a fresh socket whose client port is known, so
// queue events can be matched to it.
async function rawStateless(t, baseURL, path = "/decisions") {
  const client = await rawClient(t, baseURL);
  const responses = rawResponses(client);
  client.write(rawRequest(path, true));
  const result = responses.closed.then(text => ({
    status: responses.statuses()[0] ?? null,
    retry: text.match(/^x-should-retry: (\S+)/im)?.[1] ?? null,
    busy: text.includes("Subswapper: bridge peer verification busy; retry"),
  }));
  return { port: client.localPort, client, result };
}
const busyReply = { status: 503, retry: "true", busy: true };
// With scans held, exactly four fresh sockets start a scan and a fifth waits.
// Proves no slot leaked and none was released twice.
async function assertFourFreeSlots(hold, queue, baseURL) {
  hold.hold();
  const start = hold.scans, enqueued = queue.matches({ type: "enqueue" }).length;
  const probes = Array.from({ length: 5 }, () => statelessStatus(baseURL));
  const outcome = await Promise.race([queue.until({ type: "enqueue" }, enqueued + 1), hold.until(start + 5).then(() => "fifth scan")]);
  assert.notEqual(outcome, "fifth scan", "a fifth concurrent scan means a slot was released twice");
  assert.deepEqual([outcome.waiters, outcome.inFlight], [1, 4], "the fifth probe must wait behind four held slots");
  await nextTurn();
  assert.equal(hold.scans, start + 4, "fewer than four running scans means a slot leaked");
  hold.release();
  assert.deepEqual((await Promise.all(probes)).map(result => result.status), [200, 200, 200, 200, 200]);
}

test("inherited Subswapper environment cannot enter synthetic fixtures", () => {
  for (const [file, name] of [
    ["index.test.mjs", "real SDK pin and provider settings; config option alone derives proxy and placeholder"],
    ...(platform() === "linux" ? [["index.test.mjs", "real native SDK images and decisions route despite integration API-key replacement and without session hooks"]] : []),
    ["catalog.test.mjs", "Claude discovery sends initialize control only, bounds output, and closes without a prompt"],
  ]) {
    const inherited = {
      SUBSWAPPER_CODEX_PLACEHOLDER: "/synthetic/inherited-placeholder.json",
      SUBSWAPPER_CODEX_PROXY_URL: "http://127.0.0.1:1",
      SUBSWAPPER_ARBITRARY: "synthetic-inherited-value",
      SUBSWAPPER_LIVE_TEST: "1",
    };
    const child = childProcess.spawnSync(process.execPath, ["--test", `--test-name-pattern=^${name}$`, file], {
      cwd: new URL(".", import.meta.url), env: { ...Object.fromEntries(Object.keys(process.env).filter(key => !key.startsWith("SUBSWAPPER_") && key !== "NODE_TEST_CONTEXT" && key !== "OPENAI_API_KEY").map(key => [key, process.env[key]])), ...inherited }, encoding: "utf8", timeout: 30000, maxBuffer: 1024 * 1024,
    });
    // Keep captured output private, including on failure. Only booleans reach
    // assertion diagnostics, never headers, paths, or inherited values.
    assert.equal(child.status === 0, true, `${file} must isolate inherited Subswapper environment`);
    assert.equal(child.stdout.includes(name), true, "selected synthetic child test must actually run");
    assert.equal(Object.values(inherited).filter(value => value !== "1").some(value => `${child.stdout}${child.stderr}`.includes(value)), false, "child output must not expose inherited fixture values");
  }
});

test("real SDK pin and provider settings; config option alone derives proxy and placeholder", async t => {
  const packageJSON = JSON.parse(await readFile(new URL("./package.json", import.meta.url)));
  assert.equal(packageJSON.dependencies["@opencode/plugin"], "2.2.6");
  const f = await fixture(t);
  const { hooks, provider, storage } = await harness(t, { config: f.config });
  assert.equal(provider.settings.transport, "websocket");
  assert.equal(provider.settings.retained, true);
  assert.equal("encoding" in provider.settings, false);
  assert.deepEqual(provider.settings.compaction, { type: "native" });
  const event = { headers: {}, sessionID: "synthetic-session" };
  await hooks.get("model.request")(event);
  assert.equal(event.baseURL, provider.settings.baseURL);
  secretEqual(event.headers.authorization, `Bearer ${event.headers["x-subswapper-bridge"]}`);
  assert.equal(provider.settings.apiKey, "subswapper-bridge");
  assert.deepEqual(provider.headers, { originator: "opencode", "x-codex-beta-features": "remote_compaction_v2" });
  assert.equal(/^Bearer [0-9a-f]{64}$/.test(event.headers.authorization), true, "request must use a bridge capability");
  const provenance = storage.get("catalog-discovery-v1");
  assert.equal(provenance.openai.source, "backend");
  assert.equal(provenance.openai.textFallback, false);
  assert.deepEqual(provenance.openai.wireModelIDs, ["gpt-synthetic"]);
  assert.equal(provenance.claude.source, "unavailable");
  assert.equal(JSON.stringify(provenance).includes(placeholder.token), false);
  assert.equal(JSON.stringify(provenance).includes(event.headers["x-subswapper-bridge"]), false);
  assert.equal(hooks.has("title"), false, "production plugin must not replace user titles");
  const retry = { decision: { retry: true, delay: 5 } };
  hooks.get("retry")(retry);
  assert.deepEqual(retry.decision, { retry: false });
});

test("credential assertion failures never include compared values", () => {
  const values = ["synthetic-private-actual", "synthetic-private-expected"];
  let failure;
  try { secretEqual(...values); } catch (error) { failure = error; }
  assert.equal(failure instanceof assert.AssertionError, true, "credential mismatch must fail");
  assert.equal(values.some(value => String(failure).includes(value)), false, "credential failure message must not expose compared values");
  assert.equal(typeof failure.actual === "boolean" && typeof failure.expected === "boolean", true, "credential assertion diagnostics must contain only booleans");
});

test("bridge capability stays out of provider, model and storage JSON", async t => {
  const f = await fixture(t);
  const override = { ...Model.Info.default("openai", "gpt-synthetic"), id: "custom",
    headers: { Authorization: "Bearer synthetic-private-key", "ChatGPT-Account-ID": "not-selected", "X-Subswapper-Bridge": "synthetic-private-key" } };
  const { hooks, provider, models, storage } = await harness(t, { config: f.config }, [override], {
    providerHeaders: { AUTHORIZATION: "Bearer synthetic-private-key", "ChatGPT-Account-ID": "not-selected", "X-Subswapper-Bridge": "synthetic-private-key", "x-retained": "yes" },
  });
  const event = { headers: {}, sessionID: "synthetic-session" };
  await hooks.get("model.request")(event);
  const capability = event.headers["x-subswapper-bridge"];
  assert.equal(typeof capability === "string" && /^[0-9a-f]{64}$/.test(capability), true, "session hook must inject a capability");
  secretEqual(event.headers.authorization, `Bearer ${capability}`);
  const json = JSON.stringify({ provider, models: [...models.values()], storage: [...storage.values()] });
  assert.equal(json.includes(capability), false, "static JSON must not contain the live capability");
  assert.equal(/[0-9a-f]{64}/.test(json), false, "static JSON must not contain any capability-shaped value");
  for (const value of [provider, ...[...models.values()].flat()]) {
    assert.equal(Object.keys(value.headers ?? {}).some(key => ["authorization", "chatgpt-account-id", "x-subswapper-bridge"].includes(key.toLowerCase())), false, "static headers must not contain authentication keys");
  }
  assert.equal(provider.headers["x-retained"], "yes");
});

test("ownSocketPeer verifies the client-side inode against process descriptors and fails closed", async t => {
  const header = "  sl  local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n";
  const row = (inode = "12345", port = "C350", address = "0100007F") =>
    `  0: ${address}:${port} ${address}:A028 01 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1 0000000000000000\n`;
  const mapped = "0000000000000000FFFF00000100007F";
  for (const [name, tcp, tcp6, target, expected, failure] of [
    ["match", row(), "", "socket:[12345]", true],
    ["mapped IPv4 match", "", row("12345", "C350", mapped), "socket:[12345]", true],
    ["inode zero", row("0"), "", "socket:[0]", false],
    ["no row", "", "", "socket:[12345]", false],
    ["different client port", row("12345", "C351"), "", "socket:[12345]", false],
    ["different server port", row().replace(":A028", ":A029"), "", "socket:[12345]", false],
    ["non-established client", row().replace(" 01 ", " 06 "), "", "socket:[12345]", false],
    ["no matching fd", row(), "", "socket:[54321]", false],
    ["non-exact fd target", row(), "", "socket:[12345] extra", false],
    ["duplicate identical row", row() + row(), "", "socket:[12345]", true],
    ["two different inodes", row() + row("54321"), "", "socket:[12345]", false],
    ["ambiguous tables", row(), row("54321", "C350", mapped), "socket:[12345]", false],
    ["malformed inode", row("not-an-inode"), "", "socket:[12345]", false],
    ["malformed table", "malformed\n", "", "socket:[12345]", false],
    ["table read error", row(), "", "socket:[12345]", false, "readFile"],
    ["fd list error", row(), "", "socket:[12345]", false, "readdir"],
    ["fd read error", row(), "", "socket:[12345]", false, "readlink"],
    ["vanished unrelated fd is skipped", row(), "", "socket:[12345]", true, "vanished"],
    ["missing tcp6 table", row(), "", "socket:[12345]", true, "no-tcp6"],
    ["unreadable tcp6 table", row(), "", "socket:[12345]", false, "tcp6-denied"],
  ]) {
    await t.test(name, async () => {
      const read = {
        async readFile(path) { if (failure === "readFile") throw new Error("synthetic read failure");
          if (path.endsWith("tcp6") && (failure === "no-tcp6" || failure === "tcp6-denied")) throw Object.assign(new Error("synthetic read failure"), { code: failure === "no-tcp6" ? "ENOENT" : "EACCES" }); assert.equal(["/proc/self/net/tcp", "/proc/self/net/tcp6"].includes(path), true); return header + (path.endsWith("tcp6") ? tcp6 : tcp); },
        async readdir(path) { if (failure === "readdir") throw new Error("synthetic read failure"); assert.equal(path, "/proc/self/fd"); return failure === "vanished" ? ["6", "7"] : ["7"]; },
        async readlink(path) { if (failure === "readlink" || path === "/proc/self/fd/6") throw new Error("synthetic read failure"); assert.equal(path, "/proc/self/fd/7"); return target; },
      };
      assert.equal(await bridgeModule.ownSocketPeer(50000, 41000, read, "LE"), expected);
    });
  }
});

test("ownSocketPeer supports both byte orders, bounds proc input and retries a missing owner once", async t => {
  const header = "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n";
  const row = address => `0: ${address}:C350 ${address}:A028 01 00000000:00000000 00:00000000 00000000 1000 0 12345\n`;
  for (const [order, ipv4, mapped] of [
    ["LE", "0100007F", "0000000000000000FFFF00000100007F"],
    ["BE", "7F000001", "00000000000000000000FFFF7F000001"],
  ]) {
    for (const table of ["tcp", "tcp6"]) {
      await t.test(`${order} ${table}`, async () => {
        const read = {
          async readFile(path) { return header + (path.endsWith("/" + table) ? row(table === "tcp" ? ipv4 : mapped) : ""); },
          async readdir() { return ["7"]; },
          async readlink() { return "socket:[12345]"; },
        };
        assert.equal(await bridgeModule.ownSocketPeer(50000, 41000, read, order), true);
      });
    }
  }
  for (const scenario of ["table oversize", "fd list oversize", "first table misses", "first fd scan misses", "always missing"]) {
    await t.test(scenario, async () => {
      let attempts = 0, fdScans = 0, links = 0;
      const read = {
        async readFile(path) {
          if (path.endsWith("/tcp")) attempts++;
          if (scenario === "table oversize" && path.endsWith("/tcp")) return header + row("0100007F") + " ".repeat(4 * 1024 * 1024);
          return header + (path.endsWith("/tcp") && scenario !== "always missing" && !(scenario === "first table misses" && attempts === 1) ? row("0100007F") : "");
        },
        async readdir() { fdScans++; return scenario === "fd list oversize" ? Array.from({ length: 65537 }, (_, i) => String(i)) : ["7"]; },
        async readlink() { links++; return scenario === "first fd scan misses" && fdScans === 1 ? "socket:[54321]" : "socket:[12345]"; },
      };
      assert.equal(await bridgeModule.ownSocketPeer(50000, 41000, read, "LE"), ["first table misses", "first fd scan misses"].includes(scenario));
      assert.equal(attempts, ["first table misses", "first fd scan misses", "always missing"].includes(scenario) ? 2 : 1);
      if (scenario.endsWith("oversize")) assert.equal(links, 0, "oversized input must fail before scanning descriptors");
    });
  }
});

async function catalogFixture(t) {
  const extra = { account_id: "private-account", headers: { authorization: "private-header" }, token: placeholder.token };
  const state = {
    now: 1800000000000, reads: 0, requests: 0, spawns: 0,
    backend: { ...extra, models: [{ slug: "gpt-test", display_name: "Test", ...extra, context_window: 123,
      max_output_tokens: 45, supported_reasoning_levels: [{ effort: "high", ...extra }, { effort: "private-effort" }] },
      { slug: "hidden-test", visibility: "hidden" }] },
    runtime: [{ value: "opus", resolvedModel: "claude-opus-synthetic", supportedEffortLevels: ["high"], ...extra }],
  };
  t.mock.method(Date, "now", () => state.now);
  const f = await fixture(t, undefined, async response => {
    state.requests++;
    state.started?.();
    await state.hold;
    if (!state.backend) response.statusCode = 503;
    response.end(JSON.stringify(state.backend));
  });
  state.setup = async storageEntries => {
    const result = await harness(t, { config: f.config }, [], {
      storageEntries,
      onRead() { state.reads++; state.started?.(); },
      async probe() { state.spawns++; state.started?.(); await state.hold; return state.runtime; },
    });
    return { ...result, ...result.storage.get("catalog-discovery-v1") };
  };
  return Object.assign(state, f);
}

test("catalog cache shares held cold probes but never bridges, then skips probes for memory and storage", { timeout: 10000 }, async t => {
  const c = await catalogFixture(t);
  const gate = Promise.withResolvers(), ready = Promise.withResolvers();
  c.hold = gate.promise;
  c.started = () => { if (c.requests && c.spawns && c.reads === 4) ready.resolve(); };
  const pending = Promise.all([c.setup(), c.setup()]);
  try { await ready.promise; } finally { gate.resolve(); }
  const [a, b] = await pending;
  assert.notEqual(a.provider.settings.baseURL, b.provider.settings.baseURL);
  for (const result of [a, b]) {
    assert.deepEqual([result.openai.source, result.claude.source], ["backend", "runtime"]);
    assert.deepEqual(result.openai.wireModelIDs, ["gpt-test"]);
    assert.equal(result.models.get("claude-agent")[0].id, "opus");
    const json = JSON.stringify([...result.storage]);
    for (const value of ["private-account", "private-header", "private-effort", placeholder.token, c.path, c.baseURL, "hidden-test"])
      assert.equal(json.includes(value), false);
  }
  assert.deepEqual([c.requests, c.spawns], [1, 1]);
  c.now += 299999;
  const warm = await c.setup();
  assert.deepEqual([warm.openai.source, warm.claude.source, c.reads], ["memory", "memory", 4]);
  bridgeModule.resetCatalogCache();
  const stored = await c.setup(warm.storage);
  for (const info of [stored.openai, stored.claude]) {
    assert.equal(info.source, "cache");
    assert.equal(info.ageMs, 299999);
    assert.equal(info.fresh, true);
  }
  assert.equal(stored.openai.textFallback, false);
  const model = stored.models.get("openai").find(m => m.id === "gpt-test");
  assert.deepEqual(model.limit, { input: 123, output: 45, context: 168 });
  assert.deepEqual(model.variants.map(v => v.id), ["high"]);
  assert.deepEqual([c.requests, c.spawns], [1, 1]);
  c.now++;
  c.backend = { models: [] };
  c.runtime = [{ value: "new" }];
  const refreshed = await c.setup(a.storage);
  assert.deepEqual([c.requests, c.spawns], [2, 2]);
  assert.deepEqual([refreshed.openai.source, refreshed.claude.source], ["backend", "runtime"]);
  assert.deepEqual(refreshed.openai.wireModelIDs, []);
  assert.deepEqual(refreshed.storage.get("openai-models-v1").models, []);
  c.now += 300000;
  c.backend = null;
  const empty = await c.setup();
  assert.deepEqual([empty.openai.source, empty.openai.textFallback], ["memory", false]);
});

test("fresh memory is not a fallback when Claude finishes after OpenAI TTL", async t => {
  const c = await catalogFixture(t);
  await c.setup();
  c.now += 299999;
  const previous = process.env.OPENCODE_CLAUDE_PATH;
  t.after(() => { if (previous === undefined) delete process.env.OPENCODE_CLAUDE_PATH; else process.env.OPENCODE_CLAUDE_PATH = previous; });
  process.env.OPENCODE_CLAUDE_PATH = "other-claude";
  c.started = () => { c.now++; };
  const crossing = await c.setup();
  assert.equal(crossing.openai.fresh, false);
  assert.equal(crossing.openai.textFallback, false);
  assert.deepEqual([c.requests, c.spawns], [1, 2]);
});

test("catalog cache falls back on malformed responses and errors without extending either TTL", async t => {
  const c = await catalogFixture(t);
  const seed = await c.setup();
  c.runtime = null;
  c.backend = { models: "bad" };
  c.now += 300000;
  const stale = await c.setup();
  assert.deepEqual([stale.openai.source, stale.claude.source], ["memory", "memory"]);
  assert.equal(stale.openai.textFallback, true);
  c.backend = { models: [null, {}] };
  assert.equal((await c.setup()).openai.textFallback, true);
  bridgeModule.resetCatalogCache();
  c.backend = null;
  c.now = seed.checkedAt + 86400000;
  const last = await c.setup(seed.storage);
  for (const info of [last.openai, last.claude]) {
    assert.equal(info.source, "cache");
    assert.equal(info.ageMs, 86400000);
    assert.equal(info.fresh, false);
    assert.equal(info.fetchedAt, seed.checkedAt);
  }
  assert.equal(last.openai.textFallback, true);
  assert.deepEqual(last.openai.wireModelIDs, ["gpt-test"]);
  c.now++;
  const expired = await c.setup(last.storage);
  assert.deepEqual([expired.openai.source, expired.claude.source], ["unavailable", "unavailable"]);
  assert.deepEqual(expired.openai.wireModelIDs, []);
  assert.equal(expired.openai.textFallback, false);
  assert.deepEqual([c.requests, c.spawns], [5, 5]);
});

test("catalog timeouts use stale snapshots and recheck expiry after the probes", { timeout: 5000 }, async t => {
  const c = await catalogFixture(t);
  const seed = await c.setup();
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    ms === 15000 ? timeout(fn, 0) : timeout(fn, ms, ...args));
  const original = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => ms === 10000 ? AbortSignal.abort() : original(ms));
  c.hold = new Promise(() => {});
  c.now += 300000;
  const stale = await c.setup(seed.storage);
  assert.deepEqual([stale.openai.textFallback, stale.claude.source], [true, "memory"]);
  c.now = seed.checkedAt + 86400000;
  c.started = () => { if (c.spawns === 3) c.now++; };
  const expired = await c.setup(seed.storage);
  assert.deepEqual([expired.openai.source, expired.claude.source], ["unavailable", "unavailable"]);
});

test("catalog cache isolates route, placeholder path and executable and rejects legacy snapshots", async t => {
  const c = await catalogFixture(t);
  const other = await fixture(t);
  const keys = ["SUBSWAPPER_CODEX_PROXY_URL", "SUBSWAPPER_CODEX_PLACEHOLDER", "OPENCODE_CLAUDE_PATH"];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  process.env.OPENCODE_CLAUDE_PATH = "synthetic-first";
  const seed = await c.setup();
  c.runtime = null;
  c.backend = null;
  process.env.OPENCODE_CLAUDE_PATH = "synthetic-second";
  const changed = await c.setup(seed.storage);
  assert.deepEqual([changed.openai.source, changed.claude.source], ["memory", "unavailable"]);
  process.env.OPENCODE_CLAUDE_PATH = "synthetic-first";
  process.env.SUBSWAPPER_CODEX_PLACEHOLDER = other.path;
  const moved = await c.setup(seed.storage);
  assert.deepEqual([moved.openai.source, moved.claude.source], ["unavailable", "unavailable"]);
  process.env.SUBSWAPPER_CODEX_PLACEHOLDER = c.path;
  process.env.SUBSWAPPER_CODEX_PROXY_URL = other.baseURL.split("/backend-api")[0];
  const routed = await c.setup(seed.storage);
  assert.deepEqual(routed.openai.wireModelIDs, ["gpt-synthetic"]);
  assert.equal(routed.claude.source, "unavailable");
  bridgeModule.resetCatalogCache();
  delete process.env.SUBSWAPPER_CODEX_PROXY_URL;
  const legacy = await c.setup([["openai-models-v1", { fetchedAt: c.now, models: [{ slug: "old" }] }],
    ["claude-models-v1", { fetchedAt: c.now, models: [{ value: "old" }] }]]);
  assert.deepEqual([legacy.openai.source, legacy.claude.source], ["unavailable", "unavailable"]);
});

test("Claude cache fallback accepts the 24-hour boundary but rejects stale and future snapshots", async t => {
  const now = 1800000000000;
  const maxAge = 24 * 60 * 60 * 1000;
  const native = [{ ...Model.Info.default("claude-agent", "claude-opus-synthetic"), name: "Native Opus", time: { released: 123 }, limit: { context: 200000, output: 64000 } }];
  for (const [name, age, accepted] of [["fresh", 0, true], ["exactly 24 hours", maxAge, true], ["stale", maxAge + 1, false], ["future", -1, false]]) {
    await t.test(name, async t => {
      const f = await catalogFixture(t);
      const seed = await f.setup();
      bridgeModule.resetCatalogCache();
      f.now += age;
      const { models, storage, claudeProvider } = await harness(t, { config: f.config }, [], {
        claudeCatalog: native,
        storageEntries: seed.storage,
      });
      const provenance = storage.get("catalog-discovery-v1").claude;
      assert.equal(provenance.source, accepted ? "cache" : "unavailable");
      assert.equal(provenance.fetchedAt, accepted ? now : 0);
      assert.equal(provenance.ageMs, accepted ? age : 0);
      assert.equal(provenance.maxCacheAgeMs, maxAge);
      if (accepted) {
        assert.equal(claudeProvider.activation, "enabled");
        const inventory = models.get("claude-agent");
        assert.deepEqual(inventory.map(model => [model.id, model.modelID, model.name]), [["opus", "opus", "Native Opus (opus)"], ["claude-opus-synthetic", "claude-opus-synthetic", "Native Opus"]]);
        for (const model of inventory) {
          assert.deepEqual(model.time, native[0].time);
          assert.deepEqual(model.limit, native[0].limit);
          assert.deepEqual(model.variants, [{ id: "high", settings: { effort: "high" } }]);
        }
      } else {
        assert.equal(claudeProvider.activation, "disabled");
        assert.deepEqual(models.get("claude-agent"), native);
        assert.deepEqual(provenance.models, []);
      }
    });
  }
});

test("final model transform removes unavailable text and overrides public routing and pro settings", async t => {
  const f = await fixture(t);
  const source = Model.Info.default("openai", "gpt-synthetic");
  const overrides = [
    { ...source, id: "custom", settings: { baseURL: "https://api.openai.com/v1", apiKey: "synthetic-private-key", encoding: "gzip" }, headers: { Authorization: "Bearer synthetic-private-key", "ChatGPT-Account-ID": "not-selected", "X-Subswapper-Bridge": "synthetic-private-key" }, variants: [{ id: "pro", body: { reasoning: { mode: "pro" } } }], body: { reasoning: { mode: "pro" } } },
    { ...source, id: "o3-pro", modelID: "o3-pro" },
  ];
  const { models, provider } = await harness(t, { config: f.config }, overrides);
  const inventory = models.get("openai");
  assert.equal(inventory.some(model => model.id === "o3-pro"), false);
  const custom = inventory.find(model => model.id === "custom");
  assert.equal(custom.settings.baseURL, provider.settings.baseURL);
  secretEqual(custom.settings.apiKey, provider.settings.apiKey);
  assert.equal(custom.settings.encoding, undefined);
  assert.deepEqual(custom.variants, [{ id: "high", settings: { reasoningEffort: "high" } }]);
  assert.equal(custom.body.reasoning.mode, undefined);
  assert.deepEqual(custom.headers, {});
  assert.deepEqual(custom.cost, [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]);
});

test("session HTTP guard accepts the root-based bridge URL used by native model requests", async t => {
  const f = await fixture(t);
  const { hooks, provider } = await harness(t, { config: f.config });
  const event = { request: request(provider.settings.baseURL + "/responses") };
  await hooks.get("http.request")(event);
  assert.equal((await nativeDispatch(event.request)).body, "synthetic response");
  const handshake = { url: provider.settings.baseURL.replace("http:", "ws:") + "/responses", headers: {} };
  await hooks.get("experimental.ws.handshake")(handshake);
  assert.equal(handshake.url, provider.settings.baseURL.replace("http:", "ws:") + "/responses");
});

test("WebSocket handshake carries only bridge capability and streams duplex bytes", async t => {
  const f = await fixture(t);
  // A synthetic HTTP upgrade exercises the same Node transport as real WS
  // without introducing a WebSocket implementation dependency.
  const sockets = new Set();
  const upstream = createServer((_, response) => response.end('{"models":[]}'));
  upstream.on("upgrade", (r, socket, head) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    secretEqual(r.headers.authorization, `Bearer ${placeholder.token}`);
    secretEqual(r.headers["chatgpt-account-id"], placeholder.account_id);
    assert.equal(r.headers["x-subswapper-bridge"] === undefined, true, "WebSocket upstream must not receive the bridge capability header");
    assert.equal(r.url, "/backend-api/codex/responses?fixture=1");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    if (head.length) socket.write(head);
    socket.pipe(socket);
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); upstream.close(resolve); }));
  const baseURL = `http://127.0.0.1:${upstream.address().port}/backend-api/codex`;
  await writeFile(f.config, JSON.stringify({ state_path: join(f.directory, "state.json"), services: [{ name: "codex", proxy_listen: `127.0.0.1:${upstream.address().port}` }] }));
  const { hooks } = await harness(t, { config: f.config });
  const event = { url: baseURL.replace("http:", "ws:") + "/responses?fixture=1", headers: { authorization: "Bearer dummy", "chatgpt-account-id": "not-selected" } };
  await hooks.get("experimental.ws.handshake")(event);
  assert.equal(event.headers.authorization !== `Bearer ${placeholder.token}`, true, "handshake must not expose the placeholder");
  assert.equal(event.headers["chatgpt-account-id"] === undefined, true, "handshake must not expose an account header");
  const connection = httpRequest(event.url.replace("ws:", "http:"), { headers: { ...event.headers, connection: "Upgrade", upgrade: "websocket" } });
  const connected = new Promise((resolve, reject) => { connection.on("upgrade", (_, socket) => resolve(socket)); connection.on("response", r => reject(new Error(`upgrade rejected: ${r.statusCode}`))); connection.on("error", reject); });
  connection.end();
  const socket = await connected;
  t.after(() => socket.destroy());
  const echoed = new Promise((resolve, reject) => { socket.once("data", data => resolve(data.toString())); socket.once("error", reject); });
  socket.write("synthetic frame bytes");
  assert.equal(await echoed, "synthetic frame bytes");
  socket.destroy();
});

test("native HTTP dispatch preserves request bytes, headers and response stream without exposing placeholder", async t => {
  const raw = '\n{ "instructions": "keep", "stream": true, "tools": [], "max_output_tokens":123 }\n';
  const f = await fixture(t, async (r, w) => {
    assert.equal(r.url, "/backend-api/codex/responses");
    secretEqual(r.headers.authorization, `Bearer ${placeholder.token}`);
    secretEqual(r.headers["chatgpt-account-id"], placeholder.account_id);
    assert.equal(r.headers["x-keep"] === "yes", true, "custom header must survive dispatch");
    let body = ""; for await (const chunk of r) body += chunk;
    assert.equal(body, raw);
    w.setHeader("content-type", "text/event-stream");
    w.write("data: first\n\n");
    w.end("data: second\n\n");
  });
  const { hooks } = await harness(t, { config: f.config });
  const event = { request: request(f.endpoint, raw) };
  event.request.headers.set("content-length", String(Buffer.byteLength(raw)));
  await hooks.get("http.request")(event);
  assert.equal(event.request.headers.get("authorization") !== `Bearer ${placeholder.token}`, true, "native request must not expose the placeholder");
  assert.equal(event.request.headers.has("chatgpt-account-id"), false);
  const response = await nativeDispatch(event.request);
  assert.equal(response.status, 200);
  assert.equal(response.body, "data: first\n\ndata: second\n\n");
});

test("redirects cannot leak placeholder even after native conversion loses redirect policy", async t => {
  let leaked = 0;
  const sink = await server(t, (_, w) => { leaked++; w.end("leaked"); });
  const f = await fixture(t, (_, w) => { w.writeHead(307, { location: sink + "/steal" }); w.end(); });
  const { hooks } = await harness(t, { config: f.config });
  const event = { request: request(f.endpoint) };
  await hooks.get("http.request")(event);
  const response = await nativeDispatch(event.request);
  assert.equal(response.status, 502);
  assert.equal(leaked, 0);
  assert.equal(response.body.includes(placeholder.token), false);
  assert.equal(response.headers.location === undefined, true, "redirect location must be removed");
});

test("placeholder forwarding does not use an ambient global HTTP proxy agent", async t => {
  const f = await fixture(t);
  const { hooks } = await harness(t, { config: f.config });
  const original = globalAgent.addRequest;
  t.after(() => { globalAgent.addRequest = original; });
  globalAgent.addRequest = () => { throw new Error("ambient agent must not receive placeholder"); };
  const event = { request: request(f.endpoint) };
  await hooks.get("http.request")(event);
  assert.equal((await nativeDispatch(event.request)).status, 200);
});

test("native compact, discovery, uploads and media HTTP preserve paths, methods and bytes", async t => {
  const calls = [];
  const f = await fixture(t, async (r, w) => {
    let body = ""; for await (const chunk of r) body += chunk;
    calls.push([r.method, r.url, body, r.headers["content-type"]]);
    secretEqual(r.headers.authorization, `Bearer ${placeholder.token}`);
    w.end("ok");
  });
  const { hooks } = await harness(t, { config: f.config });
  for (const [path, method, body, type] of [
    ["/responses/compact", "POST", "{}", "application/json"],
    ["/models?client_version=synthetic", "GET", undefined, undefined],
    ["/files", "POST", "--synthetic multipart bytes--", "multipart/form-data; boundary=synthetic"],
    ["/files/synthetic/content", "GET", undefined, undefined],
  ]) {
    const event = { request: new Request(f.baseURL + path, { method, body, headers: type ? { "content-type": type } : {} }) };
    await hooks.get("http.request")(event);
    assert.equal((await nativeDispatch(event.request)).body, "ok");
    assert.deepEqual(calls.at(-1), [method, "/backend-api/codex" + path, body ?? "", type]);
  }
});

test("real native SDK images and decisions route despite integration API-key replacement and without session hooks", { skip: platform() !== "linux" }, async t => {
  const calls = [];
  const f = await fixture(t, async (r, w) => {
    let body = ""; for await (const chunk of r) body += chunk;
    calls.push({ path: r.url, body, type: r.headers["content-type"] });
    secretEqual(r.headers.authorization, `Bearer ${placeholder.token}`);
    secretEqual(r.headers["chatgpt-account-id"], placeholder.account_id);
    w.writeHead(400, { "content-type": "application/json" });
    w.end('{"error":{"message":"synthetic backend rejection","type":"invalid_request_error"}}');
  });
  const { provider } = await harness(t, { config: f.config });
  // Native ModelResolver replaces settings.apiKey with the integration key.
  // Stateless requests have no session hook to repair Authorization afterward.
  const settings = { ...provider.settings, headers: provider.headers, apiKey: "subswapper-dummy" };
  assert.equal(Object.keys(settings.headers).some(key => ["authorization", "x-subswapper-bridge"].includes(key.toLowerCase())), false, "stateless SDK settings must not carry bridge authentication");
  const ai = makeAI();
  t.after(() => ai.dispose());
  // Also exercise the public activation constant without an integration key.
  await rejectsSafely(ai.image.generate({ model: OpenAI.imageModel("gpt-image-synthetic", { ...provider.settings, headers: provider.headers }), prompt: "synthetic public activation key" }), error => /synthetic backend rejection/.test(error.message));
  assert.equal(calls.at(-1).path, "/backend-api/codex/images/generations");
  await rejectsSafely(ai.image.generate({ model: OpenAI.imageModel("gpt-image-synthetic", settings), prompt: "synthetic test only" }), error => /synthetic backend rejection/.test(error.message));
  assert.equal(calls.at(-1).path, "/backend-api/codex/images/generations");
  assert.equal(JSON.parse(calls.at(-1).body).model, "gpt-image-synthetic");
  await rejectsSafely(ai.image.generate({ model: OpenAI.imageModel("gpt-image-synthetic", settings), prompt: "synthetic edit", images: [Media.bytes(Buffer.from("synthetic-image"), "image/png")], n: 1 }), error => /synthetic backend rejection/.test(error.message));
  assert.equal(calls.at(-1).path, "/backend-api/codex/images/edits");
  assert.equal(calls.at(-1).type, "application/json");
  assert.deepEqual(JSON.parse(calls.at(-1).body).images, [{ image_url: "data:image/png;base64,c3ludGhldGljLWltYWdl" }]);
  assert.equal(JSON.parse(calls.at(-1).body).n, 1);
  await rejectsSafely(ai.decision.generate({ model: OpenAI.decisionModel("gpt-decision-synthetic", settings), input: { fixture: true }, questions: [{ name: "fixture", type: "predicate", instructions: "synthetic" }] }), error => /synthetic backend rejection/.test(error.message));
  assert.equal(calls.at(-1).path, "/backend-api/codex/decisions");
});

test("stateless admission rejects other processes, non-allowlisted paths and unauthenticated upgrades", { timeout: 15000 }, async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, response) => { upstreamCalls++; response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  const script = `
    const statuses = [];
    for (const path of ["/images/generations", "/images/edits", "/decisions"]) {
      const response = await fetch(process.argv[1] + path, { method: "POST", body: "{}", headers: { authorization: "Bearer subswapper-bridge" }, signal: AbortSignal.timeout(5000) });
      statuses.push(response.status);
      await response.text();
    }
    console.log(JSON.stringify(statuses));
  `;
  const child = await new Promise(resolve => childProcess.execFile(process.execPath, ["--input-type=module", "-e", script, baseURL], { timeout: 10000, maxBuffer: 1024 }, (error, stdout) => resolve({ error, stdout })));
  assert.equal(child.error === null, true, "synthetic child HTTP probe must complete");
  assert.deepEqual(JSON.parse(child.stdout), [401, 401, 401]);
  for (const [path, method] of [["/responses", "POST"], ["/models", "GET"], ["/files", "POST"], ["/uploads", "POST"], ["/audio/speech", "POST"], ["/audio/transcriptions", "POST"], ["/images/generations/extra", "POST"], ["/images/generations", "GET"]]) {
    const response = await fetch(baseURL + path, { method, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(response.status, 401);
    await response.text();
  }
  const destroyed = await new Promise(resolve => {
    const connection = httpRequest(baseURL + "/images/generations", { headers: { connection: "Upgrade", upgrade: "websocket" }, timeout: 5000 });
    connection.once("upgrade", (_, socket) => { socket.destroy(); resolve(false); });
    connection.once("response", response => { response.resume(); resolve(false); });
    connection.once("error", error => resolve(error.code === "ECONNRESET"));
    connection.once("timeout", () => { connection.destroy(); resolve(false); });
    connection.end();
  });
  assert.equal(destroyed, true, "upgrade without a capability must be destroyed");
  assert.equal(upstreamCalls, 0, "unauthorized probes must never reach the upstream");
  for (const headers of [{}, { "x-subswapper-bridge": "synthetic-wrong-capability" }]) {
    const response = await fetch(baseURL + "/images/generations?fixture=1", { method: "POST", body: "{}", headers });
    assert.equal(response.status, platform() === "linux" ? 200 : 401);
    await response.text();
  }
  assert.equal(upstreamCalls, platform() === "linux" ? 2 : 0);
  if (platform() === "linux") {
    const nonLoopbackPeer = await new Promise((resolve, reject) => {
      const connection = httpRequest(baseURL + "/decisions", { method: "POST", localAddress: "127.0.0.2" }, response => { response.resume(); response.once("end", () => resolve(response.statusCode)); });
      connection.once("error", reject);
      connection.end("{}");
    });
    assert.equal(nonLoopbackPeer, 401, "same-process socket from another loopback address must fail closed");
  }
});

test("cached same-process keep-alive admission does not widen paths or allow upgrades", { skip: platform() !== "linux", timeout: 10000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const sockets = [];
  for (const [path, expected] of [["/images/generations", 200], ["/decisions", 200], ["/responses", 401]]) {
    const status = await new Promise((resolve, reject) => {
      const connection = httpRequest(provider.settings.baseURL + path, { method: "POST", agent }, response => { response.resume(); response.once("end", () => resolve(response.statusCode)); });
      connection.once("socket", socket => sockets.push(socket));
      connection.once("error", reject);
      connection.end("{}");
    });
    assert.equal(status, expected);
  }
  assert.equal(sockets.every(socket => socket === sockets[0]), true, "requests must exercise the same cached TCP connection");
  const rejected = await new Promise(resolve => {
    const connection = httpRequest(provider.settings.baseURL + "/decisions", { agent, headers: { connection: "Upgrade", upgrade: "websocket" } });
    connection.once("socket", socket => assert.equal(socket === sockets[0], true, "upgrade must reuse the cached TCP connection"));
    connection.once("upgrade", (_, socket) => { socket.destroy(); resolve(false); });
    connection.once("response", response => { response.resume(); resolve(false); });
    connection.once("error", error => resolve(error.code === "ECONNRESET"));
    connection.end();
  });
  assert.equal(rejected, true, "cached peer ownership must not authorize an upgrade");
});

test("pipelined stateless requests share one in-flight peer scan", { skip: platform() !== "linux", timeout: 10000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const hold = holdPeerReads(t);
  const socket = connect(Number(new URL(provider.settings.baseURL).port), "127.0.0.1");
  t.after(() => socket.destroy());
  const received = new Promise((resolve, reject) => {
    let text = "";
    socket.on("data", chunk => { text += chunk; });
    socket.once("end", () => resolve(text));
    socket.once("error", reject);
  });
  socket.write("POST /images/generations HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}POST /decisions HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
  await hold.until(1);
  await nextTurn();
  try { assert.equal(hold.scans, 1, "pipelined requests must share the same verification"); }
  finally { hold.release(); await received; }
  assert.equal(((await received).match(/HTTP\/1\.1 200/g) ?? []).length, 2);
});

test("pipelined requests past the per-socket cap get 503 while one scan admits the rest", { skip: platform() !== "linux", timeout: 10000 }, async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, response) => { upstreamCalls++; response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const cap = bridgeModule.peerQueueLimits.perSocket, extra = 3;
  assert.equal(cap, 8);
  const client = await rawClient(t, baseURL);
  const responses = rawResponses(client);
  // One write, so the server parses every request while the first scan is held.
  const paths = ["/images/generations", "/images/edits", "/decisions"];
  client.write(Array.from({ length: cap + extra }, (_, index) => rawRequest(paths[index % paths.length], index === cap + extra - 1)).join(""));
  try {
    await hold.until(1);
    const busy = await queue.until({ type: "socket-busy", port: client.localPort }, extra);
    assert.deepEqual([busy.waiters, busy.inFlight], [0, 1]);
    assert.equal(hold.scans, 1, "pipelined requests must share one verification");
  } finally { hold.release(); }
  const text = await responses.closed;
  assert.deepEqual(responses.statuses(), [...Array(cap).fill(200), ...Array(extra).fill(503)]);
  assert.equal(text.split("Subswapper: bridge peer verification busy; retry").length - 1, extra);
  assert.equal(hold.scans, 1);
  assert.equal(upstreamCalls, cap, "requests over the cap must never reach the upstream");
  // A verified socket is owned, so later pipelined requests skip the cap.
  const reused = await rawClient(t, baseURL);
  const reusedResponses = rawResponses(reused);
  reused.write(rawRequest());
  await reusedResponses.until(1);
  reused.write(Array.from({ length: cap + extra }, (_, index) => rawRequest("/decisions", index === cap + extra - 1)).join(""));
  await reusedResponses.closed;
  assert.deepEqual(reusedResponses.statuses(), Array(cap + extra + 1).fill(200));
  assert.equal(hold.scans, 2);
  assert.equal(queue.matches({ type: "socket-busy", port: reused.localPort }).length, 0);
});

test("six concurrent stateless requests queue for four peer-scan slots and all succeed", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { hooks, provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const pending = ["/images/generations", "/images/edits", "/decisions", "/images/generations"].map(path => statelessStatus(baseURL, path));
  const waiting = [];
  try {
    await hold.until(4);
    // Enqueue two known sockets in order, then hand out one slot at a time.
    for (const path of ["/images/generations", "/decisions"]) {
      const next = await rawStateless(t, baseURL, path);
      const queued = await Promise.race([queue.until({ type: "enqueue", port: next.port }), hold.until(5 + waiting.length).then(() => "scan")]);
      assert.notEqual(queued, "scan", "at most four verifications may run at once");
      assert.deepEqual([queued.waiters, queued.inFlight], [waiting.length + 1, 4]);
      waiting.push(next);
    }
    const event = { request: request(baseURL + "/responses") };
    await hooks.get("http.request")(event);
    assert.equal((await nativeDispatch(event.request)).status, 200, "capability admission must not wait on saturated peer verification");
    for (const [index, next] of waiting.entries()) {
      hold.releaseOne();
      const granted = await queue.until({ type: "grant" }, index + 1);
      assert.equal(granted.port, next.port, "slots must go to waiters in arrival order");
      assert.deepEqual([granted.waiters, granted.inFlight], [waiting.length - index - 1, 4], "one finished verification admits exactly one waiter");
      await hold.until(5 + index);
    }
  } finally { hold.release(); await Promise.allSettled([...pending, ...waiting.map(next => next.result)]); }
  // /images/edits has no multipart body here, so the fixture upstream answers it as JSON.
  assert.deepEqual((await Promise.all(pending)).map(result => result.status), [200, 200, 200, 200]);
  assert.deepEqual((await Promise.all(waiting.map(next => next.result))).map(result => result.status), [200, 200]);
  assert.equal(hold.scans, 6);
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("a full peer-verification queue replies 503 busy with a retry hint", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, response) => { upstreamCalls++; response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  overridePeerQueue(t, { waiters: 1 });
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const pending = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const queued = await rawStateless(t, baseURL);
  await queue.until({ type: "enqueue", port: queued.port });
  const overflow = await rawStateless(t, baseURL);
  try {
    const rejected = await queue.until({ type: "overflow", port: overflow.port });
    assert.deepEqual([rejected.waiters, rejected.inFlight], [1, 4]);
    assert.deepEqual(await overflow.result, busyReply, "the overflowing request is answered before any slot frees");
    assert.equal(hold.scans, 4, "overflow must not start another scan");
  } finally { hold.release(); await Promise.allSettled([...pending, queued.result, overflow.result]); }
  assert.equal((await queued.result).status, 200);
  assert.deepEqual((await Promise.all(pending)).map(result => result.status), [200, 200, 200, 200]);
  assert.equal(upstreamCalls, 5, "the busy reply must never reach the upstream");
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("a peer-verification wait timeout replies 503 busy and frees its queue entry", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  overridePeerQueue(t, { waiters: 1, waitMs: 100 });
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const pending = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const results = [];
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const next = await rawStateless(t, baseURL);
      results.push(next.result);
      // A timed-out waiter must leave the queue, or the second one would overflow.
      const entered = await Promise.race([queue.until({ type: "enqueue", port: next.port }), queue.until({ type: "overflow", port: next.port })]);
      assert.equal(entered.type, "enqueue", "the queue entry of a timed-out waiter must be freed");
      const timedOut = await queue.until({ type: "timeout", port: next.port });
      assert.deepEqual([timedOut.waiters, timedOut.inFlight], [0, 4]);
      assert.deepEqual(await next.result, busyReply);
    }
    assert.equal(hold.scans, 4);
  } finally { hold.release(); await Promise.allSettled([...pending, ...results]); }
  assert.deepEqual((await Promise.all(pending)).map(result => result.status), [200, 200, 200, 200]);
  bridgeModule.peerQueueLimits.waitMs = 30000;
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("a socket that got 503 busy is freshly verified on its next request", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  overridePeerQueue(t, { waiters: 1, waitMs: 100 });
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const pending = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const client = await rawClient(t, baseURL);
  const responses = rawResponses(client);
  client.write(rawRequest());
  try {
    await queue.until({ type: "timeout", port: client.localPort });
    assert.deepEqual(await responses.until(1), [503]);
  } finally { hold.release(); await Promise.allSettled(pending); }
  // The busy reply keeps the socket open but must not mark its peer as owned.
  const scans = hold.scans;
  client.write(rawRequest("/decisions", true));
  await responses.closed;
  assert.deepEqual(responses.statuses(), [503, 200]);
  assert.equal(hold.scans, scans + 1, "the next request on a busy socket must run its own peer scan");
});

test("a release skips a queued waiter whose deadline passed before its timer fired", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, response) => { upstreamCalls++; response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  const clock = fakePeerClock(t);
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const pending = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const waitMs = bridgeModule.peerQueueLimits.waitMs;
  // The real timers stay at 30 seconds; only the deadline clock moves.
  const stale = await rawStateless(t, baseURL);
  await queue.until({ type: "enqueue", port: stale.port });
  clock.now = waitMs / 2;
  const fresh = await rawStateless(t, baseURL);
  await queue.until({ type: "enqueue", port: fresh.port });
  const lone = [];
  try {
    clock.now = waitMs + 1;
    hold.releaseOne();
    const granted = await queue.until({ type: "grant" });
    assert.equal(granted.port, fresh.port, "an expired waiter must not receive the slot");
    assert.deepEqual(queue.matches({ type: "expired" }).map(event => event.port), [stale.port]);
    assert.deepEqual(await stale.result, busyReply);
    await hold.until(5);
    // An expired waiter with nobody behind it must drop the count, not keep the slot.
    const last = await rawStateless(t, baseURL);
    lone.push(last.result);
    await queue.until({ type: "enqueue", port: last.port });
    clock.now += waitMs;
    hold.releaseOne();
    const expired = await queue.until({ type: "expired", port: last.port });
    assert.deepEqual([expired.waiters, expired.inFlight], [0, 4]);
    assert.deepEqual(await last.result, busyReply);
  } finally { hold.release(); await Promise.allSettled([...pending, fresh.result, stale.result, ...lone]); }
  assert.equal((await fresh.result).status, 200);
  assert.deepEqual((await Promise.all(pending)).map(result => result.status), [200, 200, 200, 200]);
  assert.equal(upstreamCalls, 5, "expired waiters must never reach the upstream");
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("a socket closed while queued for peer verification neither steals nor leaks a slot", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, response) => { upstreamCalls++; response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  overridePeerQueue(t, { waiters: 1 });
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const pending = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const client = await rawClient(t, baseURL);
  const closedPort = client.localPort;
  client.write(rawRequest());
  await queue.until({ type: "enqueue", port: closedPort });
  client.destroy();
  const closed = await queue.until({ type: "closed", port: closedPort });
  assert.deepEqual([closed.waiters, closed.inFlight], [0, 4], "a closed waiter leaves the queue and holds no slot");
  // The single queue entry must be free again, and the closed waiter must not
  // have released a slot it never held: this request waits, it does not scan.
  const live = await rawStateless(t, baseURL);
  try {
    const entered = await Promise.race([
      queue.until({ type: "enqueue", port: live.port }), queue.until({ type: "overflow", port: live.port }), hold.until(5).then(() => ({ type: "scan" })),
    ]);
    assert.equal(entered.type, "enqueue", "a closed waiter must neither keep its queue entry nor free a verification slot");
    assert.deepEqual([entered.waiters, entered.inFlight], [1, 4]);
    hold.releaseOne();
    assert.equal((await queue.until({ type: "grant" })).port, live.port, "the freed slot goes to the live waiter");
    assert.deepEqual(queue.matches({ type: "grant", port: closedPort }), []);
  } finally { hold.release(); await Promise.allSettled([...pending, live.result]); }
  assert.equal((await live.result).status, 200, "the live waiter must not see a busy reply");
  assert.deepEqual((await Promise.all(pending)).map(result => result.status), [200, 200, 200, 200]);
  assert.equal(upstreamCalls, 5, "the closed request must never reach the upstream");
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("failed peer verifications release their slots to queued requests", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  hold.fail(4);
  const failing = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const queued = await rawStateless(t, baseURL);
  const entered = await queue.until({ type: "enqueue", port: queued.port });
  assert.deepEqual([entered.waiters, entered.inFlight, hold.scans], [1, 4, 4]);
  hold.releaseOne();
  assert.equal((await queue.until({ type: "grant" })).port, queued.port, "a failed verification must hand its slot to the next waiter");
  hold.release();
  assert.deepEqual((await Promise.all(failing)).map(result => [result.status, result.body]), Array(4).fill([401, "Subswapper: bridge authentication failed"]), "a failed read is still an authentication failure");
  assert.equal((await queued.result).status, 200);
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("a throwing peer-queue observer cannot strand a slot or a waiter", { skip: platform() !== "linux", timeout: 15000 }, async t => {
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const baseURL = provider.settings.baseURL;
  const hold = holdPeerReads(t);
  const queue = observePeerQueue(t);
  const record = bridgeModule.peerQueueTesting.observe;
  bridgeModule.peerQueueTesting.observe = event => { record(event); throw new Error("observer failure"); };
  const pending = Array.from({ length: 4 }, () => statelessStatus(baseURL));
  await hold.until(4);
  const queued = await rawStateless(t, baseURL);
  try {
    await queue.until({ type: "enqueue", port: queued.port });
    hold.releaseOne();
    assert.equal((await queue.until({ type: "grant" })).port, queued.port);
  } finally { hold.release(); await Promise.allSettled([...pending, queued.result]); }
  assert.equal((await queued.result).status, 200, "an observer failure must not affect admission");
  assert.deepEqual((await Promise.all(pending)).map(result => result.status), [200, 200, 200, 200]);
  bridgeModule.peerQueueTesting.observe = record;
  await assertFourFreeSlots(hold, queue, baseURL);
});

test("a socket destroyed during peer verification never reaches the upstream", { skip: platform() !== "linux", timeout: 10000 }, async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, response) => { upstreamCalls++; response.setHeader("content-type", "application/json"); response.end('{"data":[]}'); });
  const { provider } = await harness(t, { config: f.config });
  const client = connect(Number(new URL(provider.settings.baseURL).port), "127.0.0.1");
  t.after(() => client.destroy());
  await new Promise(resolve => client.once("connect", resolve));
  const clientPort = client.localPort;
  const inodeTarget = await fsPromises.readlink(`/proc/self/fd/${client._handle.fd}`);
  const proofRead = Promise.withResolvers(), releaseProof = Promise.withResolvers();
  const originalReadlink = fsPromises.readlink, originalLstat = fsPromises.lstat;
  let placeholderReads = 0;
  const linkMock = t.mock.method(fsPromises, "readlink", async (...args) => {
    const target = await originalReadlink(...args);
    if (target === inodeTarget) { proofRead.resolve(); await releaseProof.promise; }
    return target;
  });
  const statMock = t.mock.method(fsPromises, "lstat", (...args) => {
    if (args[0] === f.path) placeholderReads++;
    return originalLstat(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { releaseProof.resolve(); linkMock.mock.restore(); statMock.mock.restore(); syncBuiltinESMExports(); });
  const serverClosed = Promise.withResolvers();
  const originalDestroy = Socket.prototype.destroy;
  t.mock.method(Socket.prototype, "destroy", function (...args) {
    if (this.remotePort === clientPort) this.once("close", serverClosed.resolve);
    return originalDestroy.apply(this, args);
  });
  client.write("POST /decisions HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}");
  await proofRead.promise;
  client.destroy();
  await serverClosed.promise;
  releaseProof.resolve();
  await nextTurn();
  // A fresh request also checks that a completed verification releases its slot.
  const response = await fetch(provider.settings.baseURL + "/decisions", { method: "POST", body: "{}" });
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(upstreamCalls, 1, "only the live request may reach the upstream");
  assert.equal(placeholderReads, 1, "dead requests must stop before reading the placeholder");
});

test("native image results reject remote media URLs before artifact download", async t => {
  let downloads = 0;
  const sink = await server(t, (_, response) => { downloads++; response.end("must not download"); });
  const f = await fixture(t, (_, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ data: [{ url: sink + "/synthetic-image" }] })); });
  const { hooks, provider } = await harness(t, { config: f.config });
  const modelRequest = { headers: {}, sessionID: "synthetic-image-session" };
  await hooks.get("model.request")(modelRequest);
  const ai = makeAI(); t.after(() => ai.dispose());
  await rejectsSafely(ai.image.generate({ model: OpenAI.imageModel("gpt-image-synthetic", { ...provider.settings, headers: { ...provider.headers, ...modelRequest.headers } }), prompt: "synthetic" }), error => /remote image URLs are unsupported/.test(error.message));
  assert.equal(downloads, 0);
});

for (const inline of [false, true]) {
  test(`native image SSE ${inline ? "materializes inline bytes and ignores accompanying URLs" : "rejects URL-only frames before artifact download"}`, { timeout: 20000 }, async t => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC14AAAAASUVORK5CYII=", "base64");
    for (const family of ["image_generation", "image_edit"]) {
      for (const frameType of ["completed", "partial_image"]) {
        await t.test(`${family}.${frameType}`, async t => {
          let downloads = 0, calls = 0;
          const sink = await server(t, (_, response) => { downloads++; response.end("must not download"); });
          const frame = type => ({ type: `${family}.${type}`, url: sink + "/synthetic-image", output_format: "png", ...(type === "partial_image" ? { partial_image_index: 0 } : {}), ...(inline ? { b64_json: png.toString("base64") } : {}) });
          const f = await fixture(t, async (r, response) => {
            calls++;
            secretEqual(r.headers.authorization, `Bearer ${placeholder.token}`);
            assert.equal(r.url === `/backend-api/codex/images/${family === "image_edit" ? "edits" : "generations"}`, true, "native stream must use the configured image route");
            let body = ""; for await (const chunk of r) body += chunk;
            const payload = JSON.parse(body);
            assert.equal(payload.stream === true && payload.partial_images === 2, true, "native image stream request fields must survive the bridge");
            if (family === "image_edit") assert.equal(payload.images?.[0]?.image_url === `data:image/png;base64,${png.toString("base64")}`, true, "streaming edit must preserve inline input bytes");
            response.setHeader("content-type", "text/event-stream");
            response.write(`event: ${family}.${frameType}\ndata: ${JSON.stringify(frame(frameType))}\n\n`);
            if (inline && frameType === "partial_image") response.write(`data: ${JSON.stringify(frame("completed"))}\n\n`);
            response.end();
          });
          const { hooks, provider } = await harness(t, { config: f.config });
          const modelRequest = { headers: {}, sessionID: "synthetic-image-session" };
          await hooks.get("model.request")(modelRequest);
          const ai = makeAI(); t.after(() => ai.dispose());
          let images = 0;
          const types = [];
          const consume = async () => {
            for await (const event of ai.image.stream({ model: OpenAI.imageModel("gpt-image-synthetic", { ...provider.settings, headers: { ...provider.headers, ...modelRequest.headers }, apiKey: "subswapper-dummy" }), prompt: "synthetic stream only", ...(family === "image_edit" ? { images: [Media.bytes(png, "image/png")] } : {}) }, { signal: AbortSignal.timeout(5000) })) {
              types.push(event.type);
              if (!event.image) continue;
              images++;
              // Materialize as an artifact consumer would. A URL asset would
              // reach the sink here even if generation itself did not fetch it.
              const asset = await ai.materialize(event.image);
              assert.equal(asset.source.type === "bytes", true, "stream image must materialize as inline bytes");
              assert.equal(Buffer.from(await ai.bytes(asset)).equals(png), true, "materialized image must match inline fixture bytes");
            }
          };
          if (inline) {
            let completed = false;
            try { await consume(); completed = true; } catch { /* Never print SDK errors that may retain request headers. */ }
            assert.equal(completed, true, "native inline image stream must complete safely");
            assert.deepEqual(types, frameType === "partial_image" ? ["image-partial", "image", "finish"] : ["image", "finish"]);
            assert.equal(images, frameType === "partial_image" ? 2 : 1);
          } else {
            await rejectsSafely(consume(), error => /invalid stream event/.test(error.message));
            assert.equal(images, 0, "URL-only frame must fail before publishing an image asset");
          }
          assert.equal(calls, 1, "native image stream must dispatch once through the proxy");
          assert.equal(downloads, 0, "native stream and artifact materialization must never fetch the result URL");
        });
      }
    }
  });
}

test("guard rejects alternate destinations and malformed routes before reading credentials", async t => {
  const f = await fixture(t);
  const { hooks } = await harness(t, { config: f.config });
  await rm(f.path);
  for (const url of ["https://chatgpt.com/backend-api/codex/responses", f.endpoint+"#private", f.baseURL+"/%72esponses", f.baseURL+"/../admin", f.baseURL+"//responses", f.endpoint.replace("127.0.0.1", "localhost")]) {
    await rejectsSafely(hooks.get("http.request")({ request: request(url) }), error => /exact.*endpoint/.test(error.message));
  }
  for (const r of [new Request(request(f.endpoint), { headers: { "content-type": "application/json", upgrade: "websocket" } })]) {
    await rejectsSafely(hooks.get("http.request")({ request: r }), error => /HTTP/.test(error.message));
  }
});

test("private placeholder reloaded each request; unsafe leaf and ancestors fail secret-free", async t => {
  let expected = placeholder.token;
  const f = await fixture(t, (r, w) => { secretEqual(r.headers.authorization, `Bearer ${expected}`); w.end("ok"); });
  const { hooks } = await harness(t, { config: f.config });
  async function dispatch() { const event = { request: request(f.endpoint) }; await hooks.get("http.request")(event); return nativeDispatch(event.request); }
  assert.equal((await dispatch()).status, 200);
  expected = "rotated.synthetic.signature";
  await writeFile(f.path, JSON.stringify({ ...placeholder, token: expected }));
  assert.equal((await dispatch()).status, 200);
  async function rejected() {
    const response = await dispatch();
    assert.equal(response.status, 502);
    assert.match(response.body, /placeholder/);
    assert.equal(response.body.includes(f.path), false);
    assert.equal(response.body.includes(expected), false);
  }
  await chmod(f.path, 0o644); await rejected(); await chmod(f.path, 0o600);
  for (const value of ["null", "[]", "{}", "synthetic-private-json", JSON.stringify({ ...placeholder, account_id: "upstream-account" }), JSON.stringify({ ...placeholder, token: "invalid\r\nheader" }), "x".repeat(16385)]) {
    await writeFile(f.path, value); await rejected();
  }
  await writeFile(f.path, JSON.stringify(placeholder)); expected = placeholder.token;
  const leafTarget = join(f.directory, "leaf-target");
  await writeFile(leafTarget, JSON.stringify(placeholder), { mode: 0o600 });
  await rm(f.path); await symlink(leafTarget, f.path); await rejected();
  await rm(f.path); await writeFile(f.path, JSON.stringify(placeholder), { mode: 0o600 });
  for (const mode of [0o777, 0o702]) { await chmod(join(f.directory, "tokens"), mode); await rejected(); }
  await chmod(join(f.directory, "tokens"), 0o700);
  const target = join(f.directory, "target");
  await mkdir(target, { mode: 0o700 });
  await rm(join(f.directory, "tokens", "codex"), { recursive: true });
  await symlink(target, join(f.directory, "tokens", "codex"));
  await rejected();
});

test("bridge rejects unauthenticated callers and preserves upstream errors in full", async t => {
  const body = "private response ".repeat(90000);
  const f = await fixture(t, (_, w) => { w.writeHead(429, { "retry-after": "5" }); w.end(body); });
  const { hooks, provider } = await harness(t, { config: f.config });
  const event = { request: request(f.endpoint) };
  await hooks.get("http.request")(event);
  const unauthorized = await fetch(event.request.url, { method: "POST", body: "{}" });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("x-should-retry") === "false", true, "bridge errors must disable native retries");
  for (const authorization of ["Bearer subswapper-dummy", event.request.headers.get("authorization")]) {
    const bearerOnly = await fetch(event.request.url, { method: "POST", body: "{}", headers: { authorization } });
    assert.equal(bearerOnly.status, 401, "Bearer authentication alone must never grant bridge access");
  }
  const wrongCapability = await fetch(event.request.url, { method: "POST", body: "{}", headers: { authorization: event.request.headers.get("authorization"), "x-subswapper-bridge": "synthetic-wrong-capability" } });
  assert.equal(wrongCapability.status, 401, "wrong bridge capability must be rejected");
  const response = await nativeDispatch(event.request);
  assert.equal(response.status, 429);
  assert.equal(response.body, body);
  assert.equal(response.headers["retry-after"] === "5", true, "retry-after must survive dispatch");
});

test("bridge overrides native retry hints while preserving upstream 429 and 5xx replies", async t => {
  let status;
  const body = "synthetic upstream failure body";
  const f = await fixture(t, (_, response) => {
    response.writeHead(status, { "x-should-retry": "true" });
    response.end(body);
  });
  const { hooks } = await harness(t, { config: f.config });
  for (status of [429, 500, 503]) {
    const event = { request: request(f.endpoint) };
    await hooks.get("http.request")(event);
    const response = await nativeDispatch(event.request);
    assert.equal(response.status, status);
    assert.equal(response.body === body, true, "backend error body must remain unchanged");
    assert.equal(response.headers["x-should-retry"] === "false", true, "proxy must own retries even when the backend requests a native retry");
  }
});

test("owner-private group writable ancestor permits native dispatch", async t => {
  if (!await isPrivateGroup(process.getuid(), process.getgid())) {
    t.skip("current primary group is not verifiably private through supported Linux NSS");
    return;
  }
  const f = await fixture(t);
  const { hooks } = await harness(t, { config: f.config });
  await chmod(join(f.directory, "tokens"), 0o775);
  const event = { request: request(f.endpoint) };
  await hooks.get("http.request")(event);
  assert.equal((await nativeDispatch(event.request)).status, 200);
});

test("private group requires exclusive primary ownership and empty explicit membership", () => {
  const owner = "owner:x:1000:1000::/synthetic/owner:/bin/sh\n";
  const group = "owner:x:1000:\n";
  assert.equal(privateGroupRecords(1000, 1000, owner, group), true);
  for (const [name, passwd, groups, gid = 1000] of [
    ["wrong primary gid", owner.replace(":1000::", ":1001::"), group],
    ["different directory gid", owner, group, 1001],
    ["explicit member", owner, "owner:x:1000:someone\n"],
    ["explicit owner member", owner, "owner:x:1000:owner\n"],
    ["other primary user", owner + "other:x:1001:1000::/synthetic/other:/bin/sh\n", group],
    ["duplicate owner", owner + owner, group],
    ["missing owner", "other:x:1001:1001::/synthetic/other:/bin/sh\n", group],
    ["duplicate group", owner, group + group],
    ["gid alias with members", owner, group + "alias:x:1000:someone\n"],
    ["malformed passwd", owner + "malformed\n", group],
    ["malformed gid", owner, "owner:x:not-a-gid:\n"],
    ["whitespace member", owner, "owner:x:1000: \n"],
  ]) assert.equal(privateGroupRecords(1000, gid, passwd, groups), false, name);
  assert.equal(privateGroupRecords(1000, 1000, owner + "other:x:1001:1001::/synthetic/other:/bin/sh\n", group), true);
  assert.equal(privateGroupRecords(1000, 1000, owner, group + "unrelated:x:1001:someone\n"), true);
});

test("private group NSS verification fails closed for missing or non-enumerable sources", () => {
  assert.equal(supportsPrivateGroupNSS("passwd: files systemd\ngroup: files systemd\n"), true);
  assert.equal(supportsPrivateGroupNSS("passwd: files\ngroup: files # comment\n"), true);
  assert.equal(supportsPrivateGroupNSS("passwd: files\ngroup: files\ninitgroups: files systemd\n"), true);
  for (const config of ["", "passwd: files\n", "passwd: ldap files\ngroup: files\n",
    "passwd: files\ngroup: compat\n", "passwd: files [SUCCESS=return]\ngroup: files\n",
    "passwd: systemd\ngroup: files\n", "passwd: files\npasswd: files\ngroup: files\n",
    "passwd: files\ngroup: files\ninitgroups: ldap\n"]) {
    assert.equal(supportsPrivateGroupNSS(config), false, config);
  }
});

test("non-private groups and failed identity queries block dispatch deterministically", async t => {
  let upstreamCalls = 0;
  const f = await fixture(t, (_, w) => { upstreamCalls++; w.end("unexpected"); });
  const { hooks } = await harness(t, { config: f.config });
  await chmod(join(f.directory, "tokens"), 0o775);
  const uid = process.getuid(), gid = process.getgid();
  const owner = `owner:x:${uid}:${gid}::/synthetic:/bin/sh\n`;
  let scenario;
  const mock = t.mock.method(childProcess, "execFile", (executable, args, options, callback) => {
    assert.equal(executable, "/usr/bin/getent");
    assert.equal(options.timeout, 2000);
    assert.equal(options.maxBuffer, 1024 * 1024);
    queueMicrotask(() => {
      if (["failure", "timeout", "oversize"].includes(scenario)) {
        callback(Object.assign(new Error("synthetic identity failure"), { code: scenario }), "", "");
      } else {
        const passwd = scenario === "other primary user" ? owner + `other:x:${uid + 1}:${gid}::/synthetic:/bin/sh\n` : owner;
        const group = `owner:x:${gid}:${scenario === "explicit member" ? "other" : ""}\n`;
        callback(null, args[0] === "passwd" ? passwd : group, "");
      }
    });
  });
  for (scenario of ["explicit member", "other primary user", "failure", "timeout", "oversize"]) {
    const event = { request: request(f.endpoint) };
    await hooks.get("http.request")(event);
    const response = await nativeDispatch(event.request);
    assert.equal(response.status, 502, scenario);
    assert.match(response.body, /placeholder/);
    assert.equal(response.body.includes(placeholder.token), false);
  }
  // With identical filesystem modes, an exclusive owner-primary group works
  // regardless of the test host's actual account database.
  scenario = "private";
  const event = { request: request(f.endpoint) };
  await hooks.get("http.request")(event);
  assert.equal((await nativeDispatch(event.request)).status, 200);
  assert.equal(upstreamCalls, 1);
  assert.ok(mock.mock.callCount() >= 12);
});

test("cancellation reaches streaming proxy and concurrent calls remain isolated", { timeout: 10000 }, async t => {
  let cancelled;
  const closed = new Promise(resolve => { cancelled = resolve; });
  const f = await fixture(t, async (r, w) => {
    let body = ""; for await (const chunk of r) body += chunk;
    if (body === '"cancel"') { w.write("first"); w.on("close", cancelled); return; }
    w.end(body);
  });
  const { hooks } = await harness(t, { config: f.config });
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const event = { request: request(f.endpoint, JSON.stringify(i)) };
    await hooks.get("http.request")(event);
    assert.equal((await nativeDispatch(event.request)).body, JSON.stringify(i));
  }));
  const controller = new AbortController();
  const event = { request: request(f.endpoint, '"cancel"', controller.signal) };
  await hooks.get("http.request")(event);
  const response = await fetch(event.request);
  const reader = response.body.getReader();
  await reader.read(); controller.abort();
  await rejectsSafely(reader.read());
  await closed;
});

test("explicit environment route and placeholder override discovery without reading any config", async t => {
  const f = await fixture(t);
  const keys = ["SUBSWAPPER_CODEX_PROXY_URL", "SUBSWAPPER_CODEX_PLACEHOLDER"];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  process.env.SUBSWAPPER_CODEX_PROXY_URL = f.baseURL.replace("/backend-api/codex", "");
  process.env.SUBSWAPPER_CODEX_PLACEHOLDER = f.path;
  const { hooks } = await harness(t, { config: "/does-not-exist" });
  const event = { request: request(f.endpoint) };
  await hooks.get("http.request")(event);
  assert.equal((await nativeDispatch(event.request)).body, "synthetic response");
});

test("configuration rejects non-loopback targets, missing/disabled/ambiguous service without secrets", async t => {
  const f = await fixture(t);
  for (const services of [[], [{ name: "codex", disabled: true, proxy_listen: "127.0.0.1:7879" }], [{ name: "codex", proxy_listen: "example.com:7879" }], [{ name: "codex", proxy_listen: "127.0.0.1:7879/private?token=secret" }]]) {
    await writeFile(f.config, JSON.stringify({ services }));
    await rejectsSafely(harness(t, { config: f.config }), error => !error.message.includes("secret"));
  }
});
