// Stand-in for a Teltonika router: the three RutOS API calls that sending an SMS needs, as in
// https://developers.teltonika-networks.com/reference/rut956/7.24/v1.16/messages
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const slot = { used: "0", total: "30", storage_id: "SM", alt_used: "0", alt_total: "0", alt_storage_id: "ME" };
const modems = [
  { ...slot, modem_id: "1-1", modem_type: "Primary", sim_inserted: "0" },
  { ...slot, modem_id: "2-1", modem_type: "Secondary", sim_inserted: "1" },
];

export function startRouter({ port, username, password }) {
  const router = { url: `https://127.0.0.1:${port}`, sent: [], requests: [], failNext: 0, tokens: new Set() };

  function answer(call, token, body) {
    const fail = (status, source, code, error) => [status, { success: false, errors: [{ source, code, error }] }];
    if (call === "POST /api/login") {
      if (body?.username !== username || body?.password !== password)
        return fail(401, "Authorization", 120, "Invalid username and/or password! Please try again.");
      const fresh = randomUUID();
      router.tokens.add(fresh);
      return [200, { success: true, data: { username, group: "user", token: fresh, expires: 299 } }];
    }
    if (!router.tokens.has(token)) return fail(401, "Authorization", 123, "Unauthorized");
    if (call === "GET /api/messages/storage/status") return [200, { success: true, data: modems }];
    if (call !== "POST /api/messages/actions/send") return fail(404, "Request", 100, "Not found");
    const { number, message, modem } = body?.data ?? {};
    if (!number || !message || !modem) return fail(422, "Validation", 102, "No arguments provided for action");
    if (!/^\+\d{7,15}$/.test(number)) return fail(422, "Validation", 103, "Invalid number");
    if (modems.find((m) => m.modem_id === modem)?.sim_inserted !== "1")
      return fail(422, "Validation", 103, "Invalid modem");
    if (router.failNext > 0 && router.failNext--) return fail(500, "Execution", 1, "Modem busy");
    router.sent.push({ number, message, modem });
    return [200, { success: true, data: { sms_used: Math.ceil(message.length / 160) } }];
  }

  const tls = { key: readFileSync(process.env.TLS_KEY), cert: readFileSync(process.env.TLS_CERT) };
  const server = createServer(tls, async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const call = `${req.method} ${req.url}`;
    const [status, reply] = answer(call, req.headers.authorization?.replace("Bearer ", ""), text && JSON.parse(text));
    router.requests.push(`${new Date().toISOString()} ${call} ${status}`);
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(router)));
}
