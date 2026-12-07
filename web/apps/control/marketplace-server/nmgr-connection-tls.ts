import { lookup } from "node:dns";
import { BlockList, type LookupFunction } from "node:net";
import { Agent } from "undici";
import { rootCertificates } from "node:tls";
import { evaluationApiBase } from "./evaluation-connection";

// Manual setup supports private intranet services. Validate the addresses used
// by the actual socket, including on reconnect, before accepting DNS results.
const excluded = new BlockList();
for (const [network, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 3]] as const)
  excluded.addSubnet(network, bits, "ipv4");
for (const [network, bits] of [["::", 96], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2002::", 16]] as const)
  excluded.addSubnet(network, bits, "ipv6");
const evaluationLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (!addresses.length || addresses.some(a => excluded.check(a.address, a.family === 6 ? "ipv6" : "ipv4")))
      return callback(new Error("Evaluate hostname resolved to a reserved destination"), "", 0);
    const first = addresses[0]!;
    return options.all ? callback(null, addresses) : callback(null, first.address, first.family);
  });
};

// Accepted evaluations advance through a background worker after the HTTP
// response has been sent, so a per-request teardown would destroy sockets the
// worker still needs ("The client is destroyed"). Keep the agents alive for a
// bounded idle window instead, and rebuild them transparently if they were
// already released.
const IDLE_TEARDOWN_MS = 5 * 60_000;

function apiBase(value: string | undefined, normalize = (url: string) => new URL(url).href) {
  if (!value) return undefined;
  try { return normalize(value).replace(/\/+$/, ""); }
  catch { return undefined; } // Provider configuration validation reports malformed URLs.
}

export function connectionTransport(env: NodeJS.ProcessEnv, fetcher: typeof fetch) {
  const demo = env.MARKETPLACE_V3_DEMO === "true";
  const skipNemo = demo && env.MARKETPLACE_NEMO_TLS === "skip";
  const skipF5 = demo && env.MARKETPLACE_F5_TLS === "skip";
  const skipEvaluate = demo && env.MARKETPLACE_EVALUATION_TLS === "skip";
  const manual = env.MARKETPLACE_EVALUATION_MANUAL_TLS === "true";
  if (!env.MARKETPLACE_CONNECTION_CA_MODE && !manual && !skipNemo && !skipF5 && !skipEvaluate)
    return { fetcher, close: async () => {} };

  const verified = {
    rejectUnauthorized: true,
    ...(env.MARKETPLACE_CONNECTION_CA_PEM ? { ca: [...rootCertificates, env.MARKETPLACE_CONNECTION_CA_PEM] } : {}),
  };
  const bases = [
    { base: apiBase(env.MARKETPLACE_EVALUATION_URL, evaluationApiBase), skip: skipEvaluate, manual: manual },
    { base: apiBase(env.F5_API_URL), skip: skipF5, manual: false },
    { base: apiBase(env.GUARD_API_URL), skip: skipNemo, manual: false },
  ];

  let current: { agent?: Agent; insecure?: Agent; manualAgent?: Agent } | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const build = () => {
    current = {
      ...(env.MARKETPLACE_CONNECTION_CA_MODE ? { agent: new Agent({ connect: verified }) } : {}),
      ...(skipNemo || skipF5 || skipEvaluate ? { insecure: new Agent({ connect: { rejectUnauthorized: false } }) } : {}),
      ...(manual ? { manualAgent: new Agent({ connect: { ...verified, rejectUnauthorized: !skipEvaluate, lookup: evaluationLookup } }) } : {}),
    };
  };
  const release = async () => {
    const closing = current;
    current = undefined;
    await Promise.all([closing?.agent?.destroy(), closing?.insecure?.destroy(), closing?.manualAgent?.destroy()]);
  };
  const scheduleTeardown = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { idleTimer = undefined; void release(); }, IDLE_TEARDOWN_MS);
    idleTimer.unref?.();
  };

  build();
  scheduleTeardown();

  const trustedFetch: typeof fetch = (input, init) => {
    if (!current) build();
    scheduleTeardown();
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.origin + url.pathname;
    const provider = bases.find(({ base }) => base && (path === base || path.startsWith(base + "/")));
    const dispatcher = provider?.manual ? current!.manualAgent : provider?.skip ? current!.insecure : current!.agent;
    if (!dispatcher) return fetcher(input, init);
    return fetcher(input, { ...init, ...(provider?.skip || provider?.manual ? { redirect: "manual" } : {}), dispatcher } as RequestInit);
  };

  // Request handlers release their transport, but the release is deferred so
  // accepted background work keeps a usable client.
  return { fetcher: trustedFetch, close: async () => { scheduleTeardown(); } };
}
