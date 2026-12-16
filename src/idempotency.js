'use strict';

const { isFunction, isBinary } = require('./util');

/**
 * How many named actions an instance remembers; past it, the one used longest ago is forgotten, unless a call of
 * it is still in flight.
 */
const MAX_ACTIONS = 1000;

/**
 * Idempotency keys per logical action.
 *
 * One call is one action: it gets one key, and every automatic retry of that call reuses it. When the *user*
 * repeats an action (taps Retry after a timeout with the form unchanged) the app wants the same key again;
 * naming the action does that:
 *
 *   api.createOrder({ body }, { action: 'checkout' })    // same body -> same key until it succeeds
 *
 * or by hand:
 *
 *   const key = api.idempotency.key('checkout', body);
 *   api.createOrder({ body }, { idempotencyKey: key }).then(() => api.idempotency.done('checkout', key));
 *
 * A changed payload gets a new key. Keys live in memory only, and of each action only a digest of its payload
 * is kept, never the payload.
 */
function createKeys(generate, busy) {
	const actions = new Map(); // action -> { print, key }, the one used longest ago first

	/**
	 * Past the bound, the actions used longest ago go, except `kept` (the one just used) and one whose call is
	 * still in flight: repeating it while its first call is on its way must find the same key. While every one is
	 * in flight, the store grows.
	 */
	function trim(kept) {
		const flying = busy ? busy() : null;
		const names = actions.keys();
		for (let next = names.next(); actions.size > MAX_ACTIONS && !next.done; next = names.next()) {
			if (next.value !== kept && !(flying && flying.has(next.value))) {
				actions.delete(next.value);
			}
		}
	}

	return {
		/**
		 * The key for `action` with this payload: the previous one while the payload is unchanged. A payload that
		 * cannot be fingerprinted (a cycle, a BigInt) gets a new key every time and is not kept.
		 */
		key(action, payload) {
			const name = String(action);
			const print = fingerprint(payload);
			const current = actions.get(name);
			actions.delete(name); // used now: it goes to the end
			if (current && print !== null && current.print === print) {
				actions.set(name, current);
				return current.key;
			}
			const key = generate();
			if (print !== null) {
				actions.set(name, { print, key });
				if (actions.size > MAX_ACTIONS) {
					trim(name);
				}
			}
			return key;
		},
		/**
		 * The action reached a final answer: the next one gets a new key. With `key`, only while that is still the
		 * action's key, so a slow answer to an earlier payload leaves a newer one's key alone; `null` (a call that
		 * had no key) matches nothing.
		 */
		done(action, key) {
			const name = String(action);
			const current = actions.get(name);
			if (current && (key === undefined || current.key === key)) {
				actions.delete(name);
			}
		},
		/** A new key that belongs to no action. */
		generate() {
			return generate();
		},
		clear() {
			actions.clear();
		},
		/** How many actions hold a key. */
		get size() {
			return actions.size;
		}
	};
}

/**
 * A digest of the payload in a canonical form, so that only a change of what is sent makes a new key: object
 * keys in sorted order (the order a payload was built in does not matter, nested or not), `undefined`, functions
 * and symbols left out as JSON leaves them out (and null in an array), `toJSON` honoured. A file, a blob or a
 * buffer counts by what identifies it without reading it (see writeBinary). null: the payload cannot be printed
 * (a cycle, a BigInt), so it never matches and every call gets a new key.
 */
function fingerprint(payload) {
	const hash = createHash();
	try {
		writeValue(hash, prepare('', payload), []);
	} catch (error) {
		return null;
	}
	return hash.digest();
}

/** A value as JSON sees it: what its `toJSON` returns, a boxed primitive unboxed. */
function prepare(name, input) {
	let value = input;
	if (value !== null && typeof value === 'object' && isFunction(value.toJSON) && !isBinary(value)) {
		value = value.toJSON(name);
	}
	if (value instanceof Number || value instanceof String || value instanceof Boolean) {
		value = value.valueOf();
	}
	return value;
}

/** What JSON leaves out of an object (and writes as null in an array). */
function skipped(value) {
	return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/** Writes the value in a form that cannot be ambiguous: every string with its length, every kind with its tag. */
function writeValue(hash, value, ancestors) {
	switch (typeof value) {
		case 'string':
			hash.add('"' + value.length + ':' + value);
			return;
		case 'number':
			hash.add(isFinite(value) ? 'n' + value + ';' : 'z'); // JSON writes NaN and Infinity as null
			return;
		case 'boolean':
			hash.add(value ? 't' : 'f');
			return;
		case 'object':
			break;
		case 'bigint':
			throw new TypeError('JSON cannot send a BigInt');
		default:
			hash.add('z'); // undefined, a function or a symbol where JSON writes null
			return;
	}
	if (value === null) {
		hash.add('z');
		return;
	}
	if (isBinary(value)) {
		writeBinary(hash, value);
		return;
	}
	if (ancestors.indexOf(value) !== -1) {
		throw new TypeError('a cycle');
	}
	ancestors.push(value);
	if (Array.isArray(value)) {
		hash.add('[');
		for (let i = 0; i < value.length; i++) {
			writeValue(hash, prepare(String(i), value[i]), ancestors);
		}
		hash.add(']');
	} else {
		const names = Object.keys(value).sort();
		hash.add('{');
		for (let i = 0; i < names.length; i++) {
			const item = prepare(names[i], value[names[i]]);
			if (!skipped(item)) {
				hash.add('"' + names[i].length + ':' + names[i]);
				writeValue(hash, item, ancestors);
			}
		}
		hash.add('}');
	}
	ancestors.pop();
}

const identities = typeof WeakMap === 'function' ? new WeakMap() : null;
let nextIdentity = 0;

/**
 * A file, a blob or a buffer is not read: a file counts by its path and size, a blob read from a file likewise,
 * and a blob or a buffer held only in memory by the object itself (the same object again is the same payload,
 * another one is a new payload, whatever it holds). A file changed in place to the same size is not noticed.
 */
function writeBinary(hash, value) {
	const path = typeof value.nativePath === 'string' && value.nativePath !== '' ? value.nativePath : null;
	const size = value.apiName === 'Ti.Filesystem.File' ? value.size : value.length;
	let mark = 'b"' + value.apiName.length + ':' + value.apiName + (typeof size === 'number' ? 'n' + size + ';' : 'z');
	if (path !== null) {
		mark += 'p"' + path.length + ':' + path;
	} else if (identities) {
		if (!identities.has(value)) {
			identities.set(value, ++nextIdentity);
		}
		mark += 'o' + identities.get(value) + ';';
	} else {
		throw new TypeError('no way to tell this object from another');
	}
	hash.add(mark);
}

/**
 * Two independent 32-bit hashes of everything added, and its length: a digest of about twenty characters. What
 * is added is buffered and hashed in pieces, so a large payload is never held as one string.
 */
function createHash() {
	let a = 0x811c9dc5;
	let b = 0x9747b28c;
	let length = 0;
	let buffer = '';
	function flush() {
		const text = buffer;
		buffer = '';
		for (let i = 0; i < text.length; i++) {
			const code = text.charCodeAt(i);
			a = Math.imul(a ^ code, 0x01000193); // FNV-1a
			b = Math.imul(b ^ code, 0x5bd1e995);
			b ^= b >>> 15;
		}
		length += text.length;
	}
	return {
		add(text) {
			buffer += text;
			if (buffer.length > 65536) {
				flush();
			}
		},
		digest() {
			flush();
			return length.toString(36) + '.' + (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
		}
	};
}

module.exports = { createKeys, fingerprint, MAX_ACTIONS };
