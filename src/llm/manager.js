import { LLM_CONFIG, gatewayBinding } from './config.js';
import { OllamaAdapter } from './adapters/ollama.js';
import { LMStudioAdapter } from './adapters/lmstudio.js';
import { OpenAIAdapter } from './adapters/openai.js';
import { AnthropicAdapter } from './adapters/anthropic.js';
import { GeminiAdapter } from './adapters/gemini.js';
import { runLimited } from './limiter.js';

// A rejected-by-back-pressure call is reported as a failure that is marked queue_full, so
// callers can leave the article retryable instead of counting it as an attempt.
function queueFailure(error, failure) {
  return error?.queueFull ? { ...failure, _queue_full: true } : { ...failure, reasoning: failure.reasoning ?? error.message };
}

class LLMManager {
  constructor() {
    this.adapters = {};
    this.currentAdapter = null;
    this.config = LLM_CONFIG;
  }

  async initialize(adapterName = null) {
    const targetAdapter = adapterName || this.config.default_adapter;
    
    console.log(`🤖 Initializing LLM Manager with ${targetAdapter} adapter...`);
    
    // Create adapter instance
    const adapter = this.createAdapter(targetAdapter);
    if (!adapter) {
      console.error(`Failed to create adapter: ${targetAdapter}`);
      return false;
    }

    // Try to initialize the adapter
    const initialized = await adapter.initialize();
    if (initialized) {
      this.adapters[targetAdapter] = adapter;
      this.currentAdapter = adapter;
      console.log(`✅ LLM Manager ready with ${targetAdapter}`);
      return true;
    }

    // In gateway mode the AI gateway is the only reachable backend; never fall back to a
    // provider the confined app cannot reach anyway (and must not try to).
    if (gatewayBinding()) {
      console.error(`❌ Gateway adapter ${targetAdapter} failed to initialize; no fallback in gateway mode`);
      return false;
    }

    // Fallback to other adapters if primary fails
    console.warn(`⚠️  ${targetAdapter} failed to initialize. Trying fallbacks...`);

    const fallbackOrder = ['ollama', 'lmstudio', 'openai', 'anthropic', 'gemini']
      .filter(name => name !== targetAdapter);
    
    for (const fallbackName of fallbackOrder) {
      console.log(`Trying ${fallbackName}...`);
      const fallbackAdapter = this.createAdapter(fallbackName);
      
      if (fallbackAdapter) {
        const fallbackInitialized = await fallbackAdapter.initialize();
        if (fallbackInitialized) {
          this.adapters[fallbackName] = fallbackAdapter;
          this.currentAdapter = fallbackAdapter;
          console.log(`✅ LLM Manager ready with fallback: ${fallbackName}`);
          return true;
        }
      }
    }

    console.error('❌ No LLM adapters could be initialized');
    return false;
  }

  createAdapter(name) {
    try {
      switch (name) {
        case 'ollama':
          return new OllamaAdapter(this.config);
        case 'lmstudio':
          return new LMStudioAdapter(this.config);
        case 'openai':
          return new OpenAIAdapter(this.config);
        case 'anthropic':
          return new AnthropicAdapter(this.config);
        case 'gemini':
          return new GeminiAdapter(this.config);
        default:
          console.error(`Unknown adapter: ${name}`);
          return null;
      }
    } catch (error) {
      console.error(`Failed to create ${name} adapter:`, error.message);
      return null;
    }
  }

  async switchAdapter(adapterName) {
    if (this.adapters[adapterName]) {
      this.currentAdapter = this.adapters[adapterName];
      console.log(`Switched to ${adapterName} adapter`);
      return true;
    }

    const adapter = this.createAdapter(adapterName);
    if (adapter) {
      const initialized = await adapter.initialize();
      if (initialized) {
        this.adapters[adapterName] = adapter;
        this.currentAdapter = adapter;
        console.log(`Switched to ${adapterName} adapter`);
        return true;
      }
    }

    console.error(`Failed to switch to ${adapterName} adapter`);
    return false;
  }

  async detectBias(articleText) {
    if (!this.currentAdapter) {
      console.error('No LLM adapter available');
      return null;
    }

    try {
      return await runLimited(() => this.currentAdapter.detectBias(articleText));
    } catch (error) {
      return queueFailure(error, { bias_score: null, confidence: null, reasoning: `LLM call not made: ${error.message}`, indicators: [], _failed: true });
    }
  }

  async extractFacts(articleText) {
    if (!this.currentAdapter) {
      console.error('No LLM adapter available');
      return null;
    }

    try {
      return await runLimited(() => this.currentAdapter.extractFacts(articleText));
    } catch (error) {
      return queueFailure(error, { facts: [], entities: { people: [], organizations: [], locations: [], dates: [] }, error: error.message, _failed: true });
    }
  }

  async findConsensus(articles) {
    if (!this.currentAdapter) {
      console.error('No LLM adapter available');
      return null;
    }

    try {
      return await runLimited(() => this.currentAdapter.findConsensus(articles));
    } catch (error) {
      return queueFailure(error, { consensus_facts: [], disputed_points: [], unique_angles: { left: [], center: [], right: [] }, error: error.message, _failed: true });
    }
  }

  async summarizeCluster(articles) {
    if (!this.currentAdapter) {
      console.error('No LLM adapter available');
      return null;
    }

    try {
      return await runLimited(() => this.currentAdapter.summarizeCluster(articles));
    } catch (error) {
      console.error('Cluster summarization not run:', error.message);
      return null;
    }
  }

  async testAllAdapters() {
    const results = {};
    const adapterNames = ['ollama', 'lmstudio', 'openai', 'anthropic', 'gemini'];
    
    for (const name of adapterNames) {
      console.log(`Testing ${name}...`);
      const adapter = this.createAdapter(name);
      
      if (adapter) {
        const initialized = await adapter.initialize();
        if (initialized) {
          const test = await adapter.testConnection();
          results[name] = test;
        } else {
          results[name] = { success: false, error: 'Failed to initialize' };
        }
      } else {
        results[name] = { success: false, error: 'Failed to create adapter' };
      }
    }

    return results;
  }

  async testAdapter(adapterName) {
    try {
      const adapter = this.createAdapter(adapterName);
      if (!adapter) {
        throw new Error(`Adapter ${adapterName} not found`);
      }
      
      const initialized = await adapter.initialize();
      if (!initialized) {
        throw new Error(`Failed to initialize ${adapterName}`);
      }
      
      const result = await adapter.testConnection();
      return result;
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  getStatus() {
    return {
      current: this.currentAdapter?.name || null,
      available: Object.keys(this.adapters),
      config: {
        default: this.config.default_adapter,
        adapters: Object.keys(this.config.adapters)
      }
    };
  }
}

// Singleton instance
let llmManager = null;

export function getLLMManager() {
  if (!llmManager) {
    llmManager = new LLMManager();
  }
  return llmManager;
}

export default LLMManager;