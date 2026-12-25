import 'dotenv/config';
import { Article } from '../db/models.js';
import { clusterArticles } from '../clustering/cluster.js';
import { clusterBacklogBatch } from '../clustering/backlog.js';
import migrate from '../db/migrate.js';

export async function runClustering() {
  console.log(`\n🔗 Starting clustering at ${new Date().toISOString()}`);
  
  try {
    migrate();
    
    const recentArticles = Article.getUnclustered(1000);

    if (recentArticles.length < 2) {
      console.log('⚠️  Not enough unclustered articles for clustering');
      return {
        articles_processed: recentArticles.length,
        clusters_created: 0,
        message: 'Not enough unclustered articles'
      };
    }

    console.log(`📊 Processing ${recentArticles.length} unclustered articles`);
    
    const clusters = await clusterArticles(recentArticles);
    
    console.log(`✅ Created ${clusters.length} new clusters`);
    
    clusters.forEach((cluster, i) => {
      console.log(`  Cluster ${i + 1}: ${cluster.articles} articles`);
    });
    
    // Opt-in: one bounded step back through older articles, starting below the window above.
    const oldest = recentArticles.findLast(a => a.published_at);
    const backlog = await clusterBacklogBatch(oldest && { published_at: oldest.published_at, id: oldest.id });
    if (backlog) {
      console.log(backlog.done
        ? '📚 Backlog: nothing older left to visit'
        : `📚 Backlog: ${backlog.articles_processed} older articles, ${backlog.clusters_created} new clusters, reached ${backlog.reached}`);
    }

    return {
      articles_processed: recentArticles.length,
      clusters_created: clusters.length,
      ...(backlog && { backlog })
    };
    
  } catch (error) {
    console.error('❌ Clustering failed:', error);
    throw error;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runClustering()
    .then(results => {
      console.log('\nClustering complete:', results);
      process.exit(0);
    })
    .catch(err => {
      console.error('Fatal error:', err);
      process.exit(1);
    });
}

export default runClustering;