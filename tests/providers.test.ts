import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  registerProvider,
  getProvider,
  listProviders,
  OpenAIProvider,
} from '../src/providers/index.js';

describe('provider registry', () => {
  it('throws for unknown provider', () => {
    expect(() => getProvider('nonexistent', { model: 'x' })).toThrow(
      'Unknown embedding provider "nonexistent"',
    );
  });

  it('resolves a registered provider', () => {
    registerProvider('test-provider', (config) => ({
      name: 'test-provider',
      model: config.model,
      dimensions: config.dimensions ?? 128,
      async embed(texts) {
        return texts.map(() => Array(128).fill(0));
      },
    }));

    const provider = getProvider('test-provider', { model: 'v1' });
    expect(provider.name).toBe('test-provider');
    expect(provider.model).toBe('v1');
    expect(provider.dimensions).toBe(128);
  });

  it('listProviders returns registered names', () => {
    const names = listProviders();
    expect(names).toContain('openai');
  });
});

describe('OpenAIProvider', () => {
  const originalKey = process.env['OPENAI_API_KEY'];

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env['OPENAI_API_KEY'];
    } else {
      process.env['OPENAI_API_KEY'] = originalKey;
    }
    vi.unstubAllGlobals();
  });

  it('throws when OPENAI_API_KEY is not set', () => {
    delete process.env['OPENAI_API_KEY'];
    expect(() => new OpenAIProvider({})).toThrow('OPENAI_API_KEY');
  });

  it('uses default model and dimensions when omitted and resolves via registry', () => {
    process.env['OPENAI_API_KEY'] = 'sk-test-key';
    const provider = getProvider('openai', { model: '' });
    expect(provider.name).toBe('openai');
    expect(provider.model).toBe('text-embedding-3-small');
    expect(provider.dimensions).toBe(1536);
  });

  it('returns empty array without calling fetch for empty input', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-test-key';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAIProvider({});
    expect(await provider.embed([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('embeds texts, sorts by index, and omits default dimensions from request body', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-test-key';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { index: 1, embedding: [0.2, 0.3] },
          { index: 0, embedding: [0.1, 0.4] },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAIProvider({ model: 'text-embedding-3-small' });
    const vectors = await provider.embed(['first', 'second']);

    expect(vectors).toEqual([
      [0.1, 0.4],
      [0.2, 0.3],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsedBody).toEqual({
      input: ['first', 'second'],
      model: 'text-embedding-3-small',
    });
    expect('dimensions' in parsedBody).toBe(false);
  });

  it('includes custom dimensions in request body when non-default', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-test-key';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ index: 0, embedding: [1, 0, 0] }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAIProvider({
      model: 'text-embedding-3-large',
      dimensions: 256,
    });
    await provider.embed(['hello']);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsedBody['dimensions']).toBe(256);
    expect(parsedBody['model']).toBe('text-embedding-3-large');
  });

  it('throws a descriptive error on non-OK HTTP response', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-test-key';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => 'rate limit exceeded',
      }),
    );

    const provider = new OpenAIProvider({});
    await expect(provider.embed(['hello'])).rejects.toThrow(
      'OpenAI embeddings API error (429): rate limit exceeded',
    );
  });
});
