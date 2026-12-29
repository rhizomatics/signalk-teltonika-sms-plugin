"use strict";

// Runs the plugin inside a real SignalK server, which SignalK's shared plugin CI has already started with the packed
// plugin installed (enable-signalk-integration in .github/workflows/signalk-ci.yml), and a pretend router, so no SMS is
// sent. To run it by hand: SIGNALK_URL=http://localhost:3000 npm run test:integration, against a development server on
// this machine with security off, as it changes the plugin's settings and raises an alarm.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { setTimeout: sleep } = require("node:timers/promises");

const SERVER = process.env.SIGNALK_URL || "http://localhost:3000";
const PLUGIN_ID = "signalk-teltonika-sms-plugin";
const RECIPIENT = "+447700900123"; // from Ofcom's range for drama

const PASSWORD = "pretend";

const sent = [];

// The parts of RutOS's API the plugin uses, in the shapes src/teltonika/types.ts describes
const router = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  let data;
  switch (`${req.method} ${req.url}`) {
    case "POST /api/login":
      if (JSON.parse(body).password !== PASSWORD) break;
      data = { username: "signalk", token: "token", expires: 300 };
      break;
    case "GET /api/messages/storage/status":
      data = [{ modem_id: "1-1", sim_inserted: 1, modem_type: "Pretend" }];
      break;
    case "POST /api/messages/actions/send":
      sent.push(JSON.parse(body).data);
      data = { sms_used: 1 };
  }
  res.writeHead(data ? 200 : req.url === "/api/login" ? 401 : 404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ success: Boolean(data), data }));
});

// The shared CI enables a plugin under an ID made from its package name, which isn't this plugin's ID, so it's loaded
// but never started until this does it
async function configure(enabled, configuration = {}) {
  const res = await fetch(`${SERVER}/skServer/plugins/${PLUGIN_ID}/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled, configuration }),
  });
  assert.ok(res.ok, `saving the plugin's settings gave ${res.status}: ${await res.text()}`);
}

const settings = (password) => ({
  routerBaseUrl: `http://127.0.0.1:${router.address().port}`,
  username: "signalk",
  password,
  recipients: [RECIPIENT],
});

let stream;
let status = "";

function openStream() {
  const { promise, resolve, reject } = Promise.withResolvers();
  stream = new WebSocket(`${SERVER.replace(/^http/, "ws")}/signalk/v1/stream?serverevents=all&subscribe=none`);
  stream.addEventListener("open", resolve);
  stream.addEventListener("error", () => reject(new Error("Can't open the server's event stream")));
  stream.addEventListener("message", ({ data }) => {
    const { type, data: statuses } = JSON.parse(data);
    if (type !== "PROVIDERSTATUS") return;
    const ours = statuses.find((s) => s.id === PLUGIN_ID);
    if (ours) status = `${ours.type}: ${ours.message}`;
  });
  return promise;
}

function notify(state, message) {
  const value = { state, method: ["visual", "sound"], message };
  stream.send(
    JSON.stringify({
      context: "vessels.self",
      updates: [{ values: [{ path: "notifications.navigation.anchor", value }] }],
    }),
  );
}

async function waitFor(check, describe, seconds = 20) {
  for (let i = 0; i < seconds * 5; i++) {
    if (check()) return;
    await sleep(200);
  }
  assert.fail(describe());
}

before(async () => {
  const { server } = await (await fetch(`${SERVER}/signalk`)).json();
  console.log(`Server ${server.version}`);
  await new Promise((resolve) => router.listen(0, "127.0.0.1", resolve));
  await openStream();
});

after(async () => {
  await configure(false);
  stream.close();
  router.close();
  router.closeAllConnections();
});

test("starts, and finds the router's modem", async () => {
  await configure(true, settings(PASSWORD));
  await waitFor(
    () => /Relaying notifications to 1 recipient\(s\) via modem "1-1"/.test(status),
    () => `Never started relaying, last status was "${status}"`,
  );
});

test("sends an SMS for an alarm", async () => {
  notify("alarm", "dragging");
  await waitFor(
    () => sent.length > 0,
    () => `No SMS sent, status is "${status}"`,
  );
  await sleep(1000); // long enough for a second one, sent by mistake
  assert.deepEqual(sent, [{ modem: "1-1", number: RECIPIENT, message: "[ALARM] navigation.anchor: dragging" }]);
});

test("shows a wrong router password as an error", async () => {
  await configure(true, settings("wrong"));
  await waitFor(
    () => status.startsWith("error: SMS can't be sent - the router refused the login"),
    () => `No error shown, last status was "${status}"`,
  );
});
