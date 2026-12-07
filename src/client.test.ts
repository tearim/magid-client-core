import { describe, it, expect } from 'vitest';
import { MagidClient, type MagidClientOptions } from './client.ts';
import { memoryStorage, STORAGE_KEYS } from './storage.ts';
import { ERROR_CODES } from './errorCodes.ts';
import type { FetchLike } from './transport.ts';

const BASE = 'http://localhost:8090';

interface Request { cmd: string; params: Record<string, string>; session?: string; authorization?: string }

// Fake server: answers requests with scripted bodies in order and records what the client sent.
function fakeServer(...bodies: (object | string | Error)[]) {
  const requests: Request[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const params: Record<string, string> = {};
    for (const [k, v] of (u.searchParams as unknown as Iterable<[string, string]>)) params[k] = v;
    requests.push({ cmd: params.cmd, params, session: init?.headers?.['Magid-Session'], authorization: init?.headers?.Authorization });
    const body = bodies.shift();
    if (body === undefined) throw new Error(`unexpected request: ${url}`);
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  return { fetch, requests };
}

function client(fetch: FetchLike, options: Partial<MagidClientOptions> = {}) {
  const c = new MagidClient({ baseUrl: BASE, clientType: 'browser', fetch, ...options });
  const notices: string[] = [];
  c.on('notice', (n) => notices.push(n.message));
  return { c, notices };
}

const session = { 'session-id': 'sess-1', 'file-request-token': 'tok-1', 'server-name': 'Magid' };
const menu = (name: string, extra: object = {}) => ({ menu: name, 'menu-description': `You are at ${name}.`, ...extra });
const config = (vars: Record<string, string>) => ({ config: vars });
const error = (payload: object) => ({ status: 'error', ...payload });
// The Magid server's answer to a stale freshness key or a wrong scene: no status, the server's key and scene.
const syncReply = (payload: object) => ({ message: 'Freshness key is wrong.', ...payload });

describe('MagidClient: responses', () => {
  it('applies session, config and menu from one batch and renders only the menu', async () => {
    const storage = memoryStorage();
    const { fetch } = fakeServer({
      responses: [session, config({ 'freshness-key': 'k1', 'css-files': 'magid:///a.css;magid:///b.css' }), menu('inn')],
    });
    const { c } = client(fetch, { storage });

    await c.send('');

    const s = c.getState();
    expect(s.sessionId).toBe('sess-1');
    expect(s.fileRequestToken).toBe('tok-1');
    expect(s.serverName).toBe('Magid');
    expect(storage.get(STORAGE_KEYS.SESSION_ID)).toBe('sess-1');
    expect(s.envVars['freshness-key']).toBe('k1');
    expect(s.stylesheets).toEqual([`${BASE}/a.css`, `${BASE}/b.css`]);
    expect(s.currentScene).toBe('inn');
    expect(s.connected).toBe(true);
    expect(s.isLoading).toBe(false);
    expect(s.elements).toHaveLength(1);
    const batch = s.elements[0];
    expect(batch.type === 'responses' && batch.elements.map((e) => e.type)).toEqual(['menu']);
  });

  it('prefers the css-files list for its own client type', async () => {
    const { fetch } = fakeServer(config({ 'css-files': 'magid:///generic.css', 'css-files-browser': 'magid:///browser.css' }));
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().stylesheets).toEqual([`${BASE}/browser.css`]);
    expect(c.getState().envVars).toEqual({});
  });

  it('staples detached elements onto the menu of the same batch and seeds input values', async () => {
    const input = { detached: 'append', 'element-type': 'input', 'input-name': 'name', 'input-value': 'Alia' };
    const { fetch } = fakeServer({ responses: [menu('gate'), input] });
    const { c } = client(fetch);

    await c.send('');

    const batch = c.getState().elements[0];
    expect(batch.type).toBe('responses');
    if (batch.type !== 'responses') return;
    expect(batch.elements).toHaveLength(1);
    const m = batch.elements[0];
    expect(m.type === 'menu' && m.data['detached-elements']).toEqual([input]);
    expect(c.getState().userInputs).toEqual({ name: 'Alia' });
  });

  it('hands a detached element to the narration that holds its anchor, and the rest to the menu', async () => {
    const hermit = { image: 'magid:///hermit.png', 'text-anchor': 'IMAGE_ANCHOR_1', 'element-type': 'image' };
    const input = { detached: 'by-anchor', 'text-anchor': 'INPUT_ANCHOR_2', 'element-type': 'input', 'input-name': 'n' };
    const standalone = { image: 'https://cataas.com/gif', 'element-type': 'image' };
    const { fetch } = fakeServer({
      responses: [standalone, hermit, { text: 'The Hermit IMAGE_ANCHOR_1and more' }, input,
        { ...menu('gate'), 'menu-description': 'Name: INPUT_ANCHOR_2' }],
    });
    const { c } = client(fetch);

    await c.send('');

    const batch = c.getState().elements[0];
    if (batch.type !== 'responses') throw new Error('expected a batch');
    expect(batch.elements.map((e) => e.type)).toEqual(['image', 'narration', 'menu']);
    const [image, narration, m] = batch.elements;
    expect(image.type === 'image' && image.data.image).toBe('https://cataas.com/gif');
    expect(narration.type === 'narration' && narration.data['detached-elements'])
      .toEqual([{ ...hermit, image: `${BASE}/hermit.png`, detached: 'by-anchor' }]);
    expect(m.type === 'menu' && m.data['detached-elements']).toEqual([input]);
  });

  it('emits a viewport event for the view-port var', async () => {
    const { fetch } = fakeServer(config({ 'view-port': 'maximized' }));
    const { c } = client(fetch);
    const modes: string[] = [];
    c.on('viewport', (v) => modes.push(v.mode));
    await c.send('');
    expect(modes).toEqual(['maximized']);
  });

  it('reports a non-JSON body as an error', async () => {
    const { fetch } = fakeServer('<html>');
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().error).toBe('Server returned unexpected data');
  });

  it('keeps the last scene while a reply runs and replaces it with the answer in one change', async () => {
    const { fetch } = fakeServer({ responses: [session, menu('inn')] }, menu('cellar'));
    const { c } = client(fetch);
    await c.send('');
    const before = c.getState().elements;
    const seen: { loading: boolean; elements: unknown }[] = [];
    c.subscribe((st) => seen.push({ loading: st.isLoading, elements: st.elements }));

    await c.send('down');

    expect(seen.some((st) => st.loading), 'precondition: the reply was observed while loading').toBe(true);
    const after = c.getState().elements;
    expect(after).not.toBe(before);
    expect(seen.every((st) => st.elements === before || st.elements === after)).toBe(true);
    expect(c.getState().currentScene).toBe('cellar');
  });
});

describe('MagidClient: session', () => {
  const oasis = { name: 'Oasis', description: 'A desert story', path: 'C:/content/oasis/oasis.xml' };

  it('takes the story list from available-xmls as the server sends it (a JSON string)', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, 'available-xmls': JSON.stringify([oasis]) }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().xmlList).toEqual([oasis]);
  });

  it('takes the story list from available-xmls as an array', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, 'available-xmls': [oasis] }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().xmlList).toEqual([oasis]);
  });

  it('leaves the story list empty when available-xmls is not a list', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, 'available-xmls': 'not json' }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().xmlList).toEqual([]);
  });
});

describe('MagidClient: access', () => {
  const access = { 'access-level': 'user', 'allowed-categories': ['start-session', 'play', 'choose-story', 'save'] };

  it('takes the access level and the allowed categories from the session start', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, ...access }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().accessLevel).toBe('user');
    expect(c.getState().allowedCategories).toEqual(['start-session', 'play', 'choose-story', 'save']);
  });

  it('mayUse answers from the announced categories', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, ...access }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.mayUse('save')).toBe(true);
    expect(c.mayUse('restore')).toBe(false);
  });

  it('an anonymous caller gets its level too', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, 'access-level': 'anon', 'allowed-categories': ['play'] }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().accessLevel).toBe('anon');
    expect(c.mayUse('save')).toBe(false);
  });

  it('mayUse allows everything while the server has announced nothing (a server before 2026-11-30)', async () => {
    const { fetch } = fakeServer({ responses: [session, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().accessLevel).toBeNull();
    expect(c.getState().allowedCategories).toBeNull();
    expect(c.mayUse('save')).toBe(true);
  });

  it('selectStory takes the categories the set-xml answer announces for the new story', async () => {
    const { fetch } = fakeServer(
      { responses: [{ ...session, ...access }, menu('inn')] },
      { status: 'The server was reloaded.', 'access-level': 'user', 'allowed-categories': ['play'] },
    );
    const { c } = client(fetch);
    await c.send('');

    expect(await c.selectStory('oasis.xml')).toBe(true);

    expect(c.getState().allowedCategories).toEqual(['play']);
    expect(c.mayUse('save')).toBe(false);
  });

  it('the access is not rendered', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, ...access }, menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().elements.some((el) => el.type === 'access')).toBe(false);
  });

  it('ending the session forgets the access', async () => {
    const { fetch } = fakeServer({ responses: [{ ...session, ...access }, menu('inn')] }, {});
    const { c } = client(fetch);
    await c.send('');

    await c.endSession();

    expect(c.getState().accessLevel).toBeNull();
    expect(c.getState().allowedCategories).toBeNull();
    expect(c.mayUse('save')).toBe(true);
  });
});

describe('MagidClient: requests', () => {
  it('sends session, freshness key, current scene and user inputs with the next command', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      menu('cellar'),
    );
    const { c } = client(fetch);
    await c.send('');
    c.setUserInput('name', 'Alia');

    await c.send('go-down');

    expect(requests[1]).toEqual({
      cmd: 'story-reply',
      session: 'sess-1',
      params: {
        cmd: 'story-reply', reply: 'go-down', 'client-type': 'browser', 'user-input-name': 'Alia', 'freshness-key': 'k1',
        'current-scene': 'inn',
      },
    });
  });

  it('sends a reply named like a server action as a story reply', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'allowed-commands': 'core:server-status' }), menu('inn')] },
      menu('farewell'),
    );
    const { c, notices } = client(fetch, { disabledCommands: ['end-session'] });
    await c.send('');

    await c.send('end-session');

    expect(requests[1].params).toMatchObject({ cmd: 'story-reply', reply: 'end-session' });
    expect(notices).toEqual([]);
    expect(c.getState().currentScene).toBe('farewell');
  });

  it('sends a reply with @ and spaces intact', async () => {
    const { fetch, requests } = fakeServer(menu('help'));
    const { c } = client(fetch);

    await c.send('help@Show me help & more');

    expect(requests[0].params).toMatchObject({ cmd: 'story-reply', reply: 'help@Show me help & more' });
  });

  it('asks for the current menu with an empty cmd and no reply', async () => {
    const { fetch, requests } = fakeServer({ responses: [session, menu('inn')] }, menu('inn'));
    const { c } = client(fetch);

    await c.send('');
    await c.send('');

    expect(requests.map((r) => r.params)).toEqual([
      { cmd: '', 'client-type': 'browser' },
      { cmd: '', 'client-type': 'browser', 'current-scene': 'inn' },
    ]);
  });

  it('uses a session restored from storage', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'old-sess' });
    const { fetch, requests } = fakeServer(menu('inn'));
    const { c } = client(fetch, { storage });
    expect(c.getState().serverConnected).toBe(true);
    await c.send('');
    expect(requests[0].session).toBe('old-sess');
    expect(requests[0].authorization).toBeUndefined();
  });

  it('runs one command at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const started: string[] = [];
    const fetch: FetchLike = async (url) => {
      const reply = new URL(url).searchParams.get('reply') ?? '';
      started.push(reply);
      if (reply === 'slow') await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify(menu(reply || 'start')) };
    };
    const { c } = client(fetch);

    const first = c.send('slow');
    const second = c.send('fast');
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(['slow']);

    release();
    await Promise.all([first, second]);
    expect(started).toEqual(['slow', 'fast']);
  });

  it('records network failures and keeps processing later commands', async () => {
    const { fetch } = fakeServer(new Error('Failed to fetch'), menu('inn'));
    const { c } = client(fetch);

    await c.send('');
    expect(c.getState().error).toBe('Failed to fetch');
    expect(c.getState().connected).toBe(false);

    await c.send('');
    expect(c.getState().error).toBeNull();
    expect(c.getState().currentScene).toBe('inn');
  });
});

describe('MagidClient: story loading', () => {
  const loaded = { responses: [session, config({ 'freshness-key': 'k1', 'implied-classes-of: a': 'b', 'css-files': 'magid:///old.css' }), menu('inn')] };

  it('resetStory drops the previous story state before sending and sends no stale key or scene', async () => {
    const { fetch, requests } = fakeServer(loaded, { responses: [config({ 'freshness-key': 'k2' }), menu('start')] });
    const { c } = client(fetch);
    await c.send('');
    c.setUserInput('name', 'Alia');

    expect(await c.resetStory()).toBe(true);

    expect(requests[1].params).toEqual({ cmd: 'reload-xml', 'client-type': 'browser' });
    expect(c.getState().envVars).toEqual({ 'freshness-key': 'k2' });
    expect(c.getState().stylesheets).toEqual([]);
    expect(c.getState().currentScene).toBe('start');
  });

  it('drops the scene of the old story as soon as another story is loaded', async () => {
    const { fetch } = fakeServer(loaded, menu('oasis'));
    const { c } = client(fetch);
    await c.send('');
    const whileLoading: number[] = [];
    c.subscribe((st) => { if (st.isLoading) whileLoading.push(st.elements.length); });

    await c.selectStory('oasis.xml');

    expect(whileLoading.length, 'precondition: the load was observed').toBeGreaterThan(0);
    expect(whileLoading[0]).toBe(0);
  });

  it('selectStory sends the path and resets like resetStory', async () => {
    const { fetch, requests } = fakeServer(loaded, menu('oasis'));
    const { c } = client(fetch);
    await c.send('');

    expect(await c.selectStory('oasis.xml')).toBe(true);

    expect(requests[1].params).toEqual({ cmd: 'set-xml', 'client-type': 'browser', path: 'oasis.xml' });
    expect(c.getState().envVars).toEqual({});
    expect(c.getState().currentScene).toBe('oasis');
  });

  it('selectStory resolves false when the server rejects the XML', async () => {
    const { fetch } = fakeServer(error({ code: 'E01003', message: 'Cannot parse oasis.xml' }));
    const { c, notices } = client(fetch);
    expect(await c.selectStory('oasis.xml')).toBe(false);
    expect(notices).toEqual(['Cannot parse oasis.xml']);
    expect(c.getState().connectivityBlockedError).toEqual({ code: 'E01003', message: 'Cannot parse oasis.xml' });
  });
});

describe('MagidClient: recovery', () => {
  it('re-establishes a stale session without credentials', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.FILE_REQUEST_TOKEN]: 'dead-tok' });
    const { fetch, requests } = fakeServer(
      error({ code: 'E01001', message: 'Client id/File request token was not found' }),
      { responses: [{ ...session, 'session-id': 'fresh' }, menu('inn')] },
    );
    const { c } = client(fetch, { storage });

    await c.send('look');

    expect(requests.map((r) => [r.cmd, r.params.reply, r.session])).toEqual([
      ['story-reply', 'look', 'dead'],
      ['', undefined, undefined],
    ]);
    expect(c.getState().sessionId).toBe('fresh');
    expect(storage.get(STORAGE_KEYS.SESSION_ID)).toBe('fresh');
    expect(c.getState().currentScene).toBe('inn');
  });

  // ---- re-arming the player's story in a new session (rearmStoryOnReconnect) ----

  const lostSession = error({ code: 'E01001', message: 'Client id/File request token was not found' });
  const newSession = { responses: [{ ...session, 'session-id': 'fresh' }, menu('default-start')] };
  const reloaded = { status: 'The server was reloaded.' };

  it('loads the chosen story again when the server lost the session', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.STORY_PATH]: 'oasis.xml' });
    const { fetch, requests } = fakeServer(lostSession, newSession, reloaded, menu('oasis-start'));
    const { c } = client(fetch, { storage });

    await c.send('look');

    expect(requests.map((r) => [r.cmd, r.params.path, r.session])).toEqual([
      ['story-reply', undefined, 'dead'],
      ['', undefined, undefined],
      ['set-xml', 'oasis.xml', 'fresh'],
      ['', undefined, 'fresh'],
    ]);
    expect(c.getState().currentScene).toBe('oasis-start');
    expect(storage.get(STORAGE_KEYS.STORY_PATH)).toBe('oasis.xml');
  });

  it('never shows the default story while it loads the chosen one again', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.STORY_PATH]: 'oasis.xml' });
    const { fetch } = fakeServer(lostSession, newSession, reloaded, menu('oasis-start'));
    const { c } = client(fetch, { storage });
    const scenes: string[] = [];
    c.subscribe((state) => scenes.push(state.currentScene));

    await c.send('look');

    expect(scenes).not.toContain('default-start');
  });

  it('after a page reload, the first command reloads the chosen story too (the choice is in storage)', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.STORY_PATH]: 'oasis.xml' });
    const { fetch } = fakeServer(lostSession, newSession, reloaded, menu('oasis-start'));
    const { c } = client(fetch, { storage });  // a new client over the old storage, as after a reload

    await c.send('');

    expect(c.getState().currentScene).toBe('oasis-start');
  });

  it('selectStory remembers the story it loaded', async () => {
    const storage = memoryStorage();
    const { fetch } = fakeServer({ responses: [session, menu('inn')] }, reloaded);
    const { c } = client(fetch, { storage });
    await c.send('');

    await c.selectStory('oasis.xml');

    expect(storage.get(STORAGE_KEYS.STORY_PATH)).toBe('oasis.xml');
  });

  it('a story the server refused is not remembered', async () => {
    const storage = memoryStorage();
    const { fetch } = fakeServer(error({ code: 'E01003', message: 'Cannot parse oasis.xml' }));
    const { c } = client(fetch, { storage });

    await c.selectStory('oasis.xml');

    expect(storage.get(STORAGE_KEYS.STORY_PATH) ?? '').toBe('');
  });

  it('with rearmStoryOnReconnect off, a new session shows the server’s default story', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.STORY_PATH]: 'oasis.xml' });
    const { fetch, requests } = fakeServer(lostSession, newSession);
    const { c } = client(fetch, { storage, rearmStoryOnReconnect: false });

    await c.send('look');

    expect(requests).toHaveLength(2);
    expect(c.getState().currentScene).toBe('default-start');
  });

  it('a chosen story the new session cannot load leaves the default story, says so and is forgotten', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.STORY_PATH]: 'gone.xml' });
    const { fetch } = fakeServer(lostSession, newSession, error({ code: 'E00404', message: 'The story file does not exist or is not visible.' }));
    const { c, notices } = client(fetch, { storage });

    await c.send('look');

    expect(c.getState().currentScene).toBe('default-start');
    expect(c.getState().sessionId).toBe('fresh');
    expect(storage.get(STORAGE_KEYS.STORY_PATH)).toBe('');
    expect(notices).toEqual(['The server lost your session; your story could not be loaded again, so its default story is shown.']);
  });

  it('a caller the new session may not let choose a story keeps the default story', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead', [STORAGE_KEYS.STORY_PATH]: 'oasis.xml' });
    const restricted = { responses: [{ ...session, 'session-id': 'fresh', 'access-level': 'anon', 'allowed-categories': ['play'] }, menu('default-start')] };
    const { fetch, requests } = fakeServer(lostSession, restricted);
    const { c } = client(fetch, { storage });

    await c.send('look');

    expect(requests).toHaveLength(2);
    expect(c.getState().currentScene).toBe('default-start');
  });

  it('ending the session forgets the chosen story', async () => {
    const storage = memoryStorage({ [STORAGE_KEYS.STORY_PATH]: 'oasis.xml' });
    const { fetch } = fakeServer({ responses: [session, menu('inn')] }, {});
    const { c } = client(fetch, { storage });
    await c.send('');

    await c.endSession();

    expect(storage.get(STORAGE_KEYS.STORY_PATH)).toBe('');
  });

  it('tells the user when a stale session cannot be re-established', async () => {
    const { fetch } = fakeServer(error({ code: 'E01001' }), error({ code: 'E01000', message: 'Too many sessions' }));
    const { c, notices } = client(fetch, { storage: memoryStorage({ [STORAGE_KEYS.SESSION_ID]: 'dead' }) });
    await c.send('look');
    expect(c.getState().sessionId).toBeNull();
    expect(notices).toEqual(['Session expired — could not re-establish connection.']);
  });

  it('dismisses the action on a scene mismatch and restores the server scene', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      syncReply({ message: 'scene mismatch', 'freshness-key': 'k9', 'current-scene': 'cellar' }),
      menu('cellar'),
    );
    const { c, notices } = client(fetch);
    await c.send('');

    await c.send('drink');

    expect(requests[2].params).toEqual({ cmd: '', 'client-type': 'browser', 'freshness-key': 'k9', 'current-scene': 'cellar' });
    expect(requests).toHaveLength(3);
    expect(c.getState().currentScene).toBe('cellar');
    expect(c.getState().envVars['freshness-key']).toBe('k9');
    expect(notices).toEqual(['Your action was dismissed — the client was out of sync. The current menu has been restored.']);
  });

  it('retries the same command once with a corrected freshness key', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      syncReply({ 'freshness-key': 'k2', 'current-scene': 'inn' }),
      menu('inn', { 'menu-description': 'Cheers!' }),
    );
    const { c, notices } = client(fetch);
    await c.send('');
    c.setUserInput('toast', 'to Alia');

    await c.send('drink');

    expect(requests[2].params).toEqual({
      cmd: 'story-reply', reply: 'drink', 'client-type': 'browser', 'user-input-toast': 'to Alia', 'freshness-key': 'k2',
      'current-scene': 'inn',
    });
    expect(c.getState().envVars['freshness-key']).toBe('k2');
    expect(notices).toEqual([]);
  });

  it('takes a reply with a sync code for a sync reply, as the Magid server sends it', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      { message: 'Freshness key is wrong.', code: ERROR_CODES.CLIENT_HAS_WRONG_FRESHKEY, 'freshness-key': 'k2', 'current-scene': 'inn' },
      menu('inn', { 'menu-description': 'Cheers!' }),
    );
    const { c, notices } = client(fetch);
    await c.send('');

    await c.send('drink');

    expect(requests[2].params).toMatchObject({ cmd: 'story-reply', reply: 'drink', 'freshness-key': 'k2' });
    expect(c.getState().envVars['freshness-key']).toBe('k2');
    expect(notices).toEqual([]);
  });

  it('a sync code alone makes a sync reply: the command is retried, nothing is loaded as a scene', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      { message: 'Freshness key was not provided by the client', code: ERROR_CODES.CLIENT_HAS_NO_FRESHKEY },
      menu('inn', { 'menu-description': 'Cheers!' }),
    );
    const { c, notices } = client(fetch);
    await c.send('');

    await c.send('drink');

    expect(requests).toHaveLength(3);
    expect(requests[2].params).toMatchObject({ cmd: 'story-reply', reply: 'drink' });
    expect(c.getState().currentScene).toBe('inn');
    expect(notices).toEqual([]);
  });

  it('a scene mismatch with its sync code dismisses the action and fetches the server’s scene', async () => {
    const { fetch, requests } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      { message: 'out of sync', code: ERROR_CODES.CLIENT_IS_OUT_OF_SYNC, 'freshness-key': 'k9', 'current-scene': 'cellar' },
      menu('cellar'),
    );
    const { c, notices } = client(fetch);
    await c.send('');

    await c.send('drink');

    expect(requests[2].params).toEqual({ cmd: '', 'client-type': 'browser', 'freshness-key': 'k9', 'current-scene': 'cellar' });
    expect(c.getState().currentScene).toBe('cellar');
    expect(notices).toEqual(['Your action was dismissed — the client was out of sync. The current menu has been restored.']);
  });

  it('keeps command parameters when retrying with a corrected freshness key', async () => {
    const { fetch, requests } = fakeServer(syncReply({ 'freshness-key': 'k2' }), menu('oasis'));
    const { c } = client(fetch);
    await c.selectStory('oasis.xml');
    expect(requests[1].params).toMatchObject({ cmd: 'set-xml', path: 'oasis.xml', 'freshness-key': 'k2' });
    expect(requests[1].params).not.toHaveProperty('reply');
  });

  it('gives up after one failed retry', async () => {
    const { fetch, requests } = fakeServer(syncReply({ 'freshness-key': 'k2' }), syncReply({ 'freshness-key': 'k3' }));
    const { c, notices } = client(fetch);
    await c.send('drink');
    expect(requests).toHaveLength(2);
    expect(notices).toEqual(['Cannot synchronize with server — please try again or reconnect.']);
  });

  it('takes a sync reply with status "error" for a sync reply too', async () => {
    const { fetch, requests } = fakeServer(error({ 'freshness-key': 'k2' }), menu('inn'));
    const { c, notices } = client(fetch);
    await c.send('drink');
    expect(requests[1].params).toMatchObject({ reply: 'drink', 'freshness-key': 'k2' });
    expect(notices).toEqual([]);
  });

  it('never shows a sync reply as a scene', async () => {
    const { fetch } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      syncReply({ 'freshness-key': 'k2', 'current-scene': 'inn' }),
      syncReply({ 'freshness-key': 'k3', 'current-scene': 'inn' }),
    );
    const { c } = client(fetch);
    await c.send('');
    const scene = c.getState().elements;

    await c.send('drink');

    expect(c.getState().elements).toBe(scene);
  });

  it('shows a server error as the server words it, without retrying', async () => {
    const reason = "Command 'set-xml' is not supported at this state. You probably must start a session first.";
    const { fetch, requests } = fakeServer(error({ code: 'E00000', message: reason }));
    const { c, notices } = client(fetch);

    const ok = await c.selectStory('oasis.xml');

    expect(ok).toBe(false);
    expect(requests).toHaveLength(1);
    expect(notices).toEqual([reason]);
  });

  it('keeps the scene on a server error', async () => {
    const { fetch } = fakeServer(
      { responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] },
      error({ code: 'E00000', message: 'Too many sessions' }),
    );
    const { c } = client(fetch);
    await c.send('');
    const scene = c.getState().elements;

    await c.send('drink');

    expect(c.getState().elements).toBe(scene);
  });

  it('shows the server error a retry ends in', async () => {
    const { fetch } = fakeServer(syncReply({ 'freshness-key': 'k2' }), error({ code: 'E00000', message: 'Too many sessions' }));
    const { c, notices } = client(fetch);
    await c.send('drink');
    expect(notices).toEqual(['Too many sessions']);
  });
});

describe('MagidClient: capabilities', () => {
  const ALLOWED = 'core:server-status,end-session;xml:list-xmls,set-xml';

  it('allows everything until the server announces allowed-commands', () => {
    const { c } = client(fakeServer().fetch);
    expect(c.getState().allowedCommands).toBeNull();
    expect(c.can('reload-xml')).toBe(true);
    expect(c.can('set-xml')).toBe(true);
  });

  it('takes allowed-commands from config, not as a story var', async () => {
    const { fetch } = fakeServer({ responses: [session, config({ 'allowed-commands': ALLOWED }), menu('inn')] });
    const { c } = client(fetch);

    await c.send('');

    expect(c.can('set-xml')).toBe(true);
    expect(c.can('reload-xml')).toBe(false);
    expect(c.can('go-north')).toBe(true);
    expect(c.getState().envVars).not.toHaveProperty('allowed-commands');
  });

  it('refuses commands the server does not allow, without contacting it', async () => {
    const { fetch, requests } = fakeServer({ responses: [session, config({ 'allowed-commands': ALLOWED }), menu('inn')] });
    const { c, notices } = client(fetch);
    await c.send('');

    expect(await c.resetStory()).toBe(false);

    expect(requests).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  it('keeps allowed-commands when another story is loaded', async () => {
    const { fetch } = fakeServer(
      { responses: [session, config({ 'allowed-commands': ALLOWED }), menu('inn')] },
      { status: 'The server was reloaded.' },
    );
    const { c } = client(fetch);
    await c.send('');

    await c.selectStory('other.xml');

    expect(c.can('reload-xml')).toBe(false);
  });

  it('refuses commands the operator disabled, without contacting the server', async () => {
    const { fetch, requests } = fakeServer();
    const { c, notices } = client(fetch, { disabledCommands: ['reload-xml'] });

    expect(c.can('reload-xml')).toBe(false);
    expect(await c.resetStory()).toBe(false);

    expect(requests).toHaveLength(0);
    expect(notices).toHaveLength(1);
  });

  it('does not ask the server for the XML list when list-xmls is not allowed', async () => {
    const { fetch, requests } = fakeServer({ responses: [session, config({ 'allowed-commands': 'xml:set-xml' }), menu('inn')] });
    const { c } = client(fetch);
    await c.send('');

    await c.refreshXmlList();

    expect(requests).toHaveLength(1);
  });
});

describe('MagidClient: HTML policy', () => {
  it('is null until the server announces allowed-tags', async () => {
    const { fetch } = fakeServer({ responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] });
    const { c } = client(fetch);
    await c.send('');
    expect(c.getState().htmlPolicy).toBeNull();
  });

  it('takes allowed-tags and allowed-tag-attributes from config, not as story vars', async () => {
    const { fetch } = fakeServer({
      responses: [session, config({ 'allowed-tags': 'b,i,img', 'allowed-tag-attributes': 'class,src' }), menu('inn')],
    });
    const { c } = client(fetch);

    await c.send('');

    expect(c.getState().htmlPolicy).toEqual({ tags: ['b', 'i', 'img'], attributes: ['class', 'src'] });
    expect(c.getState().envVars).toEqual({});
  });
});

describe('MagidClient: session end', () => {
  it('clears session, story state and storage', async () => {
    const storage = memoryStorage();
    const { fetch, requests } = fakeServer({ responses: [session, config({ 'freshness-key': 'k1' }), menu('inn')] }, {});
    const { c } = client(fetch, { storage });
    await c.send('');

    await c.endSession();

    expect(requests[1]).toMatchObject({ cmd: 'end-session', session: 'sess-1' });
    const s = c.getState();
    expect([s.sessionId, s.serverConnected, s.currentScene, s.envVars, s.elements]).toEqual([null, false, '', {}, []]);
    expect(storage.get(STORAGE_KEYS.SESSION_ID)).toBe('');
  });
});

describe('MagidClient: observing', () => {
  it('notifies subscribers with a new snapshot on every change', async () => {
    const { fetch } = fakeServer(menu('inn'));
    const { c } = client(fetch);
    const snapshots: unknown[] = [];
    const unsubscribe = c.subscribe((s) => snapshots.push(s));
    const before = c.getState();

    await c.send('');
    unsubscribe();
    c.setUserInput('x', 'y');

    expect(snapshots.length).toBeGreaterThan(1);
    expect(snapshots).not.toContain(before);
    expect(snapshots.at(-1)).not.toBe(c.getState());
  });
});
