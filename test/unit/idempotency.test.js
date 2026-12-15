'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, rejection, wait } = require('../helpers/setup');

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
