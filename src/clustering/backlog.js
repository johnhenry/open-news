import db from '../db/database.js';
import { clusterArticles } from './cluster.js';

// Clustering compares every pair of articles in a batch and blocks the process while it does, so a
// batch may never be larger than the normal clustering window.
const MAX_BATCH = 1000;
const CURSOR_KEY = 'cluster_backlog_cursor';

/** Articles per clustering run to take from the backlog. Off (0) unless CLUSTER_BACKLOG_BATCH is set. */
export function getBacklogBatchSize() {
  const n = parseInt(process.env.CLUSTER_BACKLOG_BATCH || '0', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_BATCH) : 0;
}

function readCursor() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(CURSOR_KEY);
  return row?.value ? JSON.parse(row.value) : null;
}

function writeCursor(cursor) {
  db.prepare(`
    INSERT INTO settings (key, value, type, category, description, default_value)
    VALUES (?, ?, 'json', 'internal', 'How far back the clustering backlog pass has got', 'null')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(CURSOR_KEY, JSON.stringify(cursor));
}

/** Unclustered articles strictly older than `from`, newest first. Undated rows are never returned. */
function unclusteredBefore(from, limit) {
  return db.prepare(`
    SELECT a.*, s.name as source_name, s.bias as source_bias
    FROM articles a
    JOIN sources s ON a.source_id = s.id
    WHERE a.published_at <= @published_at AND (a.published_at < @published_at OR a.id < @id)
      AND NOT EXISTS (SELECT 1 FROM article_clusters ac WHERE ac.article_id = a.id)
    ORDER BY a.published_at DESC, a.id DESC
    LIMIT @limit
  `).all({ published_at: from.published_at, id: from.id, limit });
}

/**
 * Cluster one batch of old, never-clustered articles, and remember where it stopped so the next run
 * continues further back. Each article is visited once; a pass over the whole history therefore ends.
 * `start` ({ published_at, id }) is where the walk begins the first time. Only clusters and
 * article_clusters rows are added; articles are not changed.
 */
export async function clusterBacklogBatch(start) {
  const size = getBacklogBatchSize();
  if (size === 0) return null;
  const from = readCursor() || start;
  if (!from) return null;

  const articles = unclusteredBefore(from, size);
  if (articles.length === 0) return { articles_processed: 0, clusters_created: 0, done: true };

  const clusters = await clusterArticles(articles, { backlog: true });
  const last = articles[articles.length - 1];
  writeCursor({ published_at: last.published_at, id: last.id });
  return { articles_processed: articles.length, clusters_created: clusters.length, reached: last.published_at };
}
