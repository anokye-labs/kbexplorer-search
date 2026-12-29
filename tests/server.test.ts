import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { request } from 'node:http';
import { createRequestGuard } from '../src/request-guard.js';
import { createSearchServer } from '../src/server.js';
import type { EmbeddingProvider } from '../src/providers/interface.js';
import type { EmbeddingArtifact, SearchUnit, EmbeddingVector } from '../src/types.js';

function normalize(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}

function mockProvider(): EmbeddingProvider {
  return {
    name: 'mock',
    model: 'mock-model',
    dimensions: 3,
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map(() => normalize([1, 0, 0]));
    },
  };
}

const units: SearchUnit[] = [
  {
    unitId: 'node-a',
    nodeId: 'node-a',
    chunkIndex: 0,
    text: 'Title: Node A\n\nContent about audit validation',
    title: 'Node A',
    cluster: 'core',
    connections: ['node-b'],
    metadata: {},
  },
  {
    unitId: 'node-b',
    nodeId: 'node-b',
    chunkIndex: 0,
    text: 'Title: Node B\n\nContent about graph rendering',
    title: 'Node B',
    cluster: 'ui',
    connections: ['node-a'],
    metadata: {},
  },
];

const vectors: EmbeddingVector[] = [
  { unitId: 'node-a', vector: normalize([1, 0, 0]), model: 'mock-model', dimensions: 3 },
  { unitId: 'node-b', vector: normalize([0, 1, 0]), model: 'mock-model', dimensions: 3 },
];

const artifact: EmbeddingArtifact = {
  meta: {
    version: 1,
    contentHash: 'testhash',
    model: 'mock-model',
    dimensions: 3,
    unitCount: 2,
  },
  units,
  vectors,
};

describe('search server', () => {
  let port: number;
  const srv = createSearchServer(artifact, mockProvider(), { port: 0 });

  beforeAll(async () => {
    port = await srv.start();
  });

  afterAll(async () => {
    await srv.stop();
  });

  it('GET /health returns ok with unit count', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.unitCount).toBe(2);
    expect(body.model).toBe('mock-model');
  });

  it('GET /stats returns index metadata', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/stats`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.unitCount).toBe(2);
    expect(body.dimensions).toBe(3);
    expect(body.contentHash).toBe('testhash');
  });

  it('POST /search returns ranked results', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'audit validation', limit: 2 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toHaveLength(2);
    expect(body.results[0]).toHaveProperty('nodeId');
    expect(body.results[0]).toHaveProperty('score');
    expect(body.results[0]).toHaveProperty('snippet');
    // Stable contract: suggestions is always present (empty without graphRanking).
    expect(body.suggestions).toEqual([]);
  });

  it('POST /search with graphRanking returns graph suggestions', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'audit validation', limit: 1, graphRanking: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toHaveLength(1);
    expect(body.results[0].nodeId).toBe('node-a');
    // node-b is a 1-hop neighbor of node-a and not in the result set,
    // so graph ranking surfaces it as a related suggestion.
    expect(Array.isArray(body.suggestions)).toBe(true);
    expect(body.suggestions.map((s: { nodeId: string }) => s.nodeId)).toContain('node-b');
    expect(body.suggestions[0]).toHaveProperty('reason');
  });

  it('POST /search with cluster filter', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'test', cluster: 'core' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.every((r: { cluster: string }) => r.cluster === 'core')).toBe(true);
  });

  it('POST /search returns 400 for missing query', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('query');
  });

  it('POST /search returns 400 for invalid JSON', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it('GET /unknown returns 404', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/unknown`);
    expect(res.status).toBe(404);
  });

  it('OPTIONS returns 204 (CORS preflight)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'OPTIONS',
    });
    expect(res.status).toBe(204);
  });
});

describe('search server — filterUnit (AF-017/AF-018-M1 include-mode filter hook)', () => {
  let port: number;
  // Process-wide static filter: a host applying its own access-check logic
  // to every request served by this server instance.
  const srv = createSearchServer(artifact, mockProvider(), {
    port: 0,
    filterUnit: (unit) => unit.nodeId !== 'node-b',
  });

  beforeAll(async () => {
    port = await srv.start();
  });

  afterAll(async () => {
    await srv.stop();
  });

  it('forwards ServerConfig.filterUnit to every /search request', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'audit validation graph rendering', limit: 5 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.map((r: { nodeId: string }) => r.nodeId)).not.toContain('node-b');
  });
});

describe('search server — graph suggestions honour the access filter (AF-001, #102)', () => {
  // `secret` (restricted) is adjacent to the public `pub`. In include-mode the
  // restricted unit is indexed (carrying its label) and only the host filter
  // keeps it out of results. With graphRanking on, suggestions must NOT leak
  // the restricted node's id/title even though it is a graph neighbor.
  const leakUnits: SearchUnit[] = [
    {
      unitId: 'pub',
      nodeId: 'pub',
      chunkIndex: 0,
      text: 'Title: Public\n\nContent about audit validation',
      title: 'Public Doc',
      cluster: 'core',
      connections: ['secret'],
      metadata: {},
    },
    {
      unitId: 'secret',
      nodeId: 'secret',
      chunkIndex: 0,
      text: 'Title: Secret\n\nRestricted salary figures',
      title: 'SECRET Salaries',
      cluster: 'hr',
      connections: ['pub'],
      access: { classification: 'restricted' },
      metadata: {},
    },
  ];
  const leakVectors: EmbeddingVector[] = [
    { unitId: 'pub', vector: normalize([1, 0, 0]), model: 'mock-model', dimensions: 3 },
    { unitId: 'secret', vector: normalize([0.9, 0.1, 0]), model: 'mock-model', dimensions: 3 },
  ];
  const leakArtifact: EmbeddingArtifact = {
    meta: { version: 1, contentHash: 'h', model: 'mock-model', dimensions: 3, unitCount: 2 },
    units: leakUnits,
    vectors: leakVectors,
  };

  let port: number;
  const srv = createSearchServer(leakArtifact, mockProvider(), {
    port: 0,
    // Host access enforcement: withhold restricted units at query time.
    filterUnit: (unit) => unit.access?.classification !== 'restricted',
  });

  beforeAll(async () => {
    port = await srv.start();
  });
  afterAll(async () => {
    await srv.stop();
  });

  it('excludes the restricted node from BOTH results and suggestions', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'audit validation', limit: 5, graphRanking: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.results.map((r: { nodeId: string }) => r.nodeId)).not.toContain('secret');

    const suggestionsBlob = JSON.stringify(body.suggestions);
    expect(suggestionsBlob).not.toContain('secret');
    expect(suggestionsBlob).not.toContain('SECRET Salaries');
  });
});

/** Raw request: `fetch` normalizes the target and won't send Host or Origin. */
function rawRequest(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string; host?: string },
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: options.host ?? '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/health',
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('search server — malformed request targets (#49)', () => {
  const srv = createSearchServer(artifact, mockProvider(), { port: 0 });
  let port: number;
  beforeAll(async () => {
    port = await srv.start();
  });
  afterAll(async () => {
    await srv.stop();
  });

  it('answers 400 for `//` and keeps serving', async () => {
    expect((await rawRequest(port, { path: '//' })).status).toBe(400);
    expect((await rawRequest(port, {})).status).toBe(200);
  });

  it('serves requests when bound to an IPv6 host', async ({ skip }) => {
    const v6 = createSearchServer(artifact, mockProvider(), { port: 0, host: '::1' });
    let v6Port: number;
    try {
      v6Port = await v6.start();
    } catch (error) {
      if (error instanceof Error && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        skip();
      }
      throw error;
    }
    try {
      expect((await rawRequest(v6Port, { host: '::1' })).status).toBe(200);
    } finally {
      await v6.stop();
    }
  });
});

describe('search server — browser origin and Host policy (#50)', () => {
  const srv = createSearchServer(artifact, mockProvider(), {
    port: 0,
    allowedOrigins: ['https://kb.example.com/'],
    allowedHosts: ['search.example.com'],
  });
  let port: number;
  beforeAll(async () => {
    port = await srv.start();
  });
  afterAll(async () => {
    await srv.stop();
  });

  const search = (headers: Record<string, string>) =>
    rawRequest(port, {
      method: 'POST',
      path: '/search',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ query: 'audit validation' }),
    });

  it.each([
    'https://evil.example',
    'null',
    'http://localhost.evil.example',
    'http://127.0.0.1.evil.example:7700',
    'https://kb.example.com.evil.example',
    'http://kb.example.com',
    'https://kb.example.com:8443',
    'chrome-extension://abcdef',
    'https://kb.example.com/app/..',
    'https://kb.example.com/%2e',
    'http://localhost/app/..',
    'https://kb.example.com\\app\\..',
    'https://kb.example.com?',
    'https://kb.example.com#',
  ])('rejects %s without returning index data', async (origin) => {
    const res = await search({ Origin: origin });
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).not.toContain('Node A');
  });

  it.each([
    'http://localhost:5173',
    'https://localhost',
    'http://127.0.0.1:4173',
    'http://[::1]:5173',
    'https://kb.example.com',
  ])('allows %s and echoes only that origin', async (origin) => {
    const res = await search({ Origin: origin });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    expect(res.headers.vary).toBe('Origin');
  });

  it('applies the same rule to preflight requests', async () => {
    const preflight = (Origin: string) => rawRequest(port, { method: 'OPTIONS', path: '/search', headers: { Origin } });
    expect((await preflight('https://evil.example')).status).toBe(403);
    const allowed = await preflight('http://localhost:5173');
    expect(allowed.status).toBe(204);
    expect(allowed.headers['access-control-allow-headers']).toBe('Content-Type');
  });

  it('serves clients that send no Origin, without a CORS header', async () => {
    const res = await search({});
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each(['rebind.evil.example', 'localhost.evil.example:7700', 'user@localhost'])(
    'rejects the Host header "%s" (DNS rebinding)',
    async (Host) => {
      expect((await search({ Host })).status).toBe(403);
    },
  );

  it.each(['localhost:7700', '127.0.0.1', '[::1]:7700', '192.168.1.20:7700', 'search.example.com'])(
    'accepts the Host header "%s"',
    async (Host) => {
      expect((await search({ Host })).status).toBe(200);
    },
  );

  it('rejects a request without a Host header', () => {
    // Node answers HTTP/1.1 requests like this itself; HTTP/1.0 ones reach us.
    expect(createRequestGuard().isAllowedHost(undefined)).toBe(false);
  });

  it('refuses to start with a malformed allow-list entry', () => {
    const create = (config: object) => () => createSearchServer(artifact, mockProvider(), config);
    expect(create({ allowedOrigins: ['*'] })).toThrow(/Invalid allowed origin "\*"/);
    expect(create({ allowedOrigins: ['https://kb.example.com/app'] })).toThrow(/Invalid allowed origin/);
    expect(create({ allowedHosts: [''] })).toThrow(/Invalid allowed host/);
  });

  it.each([
    'https://kb.example.com/app/..',
    'https://kb.example.com/%2e',
    'https://kb.example.com\\app\\..',
    'https://kb.example.com?',
    'https://kb.example.com#',
  ])('refuses a normalized path or delimiter in the allow-list: %s', (origin) => {
    expect(() => createRequestGuard({ allowedOrigins: [origin] })).toThrow(/Invalid allowed origin/);
  });
});
