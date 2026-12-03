import { jest } from '@jest/globals';
import { startStub, json } from './helpers/stub-server.js';
import { setupDb, addSource } from './helpers/db.js';

const db = setupDb();
const { default: LLMManager } = await import('../src/llm/manager.js');
const { LLM_CONFIG, gatewayBinding, gatewayHealth } = await import('../src/llm/config.js');
const { ArticleAnalyzer } = await import('../src/services/article-analyzer.js');
const { Article } = await import('../src/db/models.js');
const { analyzeSingleArticle } = await import('../src/ingestion/rss-parser.js');
const { runCleanup } = await import('../src/jobs/cleanup.js');

const GOOD = { bias_score: -0.4, confidence: 0.8, reasoning: 'loaded wording', indicators: ['x'] };
const chatReply = (obj) => ({ choices: [{ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }] });

async function managerFor(stub, adapter = 'openai') {
  process.env.LLM_BASE_URL = stub.url;
  process.env.LLM_MODEL = 'local-model';
  process.env.LLM_API_KEY = 'k-test';
  const m = new LLMManager();
  const ok = await m.initialize(adapter);
  expect(ok).toBe(true);
  return m;
}
const clearEnv = () => { for (const k of ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY', 'LLM_TIMEOUT_MS', 'LLM_MAX_CONCURRENCY', 'LLM_QUEUE_MAX', 'LLM_JSON_MODE', 'CELLAR_AI_URL', 'CELLAR_AI_TOKEN', 'CELLAR_AI_MODEL', 'CELLAR_AI_GATEWAY']) delete process.env[k]; };

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); clearEnv(); });

describe('configuration', () => {
  test('with no new variables the current provider settings are the defaults', () => {
    process.env.OLLAMA_BASE_URL = 'https://api.ollama.com';
    process.env.OLLAMA_MODEL = 'deepseek-v3.2';
    expect(LLM_CONFIG.adapters.ollama.base_url).toBe('https://api.ollama.com');
    expect(LLM_CONFIG.adapters.ollama.model).toBe('deepseek-v3.2');
    expect(LLM_CONFIG.timeout_ms).toBe(120000);
    expect(LLM_CONFIG.max_concurrency).toBe(1);
    delete process.env.OLLAMA_BASE_URL; delete process.env.OLLAMA_MODEL;
  });
  test('LLM_BASE_URL / LLM_MODEL / LLM_API_KEY override the selected adapter; LIMIT variables are read', () => {
    process.env.LLM_BASE_URL = 'http://gateway.test/v1';
    process.env.LLM_MODEL = 'qwen';
    process.env.LLM_API_KEY = 'abc';
    process.env.LLM_TIMEOUT_MS = '5000';
    process.env.LLM_MAX_CONCURRENCY = '2';
    expect(LLM_CONFIG.adapters.openai.base_url).toBe('http://gateway.test/v1');
    expect(LLM_CONFIG.adapters.openai.model).toBe('qwen');
    expect(LLM_CONFIG.adapters.openai.api_key).toBe('abc');
    expect(LLM_CONFIG.adapters.ollama.base_url).toBe('http://gateway.test/v1');
    expect(LLM_CONFIG.timeout_ms).toBe(5000);
    expect(LLM_CONFIG.max_concurrency).toBe(2);
  });
});

describe('Cellar AI gateway mode (CELLAR_AI_*)', () => {
  test('CELLAR_AI_URL drives the OpenAI adapter, forces openai, raises the timeout, drops OPENAI_*/OLLAMA_*', () => {
    process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1';
    process.env.OPENAI_API_KEY = 'sk-should-be-ignored';
    process.env.OLLAMA_BASE_URL = 'https://api.ollama.com';
    process.env.CELLAR_AI_URL = 'http://127.0.0.1:55555/v1';
    process.env.CELLAR_AI_TOKEN = 'gw-token';
    process.env.CELLAR_AI_MODEL = 'route/news';
    process.env.CELLAR_AI_GATEWAY = 'open-news';
    try {
      expect(LLM_CONFIG.gateway_mode).toBe(true);
      expect(LLM_CONFIG.default_adapter).toBe('openai');
      expect(LLM_CONFIG.timeout_ms).toBe(450000);
      const a = LLM_CONFIG.adapters;
      expect(a.openai.base_url).toBe('http://127.0.0.1:55555/v1');
      expect(a.openai.api_key).toBe('gw-token');
      expect(a.openai.model).toBe('route/news');
      // OPENAI_*/OLLAMA_* are ignored; even the ollama adapter points at the gateway, not the cloud.
      expect(a.openai.api_key).not.toBe('sk-should-be-ignored');
      expect(a.ollama.base_url).toBe('http://127.0.0.1:55555/v1');
      // health shows the binding, never the token
      const h = gatewayHealth();
      expect(h).toEqual({ bound: true, gateway: 'open-news', model: 'route/news', url: 'http://127.0.0.1:55555/v1' });
      expect(JSON.stringify(h)).not.toContain('gw-token');
    } finally {
      delete process.env.OPENAI_BASE_URL; delete process.env.OPENAI_API_KEY; delete process.env.OLLAMA_BASE_URL;
    }
  });

  test('LLM_TIMEOUT_MS still overrides the gateway-mode default', () => {
    process.env.CELLAR_AI_URL = 'http://127.0.0.1:55555/v1';
    process.env.LLM_TIMEOUT_MS = '7000';
    expect(LLM_CONFIG.timeout_ms).toBe(7000);
  });

  test('no gateway binding => direct mode, defaults unchanged', () => {
    expect(gatewayBinding()).toBeNull();
    expect(LLM_CONFIG.gateway_mode).toBe(false);
    expect(gatewayHealth()).toEqual({ bound: false });
  });

  test('a real call through a gateway-shaped endpoint succeeds (openai adapter, bearer token)', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/models') return json(res, 200, { data: [{ id: 'route/news' }] });
      json(res, 200, chatReply(GOOD));
    });
    process.env.CELLAR_AI_URL = stub.url;
    process.env.CELLAR_AI_TOKEN = 'gw-token';
    process.env.CELLAR_AI_MODEL = 'route/news';
    process.env.CELLAR_AI_GATEWAY = 'open-news';
    const m = new LLMManager();
    expect(await m.initialize()).toBe(true);          // uses default_adapter = openai, no args
    const r = await m.detectBias('text');
    await stub.close();
    expect(r.bias_score).toBe(-0.4);
    const chat = stub.requests.find(q => q.url === '/chat/completions');
    expect(JSON.parse(chat.body).model).toBe('route/news');
    expect(chat.headers.authorization).toBe('Bearer gw-token');
  });

  test('a failed gateway init does not fall back to another provider', async () => {
    // /models 500 => openai init fails; in gateway mode there is no fallback.
    const stub = await startStub((req, res) => json(res, 500, { error: { message: 'down' } }));
    process.env.CELLAR_AI_URL = stub.url;
    process.env.CELLAR_AI_TOKEN = 'gw-token';
    process.env.CELLAR_AI_MODEL = 'route/news';
    const m = new LLMManager();
    const ok = await m.initialize();
    await stub.close();
    expect(ok).toBe(false);
    expect(m.currentAdapter).toBeNull();
    // No fallback: only the openai adapter's single /models probe, never an ollama /api/tags or a
    // second provider's /models.
    expect(stub.requests.filter(q => q.url === '/models')).toHaveLength(1);
    expect(stub.requests.some(q => q.url === '/api/tags')).toBe(false);
  });
});

describe('gateway back-pressure and error codes', () => {
  const chatHandlerOnce = (first, then) => { let n = 0; return (req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : (n++ === 0 ? first(res) : then(res)); };

  test('503 then 200: Retry-After is honored and the call ultimately succeeds', async () => {
    const stub = await startStub(chatHandlerOnce(
      (res) => { res.setHeader('retry-after', '0'); json(res, 503, { error: { message: 'busy' } }); },
      (res) => json(res, 200, chatReply(GOOD))
    ));
    const m = await managerFor(stub);
    const r = await m.detectBias('text');
    await stub.close();
    expect(r.bias_score).toBe(-0.4);
    expect(stub.requests.filter(q => q.url === '/chat/completions')).toHaveLength(2);
  });

  test('persistent 503 is back-pressure: _failed and _queue_full (retryable, uncounted)', async () => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : (res.setHeader('retry-after', '0'), json(res, 503, { error: { message: 'overloaded' } })));
    const m = await managerFor(stub);
    const r = await m.detectBias('text');
    await stub.close();
    expect(r._failed).toBe(true);
    expect(r._queue_full).toBe(true);
  });

  test('a non-429/503 error carries the HTTP code and cf-aig-log-id in the reasoning', async () => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : (res.setHeader('cf-aig-log-id', 'LOG-123'), json(res, 500, { error: { message: 'upstream exploded' } })));
    const m = await managerFor(stub);
    const r = await m.detectBias('text');
    await stub.close();
    expect(r._failed).toBe(true);
    expect(r._queue_full).toBeUndefined();
    expect(r.reasoning).toContain('HTTP 500');
    expect(r.reasoning).toContain('cf-aig-log-id: LOG-123');
  });
});

describe('OpenAI-compatible endpoint', () => {
  test('success: model, bearer key and JSON mode are sent; result parsed', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/models') return json(res, 200, { data: [{ id: 'local-model' }] });
      json(res, 200, chatReply(GOOD));
    });
    const m = await managerFor(stub);
    const r = await m.detectBias('Some article text');
    await stub.close();
    expect(r.bias_score).toBe(-0.4);
    const chat = stub.requests.find(q => q.url === '/chat/completions');
    const body = JSON.parse(chat.body);
    expect(body.model).toBe('local-model');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(chat.headers.authorization).toBe('Bearer k-test');
  });

  test('server rejecting response_format is retried once without it', async () => {
    let n = 0;
    const stub = await startStub((req, res, body) => {
      if (req.url === '/models') return json(res, 200, { data: [] });
      n++;
      if (JSON.parse(body).response_format) return json(res, 400, { error: { message: "'response_format' is not supported" } });
      json(res, 200, chatReply(GOOD));
    });
    const m = await managerFor(stub);
    const r = await m.detectBias('text');
    await stub.close();
    expect(n).toBe(2);
    expect(r.bias_score).toBe(-0.4);
  });

  test('malformed JSON from the model is a failure, not bias 0', async () => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : json(res, 200, chatReply('I think this article is quite balanced overall.')));
    const m = await managerFor(stub);
    const r = await m.detectBias('text');
    await stub.close();
    expect(r._failed).toBe(true);
  });

  test.each([[402, 'Add usage credits'], [429, 'Rate limit reached']])('HTTP %i is a failure carrying the provider message', async (status, msg) => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : json(res, status, { error: { message: msg } }));
    const m = await managerFor(stub);
    const r = await m.detectBias('text');
    await stub.close();
    expect(r._failed).toBe(true);
    expect(r.reasoning).toContain(msg);
  });

  test('a hung endpoint times out (LLM_TIMEOUT_MS) and fails', async () => {
    const stub = await startStub((req, res) => { if (req.url === '/models') return json(res, 200, { data: [] }); /* never answer */ });
    const m = await managerFor(stub);
    process.env.LLM_TIMEOUT_MS = '300';
    const t0 = Date.now();
    const r = await m.detectBias('text');
    await stub.close();
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r._failed).toBe(true);
    expect(r.reasoning).toMatch(/timed out/i);
  });

  test('concurrency is bounded and the queue pushes back when full', async () => {
    let inFlight = 0, maxInFlight = 0, chats = 0;
    const stub = await startStub((req, res) => {
      if (req.url === '/models') return json(res, 200, { data: [] });
      chats++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => { inFlight--; json(res, 200, chatReply(GOOD)); }, 150);
    });
    const m = await managerFor(stub);
    process.env.LLM_MAX_CONCURRENCY = '2';
    process.env.LLM_QUEUE_MAX = '3';
    const results = await Promise.all(Array.from({ length: 8 }, () => m.detectBias('text')));
    await stub.close();
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(chats).toBe(5);                       // 2 running + 3 queued
    const rejected = results.filter(r => r._failed);
    expect(rejected).toHaveLength(3);
    expect(rejected[0].reasoning).toMatch(/queue full/i);
    expect(results.filter(r => !r._failed)).toHaveLength(5);
  });
});

describe('Ollama-compatible endpoint', () => {
  test('uses /api/generate with format json and the configured model', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/api/tags') return json(res, 200, { models: [{ name: 'local-model' }] });
      json(res, 200, { response: JSON.stringify(GOOD) });
    });
    const m = await managerFor(stub, 'ollama');
    const r = await m.detectBias('text');
    await stub.close();
    expect(r.bias_score).toBe(-0.4);
    const gen = JSON.parse(stub.requests.find(q => q.url === '/api/generate').body);
    expect(gen.model).toBe('local-model');
    expect(gen.format).toBe('json');
  });

  test('the configured model is NOT silently swapped when it is absent from /api/tags', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/api/tags') return json(res, 200, { models: [{ name: 'a-different-model' }] });
      json(res, 200, { response: JSON.stringify(GOOD) });
    });
    const m = await managerFor(stub, 'ollama');
    await m.detectBias('text');
    await stub.close();
    const gen = JSON.parse(stub.requests.find(q => q.url === '/api/generate').body);
    expect(gen.model).toBe('local-model');          // kept as configured, not the first available
  });
});

describe('failure is recorded as "not analysed", never as bias 0', () => {
  function newArticle() {
    const sid = addSource(`Src ${Math.random()}`, 'right', 0.6);
    const url = `https://a.test/${Math.random()}`;
    Article.create({ source_id: sid, title: 'T', url, author: null, published_at: new Date().toISOString(), excerpt: 'x', content: 'some long content', image_url: null, bias: 'right', bias_score: 0.6, sentiment_score: 0 });
    return { ...db.prepare('SELECT * FROM articles WHERE url = ?').get(url), source_name: 's' };
  }
  const factExtractor = { extractFromArticle: async () => ({ facts: [] }) };

  test('provider outage (402): row keeps its source-default score, method llm_failed, no confidence', async () => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : json(res, 402, { error: { message: 'Add usage credits' } }));
    const analyzer = new ArticleAnalyzer();
    analyzer.llmManager = await managerFor(stub);
    const art = newArticle();
    const ok = await analyzeSingleArticle(art, analyzer, factExtractor);
    await stub.close();
    expect(ok).toBe(false);
    const row = db.prepare('SELECT * FROM articles WHERE id = ?').get(art.id);
    expect(row.analysis_method).toBe('llm_failed');
    expect(row.bias_score).toBe(0.6);
    expect(row.llm_confidence).toBeNull();
    expect(row.llm_retry_count).toBe(1);
  });

  test('success is stored as llm with its real score', async () => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : json(res, 200, chatReply(GOOD)));
    const analyzer = new ArticleAnalyzer();
    analyzer.llmManager = await managerFor(stub);
    const art = newArticle();
    expect(await analyzeSingleArticle(art, analyzer, factExtractor)).toBe(true);
    await stub.close();
    const row = db.prepare('SELECT * FROM articles WHERE id = ?').get(art.id);
    expect(row.analysis_method).toBe('llm');
    expect(row.bias_score).toBe(-0.4);
    expect(row.llm_confidence).toBe(0.8);
  });

  test('queue back-pressure leaves the article retryable without burning a retry', async () => {
    const stub = await startStub((req, res) => req.url === '/models' ? json(res, 200, { data: [] }) : setTimeout(() => json(res, 200, chatReply(GOOD)), 200));
    const analyzer = new ArticleAnalyzer();
    analyzer.llmManager = await managerFor(stub);
    process.env.LLM_MAX_CONCURRENCY = '1';
    process.env.LLM_QUEUE_MAX = '0';
    const [a, b] = [newArticle(), newArticle()];
    const [ra, rb] = await Promise.all([analyzeSingleArticle(a, analyzer, factExtractor), analyzeSingleArticle(b, analyzer, factExtractor)]);
    await stub.close();
    expect([ra, rb].filter(Boolean)).toHaveLength(1);
    const loser = ra ? b : a;
    const row = db.prepare('SELECT * FROM articles WHERE id = ?').get(loser.id);
    expect(row.analysis_method).toBe('llm_failed');
    expect(row.llm_retry_count).toBe(0);
  });
});

describe('only new articles are ever (re)analysed', () => {
  test('getFailedLLM ignores old rows, so there is no backfill of history', () => {
    const sid = addSource('Backfill Src', 'left', -0.6);
    const ins = (u, created) => db.prepare(`INSERT INTO articles (source_id,title,url,published_at,created_at,updated_at,content,analysis_method,llm_retry_count,bias_score) VALUES (?,?,?,?,?,?, 'body','llm_failed',1,-0.6)`).run(sid, u, `https://b.test/${u}`, created, created, created);
    const ts = (ms) => new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);
    ins('old', '2026-01-01 00:00:00');
    ins('fresh', ts(60e3));            // failed a minute ago: backed off, not retried yet
    ins('new', ts(3600e3));            // failed an hour ago: due for a retry
    const urls = Article.getFailedLLM(50, 3).map(a => a.url);
    expect(urls).toContain('https://b.test/new');
    expect(urls).not.toContain('https://b.test/old');
    expect(urls).not.toContain('https://b.test/fresh');
  });
});

describe('retention cleanup stays off unless explicitly allowed', () => {
  test('runCleanup deletes nothing without ALLOW_ARTICLE_CLEANUP=true', async () => {
    const sid = addSource('Cleanup Src');
    db.prepare(`INSERT INTO articles (source_id,title,url,published_at) VALUES (?,?,?,?)`).run(sid, 'ancient', 'https://c.test/ancient', '2020-01-01T00:00:00.000Z');
    const before = db.prepare('SELECT COUNT(*) c FROM articles').get().c;
    const r = await runCleanup();
    expect(r.skipped).toBe(true);
    expect(db.prepare('SELECT COUNT(*) c FROM articles').get().c).toBe(before);
  });
});
