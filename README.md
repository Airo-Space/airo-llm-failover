# airo-llm-failover

A tiny wrapper that adds **retries, exponential backoff with jitter, and model fallback** to any OpenAI-compatible chat API. Zero dependencies, native `fetch`.

When a model is rate-limited or down, airo-llm-failover retries with jittered backoff (honoring the server's `Retry-After` header), then automatically falls back to the next model in your chain — so a single provider hiccup doesn't take down your app.

Part of the [Airo](https://github.com/Airo-Space) open-source toolkit.

## Install

```bash
npm install airo-llm-failover
```

Or copy `src/index.js` straight into your project — it's dependency-free.

## Usage

```js
import { chatWithRetry } from "airo-llm-failover";

const result = await chatWithRetry({
  apiKey: process.env.OPENAI_API_KEY,
  models: ["gpt-4o", "gpt-4o-mini"],   // try the first, fall back to the next
  messages: [{ role: "user", content: "Hello!" }],
  temperature: 0.7,                     // any extra params pass straight through
});

console.log(result.choices[0].message.content);
```

### Get metadata about what happened

By default `chatWithRetry` resolves to the parsed JSON response. Pass
`withMeta: true` to learn which model answered and how hard it had to work:

```js
const { data, meta } = await chatWithRetry({
  apiKey: process.env.OPENAI_API_KEY,
  models: ["gpt-4o", "claude-sonnet-4", "gpt-4o-mini"],
  messages,
  withMeta: true,
});

console.log(meta);
// { model: "claude-sonnet-4", attempts: 4, modelsTried: 2, elapsedMs: 2310 }
```

### Observe retries and fallbacks

```js
await chatWithRetry({
  apiKey,
  models: ["gpt-4o", "gpt-4o-mini"],
  messages,
  onRetry: ({ model, attempt, delay, status }) =>
    console.warn(`retry ${attempt} on ${model} after ${Math.round(delay)}ms (status ${status})`),
  onFallback: ({ from, to, status }) =>
    console.warn(`falling back ${from} → ${to} (status ${status})`),
});
```

### Point it at any OpenAI-compatible gateway

```js
await chatWithRetry({
  url: "https://your-gateway.example.com/v1/chat/completions",
  apiKey: process.env.GATEWAY_KEY,
  models: ["claude-sonnet-4", "gpt-4o-mini"],
  headers: { "x-org-id": "team-42" },   // merged into every request
  messages,
});
```

## Options

| Option              | Default                                       | Description                                            |
| ------------------- | --------------------------------------------- | ------------------------------------------------------ |
| `url`               | `https://api.openai.com/v1/chat/completions`  | Endpoint to call                                       |
| `apiKey`            | — (required)                                  | Bearer token                                           |
| `models`            | `["gpt-4o"]`                                  | Fallback chain, tried in order                         |
| `messages`          | — (required)                                  | Chat messages array                                    |
| `maxRetries`        | `3`                                           | Retries per model before falling back                  |
| `maxTotalAttempts`  | `Infinity`                                    | Hard cap on requests across all models + retries       |
| `initialDelay`      | `1000`                                        | Backoff base in ms (doubles each retry)                |
| `maxDelay`          | `10000`                                       | Backoff ceiling in ms                                  |
| `jitter`            | `true`                                        | Full jitter: random delay in `[0, exp ceiling]`        |
| `respectRetryAfter` | `true`                                        | Honor server `Retry-After` header on 429/503           |
| `timeout`           | `60000`                                       | Per-request timeout in ms                              |
| `headers`           | `{}`                                          | Extra headers merged into the request                  |
| `fetchImpl`         | `globalThis.fetch`                            | Custom fetch (for tests or Node <18)                   |
| `onRetry`           | —                                             | Callback `({ model, attempt, delay, status, error })`  |
| `onFallback`        | —                                             | Callback `({ from, to, status, error })`               |
| `withMeta`          | `false`                                       | Resolve to `{ data, meta }` instead of just `data`     |

Any other params (`temperature`, `max_tokens`, `top_p`, …) are passed straight through to the API.

## Behavior

- **429 / 5xx** → retry the same model with jittered exponential backoff, up to `maxRetries`. If the response carries a `Retry-After` header, that wait time wins (capped at `maxDelay`).
- **Network error / timeout** → same retry treatment.
- **4xx client error or retries exhausted** → fall back to the next model in `models`.
- **`maxTotalAttempts` reached** → stop early and throw.
- **All models exhausted** → throws `AllModelsFailedError`, whose `.attempts` array lists each `{ model, status, error }` that was tried.

### Why jitter?

Plain exponential backoff makes every client retry at the same instants, so a
recovering provider gets hammered by synchronized waves of traffic. Full jitter
spreads retries randomly across the backoff window, which is the
[AWS-recommended](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
approach. Set `jitter: false` for deterministic delays (e.g. in tests).

## Test

```bash
npm test
```

Tests stub `fetch`, so no network or API key is needed.

## License

MIT
