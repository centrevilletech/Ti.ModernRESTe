'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, rejection } = require('../helpers/setup');

let ti;
afterEach(() => ti && ti.uninstall());

function make(config) {
	const made = setup(Object.assign({
		methods: [{ name: 'order', post: 'orders', idempotent: true }, { name: 'plain', post: 'plain' }, { name: 'patch', patch: 'p' }, { name: 'optOut', post: 'o', idempotent: false }]
	}, config));
	ti = made.ti;
	ti.respond(() => ({ status: 201, body: { ok: true } }));
	return made;
}

const keyOf = request => request.headers['Idempotency-Key'];

describe('idempotency keys', () => {
	it('are generated for idempotent endpoints and exposed on the handle, the response and the error', async () => {
		const { api } = make();
		const handle = api.order({ body: { item: 1 } }, { fullResponse: true });
		assert.ok(handle.idempotencyKey);
		const response = await handle;
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		assert.equal(response.idempotencyKey, handle.idempotencyKey);
		ti.respond(() => ({ status: 500 }));
		const failing = api.order({ body: { item: 1 } });
		assert.equal((await rejection(failing)).idempotencyKey, failing.idempotencyKey);
	});

	it('differ between calls and are absent elsewhere', async () => {
		const { api } = make();
		await api.order({ body: { item: 1 } });
		await api.order({ body: { item: 1 } });
		await api.plain({ body: {} });
		assert.notEqual(keyOf(ti.requests[0]), keyOf(ti.requests[1]));
		assert.equal(keyOf(ti.requests[2]), undefined);
	});

	it('use the key the caller passes', async () => {
		const { api } = make();
		await api.plain({ body: {} }, { idempotencyKey: 'mine' });
		assert.equal(keyOf(ti.last), 'mine');
	});

	it('can be switched on per HTTP method, with a custom header and generator', async () => {
		let n = 0;
		const { api } = make({ idempotency: { header: 'X-Request-Key', methods: ['post', 'PATCH'], generate: () => 'k' + (++n) } });
		await api.plain({ body: {} });
		await api.patch({ body: {} });
		await api.optOut({ body: {} });
		assert.deepEqual(ti.requests.map(request => request.headers['X-Request-Key']), ['k1', 'k2', undefined]);
	});

	it('an action keeps its key while it is repeated unchanged and gets a new one once it succeeded', async () => {
		const { api } = make();
		ti.respond(() => ({ error: 'timeout' }));
		await rejection(api.order({ body: { item: 1 } }, { action: 'checkout' }));
		await rejection(api.order({ body: { item: 1 } }, { action: 'checkout' }));
		ti.respond(() => ({ status: 201, body: {} }));
		await api.order({ body: { item: 1 } }, { action: 'checkout' });
		await api.order({ body: { item: 1 } }, { action: 'checkout' });
		const keys = ti.requests.map(keyOf);
		assert.equal(keys[0], keys[1]);
		assert.equal(keys[1], keys[2]);
		assert.notEqual(keys[2], keys[3]);
	});

	it('an action gets a new key when its payload changes or the server gave a definite refusal', async () => {
		const { api } = make();
		ti.respond(() => ({ error: 'reset' }));
		await rejection(api.order({ body: { item: 1 } }, { action: 'checkout' }));
		await rejection(api.order({ body: { item: 2 } }, { action: 'checkout' }));
		ti.respond(() => ({ status: 422 }));
		await rejection(api.order({ body: { item: 2 } }, { action: 'checkout' }));
		await rejection(api.order({ body: { item: 2 } }, { action: 'checkout' }));
		const keys = ti.requests.map(keyOf);
		assert.notEqual(keys[0], keys[1]); // payload changed
		assert.equal(keys[1], keys[2]); // repeated after a network failure
		assert.notEqual(keys[2], keys[3]); // 422 was an answer
	});

	it('an action keeps its key through 409 and 5xx', async () => {
		const { api } = make();
		ti.respond(() => ({ status: 409 }));
		await rejection(api.order({ body: {} }, { action: 'a' }));
		ti.respond(() => ({ status: 503 }));
		await rejection(api.order({ body: {} }, { action: 'a' }));
		await rejection(api.order({ body: {} }, { action: 'a' }));
		const keys = ti.requests.map(keyOf);
		assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
	});

	it('api.idempotency manages keys by hand', () => {
		const { api } = make();
		const first = api.idempotency.key('pay', { amount: 5 });
		assert.equal(api.idempotency.key('pay', { amount: 5 }), first);
		assert.notEqual(api.idempotency.key('pay', { amount: 6 }), first);
		api.idempotency.done('pay');
		assert.notEqual(api.idempotency.key('pay', { amount: 6 }), first);
		assert.notEqual(api.idempotency.generate(), api.idempotency.generate());
	});
});

describe('idempotency keys in the body', () => {
	// An API that keys its writes on a field of the request body (`event_id`) instead of a header.
	function inBody(config, methods) {
		const made = setup(Object.assign({
			methods: methods || [
				{ name: 'record', post: 'events', idempotent: true },
				{ name: 'note', post: 'notes' },
				{ name: 'remove', delete: 'notes/<id>', idempotent: true },
				{ name: 'read', get: 'notes' },
				{ name: 'never', post: 'never', idempotent: false },
				{ name: 'form', post: 'form', idempotent: true, form: true },
				{ name: 'raw', post: 'raw', idempotent: true }
			],
			idempotency: { field: 'event_id' }
		}, config));
		ti = made.ti;
		ti.respond(() => ({ status: 200, body: { ok: true } }));
		return made;
	}

	it('go in the JSON body under the configured field, and not in the header', async () => {
		const { api } = inBody();
		const handle = api.record({ body: { kind: 'press' } }, { fullResponse: true });
		const response = await handle;
		assert.ok(handle.idempotencyKey);
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: handle.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
		assert.equal(response.idempotencyKey, handle.idempotencyKey);
	});

	it('travel with every retry of the call, and make a POST repeatable', async () => {
		let answers = 0;
		const { api } = inBody({ retry: { retries: 2, baseDelay: 1, jitter: 0 } });
		ti.respond(() => (++answers < 3 ? { status: 503 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.equal(ti.requests.length, 3);
		assert.deepEqual(ti.requests.map(request => request.json.event_id), [handle.idempotencyKey, handle.idempotencyKey, handle.idempotencyKey]);
		ti.respond(() => ({ status: 503 }));
		await rejection(api.note({ body: {} }));
		assert.equal(ti.requests.length, 4); // no key: a POST is sent once
	});

	it('keep the key of a named action while it is repeated unchanged', async () => {
		const { api } = inBody();
		ti.respond(() => ({ error: 'timeout' }));
		await rejection(api.record({ body: { kind: 'press' } }, { action: 'press' }));
		ti.respond(() => ({ status: 200, body: {} }));
		await api.record({ body: { kind: 'press' } }, { action: 'press' });
		await api.record({ body: { kind: 'press' } }, { action: 'press' });
		const keys = ti.requests.map(request => request.json.event_id);
		assert.equal(keys[0], keys[1]);
		assert.notEqual(keys[1], keys[2]);
	});

	it('use the value the caller put in the field as the key of every retry', async () => {
		let answers = 0;
		const { api } = inBody({ retry: { retries: 1, baseDelay: 1, jitter: 0 } });
		ti.respond(() => (++answers < 2 ? { error: 'reset' } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press', event_id: 'made-by-the-caller' } });
		await handle;
		assert.equal(handle.idempotencyKey, 'made-by-the-caller');
		assert.deepEqual(ti.requests.map(request => request.json.event_id), ['made-by-the-caller', 'made-by-the-caller']);
		await api.note({ body: { event_id: 'also-mine' } });
		assert.equal(ti.last.json.event_id, 'also-mine'); // a key of the caller's own makes any write keyed
	});

	it('take the key passed with the call over one in the body', async () => {
		const { api } = inBody();
		await api.record({ body: { event_id: 'in-the-body' } }, { idempotencyKey: 'passed' });
		assert.equal(ti.last.json.event_id, 'passed');
	});

	it('never change the caller\'s body object', async () => {
		const { api } = inBody();
		const body = { kind: 'press' };
		await api.record({ body });
		assert.deepEqual(body, { kind: 'press' });
	});

	it('make a body for a write that has none, and travel in form bodies', async () => {
		const { api } = inBody({ methodOverride: true });
		const handle = api.record();
		await handle;
		assert.deepEqual(ti.last.json, { event_id: handle.idempotencyKey });
		const removal = api.remove({ id: 7 });
		await removal;
		assert.deepEqual(ti.last.json, { event_id: removal.idempotencyKey });
		const form = api.form({ body: { a: '1' } });
		await form;
		assert.deepEqual(ti.last.body, { a: '1', event_id: form.idempotencyKey });
	});

	it('are put back when a hook or an interceptor replaces the body, and go in the header when the body cannot take a field', async () => {
		const { api } = inBody({
			beforeSend(body, send) {
				send({ replaced: true });
			}
		});
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.deepEqual(ti.last.json, { replaced: true, event_id: handle.idempotencyKey });
		const { api: intercepted } = inBody({
			interceptors: {
				request: () => ({ body: { rewritten: true } })
			}
		});
		const rewritten = intercepted.record({ body: { kind: 'press' } });
		await rewritten;
		assert.deepEqual(ti.last.json, { rewritten: true, event_id: rewritten.idempotencyKey });
		const { api: plain } = inBody();
		const raw = plain.raw({ body: 'kind=press' });
		await raw;
		assert.equal(ti.last.body, 'kind=press');
		assert.equal(keyOf(ti.last), raw.idempotencyKey);
		const { api: flattened } = inBody({
			interceptors: {
				request: () => ({ body: 'kind=press' })
			}
		});
		const flat = flattened.record({ body: { kind: 'press' } });
		await flat;
		assert.equal(ti.last.body, 'kind=press');
		assert.equal(keyOf(ti.last), flat.idempotencyKey);
	});

	it('stay in the header for a GET, and are not made for a method that is not idempotent', async () => {
		const { api } = inBody();
		await api.read({}, { idempotencyKey: 'get-key' });
		assert.equal(keyOf(ti.last), 'get-key');
		const handle = api.never({ body: { event_id: 'data, not a key' } });
		await handle;
		assert.equal(handle.idempotencyKey, null);
		assert.deepEqual(ti.last.json, { event_id: 'data, not a key' });
		assert.equal(keyOf(ti.last), undefined);
	});

	it('can be placed per method, in the body or in a header of its own', async () => {
		const { api } = make({
			methods: [
				{ name: 'inBody', post: 'a', idempotent: { field: 'event_id' } },
				{ name: 'inHeader', post: 'b', idempotent: { header: 'X-Request-Key' } },
				{ name: 'order', post: 'c', idempotent: true }
			]
		});
		const first = api.inBody({ body: {} });
		await first;
		assert.deepEqual(ti.last.json, { event_id: first.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
		const second = api.inHeader({ body: {} });
		await second;
		assert.equal(ti.last.headers['X-Request-Key'], second.idempotencyKey);
		assert.deepEqual(ti.last.json, {});
		const third = api.order({ body: {} });
		await third;
		assert.equal(keyOf(ti.last), third.idempotencyKey);
		const { api: keyedInBody } = inBody({}, [{ name: 'headerAnyway', post: 'd', idempotent: { header: 'Idempotency-Key' } }]);
		const fourth = keyedInBody.headerAnyway({ body: {} });
		await fourth;
		assert.equal(keyOf(ti.last), fourth.idempotencyKey);
		assert.deepEqual(ti.last.json, {});
	});
});
