import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBackendEndpointMap, normalizeBackendEndpointSettings } from '../backend-endpoints.js';

test('reads legacy backend health rows as the root BaseUrl', () => {
  assert.deepEqual(normalizeBackendEndpointSettings(['openrouter'], {
    backends: { openrouter: { upstream: 'https://openrouter.example/api' } },
  }), {
    openrouter: {
      baseUrl: 'https://openrouter.example/api',
      openAIBaseUrl: '',
      anthropicBaseUrl: '',
    },
  });
});

test('reads protocol-specific health rows independently for one logical backend', () => {
  assert.deepEqual(normalizeBackendEndpointSettings(['aliyun'], {
    backends: {
      'aliyun:OpenAI': { upstream: 'https://dashscope.example/compatible-mode' },
      'aliyun:Anthropic': { upstream: 'https://dashscope.example/apps/anthropic' },
    },
  }), {
    aliyun: {
      baseUrl: '',
      openAIBaseUrl: 'https://dashscope.example/compatible-mode',
      anthropicBaseUrl: 'https://dashscope.example/apps/anthropic',
    },
  });
});

test('reads protocol URLs reported as separate health rows', () => {
  assert.deepEqual(normalizeBackendEndpointSettings(['aliyun'], {
    backends: {
      'aliyun:OpenAI': { upstream: 'https://dashscope.example/compatible-mode' },
      'aliyun:Anthropic': { upstream: 'https://legacy.example/api' },
    },
  }), {
    aliyun: {
      baseUrl: '',
      openAIBaseUrl: 'https://dashscope.example/compatible-mode',
      anthropicBaseUrl: 'https://legacy.example/api',
    },
  });
});

test('accepts any one configured protocol URL as a valid backend config', () => {
  assert.deepEqual(buildBackendEndpointMap({ aliyun: {
    baseUrl: '',
    openAIBaseUrl: 'https://dashscope.example/compatible-mode',
    anthropicBaseUrl: '',
  } }), {
    aliyun: {
      name: 'aliyun',
      baseUrl: '',
      openAIBaseUrl: 'https://dashscope.example/compatible-mode',
      anthropicBaseUrl: '',
    },
  });
});

test('rejects incomplete or invalid endpoint settings', () => {
  assert.throws(() => buildBackendEndpointMap({ aliyun: {} }), /at least one endpoint URL/i);
  assert.throws(() => buildBackendEndpointMap({ aliyun: { baseUrl: 'ftp://example.test' } }), /http:\/\//i);
  assert.throws(() => buildBackendEndpointMap({ aliyun: { baseUrl: 'https://example.test\n      - Injected=value' } }), /http:\/\//i);
  assert.throws(() => normalizeBackendEndpointSettings(['aliyun'], { backends: {} }), /missing.*endpoint/i);
});
