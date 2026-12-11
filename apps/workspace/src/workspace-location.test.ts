import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isWorkspaceViewSwitch,
  workspaceLinkAction,
  workspaceViewUrl,
} from './workspace-location.js';

const at = (href: string) => new URL(href, 'https://w.example');

test('#1158 a link that only changes view switches in place', () => {
  const agent = at('/?tenant=demo');
  assert.equal(isWorkspaceViewSwitch(agent, at('/?tenant=demo&view=supervisor')), true);
  assert.equal(isWorkspaceViewSwitch(at('/?view=supervisor&tenant=demo#chat'), agent), true);
});

test('#1158 another tenant, page, origin or the same view is a normal navigation', () => {
  const agent = at('/?tenant=demo');
  assert.equal(isWorkspaceViewSwitch(agent, at('/?tenant=other&view=supervisor')), false);
  assert.equal(isWorkspaceViewSwitch(agent, at('/other?tenant=demo&view=supervisor')), false);
  assert.equal(
    isWorkspaceViewSwitch(agent, new URL('https://c.example/?tenant=demo&view=supervisor')),
    false,
  );
  assert.equal(isWorkspaceViewSwitch(agent, at('/?tenant=demo#chat')), false);
});

test('#1158 the view URL keeps the tenant and leaves the chat or phone hash behind', () => {
  assert.equal(
    workspaceViewUrl(at('/?tenant=demo#phone'), 'supervisor'),
    '/?tenant=demo&view=supervisor',
  );
  assert.equal(workspaceViewUrl(at('/?tenant=demo&view=supervisor'), 'agent'), '/?tenant=demo');
});

test('#1158 a link from the other app: view switch, panel, nothing to do, or not for this window', () => {
  const agent = at('/?tenant=demo');
  const supervisor = at('/?tenant=demo&view=supervisor');
  assert.deepEqual(workspaceLinkAction(agent, supervisor), {
    path: '/?tenant=demo&view=supervisor',
  });
  assert.deepEqual(workspaceLinkAction(agent, at('/?tenant=demo#chat')), { hash: '#chat' });
  // chat from the supervisor view: back to the agent view, then the panel
  assert.deepEqual(workspaceLinkAction(supervisor, at('/?tenant=demo#phone')), {
    path: '/?tenant=demo',
    hash: '#phone',
  });
  // the agent view link while chat is open closes chat; the same place again does nothing
  assert.deepEqual(workspaceLinkAction(at('/?tenant=demo#chat'), agent), { hash: '' });
  assert.deepEqual(workspaceLinkAction(agent, agent), {});
  assert.deepEqual(workspaceLinkAction(at('/?tenant=demo#chat'), at('/?tenant=demo#chat')), {});
  // another tenant, page, origin, or a view this window does not have
  assert.equal(workspaceLinkAction(agent, at('/?tenant=other')), undefined);
  assert.equal(workspaceLinkAction(agent, at('/other?tenant=demo')), undefined);
  assert.equal(workspaceLinkAction(agent, new URL('https://c.example/?tenant=demo')), undefined);
  assert.equal(workspaceLinkAction(agent, at('/?tenant=demo&view=admin')), undefined);
});
