import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cost } from './budget-proxy.mjs';

test('charges cached input and output including reasoning once', () => assert.equal(cost({ input_tokens: 100000, input_tokens_details: { cached_tokens: 20000 }, output_tokens: 10000, output_tokens_details: { reasoning_tokens: 5000 } }), 0.131));
test('uses long-context prices and cache writes', () => assert.equal(cost({ input_tokens: 300000, input_tokens_details: { cached_tokens: 100000, cache_write_tokens: 10000 }, output_tokens: 10000 }), 0.535));
test('rejects missing usage', () => assert.equal(cost({}), null));
