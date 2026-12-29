import { test } from "node:test";
import assert from "node:assert/strict";
import { ALARM_STATE } from "@signalk/server-api";
import { SmsSender } from "./smsSender";
import { RateLimiter } from "./rateLimiter";
import { TeltonikaClient } from "./teltonika/client";
import { TeltonikaApiError } from "./teltonika/types";

function fakeLogger() {
  const debug: string[] = [];
  const error: string[] = [];
  return { debug: (m: string) => debug.push(m), error: (m: string) => error.push(m), debug$: debug, error$: error };
}

function fakeClient(sendSms: (modemId: string, number: string, message: string) => Promise<void>): TeltonikaClient {
  return { sendSms } as unknown as TeltonikaClient;
}

function noSleep(): Promise<void> {
  return Promise.resolve();
}

test("sends to every recipient and reports overall success", async () => {
  const sent: [string, string, string][] = [];
  const client = fakeClient(async (modemId, number, message) => {
    sent.push([modemId, number, message]);
  });
  const rateLimiter = new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["+447123456789", "+447987654321"], retryCount: 3, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, true);
  assert.deepEqual(sent, [
    ["1-1", "+447123456789", "hi"],
    ["1-1", "+447987654321", "hi"],
  ]);
});

test("drops the job when the rate limiter blocks it, without calling sendSms", async () => {
  let calls = 0;
  const client = fakeClient(async () => {
    calls++;
  });
  const rateLimiter = new RateLimiter({ maxMessages: 0, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 3, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, false);
  assert.equal(calls, 0);
  assert.ok(logger.error$.some((m) => m.includes("rate limit")));
});

test("retries a failing send up to retryCount attempts, then gives up and reports failure", async () => {
  let attempts = 0;
  const client = fakeClient(async () => {
    attempts++;
    throw new Error("network blip");
  });
  const rateLimiter = new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 3, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, false);
  assert.equal(attempts, 3);
});

test("succeeds on a later retry attempt without exhausting retryCount", async () => {
  let attempts = 0;
  const client = fakeClient(async () => {
    attempts++;
    if (attempts < 2) throw new Error("transient");
  });
  const rateLimiter = new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 3, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, true);
  assert.equal(attempts, 2);
});

test("skips a locally-formatted recipient number without calling sendSms for it", async () => {
  const sentTo: string[] = [];
  const client = fakeClient(async (_modemId, number) => {
    sentTo.push(number);
  });
  const rateLimiter = new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["07123456789", "+447987654321"], retryCount: 1, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, false);
  assert.deepEqual(sentTo, ["+447987654321"]);
});

test("does not retry a 422 response, and reports it as not confirmed sent", async () => {
  let attempts = 0;
  const client = fakeClient(async () => {
    attempts++;
    throw new TeltonikaApiError("POST .../actions/send failed (422)", 422, { success: false });
  });
  const rateLimiter = new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 3, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, false);
  assert.equal(attempts, 1, "a 422 should not be retried");
  assert.ok(logger.error$.some((m) => m.includes("422") && m.includes("may be delayed")));
});

test("stop() aborts a pending retry wait instead of sending a delayed duplicate", async () => {
  let attempts = 0;
  let resolveSleep: (() => void) | undefined;
  const sender = new SmsSender(
    fakeClient(async () => {
      attempts++;
      throw new Error("transient");
    }),
    new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm }),
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 3, retryPauseSeconds: 1 },
    fakeLogger(),
    () => new Promise<void>((resolve) => (resolveSleep = resolve)),
  );

  const result = sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, "first attempt should have run before the retry sleep");

  sender.stop();
  resolveSleep?.();
  const ok = await result;
  assert.equal(ok, false);
  assert.equal(attempts, 1, "no further attempt should run once stopped");
});

test("stop() makes further enqueue calls no-ops", async () => {
  let calls = 0;
  const sender = new SmsSender(
    fakeClient(async () => {
      calls++;
    }),
    new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm }),
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 1, retryPauseSeconds: 1 },
    fakeLogger(),
    noSleep,
  );

  sender.stop();
  const ok = await sender.enqueue({ priority: ALARM_STATE.alert, text: "hi", label: "test" });
  assert.equal(ok, false);
  assert.equal(calls, 0);
});

test("processes enqueued jobs sequentially, in order", async () => {
  const order: string[] = [];
  const client = fakeClient(async (_modemId, _number, message) => {
    await new Promise((resolve) => setTimeout(resolve, message === "first" ? 20 : 0));
    order.push(message);
  });
  const rateLimiter = new RateLimiter({ maxMessages: 10, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm });
  const logger = fakeLogger();
  const sender = new SmsSender(
    client,
    rateLimiter,
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 1, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  const first = sender.enqueue({ priority: ALARM_STATE.alert, text: "first", label: "a" });
  const second = sender.enqueue({ priority: ALARM_STATE.alert, text: "second", label: "b" });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "second"]);
});

test("counts every text against the rate limit, not every job", async () => {
  const sentTo: string[] = [];
  const logger = fakeLogger();
  const sender = new SmsSender(
    fakeClient(async (_modemId, number, message) => {
      sentTo.push(`${number} ${message}`);
    }),
    new RateLimiter({ maxMessages: 3, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm }),
    { modemId: "1-1", recipients: ["+447123456789", "+447987654321"], retryCount: 1, retryPauseSeconds: 1 },
    logger,
    noSleep,
  );

  assert.equal(await sender.enqueue({ priority: ALARM_STATE.alert, text: "one", label: "a" }), true);
  assert.equal(await sender.enqueue({ priority: ALARM_STATE.alert, text: "two", label: "b" }), false);
  assert.equal(await sender.enqueue({ priority: ALARM_STATE.alarm, text: "alarm", label: "c" }), true);
  assert.deepEqual(sentTo, [
    "+447123456789 one",
    "+447987654321 one",
    "+447123456789 two",
    "+447123456789 alarm",
    "+447987654321 alarm",
  ]);
  assert.ok(logger.error$.some((m) => m.includes("rate limit") && m.includes("+447987654321")));
});

test("reports whether the router took each job's texts, but not what never reached it", async () => {
  const results: (string | undefined)[] = [];
  let failing = true;
  const sender = new SmsSender(
    fakeClient(async () => {
      if (failing) throw new Error("no answer");
    }),
    new RateLimiter({ maxMessages: 2, windowMinutes: 60, bypassPriority: ALARM_STATE.alarm }),
    { modemId: "1-1", recipients: ["+447123456789"], retryCount: 2, retryPauseSeconds: 1 },
    fakeLogger(),
    noSleep,
    (problem) => results.push(problem),
  );

  await sender.enqueue({ priority: ALARM_STATE.alert, text: "fails", label: "a" });
  failing = false;
  await sender.enqueue({ priority: ALARM_STATE.alert, text: "sends", label: "b" });
  await sender.enqueue({ priority: ALARM_STATE.alert, text: "over the limit", label: "c" });
  assert.deepEqual(results, ["no answer", undefined]);
});
