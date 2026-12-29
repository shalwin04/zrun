import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

export interface AllowProxy {
  port: number;
  /** Let a host (and its subdomains) through from now on. */
  allow(host: string): void;
  denied: string[];
  close(): void;
}

const ok = (h: string, hosts: Set<string>): boolean => {
  const host = h.toLowerCase();
  for (const a of hosts) if (host === a || host.endsWith(`.${a}`)) return true;
  return false;
};

/** A small HTTP/CONNECT proxy on 127.0.0.1 that only lets listed hosts through. Zero dependencies. */
export function startProxy(initial: string[]): Promise<AllowProxy> {
  const hosts = new Set(initial.map((h) => h.toLowerCase()));
  const denied: string[] = [];
  const deny = (h: string) => {
    if (!denied.includes(h)) denied.push(h);
  };
  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('bad proxy request');
      return;
    }
    if (!ok(url.hostname, hosts)) {
      deny(url.hostname);
      res.writeHead(403, { 'content-type': 'text/plain' }).end(`zrun sandbox: ${url.hostname} is not on the allowed host list\n`);
      return;
    }
    const up = http.request({ host: url.hostname, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end());
    req.pipe(up);
  });
  server.on('connect', (req, client, head) => {
    const [h, p] = (req.url ?? '').split(':');
    if (!h || !ok(h, hosts)) {
      deny(h ?? '?');
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const up = net.connect(Number(p) || 443, h, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    client.on('error', () => up.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: (server.address() as AddressInfo).port, allow: (h) => void hosts.add(h.toLowerCase()), denied, close: () => server.close() });
    });
  });
}
