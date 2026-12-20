/** A recording fetch mock with method + path routing. No network. */
export interface RecordedCall {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };
type Handler = Reply | ((call: RecordedCall) => Reply);

interface Route {
  method: string;
  /** Exact pathname+search, or a RegExp tested against it. */
  match: string | RegExp;
  handler: Handler;
  times?: number;
}

export function mockFetch() {
  const routes: Route[] = [];
  const calls: RecordedCall[] = [];

  const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(input);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const call: RecordedCall = {
      method: (init.method ?? "GET").toUpperCase(),
      url: input,
      path: u.pathname + u.search,
      headers,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = routes.find(
      (r) =>
        r.method === call.method &&
        (typeof r.match === "string" ? r.match === call.path : r.match.test(call.path)) &&
        (r.times === undefined || r.times > 0),
    );
    if (!route) throw new Error(`Unmocked request ${call.method} ${call.path}`);
    if (route.times !== undefined) route.times--;
    const reply = typeof route.handler === "function" ? route.handler(call) : route.handler;
    const body = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
    return new Response(reply.status === 204 ? null : body, {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  };

  return {
    fetch,
    calls,
    on(method: string, match: string | RegExp, handler: Handler, times?: number) {
      routes.push({ method, match, handler, times });
      return this;
    },
    callsTo(method: string, match: string | RegExp) {
      return calls.filter(
        (c) => c.method === method && (typeof match === "string" ? c.path === match : match.test(c.path)),
      );
    },
  };
}

/** In-memory KVNamespace subset (get text / put with expirationTtl). */
export function memoryKv() {
  const store = new Map<string, { value: string; ttl?: number }>();
  const kv = {
    async get(key: string) {
      return store.get(key)?.value ?? null;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      store.set(key, { value, ttl: opts?.expirationTtl });
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
  return { kv: kv as unknown as KVNamespace, store };
}

export function b64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  // GitHub wraps base64 at 60 chars with newlines.
  return (btoa(bin).match(/.{1,60}/g) ?? []).join("\n");
}
