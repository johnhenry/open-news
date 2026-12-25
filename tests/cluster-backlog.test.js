import { jest } from '@jest/globals';
import { setupDb, addSource } from './helpers/db.js';

const db = setupDb();
const { Settings } = await import('../src/db/settings-model.js');
const { runClustering } = await import('../src/jobs/cluster.js');
const { getBacklogBatchSize } = await import('../src/clustering/backlog.js');

const at = minutesAgo => new Date(Date.UTC(2026, 5, 1) - minutesAgo * 60e3).toISOString();
let sid;
function add(title, minutesAgo) {
  return Number(db.prepare(`INSERT INTO articles (source_id, title, url, published_at, excerpt, bias, bias_score) VALUES (?,?,?,?,?, 'left', -0.5)`)
    .run(sid, title, `https://b.test/${title}-${minutesAgo}`.replace(/ /g, '-'), at(minutesAgo), title).lastInsertRowid);
}
const clusterOf = id => db.prepare('SELECT c.* FROM clusters c JOIN article_clusters ac ON ac.cluster_id = c.id WHERE ac.article_id = ?').get(id);
const snapshot = () => db.prepare('SELECT * FROM articles ORDER BY id').all();

let storyA, storyB, before;
beforeAll(() => {
  Settings.set('min_cluster_size', 2);
  Settings.set('similarity_threshold', 0.5);
  sid = addSource('Backlog Source', 'left', -0.5);
  // The normal window: 1000 newest, all different.
  db.transaction(() => { for (let i = 0; i < 1000; i++) add(`w${i}a w${i}b w${i}c`, i); })();
  storyA = [add('harbour bridge closed after storm', 2000), add('harbour bridge closed after storm damage', 2001)];
  add('unrelated solo item', 2002);
  storyB = [add('mayor wins second term vote', 3000), add('mayor wins second term vote count', 3001)];
  before = snapshot();
});
beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); delete process.env.CLUSTER_BACKLOG_BATCH; });

test('off by default, and bounded when on', async () => {
  for (const [value, size] of [[undefined, 0], ['', 0], ['0', 0], ['-5', 0], ['x', 0], ['50', 50], ['999999', 1000]]) {
    if (value === undefined) delete process.env.CLUSTER_BACKLOG_BATCH; else process.env.CLUSTER_BACKLOG_BATCH = value;
    expect(getBacklogBatchSize()).toBe(size);
  }
  delete process.env.CLUSTER_BACKLOG_BATCH;
  const result = await runClustering();
  expect(result).toEqual({ articles_processed: 1000, clusters_created: 0 });
  expect(clusterOf(storyA[0])).toBeUndefined();
  expect(Settings.get('cluster_backlog_cursor')).toBeNull();
});

test('each run takes the next older batch, then stops; articles are never changed', async () => {
  process.env.CLUSTER_BACKLOG_BATCH = '3';
  expect((await runClustering()).backlog).toEqual({ articles_processed: 3, clusters_created: 1, reached: at(2002) });
  expect(clusterOf(storyA[0]).id).toBe(clusterOf(storyA[1]).id);
  expect(clusterOf(storyB[0])).toBeUndefined();

  expect((await runClustering()).backlog).toEqual({ articles_processed: 2, clusters_created: 1, reached: at(3001) });
  expect(clusterOf(storyB[0]).id).toBe(clusterOf(storyB[1]).id);

  expect((await runClustering()).backlog).toEqual({ articles_processed: 0, clusters_created: 0, done: true });
  expect(snapshot()).toEqual(before);
});

test('backlog clusters are dated by their newest article, so they do not lead the list', () => {
  expect(clusterOf(storyA[0]).created_at).toBe(at(2000).replace('T', ' ').slice(0, 19));
});
