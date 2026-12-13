/**
 * Where the agent's web server listens, and what follows from it for the health check.
 * Pure, so that the rules can be tested without a socket.
 */

/** The addresses that mean "every interface" rather than one of them. */
const UNSPECIFIED = new Set(["0.0.0.0", "::"]);

/**
 * The address to bind. Without a page or the outbound routes nothing is meant for another
 * machine, and the health route answers only this host anyway -- so the socket stays on
 * loopback whatever `listenHost` says. Otherwise the configured address, or every
 * interface when there is none.
 */
export function listenHostFor(reachable: boolean, configured: string | undefined): string {
    if (!reachable) return "127.0.0.1";
    return configured ?? "0.0.0.0";
}

/**
 * The URL the container's probe asks. An unspecified address is reached over loopback;
 * a particular one only over itself, since nothing else is bound. IPv6 goes in brackets.
 */
export function healthUrl(host: string, port: number, tls: boolean): string {
    const target = UNSPECIFIED.has(host) ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    return `${tls ? "https" : "http"}://${target}:${port}/api/health`;
}

/** An IPv4 address as a dual-stack socket reports it, without its `::ffff:` prefix. */
function unmapped(ip: string): string {
    return ip.toLowerCase().startsWith("::ffff:") && ip.includes(".") ? ip.slice(7) : ip;
}

/**
 * Whether a connection comes from this host: over loopback, or to an address of this host
 * from that same address -- which is how the probe arrives when the agent is bound to one
 * address that is not loopback. Another machine cannot complete a TCP handshake from an
 * address the agent itself holds: the answer to its SYN would go to the agent.
 */
export function isFromThisHost(
    remote: string | undefined,
    local: string | undefined,
): boolean {
    if (!remote) return false;
    const peer = unmapped(remote);
    if (peer === "::1" || /^127\./.test(peer)) return true;
    return local !== undefined && peer === unmapped(local);
}
