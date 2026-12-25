import { setupDb, addSource } from './helpers/db.js';

const db = setupDb();
const { Article, Cluster } = await import('../src/db/models.js');

const left = addSource('Left Source', 'left', -0.6);
const right = addSource('Right Source', 'right', 0.6);
const hoursAgo = h => new Date(Date.now() - h * 3600e3).toISOString();
const sqlTs = iso => iso.replace('T', ' ').slice(0, 19);

function add(source_id, url, fields = {}) {
  const row = { source_id, title: `T ${url}`, url: `https://r.test/${url}`, published_at: hoursAgo(1), created_at: sqlTs(hoursAgo(1)),
    bias: 'left', bias_score: -0.6, analysis_method: 'source_default', llm_confidence: null, llm_reasoning: null, ...fields };
  const keys = Object.keys(row);
  return Number(db.prepare(`INSERT INTO articles (${keys}) VALUES (${keys.map(k => '@' + k)})`).run(row).lastInsertRowid);
}
const FALSE_LLM = { bias: 'center', bias_score: 0, analysis_method: 'llm', llm_confidence: null, llm_reasoning: 'Analysis failed' };
const slugs = articles => articles.map(a => a.url.split('/').pop());

describe("historic 'Analysis failed' rows stored as LLM score 0", () => {
  let falseId, realZeroId;
  beforeAll(() => {
    falseId = add(left, 'false-zero', FALSE_LLM);
    realZeroId = add(left, 'real-zero', { ...FALSE_LLM, llm_confidence: 0.8, llm_reasoning: 'Neutral wording' });
    add(left, 'real-llm', { bias: 'right', bias_score: 0.4, analysis_method: 'llm', llm_confidence: 0.9, llm_reasoning: 'Slanted' });
    add(left, 'llm-no-details', { ...FALSE_LLM, llm_reasoning: null });
    add(left, 'skipped', { analysis_method: 'llm_skipped', llm_reasoning: 'Analysis failed' });
  });
  afterAll(() => db.exec('DELETE FROM article_clusters; DELETE FROM clusters; DELETE FROM articles'));

  test('read as not analysed, with the source default bias', () => {
    for (const a of [Article.getById(falseId), Article.getAll(10).find(x => x.id === falseId)]) {
      expect(a).toMatchObject({ analysis_method: 'llm_skipped', bias: 'left', bias_score: -0.6, llm_confidence: null });
    }
  });
  test('a genuine LLM score of 0 is untouched', () => {
    expect(Article.getById(realZeroId)).toMatchObject({ analysis_method: 'llm', bias: 'center', bias_score: 0, llm_confidence: 0.8 });
  });
  test('the analysis filters and their totals agree with what is shown', () => {
    const llm = Article.search({ analysis_method: 'llm' });
    expect(slugs(llm.articles).sort()).toEqual(['llm-no-details', 'real-llm', 'real-zero']);
    expect(llm.total).toBe(3);
    const skipped = Article.search({ analysis_method: 'llm_skipped' });
    expect(slugs(skipped.articles).sort()).toEqual(['false-zero', 'skipped']);
    expect(skipped.total).toBe(2);
  });
  test('the cluster average does not count the false 0', () => {
    const clusterId = Number(Cluster.create({ title: 'c', summary: null, fact_core: null, confidence_score: 1 }).lastInsertRowid);
    Cluster.addArticle(clusterId, falseId, 0.8);
    expect(Article.getByCluster(clusterId)[0].analysis_method).toBe('llm_skipped');
    expect(Cluster.getAllWithBiasDetails().find(c => c.id === clusterId).avg_bias_score).toBeCloseTo(-0.6);
  });
  test('the stored row is not rewritten', () => {
    expect(db.prepare('SELECT bias, bias_score, analysis_method, llm_reasoning FROM articles WHERE id = ?').get(falseId))
      .toEqual({ bias: 'center', bias_score: 0, analysis_method: 'llm', llm_reasoning: 'Analysis failed' });
  });
});

describe('paging by effective date with future-dated and undated rows', () => {
  beforeAll(() => {
    add(left, 'h1', { published_at: hoursAgo(1) });
    add(left, 'h3', { published_at: hoursAgo(3) });
    add(right, 'h5', { published_at: hoursAgo(5) });
    add(right, 'future-h2', { published_at: '2099-01-09T16:08:00.000Z', created_at: sqlTs(hoursAgo(2)) });
    add(left, 'future-h4', { published_at: '2098-01-09T16:08:00.000Z', created_at: sqlTs(hoursAgo(4)) });
    add(left, 'undated', { published_at: null });
  });
  const order = ['h1', 'future-h2', 'h3', 'future-h4', 'h5', 'undated'];

  test('every page size gives the same overall order, with no row lost or repeated', () => {
    expect(slugs(Article.getAll(10))).toEqual(order);
    for (const size of [1, 2, 4]) {
      const seen = [];
      for (let offset = 0; offset < order.length; offset += size) seen.push(...slugs(Article.getAll(size, offset)));
      expect(seen).toEqual(order);
    }
  });
  test('filters with parameters apply to both kinds of row', () => {
    const { articles, total } = Article.search({ q: 'T ', bias: 'right', limit: 10 });
    expect(slugs(articles)).toEqual(['future-h2', 'h5']);
    expect(total).toBe(2);
  });
  test('getUnclustered skips clustered rows', () => {
    const clusterId = Number(Cluster.create({ title: 'c', summary: null, fact_core: null, confidence_score: 1 }).lastInsertRowid);
    Cluster.addArticle(clusterId, db.prepare("SELECT id FROM articles WHERE url LIKE '%/future-h2'").get().id, 0.8);
    expect(slugs(Article.getUnclustered(3))).toEqual(['h1', 'h3', 'future-h4']);
  });
});
