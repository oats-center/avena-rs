/**
 * Connection helpers for central NATS.
 *
 * The dashboard talks to central NATS over WebSocket only. This module turns the
 * server text a user types (with or without a scheme) into WebSocket URLs and connects
 * with the contents of a `.creds` file. The session's shared connection and the KV
 * reads and writes of LabJack configs are in `config-store.ts`.
 *
 * @module
 */
import { jetstream } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { wsconnect, credsAuthenticator, type ConnectionOptions, type NatsConnection } from "@nats-io/nats-core";

/** Matches server text that starts with a URL scheme such as `ws://`. */
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** Encodes `.creds` text for the authenticator. */
const textEncoder = new TextEncoder();

/**
 * Removes one trailing slash from a URL string.
 *
 * @param url - URL text.
 * @returns `url` without its final `/`, or `url` unchanged if it has none.
 */
function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/**
 * Reports whether server text already starts with a URL scheme such as `ws://`.
 *
 * @param server - Server text, already trimmed.
 * @returns `true` if the text matches `<scheme>://` at the start.
 */
function hasScheme(server: string): boolean {
  return SCHEME_PATTERN.test(server);
}

/**
 * Chooses the WebSocket scheme that matches the page's own protocol.
 *
 * @returns `wss` when the page was loaded over HTTPS, otherwise `ws` (including
 *   during server-side rendering, where there is no `window`).
 */
function defaultWebsocketScheme(): "ws" | "wss" {
  if (typeof window !== "undefined" && window.location.protocol === "https:") {
    return "wss";
  }
  return "ws";
}

/**
 * Builds the WebSocket URLs to try, in order, for a NATS server value.
 *
 * The first candidate is the normalized URL: the text is trimmed, the scheme from
 * `defaultWebsocketScheme` is added when none is given, `http:` becomes `ws:` and
 * `https:` becomes `wss:`, and a bare `/` path and any trailing slash are dropped.
 * When the user omitted a scheme, the same URL with the other scheme (`ws` or `wss`)
 * follows, so the dashboard can connect from both local and HTTPS deployments.
 * An explicit scheme yields a single candidate. The text is parsed as a URL once.
 *
 * @param serverName - Server text as typed, e.g. `nats1.oats:8080` or
 *   `wss://nats.example.org`.
 * @returns Distinct candidate URLs, or an empty array for blank input. Text that does
 *   not parse as a URL yields a single candidate: the text with the scheme prefix
 *   added.
 */
function buildServerCandidates(serverName: string): string[] {
  const trimmed = serverName.trim();
  if (!trimmed) return [];

  const explicitScheme = hasScheme(trimmed);
  const candidate = explicitScheme ? trimmed : `${defaultWebsocketScheme()}://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return [candidate];
  }
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.pathname === "/") parsed.pathname = "";

  const candidates = new Set<string>([stripTrailingSlash(parsed.toString())]);
  if (!explicitScheme && parsed.protocol === "ws:") {
    parsed.protocol = "wss:";
    candidates.add(stripTrailingSlash(parsed.toString()));
  } else if (!explicitScheme && parsed.protocol === "wss:") {
    parsed.protocol = "ws:";
    candidates.add(stripTrailingSlash(parsed.toString()));
  }

  return Array.from(candidates);
}

/**
 * Open connection to central NATS plus the KV manager bound to it.
 *
 * Returned by {@link connect} and used by the config store, the live feed and the
 * exporter client.
 */
export class NatsService {
  /** Open WebSocket connection to central NATS. */
  public connection: NatsConnection;
  /** Key-Value manager bound to the active connection. */
  public kvm: Kvm;
  /** Buckets opened by {@link NatsService.bucket}, by name. */
  private buckets = new Map<string, Promise<KV>>();
  /**
   * Wraps an established connection and its KV manager.
   *
   * @param connection - Open NATS connection.
   * @param kvm - KV manager created from `connection`.
   */
  constructor (
    connection: NatsConnection,
    kvm: Kvm
  ) {
    this.connection = connection;
    this.kvm = kvm;
  }

  /**
   * Opens a KV bucket once per connection and returns the same handle afterwards.
   *
   * Opening costs one round trip (the stream's info). A failed open is not kept, so the
   * next call tries again.
   *
   * @param name - KV bucket name, e.g. `avenabox`.
   * @returns The bucket handle.
   */
  bucket(name: string): Promise<KV> {
    let opened = this.buckets.get(name);
    if (!opened) {
      opened = this.kvm.open(name);
      this.buckets.set(name, opened);
      opened.catch(() => {
        if (this.buckets.get(name) === opened) this.buckets.delete(name);
      });
    }
    return opened;
  }
}

/**
 * Connects to central NATS over WebSocket and creates a KV manager.
 *
 * Tries each URL from `buildServerCandidates` in order and returns the first
 * connection that succeeds. TLS is turned off explicitly for `ws:` URLs. Every
 * failure is logged to the console, and the function resolves to `null` instead of
 * rejecting.
 *
 * The KV manager's JetStream client skips the JetStream account check
 * (`checkAPI: false`), which would otherwise cost one extra round trip each time a
 * bucket is opened. An account without JetStream then fails on the first KV request
 * instead of on open.
 *
 * Once connected, the client reconnects without limit (`maxReconnectAttempts: -1`)
 * instead of closing the connection after about 20 s without the server. The first
 * connection attempt is still made once per candidate URL.
 *
 * @param serverName - Server text as typed, e.g. `nats1.oats:8080`. A missing
 *   scheme is filled in from the page protocol, and the other scheme is tried next.
 * @param credentialsContent - Contents of a `.creds` file, not a path. Omit to
 *   connect without credentials.
 * @returns The connected service, or `null` if the server text is blank, the
 *   credentials authenticator cannot be built, or no candidate URL connects.
 *
 * @example
 * ```ts
 * const nats = await connect("nats1.oats:8080", credsText);
 * if (!nats) throw new Error("Could not reach central NATS");
 * ```
 */
export async function connect(serverName: string, credentialsContent?: string): Promise<NatsService | null> {
  const servers = buildServerCandidates(serverName);
  if (servers.length === 0) return null;

  const connectionOptions: ConnectionOptions = { maxReconnectAttempts: -1 };
  if (credentialsContent) {
    try {
      const creds = textEncoder.encode(credentialsContent);
      connectionOptions.authenticator = credsAuthenticator(creds);
    } catch (error) {
      console.error("Failed to process credentials:", error);
      return null;
    }
  }

  let lastError: unknown = null;
  for (const server of servers) {
    try {
      // Candidates come from `URL.toString()`, so the scheme is already lower case.
      const nc = await wsconnect({
        ...connectionOptions,
        servers: server,
        tls: server.startsWith("ws:") ? null : undefined
      });
      const kvm = new Kvm(jetstream(nc, { checkAPI: false }));
      return new NatsService(nc, kvm);
    } catch (error) {
      lastError = error;
      console.error(`Failed to connect to NATS at ${server}:`, error);
    }
  }

  console.error(
    `Failed to connect to NATS. Tried endpoints: ${servers.join(", ")}.`,
    lastError
  );
  return null;
}

/**
 * Closes a connection without waiting, logging instead of throwing if closing fails.
 *
 * @param service - Service to close, or `null`.
 */
export function closeQuietly(service: NatsService | null): void {
  if (!service) return;
  try {
    service.connection.close().catch((error) => console.error("Failed to close NATS connection:", error));
  } catch (error) {
    console.error("Failed to close NATS connection:", error);
  }
}
