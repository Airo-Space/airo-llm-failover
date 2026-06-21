import { test } from "node:test";
import assert from "node:assert";
import { chatWithRetry, AllModelsFailedError } from "../src/index.js";

// Helper: swap global fetch for a stub, run fn, restore.
async function withFetch(stub, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("requires apiKey", async () => {
  await assert.rejects(
    () => chatWithRetry({ messages: [{ role: "user", content: "hi" }] }),
    /apiKey is required/
  );
});

test("requires messages", async () => {
  await assert.rejects(
    () => chatWithRetry({ apiKey: "k" }),
    /messages array is required/
  );
});

test("returns parsed JSON on success (backward compatible)", async () => {
  const payload = { choices: [{ message: { content: "hello" } }] };
  const result = await withFetch(
    async () => jsonResponse(payload),
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["gpt-4o"],
        messages: [{ role: "user", content: "hi" }],
      })
  );
  assert.deepStrictEqual(result, payload);
});

test("returns { data, meta } when withMeta is true", async () => {
  const payload = { ok: true };
  const result = await withFetch(
    async () => jsonResponse(payload),
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["gpt-4o"],
        messages: [{ role: "user", content: "hi" }],
        withMeta: true,
      })
  );
  assert.deepStrictEqual(result.data, payload);
  assert.strictEqual(result.meta.model, "gpt-4o");
  assert.strictEqual(result.meta.attempts, 1);
  assert.strictEqual(result.meta.modelsTried, 1);
  assert.ok(result.meta.elapsedMs >= 0);
});

test("retries on 500 then succeeds", async () => {
  let calls = 0;
  const result = await withFetch(
    async () => {
      calls++;
      return calls === 1 ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ ok: true });
    },
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["gpt-4o"],
        messages: [{ role: "user", content: "hi" }],
        initialDelay: 1,
        jitter: false,
      })
  );
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(result, { ok: true });
});

test("retries on 429 and honors Retry-After header", async () => {
  let calls = 0;
  const delays = [];
  const result = await withFetch(
    async () => {
      calls++;
      return calls === 1
        ? jsonResponse({ error: "rate-limit" }, 429, { "retry-after": "1" })
        : jsonResponse({ ok: true });
    },
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["gpt-4o"],
        messages: [{ role: "user", content: "hi" }],
        respectRetryAfter: true,
        onRetry: ({ delay }) => delays.push(delay),
      })
  );
  assert.strictEqual(calls, 2);
  assert.strictEqual(delays[0], 1000); // 1s from Retry-After
  assert.deepStrictEqual(result, { ok: true });
});

test("applies full jitter to backoff delays", async () => {
  let calls = 0;
  const delays = [];
  await withFetch(
    async () => {
      calls++;
      return calls <= 2 ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ ok: true });
    },
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["a"],
        messages: [{ role: "user", content: "hi" }],
        initialDelay: 100,
        jitter: true,
        onRetry: ({ delay }) => delays.push(delay),
      })
  );
  // With jitter, each delay should be random in [0, exp ceiling].
  assert.ok(delays.every((d) => d >= 0 && d <= 200));
  assert.ok(delays[0] !== delays[1]); // statistically unlikely to be equal
});

test("falls back to second model on persistent 400", async () => {
  const usedModels = [];
  const result = await withFetch(
    async (_url, opts) => {
      const { model } = JSON.parse(opts.body);
      usedModels.push(model);
      return model === "bad-model" ? jsonResponse({ error: "bad" }, 400) : jsonResponse({ ok: true });
    },
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["bad-model", "good-model"],
        messages: [{ role: "user", content: "hi" }],
        initialDelay: 1,
      })
  );
  assert.deepStrictEqual(result, { ok: true });
  assert.ok(usedModels.includes("good-model"));
});

test("calls onFallback when falling back to next model", async () => {
  const fallbacks = [];
  await withFetch(
    async (_url, opts) => {
      const { model } = JSON.parse(opts.body);
      return model === "a" ? jsonResponse({ error: "bad" }, 400) : jsonResponse({ ok: true });
    },
    () =>
      chatWithRetry({
        apiKey: "k",
        models: ["a", "b"],
        messages: [{ role: "user", content: "hi" }],
        onFallback: (info) => fallbacks.push(info),
      })
  );
  assert.strictEqual(fallbacks.length, 1);
  assert.strictEqual(fallbacks[0].from, "a");
  assert.strictEqual(fallbacks[0].to, "b");
  assert.strictEqual(fallbacks[0].status, 400);
});

test("respects maxTotalAttempts across all models", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse({ error: "down" }, 500);
    },
    async () => {
      await assert.rejects(
        () =>
          chatWithRetry({
            apiKey: "k",
            models: ["a", "b", "c"],
            messages: [{ role: "user", content: "hi" }],
            maxRetries: 5,
            maxTotalAttempts: 3,
            initialDelay: 1,
          }),
        (err) => {
          assert.ok(err instanceof AllModelsFailedError);
          assert.ok(err.message.includes("maxTotalAttempts"));
          return true;
        }
      );
    }
  );
  assert.strictEqual(calls, 3); // hard cap
});

test("throws AllModelsFailedError after all models exhausted", async () => {
  await withFetch(
    async () => jsonResponse({ error: "down" }, 500),
    async () => {
      await assert.rejects(
        () =>
          chatWithRetry({
            apiKey: "k",
            models: ["a", "b"],
            messages: [{ role: "user", content: "hi" }],
            maxRetries: 1,
            initialDelay: 1,
          }),
        (err) => {
          assert.ok(err instanceof AllModelsFailedError);
          assert.ok(err.attempts.length > 0);
          return true;
        }
      );
    }
  );
});

test("allows custom fetchImpl for testing", async () => {
  const customFetch = async () => jsonResponse({ custom: true });
  const result = await chatWithRetry({
    apiKey: "k",
    models: ["a"],
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: customFetch,
  });
  assert.deepStrictEqual(result, { custom: true });
});
