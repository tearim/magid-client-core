# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Before anything else: staleness check

Run this at the start of **every** session, before the first task:

```bash
bash .claude/scripts/staleness-check.sh          # doc drift + tests / type-check / lint / build baseline
bash .claude/scripts/staleness-check.sh --quick  # doc drift only
```

It lists the commits since this file last changed and every path, document or identifier named here that no longer
exists, and records the current baseline. Then:
1. Compare its output with `OPEN-ISSUES.md`.
2. Tell the owner in a few lines what changed or broke since last time.
3. Fix stale statements in this file (doc edits only) before starting the actual task. Nothing in it may stay wrong.

**The code is the source of truth.** This file, `README.md` and old commit messages may lag.

## Working with the owner

- **Report problems; don't fix them unasked.** The owner likes to fix some things personally. When you find a bug, smell
  or doc/code mismatch outside the task, add it to `OPEN-ISSUES.md` (where, why it matters, suggested fix) and mention it
  in your reply. Remove entries once resolved. Fix only what the task covers.
- **Assess requests before implementing.** If a requested change looks like a bad idea, say why and don't implement it
  unless the owner insists after hearing the reasons.
- **Tests specify correct behavior; they never document the current state.**
  - Test names (`describe`/`it`), comments and assertion messages never say whether the test currently passes or fails:
    no "RED", "GREEN", "BUG", "known bug", "currently fails", "should turn red when fixed".
  - Assert what the code **should** do. Never write a test that passes *because* a bug exists, and never branch inside a
    test on the state under test so that it passes either way.
  - In code the owner writes (you're assisting): a failing test is the deliverable. It marks a bug for the owner to
    debug. Don't "fix" the code or weaken the test to make it pass; report it and log it in `OPEN-ISSUES.md`.
  - In code you write yourself: make the tests pass, still with neutral names.
- **Don't add lint noise.** New code must not add `eslint` / `tsc` problems; the baseline is in the staleness-check output.
- **Most of this code was written by Claude; the owner edits parts of it.** Treat the owner's recent changes (see
  `git log`) as intentional, even where they diverge from patterns elsewhere.

## Related repositories

- **Server** (`C:\developer\com.zarterstein`, Java, private): the source of truth for the wire protocol. Command handling
  is in `story-server/agnostic` (`MagidServerCoreActions`, `MagidServerRouter`), the MagidML tag reference is
  `MAGIDML-TAG-REFERENCE.md`, stories (real `magid:///…` URLs, CSS classes, `implied-classes-of:` vars) are in `content/`. Read it
  when a protocol question comes up; don't change it from here.
- **Clients** built on this package: `magid-client-rct` (React, the reference consumer; `C:\developer\magid-client-rct`),
  later `-ang` (Angular) and `-pure` (plain pages). Its history before the extraction (2026-10-23) lives there too.
- The JavaFX client (`magid-jfx-client`) does **not** use this package and is maintained separately.

## What this is

`@magiden/client-core` (npm scope `magiden` = Magid engine; `@magid` wasn't available): the framework-free client for the Magid server, a declarative storytelling engine. The server
exposes `GET {baseUrl}?cmd=…` (`cmd` names a server command; a reply to the story is `cmd=story-reply&reply=…`) and
returns one JSON payload per request describing what to render. This package does
everything a renderer shouldn't have to: transport, session and recovery protocol, response parsing, config, and
presentation semantics (typing, implied classes, inline CSS, sanitized HTML). Renderers (React, Angular, a plain `<div>`)
only draw what `MagidClient` hands them.

**Hard rules**
- **No DOM, no framework.** `tsconfig.json` has no `DOM` lib and tests run in Node, so a stray `window`/`document` fails
  the type-check or the tests. Web globals the core needs (`URL`, `URLSearchParams`, `console`) are declared minimally in
  `src/runtime.d.ts`; anything added there must exist in browsers, Node, Deno and Bun.
- **One library.** DOM helpers (stylesheets, fullscreen, audio) are planned as a `./dom` subpath export of this same
  package, not a second package.
- **Public API** = whatever `src/index.ts` re-exports. Treat it as such: renames are breaking changes.
- **Relative imports name the `.ts` file** (`from './anchors.ts'`); the build rewrites them to `.js`
  (`rewriteRelativeImportExtensions`), which Node's ESM loader needs.
- **Zero runtime dependencies.** Keep it that way unless the owner agrees otherwise.

## Commands

```powershell
npm install          # dev tools only; also runs `prepare` → build
npm run build        # tsc -p tsconfig.build.json → dist/ (ESM + .d.ts + maps; tests excluded)
npm test             # vitest run (Node environment), through scripts/vitest.mjs
npm run typecheck    # tsc --noEmit
npm run lint         # eslint
npm pack --dry-run   # what would be published (dist + src without tests)
```

Run a single test file: `npm test -- src/html.test.ts`; by name: `npm test -- -t "parses a menu response"`.
`npm test` starts Vitest through `scripts/vitest.mjs`, from the project's real path: a terminal on Windows may spell the drive `c:\`, and Vitest started there directly (`npx vitest`, an IDE runner) loads itself twice and fails every suite ("reading 'config'"). Use `npm test -- <args>` to pass arguments.

`npm install` from scratch crashed in npm's resolver (`Cannot read properties of null (reading 'edgesOut')`, npm 10 and
11) during the extraction; the committed `package-lock.json` avoids it (`npm ci` / `npm install` with the lockfile work).
Don't delete the lockfile to "fix" dependency problems.

## Releasing

Public on npm as `@magiden/client-core` (Apache-2.0, `LICENSE`); source on GitHub under the owner's account
(`tearim/magid-client-core`). Publishing is the owner's step (`npm publish` with the account that owns `magiden`).
- Versions follow semver; a wire-protocol change that needs a newer server, or any change to an export, is a major
  (or, before 1.0, a minor) bump. Tag releases `vX.Y.Z`. Note changes in the commit messages and in README "Changes".
- `prepublishOnly` runs type-check, lint and tests; `prepare` builds `dist/`, so a git dependency
  (`github:tearim/magid-client-core#vX.Y.Z`) builds on install.

## Architecture (`src/`)

### Transport (`transport.ts`)

`sendCommand(config, cmd, extra)` → `GET {baseUrl}?cmd=…&client-type=…` with `Magid-Session: <session-id>` (`SESSION_HEADER`; plain id, no
`Bearer`). `Authorization` is reserved for a user's identity token and is not sent.
`cmd` only ever names a server command. A reply to the story (menu choice, `update-symbol`) goes through
`sendStoryReply(config, reply, extra)` → `cmd=story-reply&reply=<reply>` (`STORY_REPLY`), whatever the reply is called;
`''` (start a session / current menu) stays `cmd=`. In `MagidClient` the kind is explicit, never guessed from the name:
`send(reply)` is always a story reply, `selectStory`/`resetStory`/`endSession`/`refreshXmlList` are server actions.
`fetch` is injectable (`FetchLike`), so tests and non-browser runtimes supply their own. The renderer announces itself
through `clientType` (`react`, `pure`, `angular`, …), which also selects `css-files-{clientType}`.

### Response parsing is key-driven, not type-driven (`elementFactory.ts`)

One response object can carry several recognized keys at once (`narration` and `menu`), and some element types have
aliases (`menu`/`menu-name`, `text`/`narration`, `command`/`command-name`/`command-text`, …). `ELEMENT_PARSERS` maps every
known JSON key to a parser producing a `ParsedElement`; it is the *one* place that knows element types. Add new keys or
aliases only there, then extend the `ParsedElement` union and `protocol.ts`. `responses` arrays recurse through
`parseResponse` and collapse into one `{ type: 'responses' }` node.

The one exception is the **image** (`element-type: "image"`, from the server's `<img>`), recognized by its element-type
because `image` is also an output field of other elements (`<show image="…">` → a narration with `image`). The server
detaches an image whenever it can: inside a text (the nearest narration block: `<show>`, `<description>`, …) it sends
`detached: "by-anchor"` with a `text-anchor` (and puts the anchor into that text), and the parser makes it a `detached`
element with `detached: 'by-anchor'`, relying on `text-anchor` alone (older engines sent no `detached`); outside a text
(no anchor) it is a standalone
`{ type: 'image' }` (`ImageResponse`). Either way the object yields no other element. Unset fields (`alt`, `width`,
`height`, `class`, `css`) are not sent at all.

`resolveAnchors` / `resolveInObject` (`anchors.ts`) rewrite every `magid://` string to the active `baseUrl` at parse
time, recursively. It is a plain prefix replacement, exactly like the server's `XmlBundleLoader`, so the valid form is
`magid:///path` (the third slash starts the path).

### Protocol engine: `MagidClient` (`client.ts`)

`getState()` returns an immutable snapshot (a new object per change: works with `useSyncExternalStore`, zustand,
signals); `subscribe` and `on('notice' | 'viewport')` observe it. Renderers never re-implement the protocol:
- **Config elements** (`css-files` / `css-files-{clientType}` + arbitrary vars) are applied immediately and stripped from
  what gets rendered. Stylesheet URLs become `state.stylesheets` (loading them is the renderer's job); vars go to
  `state.envVars`; `view-port` emits `viewport`; `menu-position` is only warned about (the JFX reference client ignores
  it too — don't implement it without checking that client).
- **Session elements** carry `session-id`/`file-request-token`/available XMLs/server metadata; applied in a pre-pass so
  the token is there before same-batch CSS loads. Session id and token persist through the injected `KeyValueStorage`
  (`STORAGE_KEYS`; in memory by default).
- **Detached elements** (`type: 'detached'`) never render standalone. Each goes to the `narration` of its batch whose
  text contains its `text-anchor` (`detached-elements` on that narration); the rest go to the batch's `menu`
  (`prepend`, `append`, or `by-anchor` in the menu description). The server sends a detached element *before* the text
  holding its anchor. A new menu resets `userInputs` to the batch's `input-value`s.
- **Scene sync / freshness**: `currentScene` and the `freshness-key` var go out with every command. A *sync reply*
  is any object carrying a sync code (`I09100`–`I09102`, `isSyncCode` in `errorCodes.ts`; the server sends them since
  2026-12-07) or `freshness-key` or `current-scene` (the Magid server sends it without `status`, with
  `message`; `parseSyncReply`): a scene mismatch dismisses the action and re-fetches the current menu (`notice`), a
  stale key retries the same request (`story-reply` and `reply` included) once with the corrected key, and a second
  sync reply ends in "Cannot synchronize". A sync reply is never loaded as a scene. Any other `status: 'error'`
  payload is never retried; the client tells apart a stale session (dropped, a fresh one opened, the action not
  retried; with `rearmStoryOnReconnect`, on by default, the story the player chose with `selectStory`, kept in storage
  as `STORAGE_KEYS.STORY_PATH`, is loaded again in the new session before anything is rendered, so the server's
  default story never shows; `endSession` forgets it), a blocking `E01*` error (`connectivityBlockedError`, the scene emptied) and every other error (its `message` as a
  `notice`, the scene kept).
- **Story loading** (`selectStory` = `set-xml`, `resetStory` = `reload-xml`) first drops elements, stylesheets, vars,
  scene and inputs. Any other command keeps `elements` (the last scene) until its answer replaces them, so a renderer
  never shows a blank pane between scenes; `isLoading` marks the wait. Commands run **one at a time** (queue).
- **Server settings in config** (not story vars; kept across story loads; cleared on session end / server change):
  - `allowed-commands` (`group:action,action;group:action`, parsed by `capabilities.ts`) → `state.allowedCommands`.
    `can(command)` tells the UI what to offer, and the client refuses disallowed commands locally (no request). Only the
    server actions in `SERVER_ACTIONS` are gated; story replies (`send`) are never checked. Not announced yet = everything allowed.
    The operator's `disabledCommands` (`'reload-xml'` or `'xml:reload-xml'`) always win.
  - `allowed-tags` / `allowed-tag-attributes` (comma-separated) → `state.htmlPolicy`; see "HTML in display text".
- **The caller's access** (server: USERS-AND-ACCESS-PLAN step 9): `access-level` and `allowed-categories` next to
  `session-id` on the session start and next to `status` in the `set-xml` answer, parsed as an `access` element (never
  rendered) → `state.accessLevel`, `state.allowedCategories`. `mayUse(category)` tells the UI whether to show a
  control; not announced yet (older servers) = everything allowed. Cleared with the session (`clearSession`).

### Streamed texts (`streams.ts`)

The server's `development-docs/STREAMING-DESIGN.md` is the protocol. Opt-in (`MagidClientOptions.streams`): every
request carries `accept-streams=true` (`TransportConfig.acceptStreams`); the session's `stream-token` (stored as
`STORAGE_KEYS.STREAM_TOKEN`) opens one `StreamConnection` per session (SSE via an injectable `EventSourceLike`, else
polling `cmd=stream-poll`), opened when a session arrives or a command runs, closed with the session or by
`closeStreams()`. `StreamTracker` holds the rules: a delta numbered last + 1 appends, any other number is a gap (deltas
ignored until a snapshot or the end; `MagidClient` then asks `cmd=stream-snapshot&stream-id=…` once); a snapshot
replaces the text; `done` replaces it with `value` and ends the stream. An entry that streams has `stream-ids` and a
placeholder `⟪stream:<id>⟫` per stream. Display text: `prepareDisplayText` turns each placeholder into a `stream` node
(`HtmlNode`, one `ANCHOR_CHAR` in the timeline, like an anchor); once the typewriter reaches it, the renderer shows
`state.streams[id].text` there as plain text and keeps it current (the stream itself is never typed out). Texts that
aren't display text use `fillStreams(text)`. Stream text is plain text, never markup. `StreamState.phase`:
`warming-up` (before the first text; a snapshot marked `warm-up` holds the tag's warm-up message), `receiving`,
`finished`; `streamClassName(state)` gives the element's classes (README table), so every renderer names them alike.

### HTML in display text (`html.ts`)

Narration and menu descriptions are parsed once by a small state machine into a sanitized tree (`HtmlNode[]`); renderers
build real elements from it, never `innerHTML`. Without `allowed-tags` (`htmlPolicy` null) nothing is parsed: plain text.
Otherwise:
- **Prose, not a tag** (text, no warning): anything not well-formed (`a < b`, `a<b!`, a trailing `<b`), and a would-be
  tag with a bare word that isn't an allowed attribute (`a<b and c>d`).
- **Tag not in `allowed-tags`**: removed, content kept, console warning.
- **Attribute with a value not in `allowed-tag-attributes`** (`id="x"`): removed from the tag, console warning. `on*` and
  `javascript:`/`vbscript:` URLs are always removed.
- A literal tag that would otherwise parse is written `&lt;b>` (in story XML: `&amp;lt;b>`).
- **Transformed tags** (`TAG_PROCESSORS`, the one place for them): `<title>` → `<span class="title">` (console log),
  since a body `<title>` is invisible and React 19 hoists it into `<head>`. `<img>` from the Magid server (`src` starting
  with `baseUrl`, i.e. a resolved `magid:///…`) gets `file-request-token` (`withFileRequestToken`), since an image request
  can't carry the `Magid-Session` header; external images are left alone so the token never leaves the server.

Reports go through an `HtmlReport` (removals `warn`, transformations `log`). Renderers call
`prepareDisplayText(raw, htmlPolicy, { baseUrl, fileRequestToken, anchors })` and re-parse when those change. It hands
the typewriter only the visible text (with `DCSTP_` markers); `truncateHtml` cuts the tree by visible characters, so tags
are never typed out: an element appears whole with its first character. `anchors` (the `text-anchor`s of the text's
detached elements) become `{ type: 'anchor' }` nodes worth one visible character (`ANCHOR_CHAR`, U+FFFC, in the
timeline): the renderer puts the detached element there, and it appears whole when its turn comes.

### Presentation semantics

- **Typewriter timeline** (`textTimeline.ts`): `DCSTP_{ms}@{text}` segments → cumulative-offset segments
  (`parseTextSegments`, `resolveCleanText`, `hasTimeLineStops`).
- **Typing styles** (`typingConfig.ts`, `getConsequentalTypingConfig`): classes `type-by-letter-{ms|slow|normal|fast|rapid}`
  / `type-by-word-{…}` (named speeds: slow 30, normal 20, fast 10, rapid 5 ms) and `animation-resets-{ms}` (plural).
  Only the first `type-by-*` class counts, whichever family: explicit classes come before implied ones, so they win.
- **Typing schedule** (`typingSchedule.ts`, `typingSchedule(timeline, typingConfig, skip)` → `{ text, steps }`): when
  a typewriter shows how much of the clean text (`{ at, length }`, last step = whole text; no steps = all at once).
  Renderers only set timers (rct's `useTypewriter`, magid-client-js). By letter (code points, never half a surrogate
  pair) or by word; each `DCSTP_` segment starts at its offset plus the typing time before it; without a typing class,
  segments appear whole at their offsets, and `skip` or a marker-free text shows everything at once.
- **Implied classes** (`impliedClasses.ts`, `applyImpliedClasses`): vars `implied-classes-of: pattern, …` add classes to
  elements whose **whole** class string matches: `x` equals, `x*` starts with, `*x` ends with, `*x*` contains. No
  chaining, no duplicates, explicit classes first. Renderers derive them (never mutate the data) and re-derive when
  `envVars` change.
- **Inline CSS** (`magidCss.ts`, `parseMagidCss`): per-element `css` strings → camelCased `MagidStyle` (a React `style`
  prop, or `Object.assign(el.style, …)`). Bare `left`/`top`/… numbers get `px` and imply `position: absolute`.
  `-mg-abs-x`/`-mg-abs-y` act like `left`/`top` and win over them (as in the JFX client). Window-level `-mg-*`
  (`-mg-window-*`, `-mg-resizable`, `-mg-screen`) and JavaFX-only `-fx-*` are dropped.
- **Scoped stylesheets** (`scopeStylesheet.ts`, `scopeStylesheet(css, scope)`), for a Magid embedded in someone else's
  page: `':host'` (CSS for a shadow root) rewrites only `:root`/`html`/`body` → `:host` (`body.x` → `:host(.x)`); an id
  scope (CSS for the page's `<head>`) prefixes every selector and turns those into the scope. Rules inside
  `@media`/`@supports`/`@container`/`@layer`/`@starting-style` are scoped too, `@keyframes` and statements are kept,
  `@font-face`/`@property` come back as `documentCss` (they don't work in a shadow root). A small scanner (strings,
  comments, parentheses), not regexes over the whole sheet. Story `url()`s are `magid:///`, resolved by the server
  when the sheet is fetched, so URLs aren't rewritten.
