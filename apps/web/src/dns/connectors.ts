/**
 * How a DNS environment's zones get to where they're served. Each environment picks one.
 *
 *   knot   An agent on the server (the hidden primary, running Knot DNS) fetches each zone's file
 *          (src/dns/zonefile.ts) when its serial changes and loads it. The agent doesn't exist yet; the zone
 *          file and serial are the contract it will build on.
 *
 * New connectors (another server, or a hosted DNS provider's API) get an entry here, plus whatever settings they
 * need in the environment's `config`.
 */

export const DNS_CONNECTORS = [{ key: "knot", name: "Knot DNS" }] as const;

export type DnsConnector = (typeof DNS_CONNECTORS)[number]["key"];

export const is_connector = (s: string): s is DnsConnector => DNS_CONNECTORS.some((c) => c.key === s);
