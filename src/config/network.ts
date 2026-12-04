import type {
  DnsOptions,
  NativeDnsOptions,
  NativeLocalAddresses,
  WebSocketInit,
  WreqInit,
} from '../types';
import { isIP } from 'node:net';

/** Describes a value's type for option validation messages. */
export function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return 'an array';
  }

  if (typeof value === 'object') {
    return `an instance of ${(value as object).constructor?.name ?? 'Object'}`;
  }

  return `type ${typeof value}`;
}

export function assertOptionalString(value: unknown, name: string): void {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new TypeError(`${name} must be a string, received ${describeType(value)}`);
  }
}

export function assertOptionalObject(value: unknown, name: string): void {
  if (
    value !== undefined &&
    value !== null &&
    (typeof value !== 'object' || Array.isArray(value))
  ) {
    throw new TypeError(`${name} must be an object, received ${describeType(value)}`);
  }
}

export function normalizeProxyOptions(proxy: WreqInit['proxy'] | WebSocketInit['proxy']): {
  proxy?: string;
  disableSystemProxy?: boolean;
} {
  if (proxy === false) {
    return {
      proxy: undefined,
      disableSystemProxy: true,
    };
  }

  // Anything else that is not a string would otherwise be dropped, sending the request direct.
  if (proxy instanceof URL) {
    return { proxy: proxy.href, disableSystemProxy: false };
  }

  if (proxy !== undefined && proxy !== null && typeof proxy !== 'string') {
    throw new TypeError(`proxy must be a string, URL, or false, received ${describeType(proxy)}`);
  }

  return {
    proxy: proxy ?? undefined,
    disableSystemProxy: false,
  };
}

export function normalizeTcpLinger(value?: number): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError('tcpLinger must be a finite non-negative number');
  }

  return value === 0 ? 0 : Math.max(1, Math.ceil(value));
}

export function normalizeDnsOptions(dns?: DnsOptions): NativeDnsOptions | undefined {
  if (!dns) {
    return undefined;
  }

  assertOptionalObject(dns, 'dns');
  assertOptionalString(dns.doh, 'dns.doh');
  assertOptionalString(dns.dot, 'dns.dot');
  assertOptionalObject(dns.hosts, 'dns.hosts');

  if (
    dns.servers !== undefined &&
    dns.servers !== null &&
    typeof dns.servers !== 'string' &&
    !(Array.isArray(dns.servers) && dns.servers.every((server) => typeof server === 'string'))
  ) {
    throw new TypeError('dns.servers must be a string or an array of strings');
  }

  for (const [hostname, value] of Object.entries(dns.hosts ?? {})) {
    if (
      typeof value !== 'string' &&
      !(Array.isArray(value) && value.every((address) => typeof address === 'string'))
    ) {
      throw new TypeError(
        `dns.hosts[${JSON.stringify(hostname)}] must be a string or an array of strings`
      );
    }
  }

  const doh = dns.doh?.trim();
  const dot = dns.dot?.trim();

  if (doh && dot) {
    throw new TypeError('dns.doh and dns.dot cannot both be set');
  }

  if (dns.doh !== undefined && !doh) {
    throw new TypeError('dns.doh must be a non-empty HTTPS URL');
  }

  if (dns.dot !== undefined && !dot) {
    throw new TypeError('dns.dot must be a non-empty tls:// URL');
  }

  if (doh) {
    let parsed: URL;

    try {
      parsed = new URL(doh);
    } catch {
      throw new TypeError(`dns.doh must be a valid HTTPS URL: ${dns.doh}`);
    }

    if (parsed.protocol !== 'https:') {
      throw new TypeError(`dns.doh must be an HTTPS URL: ${dns.doh}`);
    }
  }

  if (dot) {
    let parsed: URL;

    try {
      parsed = new URL(dot);
    } catch {
      throw new TypeError(`dns.dot must be a valid tls:// URL: ${dns.dot}`);
    }

    if (parsed.protocol !== 'tls:') {
      throw new TypeError(`dns.dot must be a tls:// URL: ${dns.dot}`);
    }
  }

  const servers = dns.servers
    ? (Array.isArray(dns.servers) ? dns.servers : [dns.servers])
        .map((server) => server.trim())
        .filter((server) => server.length > 0)
    : undefined;

  const hosts = dns.hosts
    ? Object.fromEntries(
        Object.entries(dns.hosts).map(([hostname, value]) => [
          hostname,
          Array.isArray(value) ? [...value] : [value],
        ])
      )
    : undefined;

  if (!doh && !dot && (!servers || servers.length === 0) && !hosts) {
    return undefined;
  }

  return {
    doh,
    dot,
    servers,
    hosts,
  };
}

type BindInput = Pick<WreqInit, 'localAddress' | 'localAddresses' | 'interface'> &
  Pick<WebSocketInit, 'localAddress' | 'localAddresses' | 'interface'>;

type NormalizedLocalBind = {
  localAddress?: string;
  localAddresses?: NativeLocalAddresses;
  interface?: string;
};

export function normalizeLocalBindOptions(input: BindInput): NormalizedLocalBind {
  assertOptionalString(input.localAddress, 'localAddress');
  assertOptionalString(input.interface, 'interface');
  assertOptionalObject(input.localAddresses, 'localAddresses');
  assertOptionalString(input.localAddresses?.ipv4, 'localAddresses.ipv4');
  assertOptionalString(input.localAddresses?.ipv6, 'localAddresses.ipv6');

  const localAddress = input.localAddress?.trim();
  const interfaceName = input.interface?.trim();
  const ipv4 = input.localAddresses?.ipv4?.trim();
  const ipv6 = input.localAddresses?.ipv6?.trim();

  if (localAddress && isIP(localAddress) === 0) {
    throw new TypeError(`localAddress must be a valid IPv4 or IPv6 address: ${input.localAddress}`);
  }

  if (ipv4 && isIP(ipv4) !== 4) {
    throw new TypeError(
      `localAddresses.ipv4 must be a valid IPv4 address: ${input.localAddresses?.ipv4}`
    );
  }

  if (ipv6 && isIP(ipv6) !== 6) {
    throw new TypeError(
      `localAddresses.ipv6 must be a valid IPv6 address: ${input.localAddresses?.ipv6}`
    );
  }

  if (input.interface !== undefined && !interfaceName) {
    throw new TypeError('interface must be a non-empty string');
  }

  const normalized: NormalizedLocalBind = {};

  if (localAddress) {
    normalized.localAddress = localAddress;
  }

  if (ipv4 || ipv6) {
    normalized.localAddresses = {
      ...(ipv4 ? { ipv4 } : {}),
      ...(ipv6 ? { ipv6 } : {}),
    };
  }

  if (interfaceName) {
    normalized.interface = interfaceName;
  }

  return normalized;
}
