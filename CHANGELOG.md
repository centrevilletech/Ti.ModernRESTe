# Changelog

## 2.1.0 — 2026-12-16

### Added

- Idempotency keys in the request body: `idempotency: { field: 'event_id' }`
  for every keyed write, or `idempotent: { field }` / `idempotent: { header }`
  per method. Retries and named actions reuse the key as they do a header
  key, and nothing on the way out (a hook, an interceptor, a getter, a
  property JSON leaves out, a proxy, a `toJSON`) changes it; the field is
  read once, as JSON sends it (`undefined` is absent). A keyed call's body
  goes on as one copy; a call without a key sends the caller's own object,
  and a method that opted out (`idempotent: false`) does not read it at all.
  A non-empty string the caller already put in the field becomes the call's
  key, any other value is sent as written. GET, HEAD, a body that is not a
  plain object (or has `toJSON`), and an Android DELETE without method
  override send the key in the header (an Android DELETE then without the
  field in its body), and the log says so once per configuration
- `releaseKey(response, error, recovered)`, in `idempotency` and per method:
  whether an answer ends a named action, so that repeating it gets a new
  key. Asked once per call, with the outcome the caller gets: after the
  response interceptors, after the error interceptors and status hooks, or
  with the value an error interceptor recovered with; never for a call that
  got no key or that a hook skipped. The default is the rule so far (a
  success, or a 4xx other than 408, 409, 425, 429), and a recovered call
  counts as a success; a rule that throws keeps the key
- `api.idempotency.done(action, key)`: releases the action only while `key`
  is still its key; `null` releases nothing
- `api.inspect().actions`: how many named actions hold a key

### Changed

- A named action's key is fingerprinted over the method, the URL and the
  body, not the body alone: the same action name on another path or with
  another method gets its own key. An answer releases only the key its call
  used, so a slow answer to an earlier payload no longer releases the key of
  a newer one. `api.idempotency.key(action, payload)` still fingerprints the
  payload it is given
- The fingerprint is of a canonical form: the order of object keys and of
  query parameters no longer makes a new key, nor does an absent body
  against an empty one. Only a digest is kept, not the payload, and an
  instance remembers the 1000 actions used last, never forgetting one whose
  call is in flight; a payload that cannot be fingerprinted (a cycle, a
  BigInt) gets a new key each time and is not kept. A file counts by its
  path and size, a blob or a buffer held in memory by the object itself.
  The fingerprint is of the body as the call passed it, before hooks and
  interceptors
- A key in the header is protected like one in the body: a request
  interceptor that changes or removes it gets the call's key put back, and a
  header of the same name in another case is taken out (2.0.0 sent both).
  A key header passed with a call that has no key is still sent as it is
- On a keyed call, an object that an interceptor or a hook has seen is never
  trusted again: headers and a body that a request interceptor, a
  `beforePost` or `beforeSend` hook, a status hook, `mapError`, a cache key
  function or the log's `redact.url` was told about are copied before the
  key is written or read, so the content type and the key go into a copy of
  headers an interceptor handed over (2.0.0 wrote the content type into
  them)
- A named action's key is released or kept by the outcome its caller gets:
  a 200 that a response interceptor refuses no longer releases it, and a
  failure an error interceptor recovers now does
- A method that a request interceptor writes in lower case is compared, and
  sent, in upper case (2.0.0 sent a `get` with a body)
- A second `config()` says again what the log says once

## 2.0.0 — 2026-11-14

The first release of this fork. It continues from upstream RESTe at its
master (1.7.0 in `package.json`, never published; the last npm release is
1.6.0). A 1.x config keeps working; the README has a migration table for the
places where behaviour changed.

### Added

- A promise from every call, with `abort()` and the call's idempotency key;
  callbacks still work, and `config.Q` is no longer needed
- Per-request `headers`, `query`, `timeout`, `deadline`, `signal`, `retry`,
  `cache` and more as a second argument; nothing is shared between concurrent
  calls
- Query strings from objects (arrays, nested objects, nulls left out), with
  configurable array format
- `ResteError`: kind (`http`, `network`, `timeout`, `cancelled`, `stale`,
  `parse`, `params`, `config`), status, parsed body, headers, `Retry-After`;
  `mapError` to turn it into an app's own error class
- `onStatus` hooks that fire once per event and can answer `'retry'` (token
  refresh): every request is sent again after a 401 (`authStatuses`), only
  repeatable ones after any other status
- Retry policy: exponential back-off with jitter, `Retry-After`, only for
  requests that are safe to repeat (GET / HEAD, a request with an idempotency
  key, a method defined with `retry`); nothing at the call site can make an
  unsafe request repeatable
- Idempotency keys: per call, reused across retries; per named user action
- HTTP cache: ETag / `If-None-Match`, `Cache-Control`, `Vary`, ttl,
  stale-while-revalidate, stale-if-error, memory with LRU eviction, optional
  persistent store (`Reste.fileStore`, `Reste.propertiesStore`), a `scope` per
  user; invalidation that also covers requests in flight and entries a
  previous launch persisted; only the body and four headers are persisted, and
  nothing that varies on a credential header
- Pagination: page / per_page and cursor styles with configurable extractors;
  `api.paginate()`; `fetchNext()`, `fetchPrevious()`, `refresh()`, `hasMore()`,
  `paging` and `meta` on collections
- Collections merged in place on every Backbone version Alloy ships:
  `fetch({ merge: true })`, `upsert()`, chunked merges, one render of a bound
  list per merge, no work when nothing changed
- `identity`: one model instance per id across collections, held weakly
  where the engine has `WeakRef` and bounded otherwise; `api.model()`
- Optimistic `save`, `destroy` and `create` with rollback;
  `model.optimistic()` and `collection.optimistic()` for any request; a list
  response requested before an optimistic write does not undo it
- `api.list()`: a filtered, paginated list that follows a collection
- Multipart uploads with `Ti.Blob` / files and mixed fields, upload and
  download progress (reported in steps), download to a file
- Interceptors (`request`, `response`, `error`), globally, per method, per call
- `session.reset()`: responses of the previous session are dropped, requests
  waiting to be retried are not sent with the next session's credentials, and
  the cache, identity maps and paging state start over
- In-flight de-duplication of identical GETs
- A debug logger that replaces the values of headers, body fields, query
  parameters and path placeholders whose name looks like a credential;
  `logger` and `redact` options
- `request()`, `use()`, `abortAll()`, `removeMethod()`, `hasMethod()`,
  `getRequestHeaders()`, `inspect()`, function URLs, `{ method, url }`
  definitions, `head`
- TypeScript declarations
- A test suite (including 62 scenarios from upstream's README run side by
  side against upstream and this build), a mutation check, a benchmark against
  upstream, an example app with on-device checks

- A two-file build in `split/`: `reste.js` without models, collections,
  lists and pagination, and `reste.data.js`, read from the same folder when
  one of them is first used. A cold start that only sends requests loads a
  little over half of the code
- `api.preload()` loads that part ahead of time; `api.inspect().loaded.data`
  says whether an instance has needed it

- A status hook can answer `false`: the response was not its event (one
  status used for two things), and the firing does not swallow the next
  response with that status
- `redact.allow`: names that only look like a credential and may be logged

- `methodOverride` (per instance or per method, off by default): a request
  the platform cannot send with its body, a `DELETE` on Android, goes out as
  `POST` with the real method in `X-HTTP-Method-Override` (the header, the
  methods and "on every platform" are configurable). Retries, hooks, the log
  and errors still see the method that was asked for

- `api.list({ collection, load })`: a list whose pages come from a function
  of the app (a service call) instead of a method, over RESTe's collections
  or any Backbone collection
- `api.upsert(collection, items)`, `api.replace(model, attributes)` and
  `api.optimistic(target, attributes, send)`: the collection and model
  helpers as functions, also for models and collections the app created
  itself

- A custom `logger` gets the facts of every line about a request as its
  third argument (`event`, `endpoint`, `method`, `url`, `attempt`, `status`,
  `kind`, `elapsed`, `duration`, `delay`, `fromCache`): enough to print a line
  in an app's own format, one per exchange, or to keep request timings

### Changed

- Sync is scoped to RESTe's models and collections; `Backbone.sync` is no
  longer replaced
- `errorsAsObjects` defaults to `true`, as 1.x announced; `error.url` is the
  full URL
- Path values are URI-encoded (`encodeParams: false` to opt out)
- A missing path parameter rejects the call instead of being sent as `<name>`;
  so does an empty string in the path (not in the query string)
- An error with no handler is logged instead of being passed to the success
  callback (`errorsToOnLoad: true` to opt back in; with `errorsAsObjects:
  false` the 1.x behaviour stays)
- Default headers are sent to the base URL's origin only; a method with a full
  URL elsewhere opts in with `globalHeaders: true`
- An empty response body is `null`, not `''`; invalid JSON served as JSON is
  an error
- Nested values of a form-encoded body are flattened to `name[child]`
- `beforePost` and `beforeSend` both run for a POST, as documented
- A string body is sent as it is
- `destroy()` sends no body unless `beforeDelete` returns one, and a DELETE
  without a body sends none (upstream master sent `{}`; 1.6.0 did neither)
- A call returns a promise with `abort()` instead of the HTTP client
- A JSON body gets `Content-Type: application/json` when no content type is set
- Method definitions are analysed on first call; `config()` can be called again
- The security manager is passed when the HTTP client is created

- Models, collections, lists and pagination are set up on first use instead
  of in the constructor, in every build; `api.replace()` on a model the app
  made itself does not need them

- `mapError` is also asked about cancelled and stale requests, so a call
  rejects with the app's own error class whatever happened to it. Callbacks,
  hooks and `config.onError` still never hear of such a request

### Fixed

- Promises: the code that returned the promise was unreachable
- The response text was parsed twice
- A path value containing its own placeholder never returned
- `method(onLoad, onError)` used the error callback for success
- The legacy `retry()` ran `beforeSend` on its own output
- `clearCookies` only existed after the first request
- A relative URL starting with "http" was treated as absolute
- `expects` treated `0`, `false` and `''` as missing, and threw
- `beforeCreate` ran on delete and `beforeDelete` on create
- A successful response with a `code` field above 200 was treated as an error
- `item.id` was overwritten with `undefined` for models without an `id` setting
- The model id was only substituted under the configured attribute name
- A missing read / update / delete method, or a response without the
  configured `content`, was a `TypeError`
- `sync` fired twice per fetch on Backbone 1.x
- A second instance with models broke the first
- Models whose `id` setting names another attribute: unchanged from 1.x (the
  model's id is `id`, the configured attribute is copied into it), and now
  also when a model is made or added with only that attribute
- A header function, `beforeSend` / `beforePost` hook or interceptor that
  throws rejects the call instead of throwing out of it (or, on a retry, out
  of a timer)
- `changeRequestHeader` ignored all but the first key
- Header functions were called twice, and their values logged

See [docs/upstream-audit.md](docs/upstream-audit.md) for each of these with
the test that covers it.

- A page took rows out of a list, or put them in the wrong place, that it
  could not know about: it now speaks for the list as it was when the page was
  asked for
  - `list.refresh()` dropped a row that had joined while the request was out
    (a record created while a refresh is in flight, a socket event). It stays,
    at `place`, until a page asked for after it joined has it or does not. A
    second `refresh()` that joins the request already out counts from when
    that request was sent, and a refresh answered after a newer page no longer
    drops what that page brought
  - a row that reached the collection while the first page was out never
    joined: it joins when that page lands
  - `loadNewer()` put its page after rows that had joined at that end while it
    was out
  - a refresh dropped a row the device was still creating
    (`collection.optimistic()`, an optimistic `create()`) from the list,
    although the collection kept it
  - a page put a member back that an unanswered optimistic change had taken
    out of the list
  - the temporary id of a row being created was sent as the cursor of
    `loadNewer()`, `loadOlder()`, `fetchPrevious()` and `fetchNext()`
  - `collection.refresh()` removed a model that had reached the collection
    after the refresh was sent
  - a page that a `reload()` or a later `refresh()` had overtaken left its
    rows in the list when the `load` function had merged them itself
  - an unpaginated list with `load` threw on a `refresh()` while another was
    out, and would have shown the older answer when it arrived last

- A request a status hook had sent again stayed exempt from the next session
  reset: it is in flight again and dropped with the session like any other

- A response with no freshness left and no validator (`ttl: 0`, or the
  `'etag'` policy, answered without an `ETag`) was kept, and persisted,
  although it could never be served again

- Rolling back an optimistic change removed an attribute whose value had been
  `null` (Backbone's `has()` is false for it) instead of restoring the `null`

- A status hook that calls `session.reset()` no longer turns the answer that
  fired it into a stale request: its caller gets the status it was answered
  with, and only what is still on its way is dropped
