import { BaseLLMAdapter } from '../base-adapter.js';

export class OpenAIAdapter extends BaseLLMAdapter {
  constructor(config) {
    super(config);
    this.name = 'openai';
    this.baseUrl = config.adapters.openai.base_url;
    this.apiKey = config.adapters.openai.api_key;
    this.model = config.adapters.openai.model;
    this.options = config.adapters.openai.options;
  }

  async initialize() {
    if (!this.apiKey) {
      console.error('OpenAI API key not configured');
      return false;
    }

    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/models`, {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`
        }
      });

      if (!response.ok) {
        throw new Error(`OpenAI API not accessible: ${response.status}`);
      }

      const data = await response.json();
      const models = data.data || [];
      
      console.log(`✅ OpenAI connected. Models available: ${models.length}`);
      
      // Check if configured model is available
      const modelExists = models.some(m => m.id === this.model);
      if (!modelExists) {
        console.warn(`⚠️  Model ${this.model} may not be available. Will attempt to use it anyway.`);
      }
      
      return true;
    } catch (error) {
      console.error('Failed to initialize OpenAI:', error.message);
      return false;
    }
  }

  async complete(prompt, options = {}) {
    const messages = [
      {
        role: 'system',
        content: 'You are a helpful assistant that analyzes news articles. Always respond with valid JSON when requested.'
      },
      {
        role: 'user',
        content: prompt
      }
    ];

    return this.chat(messages, options);
  }

  async chat(messages, options = {}) {
    const wantJson = !!options.json_mode && this.config.json_mode && !this.jsonModeUnsupported;
    const build = (withJsonMode) => ({
      model: this.model,
      messages: messages,
      temperature: options.temperature || this.options.temperature,
      max_tokens: options.max_tokens || this.options.max_tokens,
      response_format: withJsonMode ? { type: 'json_object' } : undefined
    });

    const send = (withJsonMode) => this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`
      },
      body: JSON.stringify(build(withJsonMode))
    });

    const errorText = async (response) => {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text);
        return parsed.error?.message || parsed.message || text;
      } catch {
        return text.slice(0, 300);
      }
    };

    try {
      let useJson = wantJson;
      // 429/503 from a Cellar AI gateway (or any provider) is back-pressure, not a real failure:
      // honor Retry-After and try again a bounded number of times without counting it as an attempt.
      for (let attempt = 0; ; attempt++) {
        let response = await send(useJson);

        // Some OpenAI-compatible servers reject response_format: retry once without it
        // and remember, so later calls do not repeat the failed attempt.
        if (!response.ok && useJson && response.status === 400) {
          const message = await errorText(response);
          if (/response_format|json_object|json mode/i.test(message)) {
            this.jsonModeUnsupported = true;
            useJson = false;
            response = await send(false);
          } else {
            throw this._httpError(400, message, response);
          }
        }

        if (!response.ok) {
          const status = response.status;
          if ((status === 429 || status === 503) && attempt < BACKPRESSURE_MAX_RETRIES) {
            await sleep(retryAfterMs(response, attempt));
            continue;                                  // not a counted attempt
          }
          throw this._httpError(status, await errorText(response), response);
        }

        const data = await response.json();
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new Error('OpenAI response had no message content');
        return content;
      }
    } catch (error) {
      console.error('OpenAI completion error:', error.message);
      throw error;
    }
  }

  // Build an Error that carries the HTTP status and the gateway's cf-aig-log-id, and is flagged as
  // back-pressure for 429/503 so callers leave the article retryable without burning a retry.
  _httpError(status, message, response) {
    const logId = response?.headers?.get?.('cf-aig-log-id') || null;
    const err = new Error(
      `OpenAI request failed (HTTP ${status})${logId ? ` [cf-aig-log-id: ${logId}]` : ''}: ${message}`
    );
    err.status = status;
    err.cfAigLogId = logId;
    if (status === 429 || status === 503) err.backpressure = true;
    return err;
  }
}

const BACKPRESSURE_MAX_RETRIES = 2;
const BACKPRESSURE_MAX_WAIT_MS = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Retry-After may be seconds or an HTTP date; fall back to a short growing wait.
function retryAfterMs(response, attempt) {
  const h = response?.headers?.get?.('retry-after');
  if (h) {
    const secs = Number(h);
    if (Number.isFinite(secs)) return Math.min(Math.max(secs * 1000, 0), BACKPRESSURE_MAX_WAIT_MS);
    const ms = Date.parse(h) - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, BACKPRESSURE_MAX_WAIT_MS);
  }
  return Math.min(1000 * (attempt + 1), BACKPRESSURE_MAX_WAIT_MS);
}
