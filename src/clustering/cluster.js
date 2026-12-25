import natural from 'natural';
import { kmeans } from 'ml-kmeans';
import mlDistance from 'ml-distance';
import { Article, Cluster, Embedding } from '../db/models.js';
import { Settings } from '../db/settings-model.js';
import { generateEmbedding, getEmbeddingsConfig } from './embeddings.js';
import { getLLMManager } from '../llm/manager.js';

const euclidean = mlDistance.distance.euclidean;

const TfIdf = natural.TfIdf;

// Rate limit: max clusters to LLM-summarize per cycle (-1 = unlimited)
function getLLMClusterSummaryRateLimit() {
  const val = parseInt(Settings.get('llm_cluster_summary_rate_limit') || process.env.LLM_CLUSTER_SUMMARY_RATE_LIMIT || '10');
  return val === -1 ? Infinity : val;
}

/**
 * `backlog: true` is for old articles: the clusters are dated by their newest article, so they do not
 * appear as today's news, and no LLM summaries are requested for them.
 */
export async function clusterArticles(articles, { backlog = false } = {}) {
  if (articles.length < 2) {
    console.log('Not enough articles to cluster');
    return [];
  }

  // Get clustering parameters from settings
  const minClusterSize = Settings.get('min_cluster_size') || 2;
  const similarityThreshold = Settings.get('similarity_threshold') || 0.7;

  console.log(`Using clustering parameters: minClusterSize=${minClusterSize}, similarityThreshold=${similarityThreshold}`);

  const keywordClusters = clusterByKeywords(articles, similarityThreshold, minClusterSize);

  const refinedClusters = [];
  for (const cluster of keywordClusters) {
    if (cluster.length >= minClusterSize) {
      const refined = await refineClusterWithEmbeddings(cluster, minClusterSize);
      refinedClusters.push(...refined);
    }
  }

  const savedClusters = [];
  for (const clusterArticles of refinedClusters) {
    const createdAt = backlog ? clusterArticles.map(a => a.published_at).sort().at(-1) : null;
    const clusterId = await saveCluster(clusterArticles, createdAt);
    if (clusterId) {
      savedClusters.push({
        id: clusterId,
        articles: clusterArticles.length,
        _articleData: clusterArticles
      });
    }
  }

  // Fire off async LLM cluster summarization (non-blocking)
  if (!backlog && savedClusters.length > 0 && Settings.isLLMEnabled()) {
    generateLLMClusterSummaries(savedClusters).catch(err => {
      console.error('Async LLM cluster summarization failed:', err.message);
    });
  }

  // Strip internal data before returning
  return savedClusters.map(({ _articleData, ...rest }) => rest);
}

/**
 * Generate LLM-powered summaries for newly created clusters.
 * Rate limited to getLLMClusterSummaryRateLimit() per cycle.
 * Skips clusters that already have LLM-generated summaries (non-generic ones).
 */
async function generateLLMClusterSummaries(savedClusters) {
  const llmManager = getLLMManager();

  // Initialize if needed
  if (!llmManager.currentAdapter) {
    const adapter = Settings.get('llm_adapter') || 'ollama';
    const initialized = await llmManager.initialize(adapter);
    if (!initialized) {
      console.log('⚠️  LLM not available for cluster summarization');
      return;
    }
  }

  // Filter to clusters with 2+ articles that don't already have good summaries
  const clustersToSummarize = savedClusters
    .filter(c => c.articles >= 2 && c._articleData)
    .slice(0, getLLMClusterSummaryRateLimit());

  if (clustersToSummarize.length === 0) return;

  console.log(`🤖 Generating LLM summaries for ${clustersToSummarize.length} clusters`);

  let summarized = 0;
  for (const cluster of clustersToSummarize) {
    try {
      const result = await llmManager.summarizeCluster(cluster._articleData);

      if (result && result.title) {
        Cluster.update(cluster.id, {
          title: result.title,
          summary: result.summary || null,
          fact_core: result.fact_core || null
        });
        summarized++;
        console.log(`  ✅ Cluster ${cluster.id}: "${result.title}"`);
      }
    } catch (err) {
      console.error(`  ❌ LLM summary failed for cluster ${cluster.id}:`, err.message);
    }
  }

  console.log(`🤖 Cluster summarization complete: ${summarized}/${clustersToSummarize.length} clusters`);
}

function clusterByKeywords(articles, similarityThreshold, minClusterSize) {
  const tfidf = new TfIdf();
  
  articles.forEach(article => {
    const text = `${article.title} ${article.excerpt || ''}`.toLowerCase();
    tfidf.addDocument(text);
  });

  const clusters = [];
  const clustered = new Set();

  // Use dynamic thresholds based on the similarity threshold setting
  // Lower similarity threshold = more lenient clustering
  const titleThreshold = Math.max(0.1, similarityThreshold * 0.4);
  const tfidfThreshold = Math.max(0.1, similarityThreshold * 0.3);
  const highSimilarityThreshold = Math.max(0.3, similarityThreshold * 0.7);

  articles.forEach((article, i) => {
    if (clustered.has(i)) return;

    const cluster = [article];
    clustered.add(i);

    articles.forEach((otherArticle, j) => {
      if (i === j || clustered.has(j)) return;

      const similarity = calculateTitleSimilarity(article.title, otherArticle.title);
      
      if (similarity > titleThreshold) {
        const tfidfSimilarity = calculateTfidfSimilarity(tfidf, i, j);
        
        if (tfidfSimilarity > tfidfThreshold || similarity > highSimilarityThreshold) {
          cluster.push(otherArticle);
          clustered.add(j);
        }
      }
    });

    if (cluster.length >= minClusterSize) {
      clusters.push(cluster);
    }
  });

  return clusters;
}

function calculateTitleSimilarity(title1, title2) {
  const words1 = new Set(title1.toLowerCase().split(/\s+/));
  const words2 = new Set(title2.toLowerCase().split(/\s+/));
  
  const intersection = new Set([...words1].filter(x => words2.has(x)));
  const union = new Set([...words1, ...words2]);
  
  return intersection.size / union.size;
}

function calculateTfidfSimilarity(tfidf, doc1, doc2) {
  const terms1 = tfidf.listTerms(doc1);
  const terms2 = tfidf.listTerms(doc2);
  
  const termMap1 = new Map(terms1.map(t => [t.term, t.tfidf]));
  const termMap2 = new Map(terms2.map(t => [t.term, t.tfidf]));
  
  const allTerms = new Set([...termMap1.keys(), ...termMap2.keys()]);
  
  let dotProduct = 0;
  let norm1 = 0;
  let norm2 = 0;
  
  allTerms.forEach(term => {
    const val1 = termMap1.get(term) || 0;
    const val2 = termMap2.get(term) || 0;
    
    dotProduct += val1 * val2;
    norm1 += val1 * val1;
    norm2 += val2 * val2;
  });
  
  if (norm1 === 0 || norm2 === 0) return 0;
  
  return dotProduct / (Math.sqrt(norm1) * Math.sqrt(norm2));
}

async function refineClusterWithEmbeddings(articles, minClusterSize) {
  if (Settings.getContentMode() !== 'research') {
    return [articles];
  }

  try {
    const embeddings = [];
    const modelName = getEmbeddingsConfig().model;

    for (const article of articles) {
      // Reuse a stored vector only if it came from the model currently configured
      // (vectors from different models are not comparable and may differ in size).
      const stored = Embedding.get(article.id);
      let embedding = stored && stored.model_name === modelName ? Embedding.getVector(article.id) : null;

      if (!embedding) {
        embedding = await generateEmbedding(article);
        if (embedding) {
          Embedding.create(article.id, embedding, modelName);
        }
      }
      
      if (embedding) {
        embeddings.push(embedding);
      }
    }

    // No (or incomplete, or mixed-size) embeddings: keep the keyword cluster as it is.
    if (embeddings.length < articles.length || embeddings.length < 3 ||
        embeddings.some(e => e.length !== embeddings[0].length)) {
      return [articles];
    }

    const k = Math.min(Math.floor(embeddings.length / 3), 3);
    const result = kmeans(embeddings, k, {
      initialization: 'kmeans++',
      distanceFunction: euclidean
    });

    const subclusters = [];
    for (let i = 0; i < k; i++) {
      subclusters.push([]);
    }

    result.clusters.forEach((clusterIdx, articleIdx) => {
      subclusters[clusterIdx].push(articles[articleIdx]);
    });

    return subclusters.filter(
      cluster => cluster.length >= minClusterSize
    );

  } catch (error) {
    console.error('Error refining cluster with embeddings:', error);
    return [articles];
  }
}

async function saveCluster(articles, createdAt) {
  try {
    const clusterTitle = generateClusterTitle(articles);
    const summary = generateClusterSummary(articles);
    const factCore = await extractFactCore(articles);
    const confidenceScore = calculateConfidenceScore(articles);

    const result = Cluster.create({
      title: clusterTitle,
      summary: summary,
      fact_core: factCore,
      confidence_score: confidenceScore,
      created_at: createdAt
    });

    const clusterId = result.lastInsertRowid;

    for (const article of articles) {
      const similarityScore = 0.8;
      Cluster.addArticle(clusterId, article.id, similarityScore);
    }

    return clusterId;

  } catch (error) {
    console.error('Error saving cluster:', error);
    return null;
  }
}

function generateClusterTitle(articles) {
  const titles = articles.map(a => a.title);
  const commonWords = findCommonWords(titles);
  
  if (commonWords.length > 0) {
    return commonWords.slice(0, 5).join(' ');
  }
  
  return articles[0].title.substring(0, 50) + '...';
}

function generateClusterSummary(articles) {
  const biases = [...new Set(articles.map(a => a.source_bias))];
  const sources = [...new Set(articles.map(a => a.source_name))];
  
  return `Coverage from ${sources.length} sources across ${biases.length} perspectives`;
}

async function extractFactCore(articles) {
  const facts = [];
  
  articles.forEach(article => {
    const sentences = article.excerpt?.split('.') || [];
    sentences.forEach(sentence => {
      if (sentence.length > 20 && containsFactualIndicators(sentence)) {
        facts.push(sentence.trim());
      }
    });
  });
  
  const uniqueFacts = [...new Set(facts)];
  return uniqueFacts.slice(0, 3).join('. ');
}

function containsFactualIndicators(sentence) {
  const indicators = [
    /\d+/,
    /percent|%/i,
    /million|billion|thousand/i,
    /according to/i,
    /reported/i,
    /announced/i
  ];
  
  return indicators.some(pattern => pattern.test(sentence));
}

function calculateConfidenceScore(articles) {
  const factors = {
    articleCount: Math.min(articles.length / 10, 1) * 0.3,
    sourceCount: Math.min([...new Set(articles.map(a => a.source_id))].length / 5, 1) * 0.3,
    biasCount: Math.min([...new Set(articles.map(a => a.source_bias))].length / 5, 1) * 0.4
  };
  
  return Object.values(factors).reduce((sum, val) => sum + val, 0);
}

function findCommonWords(titles) {
  const wordFreq = {};
  const stopWords = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
    'of', 'with', 'by', 'from', 'is', 'are', 'was', 'were', 'been', 'be'
  ]);
  
  titles.forEach(title => {
    const words = title.toLowerCase().split(/\s+/);
    words.forEach(word => {
      const cleaned = word.replace(/[^a-z0-9]/g, '');
      if (cleaned && !stopWords.has(cleaned) && cleaned.length > 2) {
        wordFreq[cleaned] = (wordFreq[cleaned] || 0) + 1;
      }
    });
  });
  
  const minFreq = Math.max(2, Math.floor(titles.length * 0.4));
  
  return Object.entries(wordFreq)
    .filter(([word, freq]) => freq >= minFreq)
    .sort((a, b) => b[1] - a[1])
    .map(([word]) => word);
}