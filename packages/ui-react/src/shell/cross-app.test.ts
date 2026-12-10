import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimCrossAppWindow,
  crossAppLinkProps,
  externalLinkProps,
  focusOrOpenLiveWindow,
  handleLiveWindowClick,
} from './cross-app.js';

interface FakeWindow {
  name: string;
  opener: unknown;
  top: unknown;
  location: { origin: string; href: string };
  focus: () => void;
}

function fakeWindow(origin: string, name = ''): FakeWindow {
  const win: FakeWindow = {
    name,
    opener: null,
    top: null,
    location: { origin, href: `${origin}/` },
    focus: () => undefined,
  };
  win.top = win;
  return win;
}

function crossOrigin(): unknown {
  return {
    get location(): never {
      throw new Error('cross-origin');
    },
  };
}

test('#1158 each host app has one named window; links outside D-Contact stay a plain new tab', () => {
  assert.deepEqual(crossAppLinkProps('https://c.example/', 'console'), {
    target: 'dcontact-console',
  });
  assert.deepEqual(externalLinkProps({ href: 'https://w.example/', hostApp: 'workspace' }), {
    target: 'dcontact-workspace',
  });
  assert.deepEqual(externalLinkProps({ href: 'https://other.example/' }), {
    target: '_blank',
    rel: 'noopener noreferrer',
  });
});

test('#1158 only a plain click on a link into the live window is taken over', () => {
  const original = globalThis.window;
  const opened: string[] = [];
  Object.assign(globalThis, {
    window: {
      open: (_url: string, name: string) => {
        opened.push(name);
        return { focus: () => undefined, location: { href: 'about:blank' } };
      },
    },
  });
  const anchor = (target: string) => ({
    closest: () => ({ href: 'https://w.example/?tenant=demo', getAttribute: () => target }),
  });
  const click = (target: string, extra: Partial<MouseEvent> = {}) => {
    let prevented = false;
    handleLiveWindowClick({
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: anchor(target),
      preventDefault: () => (prevented = true),
      ...extra,
    } as unknown as MouseEvent);
    return prevented;
  };
  try {
    assert.equal(click('dcontact-workspace'), true);
    assert.equal(click('dcontact-console'), false);
    assert.equal(click('dcontact-workspace', { metaKey: true }), false);
    assert.deepEqual(opened, ['dcontact-workspace']);
  } finally {
    Object.assign(globalThis, { window: original });
  }
});

test('#1158 an existing Workspace window is focused, not navigated; a new one is opened at the link', () => {
  const original = globalThis.window;
  try {
    let focused = 0;
    const existing = {
      focus: () => (focused += 1),
      get location(): never {
        throw new Error('cross-origin');
      },
    };
    Object.assign(globalThis, { window: { open: () => existing } });
    assert.equal(
      focusOrOpenLiveWindow('https://w.example/?tenant=demo', 'dcontact-workspace'),
      true,
    );
    assert.equal(focused, 1);

    const blank = { focus: () => undefined, location: { href: 'about:blank' } };
    Object.assign(globalThis, { window: { open: () => blank } });
    assert.equal(
      focusOrOpenLiveWindow('https://w.example/?tenant=demo', 'dcontact-workspace'),
      true,
    );
    assert.equal(blank.location.href, 'https://w.example/?tenant=demo');

    Object.assign(globalThis, { window: { open: () => null } });
    assert.equal(focusOrOpenLiveWindow('https://w.example/', 'dcontact-workspace'), false);
  } finally {
    Object.assign(globalThis, { window: original });
  }
});

test('#1158 a page drops an opener from the other app but keeps our own popups and names', () => {
  const fromConsole = fakeWindow('https://w.example');
  fromConsole.opener = crossOrigin();
  claimCrossAppWindow('workspace', fromConsole as unknown as Window);
  assert.equal(fromConsole.opener, null);
  assert.equal(fromConsole.name, 'dcontact-workspace');

  const ownPopup = fakeWindow('https://w.example', 'dcontact-dphone');
  const parent = fakeWindow('https://w.example');
  ownPopup.opener = parent;
  claimCrossAppWindow('workspace', ownPopup as unknown as Window);
  assert.equal(ownPopup.opener, parent);
  assert.equal(ownPopup.name, 'dcontact-dphone');

  const framed = fakeWindow('https://w.example');
  framed.top = {};
  claimCrossAppWindow('workspace', framed as unknown as Window);
  assert.equal(framed.name, '');
});
