import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openReceivedPreview } from './received-preview.js';


const createdURLs = [];
const revokedURLs = [];

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.attributes = {};
    this.style = {};
    this.children = [];
    this.listeners = {};
    this.textContent = '';
  }

  setAttribute(name, value) { this.attributes[name] = value; }
  append(...elements) { this.children.push(...elements); }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  remove() { this.removed = true; }
  focus() { document.activeElement = this; }
  querySelector(tagName) {
    for (const child of this.children) {
      if (child.tagName === tagName) return child;
      const nested = child.querySelector?.(tagName);
      if (nested) return nested;
    }
    return null;
  }
}

beforeEach(() => {
  createdURLs.length = 0;
  revokedURLs.length = 0;
  const body = new FakeElement('body');
  vi.stubGlobal('document', {
    body,
    activeElement: null,
    createElement: (tagName) => new FakeElement(tagName),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    querySelector: (tagName) => body.querySelector(tagName),
  });
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => {
      const url = `blob:test-${createdURLs.length + 1}`;
      createdURLs.push(url);
      return url;
    }),
    revokeObjectURL: vi.fn((url) => revokedURLs.push(url)),
  });
});

afterEach(() => vi.unstubAllGlobals());

const apiFor = (mime) => ({
  readReceivedAttachment: vi.fn().mockResolvedValue({ mime, b64: 'AQID' }),
});

describe('openReceivedPreview media', () => {
  it.each([
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
    ['audio/mpeg', 'audio'],
    ['audio/wav', 'audio'],
    ['audio/ogg', 'audio'],
  ])('renders %s with controls and does not autoplay', async (mime, tagName) => {
    const api = apiFor(mime);
    const closePreview = await openReceivedPreview({ api, path: '/received/media', name: 'sample' });
    const media = document.querySelector(tagName);

    expect(api.readReceivedAttachment).toHaveBeenCalledWith('/received/media');
    expect(media).not.toBeNull();
    expect(media.controls).toBe(true);
    expect(media.preload).toBe('metadata');
    expect(media.autoplay).not.toBe(true);
    expect(media.src).toBe(createdURLs[0]);

    closePreview();
    expect(revokedURLs).toEqual([createdURLs[0]]);
    expect(document.body.children[0].removed).toBe(true);
  });

  it('rejects unsupported media without creating a preview URL', async () => {
    const api = apiFor('text/html');

    await expect(openReceivedPreview({ api, path: '/received/unsafe' }))
      .rejects.toThrow('文件无法预览');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(document.body.children).toHaveLength(0);
  });
});
