import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServerAPI } from "@signalk/server-api";
import { createPlugin } from "./plugin";

const PASSWORD = "right";
const RECHECK_MS = 20;
const RELAYING = 'status: Relaying notifications to 1 recipient(s) via modem "1-1"';

/** The plugin, with a stand-in for the server around it and for the router beyond it. */
async function setUp(t: TestContext, { modemsCached = false } = {}) {
  const requests: string[] = [];
  const router = {
    up: true,
    sends: true,
    requests,
    logins: () => requests.filter((r) => r === "/api/login").length,
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      if (!router.up) return void req.socket.destroy();
      requests.push(req.url ?? "");
      const reply = (status: number, data?: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: status === 200, data }));
      };
      if (req.url === "/api/login") {
        const { password } = JSON.parse(body) as { password: string };
        return password === PASSWORD ? reply(200, { username: "u", token: "t", expires: 300 }) : reply(401);
      }
      if (req.url === "/api/messages/storage/status") return reply(200, [{ modem_id: "1-1", sim_inserted: 1 }]);
      return router.sends ? reply(200, { sms_used: 1 }) : reply(500);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "teltonika-"));
  if (modemsCached) writeFileSync(join(dir, "modem-status.json"), JSON.stringify([{ modem_id: "1-1" }]));

  let status = "";
  let notify: (delta: unknown) => void = () => undefined;
  const app = {
    getDataDirPath: () => dir,
    readPluginOptions: () => ({}),
    savePluginOptions: (_config: unknown, done: () => void) => done(),
    setPluginStatus: (message: string) => (status = `status: ${message}`),
    setPluginError: (message: string) => (status = `error: ${message}`),
    debug: () => undefined,
    error: () => undefined,
    streambundle: {
      getSelfBus: () => ({
        onValue: (listener: (delta: unknown) => void) => {
          notify = listener;
          return () => undefined;
        },
      }),
    },
  };
  const plugin = createPlugin(app as unknown as ServerAPI, RECHECK_MS);
  t.after(() => {
    void plugin.stop();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true });
  });
  return {
    router,
    status: () => status,
    start: (password: string) =>
      plugin.start(
        {
          routerBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          password,
          recipients: ["+447700900123"],
          retryCount: 1,
        },
        () => undefined,
      ),
    alarm: (state: string) =>
      notify({ path: "notifications.navigation.anchor", value: { state, message: "dragging" }, isMeta: false }),
    async waitFor(expected: RegExp | string) {
      for (let i = 0; i < 200; i++) {
        if (typeof expected === "string" ? status === expected : expected.test(status)) return;
        await sleep(10);
      }
      assert.fail(`status never matched ${expected}, last was "${status}"`);
    },
  };
}

for (const modemsCached of [false, true]) {
  const having = modemsCached ? "with the modem list cached" : "on first start";
  test(`relays once the router accepts the login, ${having}`, async (t) => {
    const uut = await setUp(t, { modemsCached });
    uut.start(PASSWORD);
    await uut.waitFor(RELAYING);
    assert.equal(uut.router.logins(), 1);
  });

  test(`a wrong password is an error, tried only once, ${having}`, async (t) => {
    const uut = await setUp(t, { modemsCached });
    uut.start("wrong");
    await uut.waitFor(/^error: SMS can't be sent - the router refused the login, check the username and password/);
    await sleep(10 * RECHECK_MS);
    assert.equal(uut.router.logins(), 1, "more failed logins could get the server blocked by the router");
  });

  test(`a router that's down is tried again until it's up, ${having}`, async (t) => {
    const uut = await setUp(t, { modemsCached });
    uut.router.up = false;
    uut.start(PASSWORD);
    await uut.waitFor(/^error: SMS can't be sent - request failed/);
    uut.router.up = true;
    await uut.waitFor(RELAYING);
    uut.alarm("alarm");
    for (let i = 0; i < 100 && !uut.router.requests.includes("/api/messages/actions/send"); i++) await sleep(10);
    assert.ok(uut.router.requests.includes("/api/messages/actions/send"), "no SMS sent once the router was back");
  });
}

test("a failed SMS is an error until one is sent", async (t) => {
  const uut = await setUp(t);
  uut.start(PASSWORD);
  await uut.waitFor(RELAYING);
  uut.router.sends = false;
  uut.alarm("alarm");
  await uut.waitFor(/^error: SMS can't be sent - .*500/);
  uut.router.sends = true;
  uut.alarm("normal");
  await uut.waitFor(RELAYING);
});
