import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimCrossAppWindow,
  crossAppLinkProps,
  crossAppWindowName,
  externalLinkProps,
  focusOrOpenLiveWindow,
  handleLiveWindowClick,
} from './cross-app.js';

function fakeWindow(host: string, name = '', search = '?tenant=demo') {
  const listeners: string[] = [];
  const win = {
    name,
    top: null as unknown,
    location: { host, href: `https://${host}/${search}` },
    document: {
      addEventListener: (type: string, _listener: unknown, capture?: boolean) =>
        listeners.push(capture === true ? `${type}:capture` : type),
    },
    listeners,
  };
  win.top = win;
  return win;
}

test('#1158 one named window per app, host and tenant; links outside D-Contact stay a plain new tab', () => {
  assert.deepEqual(crossAppLinkProps('https://c.example/?view=journeys&tenant=demo', 'console'), {
    target: 'dcontact-console|c.example|demo',
  });
  assert.notEqual(
    crossAppLinkProps('https://w.example/?tenant=a', 'workspace').target,
    crossAppLinkProps('https://w.example/?tenant=b', 'workspace').target,
  );
  assert.deepEqual(externalLinkProps({ href: 'https://other.example/' }), {
    target: '_blank',
    rel: 'noopener noreferrer',
  });
});

test('#1158 a page claims its name for its tenant, replaces a name of the other app, keeps popup names', () => {
  const fresh = fakeWindow('w.example');
  claimCrossAppWindow('workspace', fresh as unknown as Window);
  assert.equal(fresh.name, crossAppWindowName('workspace', 'w.example', 'demo'));
  // capture phase, because react-aria links stop the click before it bubbles to the document
  assert.deepEqual(fresh.listeners, ['click:capture']);

  const reused = fakeWindow('w.example', crossAppWindowName('console', 'c.example', 'demo'));
  claimCrossAppWindow('workspace', reused as unknown as Window);
  assert.equal(reused.name, crossAppWindowName('workspace', 'w.example', 'demo'));

  const popup = fakeWindow('w.example', 'dcontact-dphone');
  claimCrossAppWindow('workspace', popup as unknown as Window);
  assert.equal(popup.name, 'dcontact-dphone');

  // a tenant host without ?tenant= gets the same name as a link that carries ?tenant=
  const subdomain = fakeWindow('demo.w.example', '', '');
  claimCrossAppWindow('workspace', subdomain as unknown as Window);
  assert.equal(
    subdomain.name,
    crossAppLinkProps('https://demo.w.example/?tenant=demo', 'workspace').target,
  );

  const framed = fakeWindow('w.example');
  framed.top = {};
  claimCrossAppWindow('workspace', framed as unknown as Window);
  assert.equal(framed.name, '');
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
    assert.equal(focusOrOpenLiveWindow('https://w.example/?tenant=demo', 'n'), true);
    assert.equal(focused, 1);

    const blank = { focus: () => undefined, location: { href: 'about:blank' } };
    Object.assign(globalThis, { window: { open: () => blank } });
    assert.equal(focusOrOpenLiveWindow('https://w.example/?tenant=demo', 'n'), true);
    assert.equal(blank.location.href, 'https://w.example/?tenant=demo');

    Object.assign(globalThis, { window: { open: () => null } });
    assert.equal(focusOrOpenLiveWindow('https://w.example/', 'n'), false);
  } finally {
    Object.assign(globalThis, { window: original });
  }
});

test('#1158 only a plain click on a link into a Workspace window is taken over', () => {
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
  const workspace = crossAppWindowName('workspace', 'w.example', 'demo');
  const click = (target: string, extra: Partial<MouseEvent> = {}) => {
    let prevented = false;
    handleLiveWindowClick({
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: {
        closest: () => ({ href: 'https://w.example/?tenant=demo', getAttribute: () => target }),
      },
      preventDefault: () => (prevented = true),
      ...extra,
    } as unknown as MouseEvent);
    return prevented;
  };
  try {
    assert.equal(click(workspace), true);
    assert.equal(click(crossAppWindowName('console', 'c.example', 'demo')), false);
    assert.equal(click(workspace, { metaKey: true }), false);
    assert.deepEqual(opened, [workspace]);
  } finally {
    Object.assign(globalThis, { window: original });
  }
});
