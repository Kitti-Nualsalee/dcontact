import assert from 'node:assert/strict';
import test from 'node:test';
import { isWorkspaceViewSwitch, workspaceViewUrl } from './workspace-location.js';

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
