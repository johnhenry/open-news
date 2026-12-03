import { jest } from '@jest/globals';
import Fastify from 'fastify';
import { setupDb } from './helpers/db.js';

setupDb();
const { registerRoutes } = await import('../src/api/routes.js');
const { Settings } = await import('../src/db/settings-model.js');

const clearGateway = () => { for (const k of ['CELLAR_AI_URL', 'CELLAR_AI_TOKEN', 'CELLAR_AI_MODEL', 'CELLAR_AI_GATEWAY']) delete process.env[k]; };

async function app() {
  const f = Fastify();
  await registerRoutes(f);
  return f;
}

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); clearGateway(); });

describe('/api/health reports the LLM binding', () => {
  test('direct mode: ok, version and an llm block', async () => {
    const f = await app();
    const r = await f.inject({ url: '/api/health' });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.status).toBe('ok');
    expect(b.llm).toBeTruthy();
    expect(b.llm.mode).toBe('direct');
    expect(b.llm.gateway).toEqual({ bound: false });
    expect('analysis_enabled' in b.llm).toBe(true);
  });

  test('gateway mode: shows the bound gateway and model, never the token', async () => {
    process.env.CELLAR_AI_URL = 'http://127.0.0.1:55555/v1';
    process.env.CELLAR_AI_TOKEN = 'secret-token-xyz';
    process.env.CELLAR_AI_MODEL = 'route/news';
    process.env.CELLAR_AI_GATEWAY = 'open-news';
    const f = await app();
    const r = await f.inject({ url: '/api/health' });
    const b = r.json();
    expect(b.llm.mode).toBe('gateway');
    expect(b.llm.adapter).toBe('openai');
    expect(b.llm.gateway).toEqual({ bound: true, gateway: 'open-news', model: 'route/news', url: 'http://127.0.0.1:55555/v1' });
    expect(JSON.stringify(b)).not.toContain('secret-token-xyz');
  });
});
