import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';

/** Creates an empty database beside the development one and returns its URL. */
export async function emptyDatabase(name: string): Promise<string> {
  const url = new URL(process.env.DATABASE_URL!);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  url.pathname = `/${name}`;
  return url.href;
}

export interface FakeCity {
  url: string;
  connected: string[];
  inbox: object[];
  /** Status codes to answer before requests start to succeed. */
  failures: number[];
  close(): void;
}

export async function startFakeCity(): Promise<FakeCity> {
  const city: FakeCity = { url: '', connected: [], inbox: [], failures: [], close: () => server.close() };
  const server: Server = createServer((request, response) => {
    const failure = request.method === 'POST' ? city.failures.shift() : undefined;
    response.writeHead(failure ?? 200, { 'Content-Type': 'application/json' });
    if (failure) return response.end('{"error":"BANK_UNAVAILABLE","message":"down"}');
    if (request.url!.includes('/inbox')) return response.end(JSON.stringify({ events: city.inbox }));
    if (request.url!.startsWith('/v1/documents')) return response.end('{"documents":[],"next":null}');
    city.connected.push(request.url!);
    response.end('{}');
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  city.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return city;
}

export async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for a condition');
    await new Promise((resume) => setTimeout(resume, 50));
  }
}
