/**
 * Localhost HTTP search service.
 *
 * Loads checked-in search artifacts and serves semantic queries over HTTP.
 * Intended for local development, CI validation, or lightweight production.
 *
 * Endpoints:
 *   GET  /health          → { status: 'ok', unitCount, model }
 *   POST /search          → { results: SearchResult[], suggestions: RelatedSuggestion[] }
 *   GET  /stats           → { unitCount, model, dimensions, contentHash }
 *
 * POST /search accepts { query, limit?, cluster?, entityType?, minScore?,
 * graphRanking? }. When `graphRanking` is true the results are re-ranked with
 * graph structure and `suggestions` (related graph neighbors not in the result
 * set) are returned; otherwise `suggestions` is an empty array.
 *
 * The service has no authentication, so it answers browser requests only from
 * loopback origins and origins listed in `allowedOrigins` (see
 * `request-guard.ts`). Other origins and unknown `Host` names get a 403.
 *
 * Uses Node built-in http — no framework dependency.
 */

import { isIP } from 'node:net';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { EmbeddingProvider } from './providers/interface.js';
import type {
  EmbeddingArtifact,
  LexicalIndex,
  SearchEngine,
  SearchOptions,
  SearchResult,
  SearchUnit,
} from './types.js';
import { createSearchEngine } from './search-engine.js';
import { createLexicalSearchEngine, LEXICAL_PROVIDER_NAME } from './providers/lexical.js';
import { applyGraphRanking, type RelatedSuggestion } from './graph-ranking.js';
import { createRequestGuard } from './request-guard.js';

export interface ServerConfig {
  port?: number;
  host?: string;
  /**
   * Host-side, query-time access filter (AF-017/AF-018-M1), forwarded as
   * `SearchOptions.filterUnit` on every `/search` request served by this
   * process. This is a **process-wide, static** predicate configured at
   * `createSearchServer()` call time — a request body cannot carry a
   * function over JSON, so per-request/per-principal enforcement (e.g.
   * evaluating an auth header) is not available through this bundled HTTP
   * server. A host that needs that should call the library API directly
   * (`createSearchEngine`/`createLexicalSearchEngine`/`createFaissEngine`)
   * and pass a fresh `filterUnit` per call.
   *
   * A unit with `access` left `undefined` (no label) is fails-open —
   * treated as public — same as everywhere else in this module.
   */
  filterUnit?: (unit: SearchUnit) => boolean;
  /**
   * The BM25 term index (`lexical-index.json`), REQUIRED when serving a
   * lexical provider. A lexical provider cannot embed — its `embed()` throws
   * by design — so the server must serve BM25 queries from this index instead
   * of the cosine engine (which would 500 on every request). Ignored for
   * embedding providers.
   */
  lexicalIndex?: LexicalIndex;
  /**
   * Browser origins that may read this service, besides loopback ones
   * (`localhost`, `127.0.0.1`, `[::1]`, any port), which are always allowed.
   * Exact origins such as `https://kb.example.com`; there is no wildcard.
   */
  allowedOrigins?: string[];
  /**
   * Host names this service is reached by, besides loopback names, IP
   * addresses and `host`. Needed behind a proxy that forwards its public name.
   */
  allowedHosts?: string[];
}

export interface SearchServer {
  /** The underlying http.Server. */
  server: Server;
  /** Start listening. Resolves with the actual port once bound. */
  start(): Promise<number>;
  /** Gracefully stop the server. */
  stop(): Promise<void>;
}

interface SearchRequestBody {
  query: string;
  limit?: number;
  cluster?: string;
  entityType?: string;
  minScore?: number;
  /**
   * When true, apply graph-aware ranking and return related-node
   * `suggestions` derived from graph structure. Defaults to false so the
   * raw cosine ranking is returned unchanged.
   */
  graphRanking?: boolean;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
  });
  res.end(json);
}

/**
 * Select the query engine that matches the provider. A lexical provider (or a
 * lexical-tagged artifact) is served with the BM25 engine built from the term
 * index; every embedding provider uses the cosine engine. Selecting the cosine
 * engine for a lexical provider would call `provider.embed()`, which a
 * `LexicalProvider` throws on by design — 500ing every request.
 */
function selectEngine(
  artifact: EmbeddingArtifact,
  provider: EmbeddingProvider,
  lexicalIndex?: LexicalIndex,
): SearchEngine {
  const isLexical =
    provider.name === LEXICAL_PROVIDER_NAME || artifact.meta.providerType === 'lexical';
  if (!isLexical) {
    return createSearchEngine(artifact, provider);
  }
  if (!lexicalIndex) {
    throw new Error(
      'Lexical provider selected but no lexical index was supplied. Pass ' +
        'ServerConfig.lexicalIndex (e.g. via readLexicalIndex / readLexicalArtifacts) ' +
        'so BM25 queries can be served without an embedding call.',
    );
  }
  return createLexicalSearchEngine(artifact.units, lexicalIndex);
}

/**
 * Create a search HTTP server from artifacts and a provider. The query engine
 * is chosen to match the provider (embedding → cosine, lexical → BM25).
 */
export function createSearchServer(
  artifact: EmbeddingArtifact,
  provider: EmbeddingProvider,
  config?: ServerConfig,
): SearchServer {
  const port = config?.port ?? 7700;
  const host = config?.host ?? '127.0.0.1';
  const engine = selectEngine(artifact, provider, config?.lexicalIndex);
  const guard = createRequestGuard({
    allowedOrigins: config?.allowedOrigins,
    // An IPv6 literal needs no entry: IP addresses are always accepted.
    allowedHosts: [...(isIP(host) ? [] : [host]), ...(config?.allowedHosts ?? [])],
  });

  const httpServer = createServer(async (req, res) => {
    if (!guard.isAllowedHost(req.headers.host)) {
      jsonResponse(res, 403, { error: 'Host not allowed' });
      return;
    }

    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin !== undefined) {
      if (!guard.isAllowedOrigin(origin)) {
        jsonResponse(res, 403, { error: 'Origin not allowed' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }

    // CORS preflight
    if (req.method === 'OPTIONS') {
      jsonResponse(res, 204, null);
      return;
    }

    // `req.url` is untrusted: a target such as `//` does not parse, and an error
    // thrown here would be an unhandled rejection that ends the process.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      jsonResponse(res, 400, { error: 'Invalid request URL' });
      return;
    }

    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        jsonResponse(res, 200, {
          status: 'ok',
          unitCount: artifact.meta.unitCount,
          model: artifact.meta.model,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/stats') {
        jsonResponse(res, 200, {
          unitCount: artifact.meta.unitCount,
          model: artifact.meta.model,
          dimensions: artifact.meta.dimensions,
          contentHash: artifact.meta.contentHash,
          version: artifact.meta.version,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/search') {
        const raw = await readBody(req);
        let body: SearchRequestBody;
        try {
          body = JSON.parse(raw) as SearchRequestBody;
        } catch {
          jsonResponse(res, 400, { error: 'Invalid JSON body' });
          return;
        }

        if (!body.query || typeof body.query !== 'string') {
          jsonResponse(res, 400, { error: 'Missing or invalid "query" field' });
          return;
        }

        const options: SearchOptions = {
          limit: body.limit,
          cluster: body.cluster,
          entityType: body.entityType,
          minScore: body.minScore,
          filterUnit: config?.filterUnit,
        };

        const rawResults: SearchResult[] = await engine.search(body.query, options);

        // Graph-aware ranking is opt-in via `graphRanking`. When enabled, the
        // raw cosine results are re-ranked using graph structure and a list of
        // related-node `suggestions` is produced. `suggestions` is always
        // present in the response for a stable client contract.
        let results: SearchResult[] = rawResults;
        let suggestions: RelatedSuggestion[] = [];
        if (body.graphRanking) {
          // Forward the SAME access filter used for results so graph
          // suggestions can never surface an access-filtered node (AF-001,
          // #102): ranking/suggestions must operate on the identical
          // access-filtered unit set the results were drawn from.
          const ranked = applyGraphRanking(
            rawResults,
            artifact.units,
            undefined,
            config?.filterUnit,
          );
          results = ranked.results;
          suggestions = ranked.suggestions;
        }

        jsonResponse(res, 200, { results, suggestions });
        return;
      }

      jsonResponse(res, 404, { error: 'Not found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      jsonResponse(res, 500, { error: message });
    }
  });

  return {
    server: httpServer,
    start(): Promise<number> {
      return new Promise((resolve, reject) => {
        httpServer.on('error', reject);
        httpServer.listen(port, host, () => {
          const addr = httpServer.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve(actualPort);
        });
      });
    },
    stop(): Promise<void> {
      return new Promise((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
