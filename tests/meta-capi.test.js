const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  hashSha256,
  normalizeAndHashEmail,
  normalizeAndHashPhone,
  parseMetaCookies,
  buildMetaCapiEvent,
  resolveMetaCapiConfig,
  createMetaCapiDispatcher,
} = require('../src/services/metaCapiService');

test('hash and cookie helpers normalize Egyptian phones and Meta cookies cleanly', () => {
  assert.equal(normalizeAndHashEmail('  User@Example.COM '), hashSha256('user@example.com'));
  assert.equal(normalizeAndHashPhone('0100 123 4567'), hashSha256('201001234567'));
  assert.equal(normalizeAndHashPhone('+20 100-123-4567'), hashSha256('201001234567'));
  assert.equal(normalizeAndHashPhone('01001234567 - 01112223333'), hashSha256('201001234567'));
  assert.deepEqual(
    parseMetaCookies('foo=bar; _fbp=fb.1.1700000000.12345; _fbc=fb.1.1700000001.AbCd'),
    { fbp: 'fb.1.1700000000.12345', fbc: 'fb.1.1700000001.AbCd' }
  );
});

test('buildMetaCapiEvent shapes ViewContent and Purchase payloads with deduplication event_id', () => {
  const viewEvent = buildMetaCapiEvent({
    eventName: 'ViewContent',
    eventId: 'evt_123',
    eventTime: 1700000000,
    url: 'https://the-vitahub.com/product/test-cmu458hp6003ele01bu27idyu',
    metadata: { id: 'cmu458hp6003ele01bu27idyu', title: 'Nattokinase', price: 1450 },
    userData: { clientIp: '::ffff:1.2.3.4, 10.0.0.1', userAgent: 'UA', fbp: 'fb.1.1' },
  });

  assert.equal(viewEvent.event_name, 'ViewContent');
  assert.equal(viewEvent.event_id, 'evt_123');
  assert.equal(viewEvent.user_data.client_ip_address, '1.2.3.4');
  assert.deepEqual(viewEvent.custom_data.content_ids, ['cmu458hp6003ele01bu27idyu']);
  assert.equal(viewEvent.custom_data.content_type, 'product');
  assert.equal(viewEvent.custom_data.value, 1450);
  assert.equal(viewEvent.custom_data.currency, 'EGP');

  const purchaseEvent = buildMetaCapiEvent({
    eventName: 'Purchase',
    eventId: 'ORD-99',
    eventTime: 1700000100,
    url: 'https://the-vitahub.com/checkout',
    metadata: {
      id: 'order-db-1',
      orderNumber: 'ORD-99',
      total: 1515,
      customerEmail: 'buyer@example.com',
      customerPhone: '01001234567',
      items: [{ productId: 'cmu458hp6003ele01bu27idyu', title: 'Nattokinase', price: 1450, quantity: 1 }],
    },
    userData: { clientIp: '1.2.3.4', userAgent: 'UA' },
  });

  assert.equal(purchaseEvent.event_id, 'ORD-99');
  assert.equal(purchaseEvent.custom_data.order_id, 'ORD-99');
  assert.equal(purchaseEvent.custom_data.value, 1515);
  assert.equal(purchaseEvent.custom_data.num_items, 1);
  assert.deepEqual(purchaseEvent.user_data.em, [hashSha256('buyer@example.com')]);
  assert.deepEqual(purchaseEvent.user_data.ph, [hashSha256('201001234567')]);
});

test('createMetaCapiDispatcher sends once per event_id, passes test_event_code, and no-ops without token', async () => {
  const disabled = createMetaCapiDispatcher({ env: { META_PIXEL_ID: '2785073648526058', META_ACCESS_TOKEN: '' } });
  assert.equal(disabled.isEnabled(), false);
  const noopRes = await disabled.sendEvent({ eventName: 'PageView', eventId: 'pv_1' });
  assert.deepEqual(noopRes, { sent: false, reason: 'missing_token', pixelId: '2785073648526058' });

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ events_received: 1 }) };
  };

  const dispatcher = createMetaCapiDispatcher({
    fetchImpl: fakeFetch,
    env: {
      META_PIXEL_ID: '2785073648526058',
      META_ACCESS_TOKEN: 'secret-token-value',
      META_TEST_EVENT_CODE: 'TEST12345',
    },
  });

  assert.equal(resolveMetaCapiConfig({ META_PIXEL_ID: '2785073648526058', META_ACCESS_TOKEN: 'x' }).enabled, true);

  const first = await dispatcher.sendEvent({
    eventName: 'Purchase',
    eventId: 'ORD-DEDUPE',
    url: 'https://the-vitahub.com/checkout',
    metadata: {
      orderNumber: 'ORD-DEDUPE',
      total: 500,
      items: [{ productId: 'sku_1', price: 500, quantity: 1 }],
    },
    userData: { clientIp: '8.8.8.8', userAgent: 'TestAgent' },
  });
  const second = await dispatcher.sendEvent({
    eventName: 'Purchase',
    eventId: 'ORD-DEDUPE',
    url: 'https://the-vitahub.com/checkout',
    metadata: { orderNumber: 'ORD-DEDUPE', total: 500, items: [{ productId: 'sku_1', price: 500, quantity: 1 }] },
  });

  assert.equal(first.sent, true);
  assert.equal(second.reason, 'duplicate_event');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v21\.0\/2785073648526058\/events$/);
  assert.equal(calls[0].body.access_token, 'secret-token-value');
  assert.equal(calls[0].body.test_event_code, 'TEST12345');
  assert.equal(calls[0].body.data[0].event_id, 'ORD-DEDUPE');
});
