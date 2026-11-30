import { describe, it, expect } from 'vitest';
import { parseResponse } from './elementFactory.ts';

const BASE = 'http://localhost:8090';

describe('parseResponse', () => {
  it('parses an image without a text anchor as a standalone image element', () => {
    const result = parseResponse(
      { image: 'magid:///bundle/images/hermit.png', class: 'bouncy', alt: 'Hermit', 'element-type': 'image' }, BASE);
    expect(result).toEqual([{
      type: 'image',
      data: { image: `${BASE}/bundle/images/hermit.png`, class: 'bouncy', alt: 'Hermit', 'element-type': 'image' },
    }]);
  });

  it('parses an image with a text anchor as a detached by-anchor element', () => {
    const input = { image: 'https://cataas.com/cat', 'text-anchor': 'IMAGE_ANCHOR_1', width: '200', 'element-type': 'image' };
    expect(parseResponse(input, BASE)).toEqual([{ type: 'detached', data: { ...input, detached: 'by-anchor' } }]);
  });

  it('parses an image the server marks detached by-anchor as one detached element', () => {
    const input = { image: 'https://cataas.com/cat', detached: 'by-anchor', 'text-anchor': 'IMAGE_ANCHOR_1', 'element-type': 'image' };
    expect(parseResponse(input, BASE)).toEqual([{ type: 'detached', data: input }]);
  });

  it('gives an image object no other element, even with keys of other elements', () => {
    const result = parseResponse({ text: '', image: 'https://cataas.com/cat', 'element-type': 'image' }, BASE);
    expect(result.map((e) => e.type)).toEqual(['image']);
  });

  it('keeps an image output field on a narration a narration', () => {
    const result = parseResponse({ text: 'Look.', image: 'magid:///a.png' }, BASE);
    expect(result).toEqual([{ type: 'narration', data: { text: 'Look.', narration: 'Look.', image: `${BASE}/a.png` } }]);
  });

  it('parses the session start with the access of its caller as a session and an access element', () => {
    const parsed = parseResponse({ 'session-id': 's', 'file-request-token': 't', 'access-level': 'user', 'allowed-categories': ['play'] }, BASE);
    expect(parsed.map((el) => el.type)).toEqual(['session', 'access']);
  });

  it('parses the set-xml answer (a status with the access of its caller) as an access element', () => {
    const parsed = parseResponse({ status: 'The server was reloaded.', 'access-level': 'anon', 'allowed-categories': [] }, BASE);
    expect(parsed).toEqual([{ type: 'access', data: { status: 'The server was reloaded.', 'access-level': 'anon', 'allowed-categories': [] } }]);
  });

  it('parses a menu response via "menu" trigger key', () => {
    const input = {
      menu: 'start',
      'menu-description': 'You stand at a crossroads.',
      'menu-options': [{ 'command-name': 'go-north', 'command-description': 'Go north' }],
    };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('menu');
  });

  it('parses a menu response via "menu-name" trigger key (server default)', () => {
    const input = {
      'menu-name': 'start',
      'menu-description': 'You stand at a crossroads.',
      'menu-options': [{ 'command-name': 'go-north', 'command-description': 'Go north' }],
    };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('menu');
    if (result[0].type === 'menu') {
      expect(result[0].data['menu-description']).toBe('You stand at a crossroads.');
    }
  });

  it('deduplicates when both alias keys appear in the same object', () => {
    const input = { menu: 'a', 'menu-name': 'b', 'menu-description': 'desc' };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('menu');
  });

  it('parses a narration response', () => {
    const input = { narration: 'You hear footsteps.', class: 'spooky' };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('narration');
  });

  it('parses a text response as narration', () => {
    const input = { text: 'The door opens.' };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('narration');
    if (result[0].type === 'narration') {
      expect(result[0].data.narration).toBe('The door opens.');
    }
  });

  it('parses a responses container recursively', () => {
    const input = {
      responses: [
        { narration: 'Line one.' },
        { narration: 'Line two.' },
      ],
    };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('responses');
    if (result[0].type === 'responses') {
      expect(result[0].elements).toHaveLength(2);
      expect(result[0].elements[0].type).toBe('narration');
    }
  });

  it('parses a config with css-files', () => {
    const input = {
      config: { 'css-files': 'magid:///styles/main.css' },
    };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('config');
    if (result[0].type === 'config') {
      expect(result[0].data.config['css-files']).toBe(`${BASE}/styles/main.css`);
    }
  });

  it('parses a visual transition', () => {
    const input = {
      visual: 'transition',
      'transition-type': 'fade',
      'transition-length': '800',
      'transition-blocking': 'true',
    };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('visual');
    if (result[0].type === 'visual') {
      expect(result[0].data['transition-type']).toBe('fade');
    }
  });

  it('parses multiple recognized keys from one object (JFX parity)', () => {
    // The JFX client iterates ALL keys and creates one element per recognized key.
    // A single response object can carry both narration AND menu.
    const input = {
      narration: 'You enter the room.',
      class: 'plashqa',
      menu: 'main-room',
      'menu-description': 'What do you do?',
      'menu-options': [{ 'command-name': 'look', 'command-description': 'Look around' }],
    };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(2);
    expect(result[0].type).toBe('narration');
    expect(result[1].type).toBe('menu');
  });

  it('ignores unknown keys', () => {
    const input = { 'unknown-key': 'some-value' };
    const result = parseResponse(input, BASE);
    expect(result).toHaveLength(0);
  });

  it('resolves magid:// anchors in string values', () => {
    const input = {
      menu: 'test',
      'menu-background-music': 'magid:///audio/theme.mp3',
    };
    const result = parseResponse(input, BASE);
    expect(result[0].type).toBe('menu');
    if (result[0].type === 'menu') {
      expect(result[0].data['menu-background-music']).toBe(`${BASE}/audio/theme.mp3`);
    }
  });
});
