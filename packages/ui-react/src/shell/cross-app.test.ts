import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimCrossAppWindow,
  crossAppLinkProps,
  crossAppWindowName,
  externalLinkProps,
  focusOrOpenLiveWindow,
  handleLiveWindowAck,
  handleLiveWindowClick,
  LIVE_WINDOW_ACK,
  LIVE_WINDOW_FOCUSED_EVENT,
  LIVE_WINDOW_MESSAGE,
  LIVE_WINDOW_RESUME,
  liveWindowLinkOf,
  originOf,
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

test('#1158 an existing Workspace window gets the link as a message for its origin, never a navigation', () => {
  const original = globalThis.window;
  try {
    let focused = 0;
    const posted: Array<[unknown, string]> = [];
    const existing = {
      focus: () => (focused += 1),
      postMessage: (data: unknown, origin: string) => posted.push([data, origin]),
      get location(): never {
        throw new Error('cross-origin');
      },
    };
    Object.assign(globalThis, { window: { open: () => existing } });
    assert.equal(
      focusOrOpenLiveWindow('https://w.example/?view=supervisor&tenant=demo', 'n'),
      'existing',
    );
    assert.equal(focused, 1);
    assert.deepEqual(posted, [
      [
        { type: LIVE_WINDOW_MESSAGE, href: 'https://w.example/?view=supervisor&tenant=demo' },
        'https://w.example',
      ],
    ]);

    const blank = {
      focus: () => undefined,
      postMessage: () => assert.fail('a new window is navigated, not messaged'),
      location: { href: 'about:blank' },
    };
    Object.assign(globalThis, { window: { open: () => blank } });
    assert.equal(focusOrOpenLiveWindow('https://w.example/?tenant=demo', 'n'), 'opened');
    assert.equal(blank.location.href, 'https://w.example/?tenant=demo');

    Object.assign(globalThis, { window: { open: () => null } });
    assert.equal(focusOrOpenLiveWindow('https://w.example/', 'n'), 'blocked');
  } finally {
    Object.assign(globalThis, { window: original });
  }
});

test('#1158 the live window accepts a link only from the other app and only for its own origin', () => {
  const message = (origin: string, data: unknown) => ({ origin, data });
  const link = {
    type: LIVE_WINDOW_MESSAGE,
    href: 'https://w.example/?view=supervisor&tenant=demo',
  };
  const accepted = liveWindowLinkOf(
    message('https://c.example', link),
    originOf('https://c.example/'),
    'https://w.example',
  );
  assert.equal(accepted?.searchParams.get('view'), 'supervisor');
  // another origin, no configured Console, another type, a URL of another origin, junk
  assert.equal(
    liveWindowLinkOf(
      message('https://evil.example', link),
      'https://c.example',
      'https://w.example',
    ),
    undefined,
  );
  assert.equal(
    liveWindowLinkOf(message('https://c.example', link), undefined, 'https://w.example'),
    undefined,
  );
  assert.equal(
    liveWindowLinkOf(
      message('https://c.example', { ...link, type: 'other' }),
      'https://c.example',
      'https://w.example',
    ),
    undefined,
  );
  assert.equal(
    liveWindowLinkOf(
      message('https://c.example', { ...link, href: 'https://evil.example/' }),
      'https://c.example',
      'https://w.example',
    ),
    undefined,
  );
  assert.equal(
    liveWindowLinkOf(
      message('https://c.example', { ...link, href: 'not a url' }),
      'https://c.example',
      'https://w.example',
    ),
    undefined,
  );
  assert.equal(
    liveWindowLinkOf(message('https://c.example', null), 'https://c.example', 'https://w.example'),
    undefined,
  );
  // a Console URL that is missing or not a URL accepts nothing
  assert.equal(originOf(undefined), undefined);
  assert.equal(originOf('console.example'), undefined);
});

test('#1158 only a plain click on a link into a Workspace window is taken over', () => {
  const original = globalThis.window;
  const opened: string[] = [];
  const dispatched: string[] = [];
  const posted: unknown[] = [];
  let existing = false;
  Object.assign(globalThis, {
    window: {
      open: (_url: string, name: string): unknown => {
        opened.push(name);
        return existing
          ? {
              focus: () => undefined,
              postMessage: (data: unknown) => posted.push(data),
              get location(): never {
                throw new Error('cross-origin');
              },
            }
          : { focus: () => undefined, location: { href: 'about:blank' } };
      },
      dispatchEvent: (event: Event) => dispatched.push(event.type),
    },
  });
  const workspace = crossAppWindowName('workspace', 'w.example', 'demo');
  let resume = false;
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
        closest: () => ({
          href: 'https://w.example/?tenant=demo',
          getAttribute: () => target,
          hasAttribute: (name: string) => resume && name === LIVE_WINDOW_RESUME,
        }),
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
    existing = true;
    assert.equal(click(workspace), true);
    resume = true;
    assert.equal(click(workspace), true);
    const message = { type: LIVE_WINDOW_MESSAGE, href: 'https://w.example/?tenant=demo' };
    assert.deepEqual(posted, [message, { ...message, resume: true }]);
    // the user is told only after Workspace answers, and only from the origin the link went to, once
    const ack = (origin: string, type = LIVE_WINDOW_ACK) =>
      handleLiveWindowAck({ origin, data: { type, handled: true } });
    ack('https://evil.example');
    ack('https://w.example', 'other');
    assert.deepEqual(dispatched, []);
    ack('https://w.example');
    ack('https://w.example');
    assert.deepEqual(dispatched, [LIVE_WINDOW_FOCUSED_EVENT]);
  } finally {
    Object.assign(globalThis, { window: original });
  }
});
