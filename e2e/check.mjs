import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { startRouter } from "./router.mjs";

const { VERSION, OUT, SIGNALK } = process.env;
const PACKAGE = "@rhizomatics/signalk-teltonika-sms-plugin";
const ID = "signalk-teltonika-sms-plugin";
const HOST = "127.0.0.1:3000";
const PHONES = ["+447700900001", "+447700900002"]; // from the range reserved for fiction
const account = { username: "signalk", password: randomUUID() };
const router = await startRouter({ port: 8443, ...account });
let token;

async function check(name, run) {
  const start = Date.now();
  const error = await run().then(
    () => undefined,
    (err) => err,
  );
  console.log(`${error ? "FAIL" : "PASS"} ${name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  if (!error) return;
  process.exitCode = 1;
  console.log(
    `     ${String(error.stderr || error.message)
      .trim()
      .replaceAll("\n", "\n     ")}`,
  );
}

async function waitFor(what, seconds, probe) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    const result = await Promise.resolve()
      .then(probe)
      .catch((err) => void (last = err));
    if (result) return result;
    await sleep(250);
  }
  throw new Error(`no ${what} within ${seconds}s${last ? `: ${last.message}` : ""}`);
}

// Asynchronous, as the stand-in router runs in this process
async function docker(...args) {
  const { stdout, stderr } = await promisify(execFile)("docker", args, { timeout: 60_000, maxBuffer: 1e8 });
  return stdout + stderr;
}

async function api(method, path, body) {
  const headers = { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) };
  const res = await fetch(`http://${HOST}${path}`, { method, headers, body: body && JSON.stringify(body) });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return /^[[{]/.test(text) ? JSON.parse(text) : text;
}
const serverUp = () => waitFor("answer from the server", 60, () => api("GET", "/signalk"));
const getPlugin = async () =>
  (await api("GET", "/skServer/plugins")).find((p) => p.id === ID) ?? assert.fail("the server doesn't list the plugin");
const status = (pattern) =>
  waitFor(`status ${pattern}`, 15, async () => pattern.test((await getPlugin()).statusMessage));
const RELAYING = /relaying notifications to 2 recipient/i;

// Saves the plugin's settings as the admin UI does: the form's defaults, then what the user filled in
async function saveSettings(settings, enabled = true) {
  const { schema, data } = await getPlugin();
  const defaults = ({ properties }) =>
    Object.fromEntries(
      Object.entries(properties).map(([key, p]) => [key, p.type === "object" ? defaults(p) : p.default]),
    );
  const configuration = { ...defaults(schema), ...data.configuration, ...settings };
  await api("POST", `/skServer/plugins/${ID}/config`, { enabled, configuration });
}

// A notification from a device or another plugin; returns once the server itself has it
async function notify(path, state, message) {
  const ws = new WebSocket(`ws://${HOST}/signalk/v1/stream?subscribe=none&token=${token}`);
  await new Promise((resolve, reject) => Object.assign(ws, { onopen: resolve, onerror: reject }));
  const value = { state, method: ["visual", "sound"], message };
  ws.send(JSON.stringify({ updates: [{ values: [{ path: `notifications.${path}`, value }] }] }));
  await waitFor(`"${path}: ${state}" in the server`, 5, async () => {
    const { value: got } = await api("GET", `/signalk/v1/api/vessels/self/notifications/${path.replaceAll(".", "/")}`);
    return got.state === state && got.message === message;
  });
  ws.close();
}

// Waits for each phone to have exactly these texts, in this order, among those that contain `part`
const texts = (part, phone = PHONES[0]) =>
  router.sent.filter((sms) => sms.number === phone && sms.message.includes(part)).map((sms) => sms.message);
async function expectTexts(part, ...expected) {
  await waitFor("texts", 8, () => PHONES.every((phone) => texts(part, phone).length >= expected.length)).catch(
    () => {},
  );
  for (const phone of PHONES) assert.equal(JSON.stringify(texts(part, phone)), JSON.stringify(expected));
}

await check("server starts and takes an admin user", async () => {
  await serverUp();
  const password = randomUUID();
  await api("POST", "/skServer/enableSecurity", { userId: "skipper", password });
  ({ token } = await api("POST", "/signalk/v1/auth/login", { username: "skipper", password }));
});
await check(VERSION ? "installs from the App Store" : "installs the packed plugin", async () => {
  if (!VERSION) {
    // readable by the server's own user, whose folder it's installed in
    await docker("exec", "-u", "root", SIGNALK, "chmod", "644", "/tmp/plugin.tgz");
    await docker("exec", "-w", "/home/node/.signalk", SIGNALK, "npm", "install", "--ignore-scripts", "/tmp/plugin.tgz");
    return;
  }
  await api("POST", `/skServer/appstore/install/${PACKAGE}/${VERSION}`);
  const done = await waitFor("end of the install", 120, async () => {
    const entry = (await api("GET", "/skServer/appstore/available")).installing.find((p) => p.name === PACKAGE);
    return entry && !entry.isInstalling && entry;
  });
  assert.ok(!done.installFailed, "npm install failed");
});
const installed = new Date().toISOString();
await check("server loads that version after a restart", async () => {
  await docker("restart", SIGNALK);
  await serverUp();
  const expected = VERSION || JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  assert.equal((await waitFor("plugin", 20, getPlugin)).version, expected);
});
await check("starts with a good status, picks the modem and sends the test message once", async () => {
  await saveSettings({
    ...account,
    routerBaseUrl: router.url,
    recipients: PHONES,
    retryPauseSeconds: 1,
    sendTestMessage: true,
  });
  await waitFor("test message", 15, () =>
    PHONES.every((phone) => texts("confirmation test message", phone).length === 1),
  );
  await status(RELAYING);
  const { data, schema } = await getPlugin();
  assert.equal(data.configuration.modemId, "2-1", "the only modem with a SIM");
  assert.deepEqual(schema.properties.modemId.enumNames, ["1-1 (Primary)", "2-1 (Secondary)"]);
  assert.equal(data.configuration.sendTestMessage, false);
});
await check("an alarm is texted once to every phone, and its end", async () => {
  const [path, start] = ["navigation.anchor.maxRadius", "[ALARM] navigation.anchor.maxRadius: Anchor dragging"];
  await notify(path, "alarm", "Anchor dragging");
  await expectTexts(path, start);
  await notify(path, "alarm", "Anchor still dragging");
  await notify(path, "normal", "Anchor holding");
  await expectTexts(path, start, `[NORMAL] ${path}: Anchor holding`);
});
await check("the server's man overboard button is texted", async () => {
  await api("POST", "/signalk/v2/api/notifications/mob", {});
  await waitFor("text", 8, () => PHONES.every((phone) => texts("Person Overboard!", phone).length === 1));
});
await check("a long message is split into numbered texts", async () => {
  const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  await notify("environment.long", "alarm", words);
  await waitFor("last part", 8, () => texts(" ... ", PHONES[1]).some((text) => / (\d)\/\1$/.test(text)));
  const parts = texts(" ... ");
  assert.ok(
    parts.every((text, i) => text.length <= 160 && text.endsWith(` ... ${i + 1}/${parts.length}`)),
    parts.join("\n"),
  );
  assert.equal(parts.map((text) => text.slice(0, -" ... 1/2".length)).join(""), `[ALARM] environment.long: ${words}`);
});
await check("a text that the router fails to send is tried again", async () => {
  router.failNext = 1;
  await notify("propulsion.port", "alarm", "Engine hot");
  await expectTexts("propulsion", "[ALARM] propulsion.port: Engine hot").finally(() => (router.failNext = 0));
});
await check("texts still go out after the router ends the session", async () => {
  router.tokens.clear();
  await notify("electrical.house", "emergency", "Battery flat");
  await expectTexts("electrical", "[EMERGENCY] electrical.house: Battery flat");
});
await check("the filters and the rate limit hold back texts, but not an alarm", async () => {
  const rateLimit = { maxMessages: 4, windowMinutes: 60, bypassPriority: "alarm" };
  await saveSettings({ minPriority: "warn", excludePatterns: ["^tanks\\.fuel"], rateLimit });
  await status(RELAYING);
  await notify("tanks.water", "alert", "Below the priority");
  await notify("tanks.fuel", "alarm", "Excluded");
  for (let i = 1; i <= 6; i++) await notify(`tanks.waste${i}`, "warn", "Nearly full");
  await notify("tanks.bilge", "alarm", "Water in the bilge");
  await expectTexts("tanks.bilge", "[ALARM] tanks.bilge: Water in the bilge");
  assert.deepEqual([...texts("tanks.water"), ...texts("tanks.fuel")], []);
  const limited = PHONES.flatMap((phone) => texts("tanks.waste", phone)).length;
  assert.ok(limited > 0 && limited <= 4, `${limited} texts sent with a limit of 4`);
});
await check("after saving settings, an active alarm isn't texted again, but its end is", async () => {
  await notify("steering", "alarm", "Off course");
  await expectTexts("steering", "[ALARM] steering: Off course");
  await saveSettings({});
  await status(RELAYING);
  await notify("steering", "alarm", "Still off course");
  await notify("steering", "normal", "On course");
  await expectTexts("steering", "[ALARM] steering: Off course", "[NORMAL] steering: On course");
});
await check("the command line tool lists modems and sends", async () => {
  const run = [
    "exec",
    "-e",
    `TELTONIKA_SMS_PASSWORD=${account.password}`,
    SIGNALK,
    "node_modules/.bin/teltonika-sms-cli",
  ];
  const cli = (...args) => docker(...run, ...args, "--router-url", router.url, "--user", account.username);
  assert.match(await cli("modems"), /2-1\tSecondary\t1/);
  await cli("send", PHONES[0], "Sent by hand", "--modem", "2-1");
  assert.deepEqual(texts("Sent by hand"), ["Sent by hand"]);
});
await check("still works after a server restart", async () => {
  await docker("restart", SIGNALK);
  await serverUp();
  await status(RELAYING);
  await notify("navigation.gnss", "alarm", "No position");
  await expectTexts("navigation.gnss", "[ALARM] navigation.gnss: No position");
});
await check("stops when disabled, and sends nothing more", async () => {
  await notify("sails.main", "alarm", "Torn");
  await expectTexts("sails", "[ALARM] sails.main: Torn");
  await saveSettings({}, false);
  await status(/^Stopped$/);
  await notify("sails.jib", "alarm", "Torn");
  await sleep(2000);
  await expectTexts("sails", "[ALARM] sails.main: Torn");
});
await check("no errors from the plugin in the server's log", async () => {
  const log = (await docker("logs", "--since", installed, SIGNALK)).split("\n");
  const bad = log.filter((line) => /signalk-teltonika-sms-plugin|uncaught|unhandled/i.test(line));
  const expected = /rate limit exceeded|(GET|POST) \/skServer\//;
  assert.equal(bad.filter((line) => !expected.test(line)).join("\n"), "");
});
await check("a wrong router password shows in the plugin's status", async () => {
  await saveSettings({ password: "wrong", refreshModemsOnStart: true });
  await waitFor("refused login", 10, () => router.requests.at(-1).endsWith("/api/login 401"));
  await status(/SMS can't be sent/);
});

writeFileSync(`${OUT}/router.json`, JSON.stringify({ sent: router.sent, requests: router.requests }, null, 2));
process.exit();
