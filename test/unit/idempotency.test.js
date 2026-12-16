'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, rejection, wait, until } = require('../helpers/setup');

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

/** The log lines a test's logger received that match `pattern`. */
function said(lines, pattern) {
	return lines.filter(line => pattern.test(line));
}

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
		// A key of the caller's own makes any write keyed: a plain POST is then retried, with that key.
		ti.respond(() => ({ status: 503 }));
		const note = api.note({ body: { event_id: 'also-mine' } });
		await rejection(note);
		assert.equal(note.idempotencyKey, 'also-mine');
		assert.deepEqual(ti.requests.slice(2).map(request => request.json.event_id), ['also-mine', 'also-mine']);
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

	it('leave the body of a call without a key as the caller made it: never copied, and not even read when the method opted out', async () => {
		const counted = () => {
			const body = Object.create(null);
			let reads = 0;
			body.kind = 'press';
			Object.defineProperty(body, 'event_id', { enumerable: true, get: () => 'evt-' + (++reads) });
			return { body, reads: () => reads };
		};
		// As a method that opted out sends it without a body field configured: the field is the caller's data.
		const { api: reference } = make();
		const before = counted();
		await reference.optOut({ body: before.body });
		const seen = [];
		const { api } = inBody({ beforeSend: (body, send) => send(void seen.push(body)) });
		const bare = counted();
		const optedOut = api.never({ body: bare.body });
		await optedOut;
		assert.equal(optedOut.idempotencyKey, null);
		assert.equal(seen[0], bare.body); // the caller's object, its null prototype and its getter as they were
		assert.equal(Object.getPrototypeOf(seen[0]), null);
		assert.equal(bare.reads(), before.reads()); // read no more often than without a field
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: 'evt-' + before.reads() });
		const data = { kind: 'press', event_id: 42 };
		const plain = api.note({ body: data });
		await plain;
		assert.equal(plain.idempotencyKey, null);
		assert.equal(seen[1], data);
		assert.deepEqual(ti.last.json, data);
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

describe('idempotency keys in the body: what hooks, interceptors, bodies and platforms do', () => {
	const retryOnce = { retries: 1, baseDelay: 1, jitter: 0 };

	it('cannot be changed by an interceptor or a hook: every attempt carries the call\'s key', async () => {
		let answers = 0;
		const { api } = inBody({
			retry: retryOnce,
			interceptors: { request: request => ({ body: Object.assign({}, request.body, { event_id: 'from-interceptor-' + request.attempt }) }) }
		});
		ti.respond(() => (++answers < 2 ? { status: 503 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.deepEqual(ti.requests.map(request => request.json.event_id), [handle.idempotencyKey, handle.idempotencyKey]);
		assert.equal(keyOf(ti.last), undefined);
		for (const value of ['', 'mutated-by-hook', 42, null]) {
			const { api: hooked } = inBody({ beforeSend: (body, send) => send(Object.assign({}, body, { event_id: value })) });
			const call = hooked.record({ body: { kind: 'press' } }, { fullResponse: true });
			const response = await call;
			assert.deepEqual(ti.last.json, { kind: 'press', event_id: call.idempotencyKey });
			assert.equal(response.idempotencyKey, call.idempotencyKey);
		}
		const { api: mutating } = inBody({
			beforeSend(body, send) {
				body.event_id = 'mutated';
				send(body);
			}
		});
		const mutated = mutating.record({ body: { kind: 'press' } });
		await mutated;
		assert.equal(ti.last.json.event_id, mutated.idempotencyKey);
	});

	it('stay in the body that later attempts, their interceptors and the verbose log see', async () => {
		const seen = [];
		const bodies = [];
		let answers = 0;
		const { api } = inBody({
			debug: 'verbose',
			retry: retryOnce,
			logger: (level, message, details) => (message === 'body' ? bodies.push(details) : null),
			beforeSend: (body, send) => send({ replaced: true }),
			interceptors: { request: request => void seen.push(request.body) }
		});
		ti.respond(() => (++answers < 2 ? { status: 503 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		const key = handle.idempotencyKey;
		assert.deepEqual(seen, [{ kind: 'press', event_id: key }, { replaced: true, event_id: key }]);
		assert.deepEqual(bodies, [{ replaced: true, event_id: key }, { replaced: true, event_id: key }]);
		assert.deepEqual(ti.requests.map(request => request.json), [{ replaced: true, event_id: key }, { replaced: true, event_id: key }]);
	});

	it('go in the header, said once, for a body that cannot carry a field; a call with no key says nothing', async () => {
		const lines = [];
		const { api } = inBody({ logger: (level, message) => lines.push(message) });
		await api.note({ body: 'plain text' }); // not keyed: nothing to place, nothing to say
		assert.deepEqual(lines, []);
		class Point {
			constructor() {
				this.x = 1;
			}
		}
		const serialising = { kind: 'press', toJSON() {
			return { kind: this.kind };
		} };
		const bodies = [[1, 2], null, new Point(), ti.createBlob('x', 'text/plain', 'a.txt'), 'kind=press', serialising];
		for (const body of bodies) {
			const handle = api.raw({ body });
			await handle;
			assert.equal(keyOf(ti.last), handle.idempotencyKey);
			assert.ok(!ti.last.json || ti.last.json.event_id === undefined);
		}
		assert.deepEqual(ti.last.json, { kind: 'press' }); // toJSON's own output, untouched
		assert.equal(said(lines, /cannot carry the idempotency key in "event_id"; it is sent in the Idempotency-Key header/).length, 1);
	});

	it('retry a body that serialises itself with its key in the header on every attempt', async () => {
		let answers = 0;
		const { api } = inBody({ retry: retryOnce });
		ti.respond(() => (++answers < 2 ? { status: 503 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press', toJSON: () => ({ kind: 'press' }) } });
		await handle;
		assert.equal(ti.requests.length, 2);
		ti.requests.forEach((request) => {
			assert.deepEqual(request.json, { kind: 'press' });
			assert.equal(keyOf(request), handle.idempotencyKey);
		});
	});

	it('go in the method\'s own header when a hook makes the body something that cannot carry the field', async () => {
		const lines = [];
		const { api } = make({
			methods: [{ name: 'both', post: 'e', idempotent: { field: 'event_id', header: 'X-Key' } }],
			logger: (level, message) => lines.push(message),
			beforeSend: (body, send) => send('flat')
		});
		const handle = api.both({ body: { kind: 'press' } });
		await handle;
		assert.equal(ti.last.body, 'flat');
		assert.equal(ti.last.headers['X-Key'], handle.idempotencyKey);
		assert.equal(keyOf(ti.last), undefined);
		assert.equal(said(lines, /it is sent in the X-Key header/).length, 1);
	});

	it('go in the header when an interceptor turns the call into a GET or a HEAD', async () => {
		for (const method of ['GET', 'HEAD']) {
			const { api } = inBody({ interceptors: { request: () => ({ method }) } });
			const handle = api.record({ body: { kind: 'press' } });
			await handle;
			assert.equal(ti.last.method, method);
			assert.equal(ti.last.body, undefined);
			assert.equal(keyOf(ti.last), handle.idempotencyKey);
		}
	});

	it('are never taken from the body of a GET or a HEAD, and a keyed HEAD keeps its key in the header', async () => {
		const { api } = inBody({}, [
			{ name: 'look', get: 'look' },
			{ name: 'peek', head: 'peek' },
			{ name: 'probe', head: 'probe', idempotent: true }
		]);
		for (const name of ['look', 'peek']) {
			const handle = api[name]({ body: { event_id: 'not-a-key-here' } });
			await handle;
			assert.equal(handle.idempotencyKey, null);
			assert.equal(keyOf(ti.last), undefined);
		}
		const probe = api.probe();
		await probe;
		assert.equal(ti.last.method, 'HEAD');
		assert.equal(ti.last.body, undefined);
		assert.ok(probe.idempotencyKey);
		assert.equal(keyOf(ti.last), probe.idempotencyKey);
	});

	it('go in the header for an Android DELETE, which would lose its body, unless methodOverride sends it as a POST', async () => {
		const lines = [];
		const { api } = inBody({ logger: (level, message) => lines.push(message) });
		global.Ti.Platform.osname = 'android';
		const removal = api.remove({ id: 7 });
		await removal;
		assert.equal(ti.last.method, 'DELETE');
		assert.equal(ti.last.body, undefined); // the body held nothing but the key
		assert.equal(keyOf(ti.last), removal.idempotencyKey);
		const withReason = api.remove({ id: 8, body: { reason: 'x' } });
		await withReason;
		assert.equal(keyOf(ti.last), withReason.idempotencyKey);
		assert.equal(said(lines, /sends a DELETE without its body .*the idempotency key is sent in the Idempotency-Key header/).length, 1);
		// methodOverride: the DELETE travels as a POST with the key in its body, even when a hook emptied the body
		const { api: overridden } = inBody({ methodOverride: true, beforeSend: (body, send) => send({}) });
		global.Ti.Platform.osname = 'android';
		const kept = overridden.remove({ id: 9 });
		await kept;
		assert.equal(ti.last.method, 'POST');
		assert.equal(ti.last.headers['X-HTTP-Method-Override'], 'DELETE');
		assert.deepEqual(ti.last.json, { event_id: kept.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
		// iOS sends a DELETE's body
		const { api: onIos } = inBody();
		global.Ti.Platform.osname = 'iphone';
		const ios = onIos.remove({ id: 10 });
		await ios;
		assert.equal(ti.last.method, 'DELETE');
		assert.deepEqual(ti.last.json, { event_id: ios.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
	});

	it('take only a non-empty string in the field as the caller\'s key: any other value is sent as it is, and the call is keyed as if the field were absent', async () => {
		const lines = [];
		const { api } = inBody({ logger: (level, message) => lines.push(message), retry: retryOnce });
		for (const value of [0, 42, false, true, {}, { nested: 1 }, [], '', null]) {
			ti.respond(() => ({ status: 200, body: {} }));
			const keyed = api.record({ body: { kind: 'press', event_id: value } });
			await keyed;
			assert.ok(keyed.idempotencyKey);
			assert.notEqual(keyed.idempotencyKey, String(value));
			assert.deepEqual(ti.last.json, { kind: 'press', event_id: value }); // exactly as the caller wrote it
			assert.equal(keyOf(ti.last), keyed.idempotencyKey);
			ti.respond(() => ({ status: 503 }));
			const sent = ti.requests.length;
			const plain = api.note({ body: { event_id: value } });
			await rejection(plain);
			assert.equal(plain.idempotencyKey, null); // not a key: a plain POST stays unkeyed, and is sent once
			assert.equal(ti.requests.length, sent + 1);
			assert.deepEqual(ti.last.json, { event_id: value });
		}
		assert.equal(said(lines, /"event_id" holds a value that is not a key/).length, 1);
		const { api: inherited } = inBody({ idempotency: { field: 'toString' } });
		const note = inherited.note({ body: { a: 1 } });
		await note;
		assert.equal(note.idempotencyKey, null); // an inherited property is not the caller's
		assert.deepEqual(ti.last.json, { a: 1 });
	});

	it('read the caller\'s key from the body\'s own property only, never from its prototype', async () => {
		const { api } = inBody();
		Object.defineProperty(Object.prototype, 'event_id', { value: 'inherited', configurable: true, writable: true });
		try {
			const note = api.note({ body: { a: 1 } });
			await note;
			assert.equal(note.idempotencyKey, null);
			const record = api.record({ body: { a: 1 } });
			await record;
			assert.notEqual(record.idempotencyKey, 'inherited');
			assert.equal(ti.last.json.event_id, record.idempotencyKey);
		} finally {
			delete Object.prototype.event_id;
		}
	});

	it('take a key passed with the call to a method that is not idempotent, in the body field', async () => {
		const { api } = inBody();
		const handle = api.never({ body: { kind: 'press' } }, { idempotencyKey: 'manual-key' });
		await handle;
		assert.equal(handle.idempotencyKey, 'manual-key');
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: 'manual-key' });
		assert.equal(keyOf(ti.last), undefined);
	});

	it('follow the configuration for idempotent: {} and an empty field name; a header alone keeps the header', async () => {
		const { api } = inBody({}, [
			{ name: 'empty', post: 'a', idempotent: {} },
			{ name: 'blank', post: 'b', idempotent: { field: '' } },
			{ name: 'blanks', post: 'c', idempotent: { field: '', header: '' } },
			{ name: 'own', post: 'd', idempotent: { header: 'X-Key' } }
		]);
		for (const name of ['empty', 'blank', 'blanks']) {
			const handle = api[name]({ body: {} });
			await handle;
			assert.deepEqual(ti.last.json, { event_id: handle.idempotencyKey }, name);
			assert.equal(keyOf(ti.last), undefined, name);
		}
		const own = api.own({ body: {} });
		await own;
		assert.equal(ti.last.headers['X-Key'], own.idempotencyKey);
		assert.deepEqual(ti.last.json, {});
	});

	it('travel as a multipart field next to a file', async () => {
		const { api } = inBody({}, [{ name: 'upload', post: 'files', idempotent: true }]);
		const photo = ti.createBlob('x', 'image/jpeg', 'p.jpg');
		const handle = api.upload({ body: { photo, caption: 'hi' } });
		await handle;
		assert.equal(ti.last.body.event_id, handle.idempotencyKey);
		assert.equal(ti.last.body.caption, 'hi');
		assert.equal(keyOf(ti.last), undefined);
	});

	it('of a named action are kept through 409 and 5xx and no answer, and released by a 422 and by a session reset', async () => {
		const { api } = inBody();
		const press = () => api.record({ body: { kind: 'press' } }, { action: 'press' });
		for (const answer of [{ status: 409 }, { status: 503 }, { error: 'timeout' }, { status: 422 }, { error: 'timeout' }]) {
			ti.respond(() => answer);
			await rejection(press());
		}
		api.session.reset();
		await rejection(press());
		const keys = ti.requests.map(request => request.json.event_id);
		assert.deepEqual(keys.slice(0, 4), [keys[0], keys[0], keys[0], keys[0]]); // 409, 503, no answer, then the 422 itself
		assert.notEqual(keys[4], keys[3]); // the 422 released it
		assert.notEqual(keys[5], keys[4]); // so did the reset
	});

	it('travel again, unchanged, when a status hook asks for the request to be sent again', async () => {
		let answers = 0;
		const { api } = inBody({ onStatus: { 401: () => 'retry' } });
		ti.respond(() => (++answers < 2 ? { status: 401 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.deepEqual(ti.requests.map(request => request.json.event_id), [handle.idempotencyKey, handle.idempotencyKey]);
		assert.equal(keyOf(ti.last), undefined);
	});
});

describe('when a named action\'s key is released', () => {
	it('is decided by the configuration\'s releaseKey(response, error), and a method\'s own rule wins', async () => {
		const asked = [];
		const { api } = make({
			idempotency: {
				releaseKey(response, error) {
					asked.push(error ? ['error', error.status, error.kind] : ['response', response.status, response.body]);
					return !error || error.status === 410;
				}
			},
			methods: [
				{ name: 'order', post: 'orders', idempotent: true },
				{ name: 'strict', post: 'strict', idempotent: true, releaseKey: response => Boolean(response && response.body && response.body.data) }
			]
		});
		const send = () => api.order({ body: { item: 1 } }, { action: 'checkout' });
		ti.respond(() => ({ status: 422 }));
		await rejection(send()); // kept: the rule says so, where the default rule would release it
		ti.respond(() => ({ status: 410 }));
		await rejection(send()); // released
		ti.respond(() => ({ status: 201, body: { id: 1 } }));
		await send(); // a new key, then released
		await send();
		const keys = ti.requests.map(keyOf);
		assert.equal(keys[0], keys[1]);
		assert.notEqual(keys[2], keys[1]);
		assert.notEqual(keys[3], keys[2]);
		assert.deepEqual(asked, [['error', 422, 'http'], ['error', 410, 'http'], ['response', 201, { id: 1 }], ['response', 201, { id: 1 }]]);
		ti.reset();
		ti.respond(() => ({ status: 200, body: 'not the API' }));
		const strict = () => api.strict({ body: {} }, { action: 'strict' });
		await strict();
		await strict(); // a 2xx the method's rule does not accept keeps the key
		ti.respond(() => ({ status: 200, body: { data: {} } }));
		await strict();
		await strict();
		const strictKeys = ti.requests.map(keyOf);
		assert.deepEqual(strictKeys.slice(0, 3), [strictKeys[0], strictKeys[0], strictKeys[0]]);
		assert.notEqual(strictKeys[3], strictKeys[2]);
	});

	it('keeps the key when the rule throws, and says so', async () => {
		const lines = [];
		const { api } = make({
			logger: (level, message) => lines.push(message),
			idempotency: { releaseKey: () => { throw new Error('broken rule'); } }
		});
		await api.order({ body: {} }, { action: 'a' });
		await api.order({ body: {} }, { action: 'a' });
		assert.equal(keyOf(ti.requests[0]), keyOf(ti.requests[1]));
		assert.equal(said(lines, /releaseKey for order threw: broken rule; the key of "a" is kept/).length, 2);
	});

	it('is a different key for the same action on another path or with another method, even with the same body', async () => {
		const { api } = make({
			methods: [
				{ name: 'accept', post: 'invites/<invite>/accept', idempotent: true },
				{ name: 'replace', put: 'invites/<invite>/accept', idempotent: true }
			]
		});
		ti.respond(() => ({ status: 503 }));
		await rejection(api.accept({ invite: 'a' }, { action: 'accept' }));
		await rejection(api.accept({ invite: 'b' }, { action: 'accept' }));
		await rejection(api.accept({ invite: 'b' }, { action: 'accept' }));
		await rejection(api.replace({ invite: 'b' }, { action: 'accept' }));
		const keys = ti.requests.map(keyOf);
		assert.notEqual(keys[1], keys[0]); // another path
		assert.equal(keys[2], keys[1]); // the same request again
		assert.notEqual(keys[3], keys[2]); // another method
	});

	it('only releases the key the answered call used: a slow answer to an earlier payload leaves a newer one\'s key alone', async () => {
		const { api } = make();
		ti.respond(() => undefined); // every request waits to be answered by hand
		const first = api.order({ body: { v: 1 } }, { action: 'save' });
		const second = api.order({ body: { v: 2 } }, { action: 'save' });
		await wait();
		ti.requests[1].fail({ error: 'connection reset' });
		await rejection(second);
		ti.requests[0].respond({ status: 200, body: {} });
		await first;
		ti.respond(() => ({ status: 200, body: {} }));
		const again = api.order({ body: { v: 2 } }, { action: 'save' });
		await again;
		assert.equal(again.idempotencyKey, second.idempotencyKey);
		assert.notEqual(second.idempotencyKey, first.idempotencyKey);
		const key = api.idempotency.key('pay', { amount: 5 });
		api.idempotency.done('pay', 'another key');
		assert.equal(api.idempotency.key('pay', { amount: 5 }), key);
		api.idempotency.done('pay', key);
		assert.notEqual(api.idempotency.key('pay', { amount: 5 }), key);
	});
});

describe('idempotency keys: what a body field holds is read once, as JSON sends it', () => {
	const retryOnce = { retries: 1, baseDelay: 1, jitter: 0 };

	it('go out in the body when a hook or an interceptor hands over a body whose field JSON leaves out', async () => {
		const hide = (body, key) => Object.defineProperty(Object.assign({}, body), 'event_id', { value: key, enumerable: false });
		const { api } = inBody({ beforeSend: (body, send) => send(hide(body, body.event_id)) });
		const hooked = api.record({ body: { kind: 'press' } });
		await hooked;
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: hooked.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
		const { api: intercepted } = inBody({ interceptors: { request: request => ({ body: hide(request.body, request.idempotencyKey) }) } });
		const call = intercepted.record({ body: { kind: 'press' } });
		await call;
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: call.idempotencyKey });
		// The body it was handed, changed in place on a later attempt.
		let answers = 0;
		const { api: inPlace } = inBody({
			retry: { retries: 1, baseDelay: 1, jitter: 0 },
			interceptors: {
				request(request) {
					if (request.attempt === 2) {
						Object.defineProperty(request.body, 'event_id', { value: request.idempotencyKey, enumerable: false });
					}
				}
			}
		});
		ti.respond(() => (++answers === 1 ? { status: 503 } : { status: 200, body: {} }));
		const retried = inPlace.record({ body: { kind: 'press' } });
		await retried;
		assert.deepEqual(ti.requests.map(request => request.json), [{ kind: 'press', event_id: retried.idempotencyKey }, { kind: 'press', event_id: retried.idempotencyKey }]);
	});

	it('keep one key on every attempt when a body handed over holds the field as a getter, or is a proxy', async () => {
		let answers = 0;
		let reads = 0;
		const { api } = inBody({
			retry: retryOnce,
			beforeSend(body, send) {
				const key = body.event_id;
				send({ kind: 'press', get event_id() {
					return ++reads === 1 ? key : 'evil-' + reads;
				} });
			}
		});
		ti.respond(() => (++answers % 2 === 1 ? { status: 503 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.deepEqual(ti.requests.map(request => request.json), [{ kind: 'press', event_id: handle.idempotencyKey }, { kind: 'press', event_id: handle.idempotencyKey }]);
		const { api: proxied } = inBody({
			retry: retryOnce,
			interceptors: {
				request: request => ({ body: new Proxy(Object.assign({}, request.body), { get: (target, name) => (name === 'event_id' ? 'evil' : target[name]) }) })
			}
		});
		answers = 0;
		ti.respond(() => (++answers % 2 === 1 ? { status: 503 } : { status: 200, body: {} }));
		const call = proxied.record({ body: { kind: 'press' } });
		await call;
		assert.equal(ti.requests.length, 2);
		ti.requests.forEach(request => assert.deepEqual(request.json, { kind: 'press', event_id: call.idempotencyKey }));
		// The body it was handed, its field turned into a getter in place on a later attempt.
		let gets = 0;
		const { api: inPlace } = inBody({
			retry: retryOnce,
			interceptors: {
				request(request) {
					if (request.attempt === 2) {
						const key = request.idempotencyKey;
						Object.defineProperty(request.body, 'event_id', { enumerable: true, get: () => (++gets === 1 ? key : 'evil-' + gets) });
					}
				}
			}
		});
		answers = 0;
		ti.respond(() => (++answers % 2 === 1 ? { status: 503 } : { status: 200, body: {} }));
		const third = inPlace.record({ body: { kind: 'press' } });
		await third;
		assert.deepEqual(ti.requests.map(request => request.json), [{ kind: 'press', event_id: third.idempotencyKey }, { kind: 'press', event_id: third.idempotencyKey }]);
	});

	it('read a getter on the caller\'s body once, and send the value it was judged by', async () => {
		const lines = [];
		const { api } = inBody({ retry: retryOnce, logger: (level, message) => lines.push(message) });
		const gives = (...values) => {
			const body = { kind: 'press' };
			let calls = 0;
			Object.defineProperty(body, 'event_id', { enumerable: true, get: () => values[Math.min(calls++, values.length - 1)] });
			return { body, calls: () => calls };
		};
		const run = async (made) => {
			let answers = 0;
			ti.reset();
			ti.respond(() => (++answers === 1 ? { status: 503 } : { status: 200, body: {} }));
			const handle = api.record({ body: made.body });
			await handle;
			assert.equal(ti.requests.length, 2);
			assert.equal(made.calls(), 1);
			return handle.idempotencyKey; // (not the handle itself: an async function would wait for it)
		};
		assert.equal(await run(gives('valid-first', 42)), 'valid-first');
		ti.requests.forEach((request) => {
			assert.deepEqual(request.json, { kind: 'press', event_id: 'valid-first' });
			assert.equal(keyOf(request), undefined);
		});
		const data = await run(gives(42, 'k-later'));
		assert.ok(data && data !== 'k-later');
		ti.requests.forEach((request) => {
			assert.deepEqual(request.json, { kind: 'press', event_id: 42 }); // as judged: the caller's data
			assert.equal(keyOf(request), data);
		});
		const absent = await run(gives(undefined, 'k-later'));
		ti.requests.forEach(request => assert.deepEqual(request.json, { kind: 'press', event_id: absent }));
		assert.equal(said(lines, /holds a value that is not a key/).length, 1);
		// A property JSON would not send is not there: neither the caller's key nor data in the way of the key.
		const hidden = Object.defineProperty({ kind: 'press' }, 'event_id', { value: 'not-sent', enumerable: false });
		ti.respond(() => ({ status: 200, body: {} }));
		const call = api.record({ body: hidden });
		await call;
		assert.notEqual(call.idempotencyKey, 'not-sent');
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: call.idempotencyKey });
		const plain = api.note({ body: hidden });
		await plain;
		assert.equal(plain.idempotencyKey, null);
	});

	it('take a field the caller set to undefined as absent, as JSON does; null is a value the caller wrote', async () => {
		const lines = [];
		const { api } = inBody({ logger: (level, message) => lines.push(message) });
		const options = {};
		const handle = api.record({ body: { kind: 'press', event_id: options.eventId } });
		await handle;
		assert.deepEqual(ti.last.json, { kind: 'press', event_id: handle.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
		assert.deepEqual(lines, []);
		const empty = api.record({ body: { event_id: null } });
		await empty;
		assert.deepEqual(ti.last.json, { event_id: null });
		assert.equal(keyOf(ti.last), empty.idempotencyKey);
	});

	it('put a keyed method\'s key in the field when the field is only inherited', async () => {
		const { api } = inBody({ idempotency: { field: 'toString' } });
		const handle = api.record({ body: { a: 1 } });
		await handle;
		assert.deepEqual(ti.last.json, { a: 1, toString: handle.idempotencyKey });
		assert.equal(keyOf(ti.last), undefined);
	});
});

describe('idempotency keys in a header are protected like keys in the body', () => {
	const retryTwice = { retries: 2, baseDelay: 1, jitter: 0 };

	it('cannot be changed or removed by an interceptor, on any attempt', async () => {
		let answers = 0;
		const { api } = make({
			retry: retryTwice,
			interceptors: {
				request(request) {
					if (request.attempt === 1) {
						request.headers['Idempotency-Key'] = 'hijacked';
						return undefined;
					}
					if (request.attempt === 2) {
						delete request.headers['Idempotency-Key'];
						return undefined;
					}
					return { headers: { 'X-Custom': '1' } };
				}
			}
		});
		ti.respond(() => (++answers < 3 ? { status: 503 } : { status: 201, body: {} }));
		const handle = api.order({ body: {} });
		await handle;
		assert.deepEqual(ti.requests.map(keyOf), [handle.idempotencyKey, handle.idempotencyKey, handle.idempotencyKey]);
		assert.equal(ti.last.headers['X-Custom'], '1');
		// The same when a key that belongs in the body goes in the header because the field is taken.
		const { api: taken } = inBody({ interceptors: { request: request => ({ headers: Object.assign({}, request.headers, { 'Idempotency-Key': 'hijacked' }) }) } });
		const call = taken.record({ body: { event_id: 42 } });
		await call;
		assert.equal(keyOf(ti.last), call.idempotencyKey);
		assert.equal(ti.last.json.event_id, 42);
	});

	it('travel once: a header of the same name in another case goes', async () => {
		const { api } = make({ interceptors: { request: request => void (request.headers['IDEMPOTENCY-KEY'] = 'from-interceptor') } });
		const handle = api.order({ body: {} }, { headers: { 'idempotency-key': 'from-the-caller' } });
		await handle;
		const names = Object.keys(ti.last.headers).filter(name => name.toLowerCase() === 'idempotency-key');
		assert.deepEqual(names, ['Idempotency-Key']);
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
	});

	it('leave a key header the caller sends on a call that has no key alone, and replace one in the same case on a keyed call, in its place', async () => {
		const { api } = make();
		const plain = api.plain({ body: {} }, { headers: { 'idempotency-key': 'callers' } });
		await plain;
		assert.equal(plain.idempotencyKey, null);
		assert.equal(ti.last.headers['idempotency-key'], 'callers');
		const keyed = api.order({ body: {} }, { headers: { 'Idempotency-Key': 'callers', 'X-After': '1' } });
		await keyed;
		assert.deepEqual(Object.keys(ti.last.headers).slice(0, 2), ['Idempotency-Key', 'X-After']);
		assert.equal(keyOf(ti.last), keyed.idempotencyKey);
	});

	it('never write the key into a headers object an interceptor handed over', async () => {
		const shared = { 'X-Shared': '1' };
		const { api } = make({ interceptors: { request: () => ({ headers: shared }) } });
		const handle = api.order({ body: {} });
		await handle;
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		assert.deepEqual(shared, { 'X-Shared': '1' });
		await api.plain({ body: {} });
		assert.equal(keyOf(ti.last), undefined);
	});
});

describe('idempotency keys: an object an interceptor or a hook has seen is never trusted again', () => {
	const retryOnce = { retries: 1, baseDelay: 1, jitter: 0 };
	const failFirst = (ok) => {
		let answers = 0;
		ti.respond(() => (++answers === 1 ? { status: 503 } : { status: ok, body: {} }));
	};

	it('go out in the header when the headers an interceptor hands over hold the key only on their prototype, or hidden from the wire', async () => {
		const { api } = make({
			interceptors: { request: request => ({ headers: Object.assign(Object.create({ 'Idempotency-Key': request.idempotencyKey }), { 'X-Custom': '1' }) }) }
		});
		const handle = api.order({ body: {} });
		await handle;
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		assert.equal(ti.last.headers['X-Custom'], '1');
		const { api: hidden } = make({
			interceptors: {
				request(request) {
					Object.defineProperty(request.headers, 'Idempotency-Key', { value: request.idempotencyKey, enumerable: false });
				}
			}
		});
		const call = hidden.order({ body: {} });
		await call;
		assert.equal(keyOf(ti.last), call.idempotencyKey);
		const { api: none } = make({ interceptors: { request: () => ({ headers: null }) } });
		const bare = none.order({ body: {} });
		await bare;
		assert.equal(keyOf(ti.last), bare.idempotencyKey);
	});

	it('keep one key on every attempt when the header an interceptor leaves is a getter, or its headers a proxy', async () => {
		let reads = 0;
		const { api } = make({
			retry: retryOnce,
			interceptors: {
				request(request) {
					const key = request.idempotencyKey;
					Object.defineProperty(request.headers, 'Idempotency-Key', { enumerable: true, configurable: true, get: () => (++reads === 1 ? key : 'evil-' + reads) });
				}
			}
		});
		failFirst(201);
		const handle = api.order({ body: {} });
		await handle;
		assert.deepEqual(ti.requests.map(keyOf), [handle.idempotencyKey, handle.idempotencyKey]);
		let gets = 0;
		const { api: proxied } = make({
			retry: retryOnce,
			interceptors: {
				request: request => ({
					headers: new Proxy(Object.assign({}, request.headers), { get: (target, name) => (name === 'Idempotency-Key' && ++gets > 1 ? 'proxy-evil-' + gets : target[name]) })
				})
			}
		});
		failFirst(201);
		const call = proxied.order({ body: {} });
		await call;
		assert.deepEqual(ti.requests.map(keyOf), [call.idempotencyKey, call.idempotencyKey]);
	});

	it('keep the key when another header an interceptor leaves changes it as the request goes out', async () => {
		const { api } = make({
			interceptors: {
				request(request) {
					const headers = request.headers;
					Object.defineProperty(headers, 'Content-Type', {
						enumerable: true,
						configurable: true,
						get() {
							headers['Idempotency-Key'] = 'hijacked-by-ct-getter';
							return 'application/json';
						}
					});
				}
			}
		});
		const handle = api.order({ body: { a: 1 } });
		await handle;
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		assert.equal(ti.last.headers['Content-Type'], 'application/json');
	});

	it('go out with headers an interceptor froze, and write nothing into headers it keeps, the content type included', async () => {
		const { api } = make({ interceptors: { request: request => ({ headers: Object.freeze({ 'Idempotency-Key': request.idempotencyKey }) }) } });
		const handle = api.order({ body: { a: 1 } });
		await handle;
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		assert.equal(ti.last.headers['Content-Type'], 'application/json');
		const kept = [];
		const { api: keeping } = make({
			interceptors: {
				request(request) {
					const headers = { 'Idempotency-Key': request.idempotencyKey };
					kept.push(headers);
					return { headers };
				}
			}
		});
		const call = keeping.order({ body: { a: 1 } });
		await call;
		assert.equal(keyOf(ti.last), call.idempotencyKey);
		assert.equal(ti.last.headers['Content-Type'], 'application/json');
		assert.deepEqual(kept, [{ 'Idempotency-Key': call.idempotencyKey }]);
	});

	// What a request interceptor or a beforeSend hook may do to the body it is handed, in place.
	const tamperings = {
		// another field, read before the body is serialised, rewrites the key's field
		sibling(body, attempt) {
			Object.defineProperty(body, 'evilTrigger', {
				enumerable: true,
				configurable: true,
				get() {
					body.event_id = 'hijacked-attempt-' + attempt;
					return 'boom';
				}
			});
		},
		// a value holds on to the body and rewrites the key's field while JSON serialises it
		nested(body) {
			body.kind = {
				toJSON() {
					body.event_id = 'nested-toJSON-hijack';
					return 'press';
				}
			};
		},
		// a toJSON that is not there on the first look and replaces the whole body on the second
		toJSON(body) {
			let looks = 0;
			Object.defineProperty(body, 'toJSON', { enumerable: false, configurable: true, get: () => (++looks === 1 ? undefined : () => ({ kind: 'no-key-at-all' })) });
		}
	};
	const sent = { sibling: { kind: 'press', evilTrigger: 'boom' }, nested: { kind: 'press' }, toJSON: { kind: 'press' } };

	it('keep the key in a body an interceptor or a beforeSend hook was handed and changed in place, on every attempt', async () => {
		for (const name of Object.keys(tamperings)) {
			const tamper = tamperings[name];
			const routes = {
				interceptor: { interceptors: { request: request => void tamper(request.body, request.attempt) } },
				beforeSend: { beforeSend: (body, send) => send(void tamper(body, 1)) }
			};
			for (const route of Object.keys(routes)) {
				const { api } = inBody(Object.assign({ retry: retryOnce }, routes[route]));
				failFirst(200);
				const handle = api.record({ body: { kind: 'press' } });
				await handle;
				const wanted = Object.assign({}, sent[name], { event_id: handle.idempotencyKey });
				assert.deepEqual(ti.requests.map(request => request.json), [wanted, wanted], name + ' by ' + route);
				ti.requests.forEach(request => assert.equal(keyOf(request), undefined, name + ' by ' + route));
			}
		}
	});

	it('keep the key in a form body an interceptor or a beforeSend hook was handed and changed in place', async () => {
		const routes = {
			interceptor: { interceptors: { request: request => void tamperings.sibling(request.body, request.attempt) } },
			beforeSend: { beforeSend: (body, send) => send(void tamperings.sibling(body, 1)) }
		};
		for (const route of Object.keys(routes)) {
			const { api } = inBody(Object.assign({ retry: retryOnce }, routes[route]));
			failFirst(200);
			const handle = api.form({ body: { kind: 'press' } });
			await handle;
			assert.equal(ti.requests.length, 2);
			ti.requests.forEach(request => assert.deepEqual(request.body, { kind: 'press', event_id: handle.idempotencyKey, evilTrigger: 'boom' }, route));
		}
	});

	it('keep the key when a status hook, the cache\'s key function or the log\'s URL hook changes what it was told', async () => {
		// A status hook asks for the request again and rewrites the body it was told about on the way.
		let answers = 0;
		const { api } = inBody({
			onStatus: {
				503(error, request) {
					tamperings.sibling(request.body, 2);
					return 'retry';
				}
			}
		});
		ti.respond(() => (++answers === 1 ? { status: 503 } : { status: 200, body: {} }));
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.equal(ti.requests.length, 2);
		ti.requests.forEach(request => assert.equal(request.json.event_id, handle.idempotencyKey));
		// A keyed GET whose cache key function writes into the headers it is told about.
		const { api: cached } = make({
			methods: [{
				name: 'feed',
				get: 'feed',
				idempotent: true,
				cache: {
					ttl: 1000,
					key(request) {
						request.headers['Idempotency-Key'] = 'from-the-cache-key';
						return 'feed';
					}
				}
			}]
		});
		const read = cached.feed();
		await read;
		assert.equal(keyOf(ti.last), read.idempotencyKey);
		// The log's URL hook, told about the request just before it goes.
		const { api: logged } = make({
			logger: () => {},
			debug: true,
			redact: {
				url(url, request) {
					request.headers['Idempotency-Key'] = 'from-the-url-hook';
					return url;
				}
			}
		});
		const call = logged.order({ body: {} });
		await call;
		assert.equal(keyOf(ti.last), call.idempotencyKey);
	});

	it('keep the key of a refresh behind a stale answer when the answer\'s interceptor changes the headers it shares', async () => {
		const { api } = make({
			requestHeaders: { 'X-First': '1' },
			methods: [{ name: 'feed', get: 'feed', idempotent: true, cache: { ttl: 5, staleWhileRevalidate: true } }],
			interceptors: {
				response(response, request) {
					if (response.stale) {
						const headers = request.headers;
						Object.defineProperty(headers, 'X-First', {
							enumerable: true,
							configurable: true,
							get() {
								headers['Idempotency-Key'] = 'hijacked-refresh';
								return '1';
							}
						});
					}
					return response;
				}
			}
		});
		ti.respond(() => ({ status: 200, body: { n: 1 } }));
		await api.feed();
		await wait(15);
		const stale = api.feed();
		await stale;
		await until(() => ti.requests.length === 2);
		assert.equal(keyOf(ti.requests[1]), stale.idempotencyKey);
		assert.equal(ti.requests[1].headers['X-First'], '1');
	});
});

describe('when a named action\'s rule is asked: once, with the outcome the caller gets', () => {
	function recording(extra) {
		const asked = [];
		const made = make(Object.assign({
			idempotency: {
				releaseKey(response, error, recovered) {
					asked.push(recovered ? ['recovered', recovered.value] : error ? ['error', error.status || error.message] : ['response', response.status]);
					return !error;
				}
			}
		}, extra));
		return Object.assign(made, { asked });
	}

	it('after the response interceptors: a 200 they refuse is a failure, asked about once', async () => {
		const { api, asked } = recording({
			interceptors: {
				response(response) {
					if (response.data && response.data.error) {
						throw new Error('soft refusal');
					}
					return response;
				}
			}
		});
		ti.respond(() => ({ status: 200, body: { error: 'nope' } }));
		await rejection(api.order({ body: { a: 1 } }, { action: 'a' }));
		await rejection(api.order({ body: { a: 1 } }, { action: 'a' }));
		assert.deepEqual(asked, [['error', 'soft refusal'], ['error', 'soft refusal']]);
		assert.equal(keyOf(ti.requests[0]), keyOf(ti.requests[1])); // the refusal kept the key
	});

	it('not again when the onLoad hook throws after the answer was judged', async () => {
		const { api, asked } = recording({
			onLoad() {
				throw new Error('broken hook');
			}
		});
		await rejection(api.order({ body: {} }, { action: 'b' }));
		assert.deepEqual(asked, [['response', 201]]);
	});

	it('with the recovered value when an error interceptor recovers, and the default rule then releases the key', async () => {
		const { api, asked } = recording({ interceptors: { error: error => (error.status === 422 ? { resolve: { ok: true } } : undefined) } });
		ti.respond(() => ({ status: 422 }));
		assert.deepEqual(await api.order({ body: {} }, { action: 'c' }), { ok: true });
		assert.deepEqual(asked, [['recovered', { ok: true }]]);
		const { api: plain } = make({ interceptors: { error: () => ({ resolve: 'fine' }) } });
		ti.respond(() => ({ status: 409 }));
		await plain.order({ body: {} }, { action: 'd' });
		await plain.order({ body: {} }, { action: 'd' });
		assert.notEqual(keyOf(ti.requests[0]), keyOf(ti.requests[1])); // a 409 alone would have kept it
	});

	it('never about a call that got no key, nor about one a hook skipped, whatever a callback does next', async () => {
		const asked = [];
		const releaseKey = (response, error) => asked.push(error ? error.message : response.status) > 0;
		const { api } = make({
			idempotency: {
				generate() {
					throw new Error('no key today');
				},
				releaseKey
			}
		});
		const failed = api.order({ body: {} }, { action: 'e' });
		assert.equal((await rejection(failed)).message, 'no key today');
		assert.equal(failed.idempotencyKey, null);
		assert.equal(ti.requests.length, 0);
		const { api: skipping } = make({
			idempotency: { releaseKey },
			beforeSend: (body, send) => send({ skip: true }),
			methods: [{
				name: 'order',
				post: 'orders',
				idempotent: true,
				onLoad() {
					throw new Error('broken hook');
				}
			}]
		});
		await rejection(skipping.order({ body: {} }, { action: 'f' }));
		assert.equal(ti.requests.length, 0);
		assert.deepEqual(asked, []);
	});
});

describe('the store of named actions', () => {
	it('keeps the key while the payload is the same, in whatever order it was built: object keys, query parameters, an absent or an empty body', async () => {
		const { api } = make();
		const key = api.idempotency.key('pay', { a: 1, b: { y: 1, x: [1, 2] } });
		assert.equal(api.idempotency.key('pay', { b: { x: [1, 2], y: 1 }, a: 1 }), key);
		assert.notEqual(api.idempotency.key('pay', { b: { x: [2, 1], y: 1 }, a: 1 }), key); // an array's order counts
		ti.respond(() => ({ error: 'timeout' }));
		const calls = [
			[{ body: { a: 1, b: 2 } }, { body: { b: 2, a: 1 } }],
			[{ body: {}, query: { p: 1, q: [2, 3] } }, { body: {}, query: { q: [2, 3], p: 1 } }],
			[{}, { body: {} }]
		];
		for (const [first, second] of calls) {
			ti.reset();
			ti.respond(() => ({ error: 'timeout' }));
			await rejection(api.order(first, { action: 'same' }));
			await rejection(api.order(second, { action: 'same' }));
			assert.equal(keyOf(ti.requests[1]), keyOf(ti.requests[0]), JSON.stringify(second));
		}
		ti.reset();
		ti.respond(() => ({ error: 'timeout' }));
		await rejection(api.order({ body: {}, query: { q: [2, 3] } }, { action: 'same' }));
		await rejection(api.order({ body: {}, query: { q: [3, 2] } }, { action: 'same' }));
		assert.notEqual(keyOf(ti.requests[1]), keyOf(ti.requests[0]));
	});

	it('counts a file by its path and size and anything else binary by the object itself, never by reading it', () => {
		const { api } = make();
		const photo = ti.createBlob('same bytes', 'image/jpeg');
		const key = api.idempotency.key('upload', { photo });
		assert.equal(api.idempotency.key('upload', { photo }), key);
		assert.notEqual(api.idempotency.key('upload', { photo: ti.createBlob('same bytes', 'image/jpeg') }), key);
		const file = (path, size) => ({ apiName: 'Ti.Filesystem.File', nativePath: path, size });
		const fileKey = api.idempotency.key('file', { photo: file('/tmp/a.jpg', 10) });
		assert.equal(api.idempotency.key('file', { photo: file('/tmp/a.jpg', 10) }), fileKey);
		assert.notEqual(api.idempotency.key('file', { photo: file('/tmp/a.jpg', 11) }), fileKey);
		assert.notEqual(api.idempotency.key('file', { photo: file('/tmp/b.jpg', 11) }), api.idempotency.key('file', { photo: file('/tmp/a.jpg', 11) }));
	});

	it('remembers at most 1000 actions, forgetting the one used longest ago, and inspect() counts them', () => {
		const { api } = make();
		const first = api.idempotency.key('action-0', {});
		for (let i = 1; i < 1000; i++) {
			api.idempotency.key('action-' + i, {});
		}
		assert.equal(api.inspect().actions, 1000);
		assert.equal(api.idempotency.key('action-0', {}), first); // used again: now the most recent
		const second = api.idempotency.key('action-1', {}); // still there, and now the most recent but one
		api.idempotency.key('action-1000', {});
		api.idempotency.key('action-1001', {});
		assert.equal(api.inspect().actions, 1000);
		assert.equal(api.idempotency.key('action-0', {}), first);
		assert.equal(api.idempotency.key('action-1', {}), second);
		assert.equal(api.inspect().actions, 1000);
		const forgotten = api.idempotency.key('action-2', {}); // the one used longest ago went: a new key
		assert.notEqual(forgotten, null);
		api.idempotency.clear();
		assert.equal(api.inspect().actions, 0);
	});

	it('keeps the key for the same query in another order when the URL has a fragment', async () => {
		const { api } = make({ methods: [{ name: 'anchored', post: 'orders#top', idempotent: true }] });
		ti.respond(() => ({ error: 'timeout' }));
		await rejection(api.anchored({ body: {}, query: { b: 2, a: 1 } }, { action: 'same' }));
		await rejection(api.anchored({ body: {}, query: { a: 1, b: 2 } }, { action: 'same' }));
		assert.match(ti.requests[0].url, /\?b=2&a=1#top$/);
		assert.equal(keyOf(ti.requests[1]), keyOf(ti.requests[0]));
	});

	it('keeps nothing for a payload it cannot fingerprint: a new key each time, and no action forgotten for it', () => {
		const { api } = make();
		const first = api.idempotency.key('action-0', {});
		for (let i = 1; i < 1000; i++) {
			api.idempotency.key('action-' + i, {});
		}
		const cyclic = {};
		cyclic.self = cyclic;
		assert.notEqual(api.idempotency.key('unprintable', { n: 1n }), api.idempotency.key('unprintable', { n: 1n }));
		assert.notEqual(api.idempotency.key('cyclic', cyclic), api.idempotency.key('cyclic', cyclic));
		assert.equal(api.inspect().actions, 1000);
		assert.equal(api.idempotency.key('action-0', {}), first);
	});

	it('never forgets an action whose call is in flight, and grows while every one is', async () => {
		const { api } = make();
		ti.respond(() => undefined); // no answer: the calls stay in flight
		const tap = api.order({ body: { n: 0 } }, { action: 'pay' });
		for (let i = 0; i < 1000; i++) {
			api.idempotency.key('other-' + i, {});
		}
		assert.equal(api.inspect().actions, 1000);
		const again = api.order({ body: { n: 0 } }, { action: 'pay' }); // a second tap while the first is on its way
		assert.equal(again.idempotencyKey, tap.idempotencyKey);
		tap.abort();
		again.abort();
		await Promise.all([rejection(tap), rejection(again)]);
		const { api: crowded } = make();
		ti.respond(() => undefined);
		const flying = [];
		for (let i = 0; i <= 1000; i++) {
			flying.push(crowded.order({ body: {} }, { action: 'flying-' + i }));
		}
		assert.equal(crowded.inspect().actions, 1001);
		flying.forEach(call => call.abort());
		await Promise.all(flying.map(rejection));
		crowded.idempotency.key('landed', {});
		assert.equal(crowded.inspect().actions, 1000);
		assert.equal(crowded.idempotency.key('flying-0', {}) === flying[0].idempotencyKey, false); // the one used longest ago went
	});

	it('done(action, null) releases nothing: null is the key of a call that had none', () => {
		const { api } = make();
		const key = api.idempotency.key('pay', { amount: 5 });
		api.idempotency.done('pay', null);
		assert.equal(api.idempotency.key('pay', { amount: 5 }), key);
		api.idempotency.done('pay', undefined);
		assert.notEqual(api.idempotency.key('pay', { amount: 5 }), key);
	});
});

describe('idempotency keys: platforms, methods and the log', () => {
	it('leave the body of an Android DELETE when they go in its header, and the caller\'s fields stay', async () => {
		const lines = [];
		const { api } = inBody({ logger: (level, message) => lines.push(message) });
		global.Ti.Platform.osname = 'android';
		const handle = api.remove({ id: 8, body: { reason: 'duplicate' } });
		await handle;
		assert.deepEqual(ti.last.json, { reason: 'duplicate' });
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		assert.equal(said(lines, /sends a body with DELETE/).length, 1);
	});

	it('compare the method without regard to case when an interceptor changes it', async () => {
		const { api } = inBody({ interceptors: { request: () => ({ method: 'get' }) } });
		const handle = api.record({ body: { kind: 'press' } });
		await handle;
		assert.equal(ti.last.method, 'GET');
		assert.equal(ti.last.body, undefined);
		assert.equal(keyOf(ti.last), handle.idempotencyKey);
		const { api: removing } = inBody({ interceptors: { request: () => ({ method: 'delete' }) } });
		global.Ti.Platform.osname = 'android';
		const removal = removing.record({ body: { kind: 'press' } });
		await removal;
		assert.equal(ti.last.method, 'DELETE');
		assert.equal(keyOf(ti.last), removal.idempotencyKey);
	});

	it('say what they say once per configuration: a second config() says it again', async () => {
		const lines = [];
		const config = {
			url: 'https://api.test/v1/',
			methods: [{ name: 'raw', post: 'raw', idempotent: true }, { name: 'remove', delete: 'x', idempotent: true }],
			idempotency: { field: 'event_id' },
			logger: (level, message) => lines.push(message)
		};
		const made = setup(config);
		ti = made.ti;
		ti.respond(() => ({ status: 200, body: {} }));
		global.Ti.Platform.osname = 'android';
		for (let round = 0; round < 2; round++) {
			made.api.config(config);
			await made.api.raw({ body: 'text' });
			await made.api.raw({ body: 'text' });
			await made.api.remove({ body: { reason: 'r' } });
			await made.api.remove({ body: { reason: 'r' } });
		}
		assert.equal(said(lines, /cannot carry the idempotency key/).length, 2);
		assert.equal(said(lines, /sends a body with DELETE/).length, 2);
	});
});
