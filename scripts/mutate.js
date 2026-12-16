#!/usr/bin/env node
'use strict';

/**
 * Mutation check: breaks one safety-relevant line of the sources at a time and runs the suite against it.
 * Every mutation must make at least one test fail; one that survives is a hole in the tests.
 *
 *   npm run mutate              all mutations, several at a time (a few minutes)
 *   npm run mutate -- retry     only those whose name contains "retry"
 *
 * Each mutation is [name, file, text to find, replacement]. A text that is no longer in the file is reported
 * as "pattern not found": the mutation has to be brought up to date with the code.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const root = path.join(__dirname, '..');

const MUTATIONS = [
	// ---- what may be sent again
	['retry: any method is repeatable', 'src/retry.js', 'return policy.methods.indexOf(request.method) !== -1;', 'return true;'],
	['retry: a per-call retry makes the request repeatable', 'src/client.js', 'endpointRetry: ctx.endpoint.repeatable,', 'endpointRetry: ctx.endpoint.repeatable || ctx.options.retry !== undefined,'],
	['retry: Retry-After ignored', 'src/retry.js', 'if (policy.retryAfter && error && error.retryAfter != null) {', 'if (false) {'],
	['retry: a new idempotency key per attempt', 'src/client.js', 'ctx.attempt++;\n\t\ttry {', 'ctx.attempt++;\n\t\tif (ctx.idempotencyKey) {\n\t\t\tctx.idempotencyKey = state.keys.generate();\n\t\t}\n\t\ttry {'],
	['idempotency: a key carried in the body is also sent as a header', 'src/client.js', 'if (ctx.idempotencyKey && !ctx.keyField) {', 'if (ctx.idempotencyKey) {'],
	['idempotency: the key the caller put in the body is replaced', 'src/client.js', '} else if (own) {', '} else if (false) {'],
	['idempotency: the body key goes into the caller\'s own object', 'src/client.js', 'const copy = {};\n\t\tlet placed', 'const copy = body || {};\n\t\tlet placed'],
	['idempotency: a body replaced by a hook loses the key', 'src/client.js', 'const body = ctx.body === ctx.keyBody && holdsKey(ctx.body, field, key) ? ctx.body : rewrite(ctx.body, field, key);', 'const body = ctx.body || {};'],
	['idempotency: a hook or an interceptor can change the key', 'src/client.js', 'const body = ctx.body === ctx.keyBody && holdsKey(ctx.body, field, key) ? ctx.body :', 'const body = ctx.body && ctx.body[field] != null ? ctx.body :'],
	['idempotency: a body that cannot take the key sends none', 'src/client.js', 'if (!carries(ctx.body)) {\n\t\t\tputKeyHeader(ctx, header, key);', 'if (!carries(ctx.body)) {\n\t\t\t'],
	['idempotency: a call turned into a GET or a HEAD loses its key', 'src/client.js', "if (method === 'GET' || method === 'HEAD') {\n\t\t\tputKeyHeader(ctx, header, key);", "if (method === 'GET' || method === 'HEAD') {\n\t\t\t"],
	['idempotency: a key in a body Android drops is lost', 'src/client.js', 'if (!dropsBody(method) || overrideHeader(ctx, body)) {', 'if (true) {'],
	['idempotency: methodOverride decided without the key in the body', 'src/client.js', 'if (!dropsBody(method) || overrideHeader(ctx, body)) {', 'if (!dropsBody(method) || overrideHeader(ctx)) {'],
	['idempotency: any object carries the field (review break 4)', 'src/client.js', 'return body === undefined || (isPlainObject(body) && !isFunction(body.toJSON));', "return typeof body !== 'string';"],
	['idempotency: a multipart body loses its key field', 'src/client.js', 'return body === undefined || (isPlainObject(body) && !isFunction(body.toJSON));', 'return body === undefined || (isPlainObject(body) && !isFunction(body.toJSON) && !hasBinary(body));'],
	['idempotency: a body with toJSON carries the field', 'src/client.js', 'return body === undefined || (isPlainObject(body) && !isFunction(body.toJSON));', 'return body === undefined || isPlainObject(body);'],
	['idempotency: the method\'s own header is ignored in the fallback (review break 5)', 'src/client.js', 'const header = ctx.endpoint.keyHeader || state.idempotency.header;\n\t\tif (!field) {', 'const header = state.idempotency.header;\n\t\tif (!field) {'],
	['idempotency: the fallback to the header is not said (review break 3)', 'src/client.js', "logger().always(ctx.endpoint.name + ': ' + KEY_IN_HEADER[reason]", "(() => {})(ctx.endpoint.name + ': ' + KEY_IN_HEADER[reason]"],
	['idempotency: a key of the caller\'s own keys only idempotent methods (review break 1)', 'src/client.js', 'const own = endpoint.idempotent !== false && isKey(value)', 'const own = endpoint.idempotent === true && isKey(value)'],
	['idempotency: a HEAD takes its key from the body (review break 2)', 'src/client.js', "const bodied = ctx.method !== 'GET' && ctx.method !== 'HEAD';", "const bodied = ctx.method !== 'GET';"],
	['idempotency: a non-string value in the field is the key', 'src/client.js', 'isKey(value) ? value : null;', 'value != null ? String(value) : null;'],
	['idempotency: an inherited property is the caller\'s (review 2, minor 7)', 'src/client.js', "\t\tconst descriptor = Object.getOwnPropertyDescriptor(body, field);\n\t\tif (!descriptor || !descriptor.enumerable) {\n\t\t\treturn undefined;\n\t\t}\n\t\treturn has(descriptor, 'value') ? descriptor.value : body[field];", '\t\treturn body[field];'],
	['idempotency: a value that is not a key is overwritten', 'src/client.js', '} else if (value !== undefined && !isKey(value)) {', '} else if (false) {'],
	['idempotency: a key passed to a method that is not idempotent goes in the header', 'src/client.js', 'const field = !bodied ? null :', 'const field = !bodied || endpoint.idempotent === false ? null :'],
	['idempotency: a call with no key warns about the body', 'src/client.js', 'if (ctx.idempotencyKey && field) {\n\t\t\tif (!plain) {', 'if (field) {\n\t\t\tif (!plain) {'],
	['idempotency: the default rule releases a 409', 'src/client.js', '&& error.status !== 409\n', '\n'],
	['idempotency: idempotent: {} switches the method to the header', 'src/index.js', 'return named(idempotent.header) ? null : undefined;', 'return null;'],
	['idempotency: a body action is not released by a 422 (review break 6)', 'src/client.js', 'if (!ctx.action || ctx.keyAsked || ctx.background) {', 'if (!ctx.action || ctx.keyAsked || ctx.background || ctx.keyField) {'],
	['idempotency: an action\'s key ignores the method and the URL', 'src/client.js', 'state.keys.key(options.action, {\n\t\t\t\t\tmethod: ctx.method,\n\t\t\t\t\turl: sortedQuery(ctx.url),\n', 'state.keys.key(options.action, {\n'],
	['idempotency: a slow answer releases a newer payload\'s key', 'src/idempotency.js', 'if (current && (key === undefined || current.key === key)) {', 'if (current) {'],
	['idempotency: a method\'s releaseKey is ignored', 'src/client.js', 'const rule = ctx.endpoint.releaseKey || state.idempotency.releaseKey || definiteAnswer;', 'const rule = state.idempotency.releaseKey || definiteAnswer;'],
	['idempotency: the configuration\'s releaseKey is ignored', 'src/client.js', 'const rule = ctx.endpoint.releaseKey || state.idempotency.releaseKey || definiteAnswer;', 'const rule = ctx.endpoint.releaseKey || definiteAnswer;'],
	['idempotency: a releaseKey that throws releases the key', 'src/client.js', "} catch (thrown) {\n\t\t\tlogger().always('releaseKey for '", "} catch (thrown) {\n\t\t\trelease = true;\n\t\t\tlogger().always('releaseKey for '"],
	// ---- review 2: what the field holds is read once, as JSON sends it
	['idempotency: a body handed over whose field JSON leaves out is trusted (review 2, major 1a)', 'src/client.js', 'const body = ctx.body === ctx.keyBody && holdsKey(ctx.body, field, key) ? ctx.body :', 'const body = isObject(ctx.body) && has(Object.getOwnPropertyDescriptor(ctx.body, field) || {}, \'value\') && ctx.body[field] === key ? ctx.body :'],
	['idempotency: a body handed over whose field is a getter that gave the key once is trusted (review 2, major 1b)', 'src/client.js', 'const body = ctx.body === ctx.keyBody && holdsKey(ctx.body, field, key) ? ctx.body :', 'const body = isObject(ctx.body) && ctx.body[field] === key ? ctx.body :'],
	['idempotency: a body handed over is trusted without a copy, a proxy included', 'src/client.js', 'const body = ctx.body === ctx.keyBody && holdsKey(', 'const body = holdsKey('],
	['idempotency: the caller\'s field is read again after it was judged (review 2, major 1c)', 'src/client.js', '\t\t\tctx.body = rewrite(ctx.body, field, value, value === undefined);\n', ''],
	['idempotency: a field JSON leaves out is the caller\'s key', 'src/client.js', 'if (!descriptor || !descriptor.enumerable) {\n\t\t\treturn undefined;', 'if (!descriptor) {\n\t\t\treturn undefined;'],
	['idempotency: a field that is undefined (or absent) is taken (review 2, major 2)', 'src/client.js', '} else if (value !== undefined && !isKey(value)) {', '} else if (!isKey(value)) {'],
	// ---- review 2: the rule is asked once, with the outcome the caller gets
	['idempotency: releaseKey is asked before the response interceptors (review 2, major 3)', 'src/client.js', "const chain = interceptorsFor(ctx, 'response');\n\t\tif (!chain) {\n\t\t\treleaseKey(ctx, response, null);", "releaseKey(ctx, response, null);\n\t\tconst chain = interceptorsFor(ctx, 'response');\n\t\tif (!chain) {"],
	['idempotency: a call an error interceptor recovered is not asked about (review 2, major 3)', 'src/client.js', '\t\t\t\treleaseKey(ctx, null, null, { value: result.resolve });\n', ''],
	['idempotency: the rule is asked again when a callback throws (review 2, major 3)', 'src/client.js', 'if (!ctx.action || ctx.keyAsked || ctx.background) {', 'if (!ctx.action || ctx.background) {'],
	// ---- review 2: a key in the header is protected like one in the body
	['idempotency: an interceptor can change or remove a key in the header (review 2, major 4)', 'src/client.js', 'if (!field) {\n\t\t\tputKeyHeader(ctx, header, key);\n\t\t\treturn;\n\t\t}', 'if (!field) {\n\t\t\treturn;\n\t\t}'],
	['idempotency: another spelling of the key header is sent beside it (review 2, major 4)', 'src/client.js', 'otherSpellings(headers, name).forEach((other) => {\n\t\tdelete headers[other];\n\t});', ''],
	['idempotency: the key is written into headers an interceptor handed over', 'src/client.js', 'const headers = Object.assign({}, ctx.headers);\n\t\tsetKeyHeader(', 'const headers = ctx.headers || {};\n\t\tsetKeyHeader('],
	['idempotency: the key header moves to the end when it replaces one of the same spelling', 'src/client.js', 'other !== name && other.toLowerCase() === wanted', 'other.toLowerCase() === wanted'],
	// ---- review 3: an object an interceptor or a hook has seen is never trusted again
	['idempotency: headers an interceptor or a hook was told about are trusted (review 3, major 1)', 'src/client.js', '\t\tctx.ownHeaders = null;\n\t\tctx.keyBody = null;\n\t\treturn {', '\t\tctx.keyBody = null;\n\t\treturn {'],
	['idempotency: a body an interceptor or a status hook was told about is trusted (review 3, major 2)', 'src/client.js', '\t\tctx.ownHeaders = null;\n\t\tctx.keyBody = null;\n\t\treturn {', '\t\tctx.ownHeaders = null;\n\t\treturn {'],
	['idempotency: a body a beforePost or beforeSend hook was handed is trusted (review 3, major 2)', 'src/client.js', '\t\t\t\tctx.keyBody = null; // the hook may keep the body', '\t\t\t\t// the hook may keep the body'],
	['idempotency: headers an interceptor handed over are trusted when they hold the key (review 3, major 1)', 'src/client.js', 'const own = ctx.ownHeaders !== null && ctx.headers === ctx.ownHeaders;', 'const own = true;'],
	['idempotency: no headers from an interceptor count as the library\'s own', 'src/client.js', 'const own = ctx.ownHeaders !== null && ctx.headers === ctx.ownHeaders;', 'const own = ctx.headers === ctx.ownHeaders;'],
	['idempotency: a refresh behind a stale answer trusts what its call hands out', 'src/client.js', 'ownHeaders: null, keyBody: null\n', 'ownHeaders: ctx.ownHeaders, keyBody: ctx.keyBody\n'],
	['idempotency: the key is not put back after the last hand-out before the wire', 'src/client.js', '\t\t\tplaceKey(ctx);\n\t\t\theaders = ctx.headers;', '\t\t\theaders = ctx.headers;'],
	['idempotency: the log\'s URL hook is told about the request after the key is in place', 'src/client.js', 'const url = loggedAs;', 'const url = loggedUrl(ctx);'],
	// ---- review 3: minors
	['idempotency: a call whose key could not be made is asked about (review 3, minor 3)', 'src/client.js', '\t\t\t\tctx.idempotencyKey = state.keys.key(options.action, {', '\t\t\t\tctx.action = options.action;\n\t\t\t\tctx.idempotencyKey = state.keys.key(options.action, {'],
	['idempotency: a call a hook skipped is asked about when a callback throws (review 3, minor 3)', 'src/client.js', '\t\t\t\t\t\tctx.keyAsked = true;\n\t\t\t\t\t\tdeliver(ctx, result, null, true);', '\t\t\t\t\t\tdeliver(ctx, result, null, true);'],
	['idempotency: a method that opted out reads the body field (review 3, minor 4)', 'src/client.js', '(endpoint.idempotent !== false || Boolean(options.idempotencyKey)) && carries(ctx.body);', 'carries(ctx.body);'],
	['idempotency: a call without a key sends a copy of its body (review 3, minor 4)', 'src/client.js', 'if (plain && ctx.body !== undefined && (options.idempotencyKey || own || made)) {', 'if (plain && ctx.body !== undefined) {'],
	['idempotency: a fragment is sorted in with the last parameter (review 3, minor 5)', 'src/client.js', "const hash = url.indexOf('#');\n\tconst base = hash === -1 ? url : url.slice(0, hash);", 'const hash = -1;\n\tconst base = url;'],
	// ---- review 2: the store of named actions
	['idempotency: done(action, null) releases the action (review 2, minor 5)', 'src/idempotency.js', 'if (current && (key === undefined || current.key === key)) {', 'if (current && (key == null || current.key === key)) {'],
	['idempotency: the fingerprint follows the order of the keys (review 2, minor 6)', 'src/idempotency.js', 'const names = Object.keys(value).sort();', 'const names = Object.keys(value);'],
	['idempotency: an absent body and an empty one are different payloads', 'src/client.js', 'body: !bodied ? undefined : ctx.body === undefined ? EMPTY : ctx.body', 'body: !bodied ? undefined : ctx.body'],
	['idempotency: the order of the query\'s parameters makes a new key', 'src/client.js', 'url: sortedQuery(ctx.url),', 'url: ctx.url,'],
	['idempotency: parameters of one name lose their order in the fingerprint', 'src/client.js', '(a.name < b.name ? -1 : a.name > b.name ? 1 : a.index - b.index)', '(a.pair < b.pair ? -1 : a.pair > b.pair ? 1 : 0)'],
	['idempotency: the store of actions has no bound', 'src/idempotency.js', 'if (actions.size > MAX_ACTIONS) {', 'if (false) {'],
	['idempotency: the store forgets an action that was just used', 'src/idempotency.js', 'actions.delete(name); // used now: it goes to the end', '// used now'],
	['idempotency: a blob in memory is the same payload as another of its length', 'src/idempotency.js', "mark += 'o' + identities.get(value) + ';';", "mark += 'o;';"],
	['idempotency: a file is counted without its path', 'src/idempotency.js', "mark += 'p\"' + path.length + ':' + path;", "mark += 'p';"],
	['idempotency: a file is counted without its size', 'src/idempotency.js', "(typeof size === 'number' ? 'n' + size + ';' : 'z')", "'z'"],
	['idempotency: inspect() does not count the actions', 'src/index.js', 'actions: state.keys.size,', 'actions: 0,'],
	['idempotency: a payload that cannot be fingerprinted takes a place (review 3, minor 6)', 'src/idempotency.js', 'if (print !== null) {\n\t\t\t\tactions.set(name, { print, key });', 'if (true) {\n\t\t\t\tactions.set(name, { print, key });'],
	['idempotency: an action whose call is in flight is forgotten (review 3, minor 6)', 'src/idempotency.js', 'if (next.value !== kept && !(flying && flying.has(next.value))) {', 'if (next.value !== kept) {'],
	['idempotency: the action just used is forgotten while the others are in flight', 'src/idempotency.js', 'if (next.value !== kept && !(flying && flying.has(next.value))) {', 'if (!(flying && flying.has(next.value))) {'],
	['idempotency: the store is not told which actions are in flight', 'src/index.js', ': uuid, flying);', ': uuid);'],
	// ---- review 2: nits
	['idempotency: an Android DELETE keeps the key in its body as well as in the header', 'src/client.js', 'const rest = rewrite(body, field, null, true);', 'const rest = body;'],
	['requests: a method an interceptor writes in lower case is compared as it is', 'src/client.js', "ctx.method = typeof request.method === 'string' ? request.method.toUpperCase() : request.method;", 'ctx.method = request.method;'],
	['log: a second config() keeps the key warnings already given', 'src/index.js', '\t\tstate.keyWarnings = null;\n', ''],
	['log: a second config() keeps the DELETE body warning already given', 'src/index.js', '\t\tstate.warnedDeleteBody = false;\n', ''],
	['hooks: "retry" re-sends unsafe requests after any status', 'src/client.js', '|| state.authStatuses.indexOf(status) !== -1;', '|| true;'],
	['hooks: fire once per request instead of once per event', 'src/client.js', 'if (!episode || episode.generation !== state.generation || (!episode.pending && ctx.sentSeq > episode.seq)) {', 'if (true) {'],

	// ---- sessions
	['session: a waiting retry is sent after a reset', 'src/client.js', 'if (outdated(ctx)) {\n\t\t\t// A retry that was waiting', 'if (false) {\n\t\t\t// A retry that was waiting'],
	['session: a request held by an interceptor is sent after a reset', 'src/client.js', 'if (outdated(ctx)) {\n\t\t\t// An interceptor or a hook held', 'if (false) {\n\t\t\t// An interceptor or a hook held'],
	['optimistic: protection ends with the write, not with the loads asked for before it', 'src/sync.js', 'if (activeLoads.size === 0) {\n\t\t\trun();\n\t\t} else {\n\t\t\tloadWaiters.push({ pending: new Set(activeLoads), run });\n\t\t}', 'run();'],
	['session: late responses are delivered', 'src/client.js', 'if (ctx.endpoint.session !== false && ctx.generation !== state.generation) {\n\t\t\tfail(', 'if (false) {\n\t\t\tfail('],
	['session: requests of two sessions are joined', 'src/client.js', "key += '\\nsession:' + ctx.generation;", "key += '';"],
	['session: a reset inside a status hook drops the answer that fired it', 'src/client.js', 'ctx.generation === state.generation || ctx.answered) {', 'ctx.generation === state.generation) {'],
	['hooks: a firing the hook declined still swallows the next response', 'src/client.js', 'asks for itself.\n\t\t\t\tforget(status, episode);', 'asks for itself.'],
	['session: a request re-sent by a hook escapes the next reset', 'src/client.js', 'ctx.answered = false; // on its way again', '// on its way again'],
	['log: redact.allow exempts nothing', 'src/logger.js', 'if (!plain || allowed.indexOf(plain) !== -1) {', 'if (!plain) {'],
	['session: reset keeps idempotency actions', 'src/index.js', 'state.keys.clear();\n\t\t\tif (settings.clearCache', 'if (settings.clearCache'],
	['session: reset keeps the collections\' paging', 'src/sync.js', 'if (meta.pager) {\n\t\t\t\t\tmeta.pager.reset();\n\t\t\t\t}', ''],

	// ---- a call never throws
	['a throwing header function escapes', 'src/client.js', 'try {\n\t\t\tctx.headers = ctx.ownHeaders = resolveHeaders(ctx);\n\t\t} catch (error) {\n\t\t\tabandon(ctx, toResteError(error));\n\t\t\treturn;\n\t\t}', 'ctx.headers = ctx.ownHeaders = resolveHeaders(ctx);'],
	['a failure before sending does not reach callers that share the request', 'src/client.js', 'if (ctx.shared) {\n\t\t\t\tsettle(ctx, { error, status: 0, http: null, body: undefined });\n\t\t\t} else {\n\t\t\t\tfailed(ctx, error);\n\t\t\t}', 'failed(ctx, error);'],

	['errors: a cancelled request rejects without the app\'s mapper', 'src/client.js', 'ctx.handle.catch(noop);\n\t\t\tctx.reject(mapped);', 'ctx.handle.catch(noop);\n\t\t\tctx.reject(error);'],

	// ---- credentials
	['log: query values not redacted', 'src/logger.js', "const mark = out.indexOf('?');", 'const mark = -1;'],
	['log: body fields not redacted', 'src/logger.js', 'out[keys[i]] = sensitive(keys[i]) ? REDACTED : redactValue(value[keys[i]], depth + 1);', 'out[keys[i]] = redactValue(value[keys[i]], depth + 1);'],
	['log: headers not redacted', 'src/logger.js', 'out[keys[i]] = sensitive(keys[i]) ? REDACTED : headers[keys[i]];', 'out[keys[i]] = headers[keys[i]];'],
	['log: string bodies printed as they are', 'src/logger.js', "if (typeof body !== 'string') {\n\t\t\treturn redactValue(body, 0);\n\t\t}", 'if (true) {\n\t\t\treturn redactValue(body, 0);\n\t\t}'],
	['log: path values not redacted', 'src/client.js', 'url = url.split(encodeURIComponent(text)).join(log.redacted).split(text).join(log.redacted);', ''],
	['headers: defaults go to every origin', 'src/client.js', ': !endpoint.absolute || sameOrigin(ctx.url, state.config.url);', ': true;'],
	['headers: globalHeaders: false ignored', 'src/client.js', 'const wanted = endpoint.globalHeaders !== undefined ? endpoint.globalHeaders', 'const wanted = endpoint.globalHeaders === 0 ? endpoint.globalHeaders'],

	// ---- cache
	['cache: an answer invalidated in flight is stored', 'src/client.js', 'outcome.status >= 200 && outcome.status < 300 && current(ctx)) {', 'outcome.status >= 200 && outcome.status < 300) {'],
	['cache: a 304 restores an invalidated entry', 'src/client.js', 'if (current(ctx)) {\n\t\t\t\tstate.cache.revalidated(', 'if (true) {\n\t\t\t\tstate.cache.revalidated('],
	['cache: every response header is persisted', 'src/cache.js', 'PERSISTED_HEADERS.forEach((name) => {\n\t\t\tif (entry.headers && entry.headers[name] !== undefined) {\n\t\t\t\theaders[name] = entry.headers[name];\n\t\t\t}\n\t\t});', 'Object.assign(headers, entry.headers);'],
	['cache: responses that vary on credentials go to disk', 'src/cache.js', 'const toDisk = Boolean(policy.persist && store && !personal);', 'const toDisk = Boolean(policy.persist && store);'],
	['cache: Vary ignored on lookup', 'src/cache.js', 'if (!entry || (requestHeader && !sameVariant(entry, requestHeader))) {', 'if (!entry) {'],
	['cache: clear() keeps the store', 'src/cache.js', '\t\tclear() {\n\t\t\tversions.all++;\n\t\t\tmemory.clear();\n\t\t\tstoredNames().forEach((name) => {', '\t\tclear() {\n\t\t\tversions.all++;\n\t\t\tmemory.clear();\n\t\t\t[].forEach((name) => {'],
	['cache: invalidation by name skips persisted entries', 'src/cache.js', 'match = name.indexOf(wanted) === 0;', 'match = false;'],
	['cache: no-store ignored', 'src/cache.js', "if (control['no-store']) {\n\t\t\treturn null;\n\t\t}", ''],
	['cache: a 200 with the validator sent is parsed again', 'src/client.js', "|| (outcome.status === 200 && entry.etag && transport.readHeader(http, 'ETag') === entry.etag))) {", ')) {'],
	['cache: stale-if-error off', 'src/client.js', 'if (!afterResponse && policy && policy.staleIfError && ctx.cacheEntry', 'if (false && ctx.cacheEntry'],
	['dedupe: a reload joins a conditional request', 'src/client.js', "key += '\\nif:' + (ctx.cacheEntry ? ctx.cacheEntry.etag || ctx.cacheEntry.lastModified || '' : '');", "key += '';"],
	['dedupe: the network keeps running when every caller aborted', 'src/client.js', 'if (shared.refs <= 0) {\n\t\t\tstopNetwork(shared.lead);', 'if (shared.refs <= 0) {\n\t\t\t'],

	// ---- cancelling
	['abort leaves the back-off timer', 'src/client.js', 'if (ctx.timer) {\n\t\t\tclearTimeout(ctx.timer);\n\t\t\tctx.timer = null;\n\t\t}\n\t\tif (ctx.transport) {', 'if (ctx.transport) {'],
	['cancelled requests call the error callback', 'src/client.js', 'ctx.handle.catch(noop);\n\t\t\tctx.reject(mapped);\n\t\t\treturn;', 'ctx.handle.catch(noop);\n\t\t\tctx.reject(mapped);'],
	['deadline ignored', 'src/client.js', 'if (deadline > 0) {\n\t\t\tctx.deadlineTimer', 'if (false) {\n\t\t\tctx.deadlineTimer'],
	['timeouts reported as network errors', 'src/errors.js', "if (TIMEOUT_PATTERN.test(message) || code === -1001) {\n\t\treturn 'timeout';\n\t}\n\tif (timeout > 0 && elapsed >= timeout) {\n\t\treturn 'timeout';\n\t}", ''],

	// ---- requests
	['path values not encoded', 'src/url.js', 'out += encode ? encodeURIComponent(value) : value;', 'out += value;'],
	['an empty path value is sent', 'src/url.js', "(value === '' && !template.inQuery[i])", 'false'],
	['multipart keeps the JSON content type', 'src/client.js', 'if (typeKey) {\n\t\t\t\tdelete headers[typeKey];\n\t\t\t}\n\t\t\treturn flattenFields(body);', 'return flattenFields(body);'],
	['progress not stepped', 'src/transport.js', 'const least = step === undefined || step === null ? 0.01 : step;', 'const least = 0;'],
	['a JSON parse error is swallowed', 'src/client.js', "if (type.indexOf('json') !== -1) {\n\t\t\tthrow ResteError('parse'", "if (false) {\n\t\t\tthrow ResteError('parse'"],

	// ---- models and collections
	['models: the configured id attribute is not copied to id', 'src/sync.js', 'if (attrs.id === undefined && attrs[sourceId] != null && !(settings && settings.unset)) {', 'if (false) {'],
	['models: beforeCreate and beforeDelete swapped back', 'src/sync.js', 'if (isFunction(config.beforeCreate)) {\n\t\t\t\tparams.body = config.beforeCreate(params.body, model);', 'if (isFunction(config.beforeDelete)) {\n\t\t\t\tparams.body = config.beforeDelete(params.body, model);'],
	['merge: unchanged attributes are set again', 'src/attributes.js', 'if (a === b) {\n\t\t\tcontinue;\n\t\t}\n\t\tif (isObject(a) && isObject(b) && deepEqual(a, b)) {\n\t\t\tcontinue;\n\t\t}', ''],
	['merge: one event per row', 'src/merge.js', "const coalesce = settings.events !== 'each';", 'const coalesce = false;'],
	['merge: the identity map is not consulted', 'src/merge.js', 'return collection.get(id) || pending.get(id) || (identity ? identity.get(id) : undefined);', 'return collection.get(id) || pending.get(id);'],
	['merge: a refresh re-adds a model that is being destroyed', 'src/merge.js', 'if (destroying && destroying.has(attrs[idAttribute])) {\n\t\t\t\t\t\t\tcontinue;', 'if (false) {\n\t\t\t\t\t\t\tcontinue;'],
	['merge: a refresh reverts an optimistic change', 'src/attributes.js', 'if (pending && pending[key] > 0) {\n\t\t\tcontinue;', 'if (false) {\n\t\t\tcontinue;'],
	['merge: a refresh drops a model that is being created', 'src/merge.js', 'if ((model._pendingCreate || arrived(model)) && !wanted.has(model)) {', 'if (arrived(model) && !wanted.has(model)) {'],
	['optimistic: rollback restores everything', 'src/sync.js', 'if (deepEqual(model.get(name), attrs[name])) {\n\t\t\t\t\tif (previous[name] === undefined) {', 'if (true) {\n\t\t\t\t\tif (previous[name] === undefined) {'],
	['identity: the map never drops a model', 'src/identity.js', '} else if (map.size > limit) {\n\t\t\t\ttrim();', '} else if (false) {\n\t\t\t\ttrim();'],
	['pager: duplicate rows kept', 'src/pagination.js', 'if (seen.has(id)) {\n\t\t\t\treturn false;', 'if (false) {\n\t\t\t\treturn false;'],
	['list: the filter is ignored when a model joins', 'src/list.js', 'if (model && filter(model)) {\n\t\t\tjoin(model);', 'if (model) {\n\t\t\tjoin(model);'],
	// ---- a page speaks for the list as it was when it was asked for
	['list: a page drops a row that got here after it was asked for', 'src/list.js', 'Boolean(model._pendingCreate) || since.get(model) > sent;', 'Boolean(model._pendingCreate);'],
	['list: a page drops a row the device is creating', 'src/list.js', 'Boolean(model._pendingCreate) || since.get(model) > sent;', 'since.get(model) > sent;'],
	['list: a page counts from when it lands, not from when it was asked for', 'src/list.js', 'show(page.models || [], how, page.sent);', 'show(page.models || [], how, clock);'],
	['list: an overtaken page leaves the rows its loader merged', 'src/list.js', 'abandon(page);\n\t\t\t\treturn page;', 'return page;'],
	['list: an overtaken page takes rows that had joined before it was asked for', 'src/list.js', 'if (model && model.cid !== undefined && since.get(model) > page.sent) {', 'if (model && model.cid !== undefined) {'],
	['list: an unpaginated refresh that was overtaken answers for the list', 'src/list.js', '{ discarded: single !== handle }', '{ discarded: false }'],
	['list: the rows a page brought are forgotten by an older refresh', 'src/list.js', 'if (!(since.get(model) > sent)) {\n\t\t\t\tsince.set(model, sent);\n\t\t\t}', ''],
	['list: a row that arrives during the first load never joins', 'src/list.js', 'early.push(model);', ''],
	['list: a newer page goes after rows that joined while it was out', 'src/list.js', 'while (edge > 0 && beyond(kept[edge - 1])) {', 'while (false) {'],
	['list: a newest-first newer page goes above rows that joined while it was out', 'src/list.js', 'while (edge < kept.length && beyond(kept[edge])) {', 'while (false) {'],
	['list: a page puts back a member an unanswered change took out', 'src/list.js', 'if (!incoming.has(model) && !(changing(model) && !filter(model))) {', 'if (!incoming.has(model)) {'],
	['list: writes lose their protection before the page is shown', 'src/list.js', 'deps.track(landed);', 'deps.track(Promise.resolve());'],
	['list: a cursor is taken from a row being created', 'src/list.js', 'held: () => members.filter(model => !model._pendingCreate)', 'held: () => members'],
	['collection: a cursor is taken from a row being created', 'src/sync.js', 'held: () => collection.models.filter(model => !model._pendingCreate)', 'held: () => collection.models'],
	['merge: a refresh drops a model that arrived after it was sent', 'src/merge.js', 'if ((model._pendingCreate || arrived(model)) && !wanted.has(model)) {', 'if (model._pendingCreate && !wanted.has(model)) {'],
	['collection: a refresh that kept a row counts as clean', 'src/sync.js', 'meta.cleanAt = page.models && page.models.length !== collection.length ? -1 : meta.mutations;', 'meta.cleanAt = meta.mutations;'],
	['function URLs: compiled variants are never dropped', 'src/index.js', 'if (cache.size >= MAX_VARIANTS) {', 'if (false) {']
];

const filter = process.argv[2];
const chosen = MUTATIONS.filter(mutation => !filter || mutation[0].indexOf(filter) !== -1);
const workers = Math.min(Math.max(2, Math.floor(os.cpus().length / 4)), 8, chosen.length);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'reste-mutate-'));
let next = 0;
let survived = 0;
let outdated = 0;

function copy(from, to) {
	fs.cpSync(from, to, { recursive: true });
}

function run(worker) {
	if (next >= chosen.length) {
		return Promise.resolve();
	}
	const index = next++;
	const mutation = chosen[index];
	const dir = path.join(base, 'worker-' + worker);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	['src', 'test', 'package.json'].forEach(name => copy(path.join(root, name), path.join(dir, name)));
	fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
	fs.symlinkSync(path.join(root, '.git'), path.join(dir, '.git')); // the differential test reads upstream from history
	const file = path.join(dir, mutation[1]);
	const source = fs.readFileSync(file, 'utf8');
	if (source.indexOf(mutation[2]) === -1) {
		outdated++;
		console.log('PATTERN NOT FOUND  ' + mutation[0] + '  (' + mutation[1] + ')');
		return run(worker);
	}
	fs.writeFileSync(file, source.replace(mutation[2], mutation[3]));
	return new Promise((resolve) => {
		execFile(process.execPath, ['--test', 'test/unit/*.test.js', 'test/integration/*.test.js'], { cwd: dir, timeout: 600000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
			const failed = /# fail (\d+)/.exec(stdout || '');
			const count = failed ? Number(failed[1]) : 0;
			const first = /^\s+not ok \d+ - (.*)$/m.exec(stdout || '');
			if (count === 0 && !error) {
				survived++;
				console.log('SURVIVED           ' + mutation[0]);
			} else {
				console.log('caught (' + String(count).padStart(3) + ' fail)  ' + mutation[0] + (first ? '  e.g. ' + first[1].slice(0, 70) : ''));
			}
			resolve(run(worker));
		});
	});
}

Promise.all(Array.from({ length: workers }, (unused, worker) => run(worker))).then(() => {
	fs.rmSync(base, { recursive: true, force: true });
	console.log('\n' + chosen.length + ' mutations: ' + (chosen.length - survived - outdated) + ' caught, ' + survived + ' survived, ' + outdated + ' out of date');
	process.exit(survived || outdated ? 1 : 0);
});
