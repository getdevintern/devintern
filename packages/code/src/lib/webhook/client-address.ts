import { BlockList, isIP } from "net";

/** Who sent a webhook request, and where that address was read from. */
export interface ClientAddress {
  /** Client IP, or `unknown` when neither a header nor the socket has one. */
  ip: string;
  /** Whether a proxy header stated the address, rather than the socket. */
  fromHeader: boolean;
}

const LOCAL_ADDRESSES = new BlockList();
LOCAL_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL_ADDRESSES.addSubnet("10.0.0.0", 8, "ipv4");
LOCAL_ADDRESSES.addSubnet("172.16.0.0", 12, "ipv4");
LOCAL_ADDRESSES.addSubnet("192.168.0.0", 16, "ipv4");
LOCAL_ADDRESSES.addAddress("::1", "ipv6");
LOCAL_ADDRESSES.addSubnet("fc00::", 7, "ipv6");

/**
 * Resolve the client address of a webhook request: the first
 * `X-Forwarded-For` entry, then `X-Real-IP`, then the socket's peer.
 *
 * The headers are trusted as sent, so they only mean something behind a proxy
 * that overwrites them.
 *
 * @param headers - Request headers
 * @param socketAddress - Remote address of the connection, if still known
 */
export function resolveClientAddress(
  headers: Headers,
  socketAddress: string | undefined,
): ClientAddress {
  const stated = headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip");
  if (stated) return { ip: stated, fromHeader: true };
  // A dual-stack listener reports IPv4 peers as ::ffff:a.b.c.d.
  return { ip: socketAddress?.replace(/^::ffff:/i, "") || "unknown", fromHeader: false };
}

/** Whether an address is loopback or private, as a local reverse proxy's is. */
export function isLocalAddress(ip: string): boolean {
  const family = isIP(ip);
  return family !== 0 && LOCAL_ADDRESSES.check(ip, family === 6 ? "ipv6" : "ipv4");
}
