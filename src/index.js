// Exponential backoff retry with model fallback for OpenAI-compatible APIs.
// Zero dependencies; uses native fetch (Node 18+).
//
// chatWithRetry(options) resolves to the parsed JSON response (backward
// compatible). Pass { withMeta: true } to instead get { data, meta } where
// meta describes which model answered, how many attempts it took, and the
// elapsed time.

export class AllModelsFailedError extends Error {
  constructor(message, attempts) {
    super(message);
    this.name = "AllModelsFailedError";
    this.attempts = attempts; // [{ model, status, error }]
  }
}

export async function chatWithRetry(options) {
  const {
    url = "https://api.openai.com/v1/chat/completions",
    apiKey,
    models = ["gpt-4o"],       // fallback chain: try models[0], then [1], etc.
    messages,
    maxRetries = 3,            // retries per model before falling back
    maxTotalAttempts = Infinity, // hard cap across all models + retries
    initialDelay = 1000,       // ms before first retry
    maxDelay = 10000,
    jitter = true,             // randomize backoff to avoid thundering herd
    respectRetryAfter = true,  // honor server Retry-After header on 429/503
    timeout = 60000,           // per-request timeout
    headers = {},              // extra headers merged into the request
    fetchImpl = globalThis.fetch, // override for testing / custom transports
    onRetry,                   // ({ model, attempt, delay, status, error }) => void
    onFallback,                // ({ from, to, status, error }) => void
    withMeta = false,          // return { data, meta } instead of just data
    ...restParams              // temperature, max_tokens, etc.
  } = options;

  if (!apiKey) throw new Error("apiKey is required");
  if (!messages || !messages.length) throw new Error("messages array is required");
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available; pass options.fetchImpl on Node <18");

  const startedAt = Date.now();
  const attemptsLog = [];
  let totalAttempts = 0;
  let modelIndex = 0;
  let attempt = 0;
  let lastError;

  const finish = (data, model) => {
    if (!withMeta) return data;
    return {
      data,
      meta: {
        model,
        attempts: totalAttempts,
        modelsTried: modelIndex + 1,
        elapsedMs: Date.now() - startedAt,
      },
    };
  };

  const fallback = (status, error) => {
    const from = models[modelIndex];
    const to = models[modelIndex + 1];
    attemptsLog.push({ model: from, status, error: error?.message });
    if (to && typeof onFallback === "function") {
      onFallback({ from, to, status, error });
    }
    modelIndex++;
    attempt = 0;
  };

  while (modelIndex < models.length) {
    if (totalAttempts >= maxTotalAttempts) {
      lastError = new Error(`Exceeded maxTotalAttempts (${maxTotalAttempts})`);
      break;
    }

    const model = models[modelIndex];
    const body = JSON.stringify({ model, messages, ...restParams });
    totalAttempts++;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);

      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            ...headers,
          },
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (res.ok) {
        return finish(await res.json(), model);
      }

      const status = res.status;

      // Recoverable 5xx or rate-limit → retry same model
      if (status === 429 || status >= 500) {
        if (attempt < maxRetries) {
          const delay = computeDelay({
            attempt,
            initialDelay,
            maxDelay,
            jitter,
            retryAfter: respectRetryAfter ? parseRetryAfter(res) : null,
          });
          if (typeof onRetry === "function") {
            onRetry({ model, attempt: attempt + 1, delay, status });
          }
          await sleep(delay);
          attempt++;
          continue;
        }
      }

      // 4xx client error or exhausted retries → fall back to next model
      lastError = new Error(`HTTP ${status}: ${await safeText(res)}`);
      lastError.status = status;
      fallback(status, lastError);
    } catch (err) {
      // Network / timeout / abort → retry same model
      lastError = err;
      if (attempt < maxRetries) {
        const delay = computeDelay({ attempt, initialDelay, maxDelay, jitter, retryAfter: null });
        if (typeof onRetry === "function") {
          onRetry({ model, attempt: attempt + 1, delay, error: err });
        }
        await sleep(delay);
        attempt++;
      } else {
        // Exhausted retries → fall back to next model
        fallback(null, err);
      }
    }
  }

  throw new AllModelsFailedError(
    lastError ? `All models failed. Last error: ${lastError.message}` : "All models failed with no error captured",
    attemptsLog
  );
}

// Exponential backoff with optional full jitter and Retry-After override.
function computeDelay({ attempt, initialDelay, maxDelay, jitter, retryAfter }) {
  if (retryAfter != null) return Math.min(retryAfter, maxDelay);
  const exp = Math.min(initialDelay * 2 ** attempt, maxDelay);
  // Full jitter: random between 0 and the exponential ceiling.
  return jitter ? Math.random() * exp : exp;
}

// Parse a Retry-After header (seconds, or an HTTP date) into milliseconds.
function parseRetryAfter(res) {
  const header = res.headers?.get?.("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (!Number.isNaN(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

async function safeText(res) {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
