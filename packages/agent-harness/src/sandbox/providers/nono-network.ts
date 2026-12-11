/**
 * The `nono run` network flags of a policy.
 *
 * Network is open by default in nono; a policy allowlist maps to its proxy
 * filter. (Programs that ignore proxy env vars lose connectivity then.)
 *
 * A domain allowlist makes nono route the sandbox through its own proxy, which
 * connects directly and ignores `HTTPS_PROXY`. On a host that can only reach
 * the internet through a proxy, it has to be told with `--upstream-proxy`. The
 * allowlist is still applied first. Only `blockLoopback` runs are chained.
 */

import type { SandboxPolicy } from "../types.js";

/** Proxy variables, most specific first: agent traffic is almost all HTTPS. */
const PROXY_VARS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
];

/** A DNS name with at least two labels: not an IP, CIDR range or `localhost`. */
const BYPASS_HOST = /^(?:\*\.)?(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/;

/**
 * `--upstream-bypass` arguments for `NO_PROXY`. Entries naming this machine or
 * an address are left out. `corp.com` and `.corp.com` cover subdomains too.
 */
function bypassArgs(noProxy: readonly string[]): string[] {
  const hosts = noProxy.flatMap((entry) => {
    const host = entry.replace(/:\d+$/, "").replace(/^\*?\./, "");
    if (!BYPASS_HOST.test(host) || host.endsWith(".localhost")) return [];
    return host.startsWith("*.") ? [host] : [host, `*.${host}`];
  });
  return [...new Set(hosts)].flatMap((host) => ["--upstream-bypass", host]);
}

/** `host:port` of a proxy URL, which may omit the scheme. */
function proxyAddress(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `http://${value}`);
  } catch {
    throw new Error(`${name} is not a valid proxy URL.`);
  }
  // The messages never include the value: it can hold a password.
  const problem =
    url.username || url.password
      ? "needs a username and password"
      : url.protocol !== "http:"
        ? `uses ${url.protocol}//`
        : null;
  if (problem) {
    throw new Error(
      `The nono sandbox cannot use the proxy in ${name}: it ${problem}, and only plain ` +
        "http:// proxies without authentication are supported. Set NONO_UPSTREAM_PROXY to " +
        "the host:port of a local forwarding proxy.",
    );
  }
  return `${url.hostname}:${url.port || "80"}`;
}

/**
 * The `nono run` arguments that send allowed traffic through the proxy of
 * `env`, or none when no proxy is configured. `NONO_UPSTREAM_PROXY` and
 * `NONO_UPSTREAM_BYPASS` take precedence; they are passed as flags because the
 * child environment may not carry them.
 *
 * @param env - The environment the sandboxed child is spawned with.
 * @throws When the configured proxy is one nono cannot chain to.
 */
function upstreamProxyArgs(env: NodeJS.ProcessEnv): string[] {
  const list = (value: string | undefined) =>
    (value ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);

  const explicit = env.NONO_UPSTREAM_PROXY || process.env.NONO_UPSTREAM_PROXY;
  if (explicit) {
    const bypass = list(env.NONO_UPSTREAM_BYPASS || process.env.NONO_UPSTREAM_BYPASS);
    return ["--upstream-proxy", explicit, ...bypass.flatMap((h) => ["--upstream-bypass", h])];
  }

  const noProxy = list(env.NO_PROXY || env.no_proxy);
  if (noProxy.includes("*")) return [];
  const name = PROXY_VARS.find((candidate) => env[candidate]?.trim());
  if (!name) return [];
  return ["--upstream-proxy", proxyAddress(name, env[name]!.trim()), ...bypassArgs(noProxy)];
}

/**
 * Network flags for `nono run`: the allowlist and, for a `blockLoopback` run,
 * the upstream proxy.
 *
 * @throws When the configured proxy is one nono cannot chain to.
 */
export function nonoNetworkArgs(policy: SandboxPolicy): string[] {
  if (policy.network === "open") return [];
  const allow = policy.network.allowedDomains.flatMap((domain) => ["--allow-domain", domain]);
  return policy.blockLoopback ? [...allow, ...upstreamProxyArgs(policy.env ?? process.env)] : allow;
}
