import { isCommandAllowed, parseAllowedCommands } from './capabilities.ts';
import { parseResponse, type ParsedElement } from './elementFactory.ts';
import { ERROR_CODES, isConnectivityBlockingCode, isSyncCode } from './errorCodes.ts';
import { parseHtmlPolicy, type HtmlPolicy } from './html.ts';
import type { ConfigData, DetachedElementResponse, NarrationResponse, ServerErrorPayload, XmlEntry } from './protocol.ts';
import { memoryStorage, STORAGE_KEYS, type KeyValueStorage } from './storage.ts';
import * as transport from './transport.ts';
import type { FetchLike, TransportConfig } from './transport.ts';
import {
  parseStreamMessage, STREAM_ID_PARAM, STREAM_SNAPSHOT_COMMAND, StreamConnection, StreamTracker,
  type EventSourceFactory, type StreamMessage, type StreamState,
} from './streams.ts';

export interface MagidClientState {
  baseUrl: string;
  // The last command reached the server.
  connected: boolean;
  // A server session exists (possibly restored from storage).
  serverConnected: boolean;
  isLoading: boolean;
  error: string | null;
  connectivityBlockedError: { code: string; message: string } | null;

  sessionId: string | null;
  fileRequestToken: string | null;
  xmlList: XmlEntry[];
  serverName: string | null;
  serverVersion: string | null;
  serverDescription: string | null;
  serverIcon: string | null;

  currentScene: string;
  menuClass: string;
  // What to render for the last response; config/session/detached elements are already consumed.
  elements: ParsedElement[];
  // Server vars from config elements (incl. freshness-key and implied-classes-of: …).
  envVars: Record<string, string>;
  userInputs: Record<string, string>;
  // Stylesheet URLs the current story asked for (css-files / css-files-react), in order. Loading them is the
  // renderer's job (DOM helpers), since it needs the fileRequestToken and a document.
  stylesheets: string[];
  // Server settings from config: `allowed-commands` (null until announced: everything allowed, see can()) and the
  // HTML allowed in display text (null until `allowed-tags` is announced: plain text; see html.ts).
  allowedCommands: string[] | null;
  htmlPolicy: HtmlPolicy | null;
  // The caller's access, from the session start and the set-xml answer (null until announced, and on a server that
  // doesn't announce it: see mayUse). The categories hold for the session's current story.
  accessLevel: string | null;
  allowedCategories: string[] | null;
  // Streamed texts (options.streams): the session's stream token, and what each stream has so far. A renderer shows
  // an entry's text through fillStreams(text), which puts each stream's text in place of its placeholder.
  streamToken: string | null;
  streams: Record<string, StreamState>;
}

export interface MagidClientEvents {
  // Something the user should be told (sync recovery, server error message, …). Renderers show it as a toast etc.
  notice: { message: string };
  // The story asked for a view-port mode (currently only 'maximized'); the renderer decides whether to go fullscreen.
  viewport: { mode: string };
  // A stream's text changed (a delta, a snapshot, its end). `state.streams` has changed too.
  stream: { id: string; state: StreamState };
}

export interface MagidClientOptions {
  baseUrl: string;
  // Announced to the server as `client-type`: 'react', 'browser', 'angular', …
  clientType: string;
  fetch?: FetchLike;
  // Session persistence; in-memory by default (no persistence across reloads).
  storage?: KeyValueStorage;
  // Commands (server actions) this deployment never offers, whatever the server allows: 'reload-xml' or
  // 'xml:reload-xml'.
  disabledCommands?: string[];
  // Take streamed texts: send `accept-streams=true` and keep the session's stream connection open. Off by default:
  // whole texts, as before.
  streams?: boolean;
  // The EventSource to use (tests, polyfills); null polls instead. Defaults to globalThis.EventSource.
  eventSource?: EventSourceFactory | null;
  // When the server has lost the session (it restarted, the session expired) and the client opens a new one, load the
  // story the player chose with selectStory again instead of leaving the server's default story. The choice is kept
  // in storage, so a page reload after a server restart keeps it too. On by default.
  rearmStoryOnReconnect?: boolean;
}

// The session's `available-xmls`: the server sends it as a JSON string; an array or `{ xmls: [...] }` is taken as is.
function xmlListOf(value: unknown): XmlEntry[] {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(parsed)) return parsed as XmlEntry[];
  const xmls = (parsed as { xmls?: unknown } | null)?.xmls;
  return Array.isArray(xmls) ? xmls as XmlEntry[] : [];
}

// Commands that load a story from scratch: the previous story's CSS, vars, scene and inputs are dropped first.
const STORY_LOADING_COMMANDS = ['reload-xml', 'set-xml'];

// What a request asks for: a server action (`cmd=<action>`, gated by allowed-commands) or a reply to the story
// (`cmd=story-reply&reply=…`, always allowed; '' asks for the current menu). The kind is never guessed from the name.
type Command = { action: string; params?: Record<string, string> } | { reply: string };
const CURRENT_MENU: Command = { reply: '' };

// Server settings in config: applied to state, not passed on as story vars. Kept across story loads.
const ALLOWED_COMMANDS = 'allowed-commands';
const ALLOWED_TAGS = 'allowed-tags';
const ALLOWED_TAG_ATTRIBUTES = 'allowed-tag-attributes';

function parseServerError(raw: string): ServerErrorPayload | null {
  try {
    const json = JSON.parse(raw);
    if (json?.status === 'error') return json as ServerErrorPayload;
  } catch {
    // not JSON: not an error payload
  }
  return null;
}

// The server's answer to a stale freshness key or a scene the client has wrong: its current key and scene, with a
// message. The Magid server sends it without a status (story-server MagidServerCoreActions) and, since 2026-12-07,
// with a sync code (I091*, isSyncCode); one with status "error" is a sync reply too. It is recognized by its code or,
// for servers that send none, by its keys. Any other error carries neither: it is no sync problem, and a retry can't
// mend it.
type SyncReply = Pick<ServerErrorPayload, 'code' | 'message' | 'freshness-key' | 'current-scene'>;

function parseSyncReply(raw: string): SyncReply | null {
  try {
    const json = JSON.parse(raw);
    if (json && typeof json === 'object' && !Array.isArray(json) && !('responses' in json)
      && (isSyncCode(json.code) || typeof json['freshness-key'] === 'string' || typeof json['current-scene'] === 'string')) {
      return json as SyncReply;
    }
  } catch {
    // not JSON: not a sync reply
  }
  return null;
}

// Whether a reply is no scene: an error or a sync reply.
function isFailure(raw: string): boolean {
  return parseSyncReply(raw) !== null || parseServerError(raw) !== null;
}

function isStaleSessionError(error: ServerErrorPayload): boolean {
  if (error.code) return error.code === ERROR_CODES.SESSION_NOT_FOUND;
  return error.message === 'Client id/File request token was not found';
}

// Detached elements don't render standalone: each goes to the narration of its response batch whose text contains its
// anchor, otherwise to the batch's menu.
function collectDetached(elements: ParsedElement[], acc: DetachedElementResponse[]): void {
  for (const el of elements) {
    if (el.type === 'detached') acc.push(el.data);
    else if (el.type === 'responses') collectDetached(el.elements, acc);
  }
}

function narrationText(data: NarrationResponse): string {
  return data.narration ?? data.text ?? '';
}

function collectNarrationTexts(elements: ParsedElement[], acc: string[]): void {
  for (const el of elements) {
    if (el.type === 'narration') acc.push(narrationText(el.data));
    else if (el.type === 'responses') collectNarrationTexts(el.elements, acc);
  }
}

function anchoredIn(text: string, detached: DetachedElementResponse[]): DetachedElementResponse[] {
  return detached.filter((d) => d['text-anchor'] && text.includes(d['text-anchor']));
}

type Listener = (state: MagidClientState) => void;
type EventHandler<K extends keyof MagidClientEvents> = (event: MagidClientEvents[K]) => void;

export class MagidClient {
  private state: MagidClientState;
  private readonly listeners = new Set<Listener>();
  private readonly handlers = new Map<keyof MagidClientEvents, Set<(event: never) => void>>();
  private readonly clientType: string;
  private readonly fetchImpl?: FetchLike;
  private readonly storage: KeyValueStorage;
  private readonly disabledCommands: string[];
  private readonly streamsEnabled: boolean;
  private readonly rearmStory: boolean;
  private readonly eventSource?: EventSourceFactory | null;
  private readonly tracker = new StreamTracker();
  private connection: StreamConnection | null = null;
  private readonly snapshotsAsked = new Set<string>();
  // One command at a time: every command is chained onto the previous one.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: MagidClientOptions) {
    this.clientType = options.clientType;
    this.fetchImpl = options.fetch;
    this.storage = options.storage ?? memoryStorage();
    this.disabledCommands = options.disabledCommands ?? [];
    this.streamsEnabled = options.streams ?? false;
    this.eventSource = options.eventSource;
    this.rearmStory = options.rearmStoryOnReconnect ?? true;
    const sessionId = this.storage.get(STORAGE_KEYS.SESSION_ID) || null;
    this.state = {
      baseUrl: options.baseUrl,
      connected: false,
      serverConnected: !!sessionId,
      isLoading: false,
      error: null,
      connectivityBlockedError: null,
      sessionId,
      fileRequestToken: this.storage.get(STORAGE_KEYS.FILE_REQUEST_TOKEN) || null,
      xmlList: [],
      serverName: null,
      serverVersion: null,
      serverDescription: null,
      serverIcon: null,
      currentScene: '',
      menuClass: '',
      elements: [],
      envVars: {},
      userInputs: {},
      stylesheets: [],
      allowedCommands: null,
      htmlPolicy: null,
      accessLevel: null,
      allowedCategories: null,
      streamToken: this.storage.get(STORAGE_KEYS.STREAM_TOKEN) || null,
      streams: {},
    };
  }

  // ---- observing -------------------------------------------------------------------------------------------------

  // Immutable snapshot; a new object after every change (works with useSyncExternalStore, zustand, signals, …).
  getState(): MagidClientState {
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  on<K extends keyof MagidClientEvents>(event: K, handler: EventHandler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(handler);
    return () => { set.delete(handler); };
  }

  private set(patch: Partial<MagidClientState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  private emit<K extends keyof MagidClientEvents>(event: K, payload: MagidClientEvents[K]): void {
    const set = this.handlers.get(event) as Set<EventHandler<K>> | undefined;
    set?.forEach((h) => h(payload));
  }

  // ---- capabilities ----------------------------------------------------------------------------------------------

  // Whether the UI should offer a command (e.g. 'reload-xml' for a reset button). Server actions need to be in the
  // server's `allowed-commands` (everything is allowed until it announces them); other names pass; the operator's
  // disabledCommands always win. Disabled actions are refused locally. Story replies (send) are never checked.
  can(command: string): boolean {
    return isCommandAllowed(command, this.state.allowedCommands, this.disabledCommands);
  }

  // Whether the caller may use a command category (e.g. 'save' for a save button), as the server announced for the
  // session's story. Everything until the server has announced its categories (a server before 2026-11-30 never
  // does): the server still refuses what its policy doesn't allow. The UI decides which category a control needs.
  mayUse(category: string): boolean {
    return this.state.allowedCategories === null || this.state.allowedCategories.includes(category);
  }

  // ---- commands --------------------------------------------------------------------------------------------------

  // Sends a reply to the story (button press, `update-symbol`, '' for "current menu") as `cmd=story-reply`, even when
  // it is named like a server action. Queued: resolves when this reply has been handled.
  send(reply: string): Promise<void> {
    return this.enqueue(() => this.run({ reply })).then(() => undefined);
  }

  // Loads another story (set-xml). Resolves to false when the client refused it or the server rejected the XML. The
  // story is remembered, to be loaded again when a lost session is replaced (rearmStoryOnReconnect).
  selectStory(xmlPath: string): Promise<boolean> {
    return this.enqueue(async () => {
      const ok = await this.run({ action: 'set-xml', params: { path: xmlPath } });
      if (ok) this.storage.set(STORAGE_KEYS.STORY_PATH, xmlPath);
      return ok;
    });
  }

  // Restarts the current story (reload-xml). Resolves to false when refused or rejected.
  resetStory(): Promise<boolean> {
    return this.enqueue(() => this.run({ action: 'reload-xml' }));
  }

  setUserInput(name: string, value: string): void {
    this.set({ userInputs: { ...this.state.userInputs, [name]: value } });
  }

  setBaseUrl(url: string): void {
    if (this.state.baseUrl === url) return;
    this.closeStreams();
    this.set({
      baseUrl: url,
      xmlList: [],
      serverConnected: false,
      serverName: null,
      serverVersion: null,
      serverDescription: null,
      serverIcon: null,
      allowedCommands: null,
      htmlPolicy: null,
    });
  }

  refreshXmlList(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.can('list-xmls')) return;
      try {
        const list = await transport.getXmlList(this.transportConfig(this.state.sessionId));
        if (list.length > 0) this.set({ xmlList: list });
      } catch {
        // silent — list stays as-is
      }
    });
  }

  endSession(): Promise<void> {
    return this.enqueue(async () => {
      try {
        if (this.can('end-session')) await transport.endSession(this.transportConfig(this.state.sessionId));
      } catch {
        // Session may already be gone on the server side; proceed with cleanup.
      }
      this.clearSession();
      this.storage.set(STORAGE_KEYS.STORY_PATH, '');  // the player left: the next session starts afresh
      this.set({
        connected: false,
        serverConnected: false,
        elements: [],
        menuClass: '',
        currentScene: '',
        envVars: {},
        userInputs: {},
        stylesheets: [],
        allowedCommands: null,
        htmlPolicy: null,
        connectivityBlockedError: null,
      });
    });
  }

  // Applies a raw server response. Returns false when it was an error payload or not JSON (nothing to render).
  loadResponse(raw: string): boolean {
    let json: object;
    try {
      json = JSON.parse(raw);
    } catch {
      this.set({ error: 'Server returned unexpected data' });
      return false;
    }

    if ((json as { status?: string }).status === 'error') {
      this.handleServerError(json as ServerErrorPayload);
      this.set({ elements: [] });
      return false;
    }

    const parsed = parseResponse(json, this.state.baseUrl);

    const detachedElements: DetachedElementResponse[] = [];
    collectDetached(parsed, detachedElements);
    const narrationTexts: string[] = [];
    collectNarrationTexts(parsed, narrationTexts);
    const forMenu = detachedElements.filter((d) => !narrationTexts.some((t) => anchoredIn(t, [d]).length > 0));

    // Pre-pass: apply session credentials before config so the file-request-token is available when CSS files from
    // the same response are loaded.
    for (const el of parsed) {
      this.applySession(el);
      this.applyAccess(el);
      if (el.type === 'responses') {
        el.elements.forEach((child) => {
          this.applySession(child);
          this.applyAccess(child);
        });
      }
    }

    let sawMenu = false;
    const consume = (el: ParsedElement): ParsedElement | null => {
      if (el.type === 'config') {
        this.applyConfig(el.data.config);
        return null;
      }
      if (el.type === 'session' || el.type === 'access' || el.type === 'detached') return null;
      if (el.type === 'menu') {
        sawMenu = true;
        const name = el.data['menu-name'] ?? el.data.menu;
        if (name) this.set({ currentScene: name, menuClass: el.data['menu-class'] ?? '' });
        return { ...el, data: { ...el.data, 'detached-elements': forMenu } };
      }
      if (el.type === 'narration') {
        const own = anchoredIn(narrationText(el.data), detachedElements);
        if (own.length) return { ...el, data: { ...el.data, 'detached-elements': own } };
      }
      return el;
    };

    const renderElements: ParsedElement[] = [];
    for (const el of parsed) {
      if (el.type === 'responses') {
        const inner = el.elements.map(consume).filter((e): e is ParsedElement => e !== null);
        renderElements.push({ type: 'responses', elements: inner });
      } else {
        const kept = consume(el);
        if (kept) renderElements.push(kept);
      }
    }

    // A new menu invalidates whatever the user typed into the previous one's inputs; seed fresh defaults from any
    // "input-value" on this batch's detached elements.
    if (sawMenu) {
      const initialInputs: Record<string, string> = {};
      for (const d of detachedElements) {
        if (d['element-type'] === 'input' && d['input-name'] && d['input-value'] !== undefined) {
          initialInputs[d['input-name']] = d['input-value'];
        }
      }
      this.set({ userInputs: initialInputs });
    }
    this.set({ elements: renderElements, error: null, connectivityBlockedError: null });
    return true;
  }

  // ---- internals -------------------------------------------------------------------------------------------------

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private transportConfig(sessionId: string | null): TransportConfig {
    return {
      baseUrl: this.state.baseUrl, clientType: this.clientType, fetch: this.fetchImpl, sessionId: sessionId ?? undefined,
      acceptStreams: this.streamsEnabled,
    };
  }

  // ---- streams ---------------------------------------------------------------------------------------------------

  // A text with each stream placeholder replaced by that stream's text so far. Insert the result as text: stream text
  // is never markup.
  fillStreams(text: string): string {
    return this.tracker.fillStreams(text);
  }

  // Ends the stream connection (a renderer unmounting). The next command opens it again.
  closeStreams(): void {
    this.connection?.stop();
    this.connection = null;
  }

  // Opens the stream connection when streams are on and the session has a token.
  private ensureStreams(): void {
    if (!this.streamsEnabled || !this.state.streamToken || this.connection) return;
    this.connection = new StreamConnection({
      baseUrl: this.state.baseUrl,
      clientType: this.clientType,
      streamToken: this.state.streamToken,
      fetch: this.fetchImpl,
      eventSource: this.eventSource,
      onMessage: (message) => this.applyStreamMessage(message),
    });
    this.connection.start();
  }

  // Applies one stream message (from the connection, or a snapshot this client asked for).
  applyStreamMessage(message: StreamMessage): void {
    const id = message['stream-id'];
    const state = this.tracker.handle(message);
    if (state) {
      this.snapshotsAsked.delete(id);
      this.set({ streams: { ...this.state.streams, [id]: state } });
      this.emit('stream', { id, state });
    } else if (this.tracker.stateOf(id)?.gap) {
      void this.askSnapshot(id);
    }
  }

  // After a gap: the stream's text so far (or its end), once per gap.
  private async askSnapshot(id: string): Promise<void> {
    if (this.snapshotsAsked.has(id)) return;
    this.snapshotsAsked.add(id);
    try {
      const raw = await transport.sendCommand(this.transportConfig(this.state.sessionId), STREAM_SNAPSHOT_COMMAND,
        { [STREAM_ID_PARAM]: id });
      const events = (JSON.parse(raw) as { 'stream-events'?: unknown[] })['stream-events'] ?? [];
      for (const event of events) {
        const message = parseStreamMessage(event);
        if (message) this.applyStreamMessage(message);
      }
    } catch {
      this.snapshotsAsked.delete(id);  // the stream's end will still come
    }
  }

  private request(command: Command, extra: Record<string, string>, sessionId: string | null): Promise<string> {
    const config = this.transportConfig(sessionId);
    if ('reply' in command) return transport.sendStoryReply(config, command.reply, extra);
    return transport.sendCommand(config, command.action, { ...extra, ...command.params });
  }

  private userInputExtra(): Record<string, string> {
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.state.userInputs)) extra[`user-input-${k}`] = v;
    return extra;
  }

  // Runs one command including the sync/session recovery protocol. Never throws; failures end up in state/notices.
  private async run(command: Command): Promise<boolean> {
    this.ensureStreams();  // a session restored from storage reopens its stream connection here
    const action = 'action' in command ? command.action : null;
    if (action !== null && !this.can(action)) {
      this.emit('notice', { message: `"${action}" is not available.` });
      return false;
    }

    // The last scene stays in `elements` while the request runs, so that the renderer never shows an empty pane
    // between two scenes (a visible blink): the answer replaces it in one state change. Renderers mark it busy while
    // `isLoading` (no second click on its buttons).
    if (action !== null && STORY_LOADING_COMMANDS.includes(action)) {
      // A new story is loaded: its config (incl. freshness-key) arrives with the response. The old story's scene goes
      // now, with its stylesheets.
      this.set({
        isLoading: true, error: null,
        elements: [], stylesheets: [], currentScene: '', menuClass: '', envVars: {}, userInputs: {},
      });
    } else {
      this.set({ isLoading: true, error: null });
    }

    const extra: Record<string, string> = this.userInputExtra();
    const freshnessKey = this.state.envVars['freshness-key'];
    if (freshnessKey) extra['freshness-key'] = freshnessKey;
    const currentScene = this.state.currentScene;
    if (currentScene) extra['current-scene'] = currentScene;

    try {
      const sessionId = this.state.sessionId;
      const raw = await this.request(command, extra, sessionId);
      const sync = parseSyncReply(raw);
      const serverError = sync ? null : parseServerError(raw);

      if (sync) return await this.resync(command, sync, currentScene, sessionId);
      if (serverError) return await this.recoverFromError(serverError);

      const ok = this.loadResponse(raw);
      this.set({ connected: true });
      return ok;
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : 'Connection failed', connected: false });
      return false;
    } finally {
      this.set({ isLoading: false });
    }
  }

  // A server error (not a sync reply): a lost session is replaced; any other error is shown as the server words it,
  // and the scene stays (a blocking one also blocks the story). Nothing is retried: a retry can't mend these.
  private async recoverFromError(serverError: ServerErrorPayload): Promise<boolean> {
    // Stale session: credentials rejected by the server — drop them and re-establish.
    if (isStaleSessionError(serverError)) {
      this.clearSession();
      const recoveryRaw = await this.request(CURRENT_MENU, {}, null);
      if (parseServerError(recoveryRaw)) {
        this.emit('notice', { message: 'Session expired — could not re-establish connection.' });
        return false;
      }
      // The new session starts on the server's default story: load the player's story again before showing anything,
      // so the default story's scene never appears.
      if (!await this.rearmStoryInNewSession(recoveryRaw)) this.loadResponse(recoveryRaw);
      this.set({ connected: true });
      return false;
    }

    // Fatal/blocking errors (e.g. a story file that can't be parsed) also end the scene.
    this.handleServerError(serverError);
    if (isConnectivityBlockingCode(serverError.code)) this.set({ elements: [] });
    return false;
  }

  // A sync reply: the client's freshness key or scene was out of date. A wrong scene dismisses the action and fetches
  // the server's scene; a stale key retries the same command (reply or action) once with the server's key.
  private async resync(command: Command, sync: SyncReply, currentScene: string, sessionId: string | null): Promise<boolean> {
    const correctedKey = sync['freshness-key'];
    const correctedScene = sync['current-scene'];
    const envVars = { ...this.state.envVars };
    if (correctedKey) envVars['freshness-key'] = correctedKey;

    // Scene mismatch: the client was on a different scene than the server. Dismiss the action and re-fetch the
    // current menu instead.
    if (correctedScene !== undefined && correctedScene !== currentScene) {
      this.set({ envVars, currentScene: correctedScene });
      this.emit('notice', { message: 'Your action was dismissed — the client was out of sync. The current menu has been restored.' });

      const recoveryExtra: Record<string, string> = {};
      if (correctedKey) recoveryExtra['freshness-key'] = correctedKey;
      if (correctedScene) recoveryExtra['current-scene'] = correctedScene;
      const recoveryRaw = await this.request(CURRENT_MENU, recoveryExtra, sessionId);
      if (!isFailure(recoveryRaw)) {
        this.loadResponse(recoveryRaw);
        this.set({ connected: true });
      }
      return false;
    }

    // Freshness key mismatch: retry the same request (same reply or action) once with the corrected key.
    this.set({ envVars, ...(correctedScene !== undefined && { currentScene: correctedScene }) });
    const retryExtra: Record<string, string> = this.userInputExtra();
    if (correctedKey) retryExtra['freshness-key'] = correctedKey;
    if (correctedScene) retryExtra['current-scene'] = correctedScene;

    const retryRaw = await this.request(command, retryExtra, sessionId);
    if (parseSyncReply(retryRaw)) {
      this.emit('notice', { message: 'Cannot synchronize with server — please try again or reconnect.' });
      return false;
    }
    const retryError = parseServerError(retryRaw);
    if (retryError) {
      this.handleServerError(retryError);
      return false;
    }
    const ok = this.loadResponse(retryRaw);
    this.set({ connected: true });
    return ok;
  }

  // After a lost session was replaced: takes the new session's credentials from the session-start answer without
  // rendering it, loads the remembered story (set-xml) and then its current menu. Returns false when there is nothing
  // to re-arm or it failed before anything was shown; the caller then shows the session start's own answer (the
  // default story).
  private async rearmStoryInNewSession(sessionStartRaw: string): Promise<boolean> {
    const storyPath = this.rearmStory ? this.storage.get(STORAGE_KEYS.STORY_PATH) : null;
    if (!storyPath || !this.can('set-xml')) return false;
    this.adoptCredentials(sessionStartRaw);
    if (!this.state.sessionId || !this.mayUse('choose-story')) return false;
    const sessionId = this.state.sessionId;
    const chosen = await this.request({ action: 'set-xml', params: { path: storyPath } }, {}, sessionId);
    if (isFailure(chosen)) {
      this.storage.set(STORAGE_KEYS.STORY_PATH, '');
      this.emit('notice', { message: 'The server lost your session; your story could not be loaded again, so its default story is shown.' });
      return false;
    }
    this.adoptCredentials(chosen);  // the set-xml answer: the caller's access for this story
    this.set({ elements: [], stylesheets: [], currentScene: '', menuClass: '', envVars: {}, userInputs: {} });
    const menuRaw = await this.request(CURRENT_MENU, {}, sessionId);
    if (isFailure(menuRaw)) {
      this.emit('notice', { message: 'The server lost your session; your story was loaded again, but its scene could not be shown.' });
      return true;
    }
    this.loadResponse(menuRaw);
    this.emit('notice', { message: 'The server lost your session; your story was loaded again from its start.' });
    return true;
  }

  // Applies an answer's session credentials and access, rendering nothing (rearmStoryInNewSession).
  private adoptCredentials(raw: string): void {
    let json: object;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    for (const el of parseResponse(json, this.state.baseUrl)) {
      this.applySession(el);
      this.applyAccess(el);
      if (el.type === 'responses') {
        el.elements.forEach((child) => {
          this.applySession(child);
          this.applyAccess(child);
        });
      }
    }
  }

  private handleServerError(error: ServerErrorPayload): void {
    if (error.message) this.emit('notice', { message: error.message });
    if (isConnectivityBlockingCode(error.code)) {
      this.set({ connectivityBlockedError: { code: error.code ?? 'UNKNOWN', message: error.message ?? 'The story cannot continue.' } });
    }
  }

  private applySession(el: ParsedElement): void {
    if (el.type !== 'session') return;
    const {
      'session-id': sessionId,
      'file-request-token': token,
      'available-xmls': xmls,
      'server-name': serverName,
      'server-version': serverVersion,
      'server-description': serverDescription,
      'server-icon': serverIcon,
    } = el.data;
    const patch: Partial<MagidClientState> = {};
    if (sessionId) {
      Object.assign(patch, { sessionId, serverConnected: true });
      this.storage.set(STORAGE_KEYS.SESSION_ID, sessionId);
    }
    if (token) {
      patch.fileRequestToken = token;
      this.storage.set(STORAGE_KEYS.FILE_REQUEST_TOKEN, token);
    }
    const streamToken = el.data['stream-token'];
    if (streamToken && streamToken !== this.state.streamToken) {
      patch.streamToken = streamToken;
      this.storage.set(STORAGE_KEYS.STREAM_TOKEN, streamToken);
      this.closeStreams();  // a new session: a new connection
    }
    if (xmls) patch.xmlList = xmlListOf(xmls);
    if (serverName !== undefined) patch.serverName = serverName;
    if (serverVersion !== undefined) patch.serverVersion = serverVersion;
    if (serverDescription !== undefined) patch.serverDescription = serverDescription;
    if (serverIcon !== undefined) patch.serverIcon = serverIcon;
    this.set(patch);
    this.ensureStreams();
  }

  // The caller's access: the session start announces it, and every set-xml answer again for the new story.
  private applyAccess(el: ParsedElement): void {
    if (el.type !== 'access') return;
    const categories = el.data['allowed-categories'];
    this.set({
      accessLevel: el.data['access-level'],
      allowedCategories: Array.isArray(categories) ? [...categories] : null,
    });
  }

  private applyConfig(data: ConfigData): void {
    // A client-type specific list (css-files-react, css-files-browser, …) replaces the generic one.
    const cssFiles = data[`css-files-${this.clientType}`] ?? data['css-files'];
    if (cssFiles) {
      const urls = cssFiles.split(';').map((u) => u.trim()).filter(Boolean);
      const stylesheets = [...this.state.stylesheets];
      for (const url of urls) if (!stylesheets.includes(url)) stylesheets.push(url);
      this.set({ stylesheets });
    }

    if (data[ALLOWED_COMMANDS] !== undefined) {
      this.set({ allowedCommands: parseAllowedCommands(data[ALLOWED_COMMANDS]) });
    }
    if (data[ALLOWED_TAGS] !== undefined) {
      this.set({ htmlPolicy: parseHtmlPolicy(data[ALLOWED_TAGS], data[ALLOWED_TAG_ATTRIBUTES]) });
    }

    const envVars = { ...this.state.envVars };
    for (const [k, v] of Object.entries(data)) {
      if (k.startsWith('css-files') || v === undefined) continue;
      if (k === ALLOWED_COMMANDS || k === ALLOWED_TAGS || k === ALLOWED_TAG_ATTRIBUTES) continue;
      if (k === 'view-port') this.emit('viewport', { mode: v });
      else if (k === 'menu-position') console.warn('[magid] menu-position is not implemented');
      envVars[k] = v;
    }
    this.set({ envVars });
  }

  private clearSession(): void {
    this.storage.set(STORAGE_KEYS.SESSION_ID, '');
    this.storage.set(STORAGE_KEYS.FILE_REQUEST_TOKEN, '');
    this.storage.set(STORAGE_KEYS.STREAM_TOKEN, '');
    this.closeStreams();
    this.tracker.clear();
    this.snapshotsAsked.clear();
    // the next session announces its own access
    this.set({ sessionId: null, fileRequestToken: null, streamToken: null, streams: {}, accessLevel: null, allowedCategories: null });
  }
}
