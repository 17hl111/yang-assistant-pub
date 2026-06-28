#!/usr/bin/env node
/**
 * AI service (OpenAI-compatible) smoke test
 *
 * Usage:
 *   export AI_API_KEY='YOUR_KEY'
 *   export AI_BASE_URL='https://api.openai.com'
 *   # Optional:
 *   export AI_MODEL='some-model-id'
 *   node tools/ai_smoketest.mjs
 *
 * What it does:
 *   1) GET /v1/models (best-effort) and prints a few model ids
 *   2) POST /v1/chat/completions with prompt "what date is today"
 */

const BASE_URL = (process.env.AI_BASE_URL || 'https://api.openai.com').replace(/\/+$/, '');
const API_KEY = process.env.AI_API_KEY;
const MODEL_ENV = process.env.AI_MODEL;

if (!API_KEY) {
  console.error('Missing AI_API_KEY env var. Example:\n  export AI_API_KEY=\'ak-...\'');
  process.exit(2);
}

function mustOk(res, bodyText) {
  if (res.ok) return;
  const snippet = (bodyText || '').slice(0, 2000);
  throw new Error(`HTTP ${res.status} ${res.statusText}\n${snippet}`);
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  mustOk(res, text);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Response is not valid JSON from ${url}:\n${text.slice(0, 2000)}`);
  }
}

async function listModels() {
  const url = `${BASE_URL}/v1/models`;
  const data = await fetchJson(url, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Accept': 'application/json'
    }
  });

  const models = Array.isArray(data?.data) ? data.data : [];
  const ids = models.map(m => m?.id).filter(Boolean);
  return ids;
}

async function chatCompletion(model) {
  const url = `${BASE_URL}/v1/chat/completions`;
  const payload = {
    model,
    messages: [
      { role: 'user', content: 'what date is today' }
    ],
    temperature: 0
  };

  const data = await fetchJson(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const content = data?.choices?.[0]?.message?.content;
  return { raw: data, content };
}

(async () => {
  console.log(`Base URL: ${BASE_URL}`);

  let modelIds = [];
  try {
    modelIds = await listModels();
    console.log(`\nAvailable models (${modelIds.length}):`);
    for (const id of modelIds.slice(0, 30)) console.log(`- ${id}`);
    if (modelIds.length > 30) console.log(`... (+${modelIds.length - 30} more)`);
  } catch (e) {
    console.warn(`\nModel listing failed (this may be normal if /v1/models is disabled):\n${e?.message || e}`);
  }

  // Pick a model:
  // 1) env AI_MODEL
  // 2) first model from /v1/models
  // 3) fallback to 'gpt-5.1'
  const model = MODEL_ENV || modelIds[0] || 'gpt-5.1';
  console.log(`\nUsing model: ${model}`);

  try {
    const { content } = await chatCompletion(model);
    console.log('\nAssistant reply:');
    console.log(content ?? '(no message content in response)');
  } catch (e) {
    console.error(`\nChat completion failed:\n${e?.message || e}`);
    process.exit(1);
  }
})();
