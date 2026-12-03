import { BaseLLMAdapter } from '../base-adapter.js';

export class OllamaAdapter extends BaseLLMAdapter {
  constructor(config) {
    super(config);
    this.name = 'ollama';
    this.baseUrl = config.adapters.ollama.base_url;
    this.model = config.adapters.ollama.model;
    this.options = config.adapters.ollama.options;
    // Support auth for Ollama Cloud
    this.apiKey = config.adapters.ollama.api_key || '';
  }

  _getHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  async initialize() {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/tags`, {
        headers: this._getHeaders()
      });
      if (!response.ok) {
        throw new Error(`Ollama not available at ${this.baseUrl}`);
      }

      const data = await response.json();
      const models = data.models || [];

      const isCloud = !this.baseUrl.includes('localhost') && !this.baseUrl.includes('127.0.0.1');
      console.log(`✅ Ollama${isCloud ? ' Cloud' : ''} connected. Available models: ${models.map(m => m.name).join(', ')}`);

      // The configured model is used as-is. Do NOT silently swap in a different model when it is
      // absent: that hides a misconfiguration and can route requests to the wrong model. A missing
      // model is warned about; the request fails loudly later if it truly is not served.
      const modelExists = models.some(m => m.name === this.model);
      if (!modelExists && models.length > 0) {
        console.warn(`⚠️  Model ${this.model} not found. Available: ${models.map(m => m.name).join(', ')}`);
      }

      return true;
    } catch (error) {
      console.error('Failed to initialize Ollama:', error.message);
      return false;
    }
  }

  async complete(prompt, options = {}) {
    const { json_mode, ...modelOptions } = options;
    const requestBody = {
      model: this.model,
      prompt: prompt,
      stream: false,
      // Ollama's structured-output switch: constrains the reply to valid JSON
      format: json_mode && this.config.json_mode ? 'json' : undefined,
      options: {
        ...this.options,
        ...modelOptions,
        temperature: options.temperature || this.options.temperature,
        num_predict: options.max_tokens || this.options.max_tokens
      }
    };

    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/generate`, {
        method: 'POST',
        headers: this._getHeaders(),
        body: JSON.stringify(requestBody)
      });

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Ollama request failed (HTTP ${response.status}): ${error.slice(0, 300)}`);
      }

      const data = await response.json();
      if (typeof data.response !== 'string') throw new Error('Ollama response had no text');
      return data.response;
    } catch (error) {
      console.error('Ollama completion error:', error.message);
      throw error;
    }
  }

  async chat(messages, options = {}) {
    const requestBody = {
      model: this.model,
      messages: messages,
      stream: false,
      options: {
        ...this.options,
        ...options,
        temperature: options.temperature || this.options.temperature,
        num_predict: options.max_tokens || this.options.max_tokens
      }
    };

    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: this._getHeaders(),
        body: JSON.stringify(requestBody)
      });

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Ollama chat failed: ${error}`);
      }

      const data = await response.json();
      return data.message.content;
    } catch (error) {
      console.error('Ollama chat error:', error);
      throw error;
    }
  }

}
