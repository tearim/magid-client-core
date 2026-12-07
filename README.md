# @magiden/client-core

The framework-free client for the Magid storytelling server: transport, session and recovery
protocol, response parsing and presentation semantics. No DOM and no framework, zero runtime dependencies. Use it from
React, Angular, a plain page or Node, and only draw what it hands you.

```ts
import { MagidClient, prepareDisplayText, truncateHtml } from '@magiden/client-core';

const client = new MagidClient({ baseUrl: 'https://stories.example.org', clientType: 'pure' });

client.subscribe((state) => {
  // state.elements: what to render (narration, menus, …); state.stylesheets: CSS the story asks for;
  // state.htmlPolicy: which HTML the server allows in display text.
});
client.on('notice', ({ message }) => console.info(message));

await client.send('');                 // open a session / fetch the current menu
await client.send('go-north');         // reply to the story: cmd=story-reply&reply=go-north
if (client.can('reload-xml')) await client.resetStory();
```

- **One command at a time:** commands are queued; each resolves when it has finished.
- **A lost session keeps its story:** when the server lost the session (it restarted, the session expired), the
  client opens a new one and loads the story the player chose with `selectStory` again, instead of the server's
  default story, also after a page reload (the choice is kept in storage). `rearmStoryOnReconnect: false` turns it off.
- **Server errors as the server words them:** a reply carrying a sync code (`I09100`–`I09102`, `isSyncCode`), or
  `freshness-key` or `current-scene`, is a sync reply
  (a stale key is retried once with the server's key; a wrong scene dismisses the action and fetches the server's
  scene), and is never shown as a scene. Every other error reaches the UI as a `notice` with the server's message,
  the scene kept; it is never retried.
- **Server capabilities:** `can(command)` follows the server's `allowed-commands`; disallowed commands are refused
  without a request.
- **The caller's access:** `state.accessLevel` (`anon`, `user`, `moderator`, `admin`) and `state.allowedCategories`
  come with the session start and every story choice; `mayUse(category)` (e.g. `'save'`) tells a UI whether to show a
  control. Until a server announces them (servers before 2026-11-30 don't), everything is allowed; the server still
  refuses what its policy doesn't.
- **Display text** may carry HTML the server allows. `prepareDisplayText` returns a sanitized tree (never use
  `innerHTML`) and the visible text for typewriter effects.
- `fetch` and storage are injectable (`MagidClientOptions`); by default the session lives in memory.

### Streamed texts

A server may stream text a tag goes on producing (a model's reply). Opt in with `streams: true`: the client then sends
`accept-streams=true` with every request and keeps the session's stream connection (SSE; polling without
`EventSource`). An entry that streams lists its streams in `stream-ids` and holds a placeholder per stream; show it
through `fillStreams`, and render again on the `stream` event (or on every state change):

```ts
const client = new MagidClient({ baseUrl, clientType: 'pure', streams: true });
client.on('stream', () => render());                    // a delta, a snapshot, or the stream's end arrived
const text = client.fillStreams(narration.narration);  // ⟪stream:str-…⟫ → the text so far; insert it as text
client.closeStreams();                                  // e.g. when the view unmounts; the next command reopens it
```

Display text gets this for free: `prepareDisplayText` turns each placeholder into a `stream` node (one character of
the timeline, like an anchor); render it as `state.streams[id]?.text ?? ''`, kept current, on an element with the
classes `streamClassName(state.streams[id])`:

| Class | When |
|---|---|
| `magid-stream` | always |
| `magid-stream-warming-up` | before the stream's first text: the tag's warm-up message ("The wizard ponders…"), or nothing |
| `magid-stream-receiving` | the text is arriving |
| `magid-stream-finished` | the stream has ended; with `magid-stream-ok`, `-failed`, `-cancelled` or `-timeout` |

Streaming is not typing. Typing (`type-by-letter-*`, `type-by-word-*`, `DCSTP_` pauses; `typingSchedule`) is an
animation the client plays over a text it already has. A stream is text that doesn't exist yet: it appears as it
arrives, never typed out. The typewriter reaches the stream's place as one unit, shows what has arrived so far and
moves on; the stream goes on growing there. Stream text is plain text:
never insert it as HTML. The pieces (`StreamTracker`, `StreamConnection`,
`parseStreamMessage`, `streamIdsOf`) are exported for renderers that manage streams themselves.

## Changes

- **Unreleased**: the server's sync codes (`I09100` out of sync, `I09101` no freshness key, `I09102` wrong freshness
  key) are in `ERROR_CODES`; a reply carrying one is a sync reply (`isSyncCode`), as one recognized by its keys.
- **0.9.5**: sync replies are recognized by their keys (`freshness-key`, `current-scene`), with or without a
  `status`: the Magid server sends them without one, so 0.9.4 loaded them as an empty scene and never corrected the
  key. Any other error is no longer retried: its `message` is the `notice` (before, a second failure ended in "Cannot
  synchronize with server" whatever the cause, e.g. `set-xml` without a session).
- **0.9.4**: a lost session keeps its story: `selectStory`'s story is remembered (`STORAGE_KEYS.STORY_PATH`) and
  loaded again when a new session replaces a lost one, before anything is shown; option `rearmStoryOnReconnect`
  (default on); `endSession` forgets the story. If the story can't be loaded, the default one stays, with a `notice`.
- **0.9.3**: no blank pane between scenes: while a command runs, `state.elements` keeps the last answer (with
  `isLoading` true) until the next answer replaces it in one state change; before, it was emptied as the command was
  sent, so renderers showed nothing for the whole round trip (a visible blink). Loading another story (`set-xml`,
  `reload-xml`) still empties it at once, with the stylesheets. Renderers should keep the old scene's buttons
  disabled while `isLoading` and treat each new `elements` array as a new scene.
- **0.9.2**: the caller's access: `state.accessLevel`, `state.allowedCategories` and `mayUse(category)`, from the
  session start's and the `set-xml` answer's `access-level` and `allowed-categories` (an `access` element in
  `parseResponse`; types `AccessResponse`, `AccessLevelName`, `CommandCategoryName`). Ending the session forgets them.
- **0.9.1**: stream phases: `StreamState.phase` (`warming-up`, `receiving`, `finished`; a snapshot marked
  `warm-up` holds a tag's warm-up message); `streamClassName(state)`, the classes a renderer puts on a stream's
  element (`magid-stream-open` is gone: `-warming-up` and `-receiving` replace it).
- **0.9.0**: `prepareDisplayText` turns stream placeholders into `stream` nodes (`HtmlNode` gains a variant: a
  renderer's tree walk must handle it); `splitStreams`, `splitStreamPlaceholders`.
- **0.8.0**: streamed texts (`streams: true`, `fillStreams`, `closeStreams`, the `stream` event, `state.streams`,
  `state.streamToken`; `StreamTracker`, `StreamConnection` in `streams.ts`). Needs a server with `cmd=stream`; an
  older one ignores `accept-streams` and sends whole texts.
- **0.7.0**: `typingSchedule(timeline, typingConfig, skip)`: the typewriter's timing (`DCSTP_` offsets, typing by
  letter or word) as `{ text, steps: [{ at, length }] }`, so every renderer types the same way.
- **0.6.1**: the story list the server sends with a new session (`available-xmls`, a JSON string) reaches
  `state.xmlList`; it used to stay empty until `refreshXmlList`.
- **0.6.0**: `scopeStylesheet(css, scope)` scopes a stylesheet to an embedded Magid (a shadow root with
  `':host'`, or a selector such as `'#magid-app'`); `@font-face`/`@property` come back separately for the page.
- **0.5.1**: only the first `type-by-*` class counts, so an explicit `type-by-letter-*` is no longer overridden by an
  implied `type-by-word-*` (the config used to set both, and renderers picked word).
- **0.5.0** (breaking): replies to the story are sent as `cmd=story-reply&reply=<reply>`; `cmd` only names server
  commands, so a story can use any word, even one named like a server command. `send(reply)` always sends a story reply
  (`''` still goes out as `cmd=`); `selectStory`/`resetStory` and the other server actions keep `cmd=<name>`. New:
  `sendStoryReply`, `STORY_REPLY`. Needs a server that knows `story-reply`; an older one takes `story-reply` itself as the
  player's reply.
- **0.4.0** (breaking): the session id is sent in the `Magid-Session` header instead of `Authorization: Bearer …`,
  which the server now reserves for a user's identity token. Needs a server that reads `Magid-Session`.
  `TransportConfig.authToken` is renamed `sessionId`.

## Development

```sh
npm install        # also builds dist/
npm test           # vitest (Node), through scripts/vitest.mjs; arguments: npm test -- src/client.test.ts
npm run typecheck
npm run lint
npm run build
```

`npm test` starts Vitest from the project's real path, so the tests run the same whether a Windows terminal spells the
drive `C:\` or `c:\` (Vitest started directly from `c:\` loads itself twice and fails every suite).

## License

[Apache-2.0](LICENSE)
