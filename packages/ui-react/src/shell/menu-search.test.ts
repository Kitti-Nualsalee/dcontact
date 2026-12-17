import assert from 'node:assert/strict';
import test from 'node:test';
import { filterMenu, menuSearchItems, type MenuSearchItem } from './menu-search.js';

const item = (id: string, label: string, context: string): MenuSearchItem => ({
  id,
  label,
  context,
  href: `/?view=${id}`,
});
const ITEMS = [
  item('tags', 'Manage customer tags', 'Customers'),
  item('customers', 'Customers', 'Customers'),
  item('import', 'Import CSV', 'Customers'),
  item('queues', 'Voice queues', 'Routing'),
];
const ids = (query: string) => filterMenu(ITEMS, query).map((entry) => entry.id);

test('#1187 U7.2 an empty query lists every entry in menu order', () => {
  assert.deepEqual(ids('  '), ['tags', 'customers', 'import', 'queues']);
});

test('#1187 U7.2 every word must match the name or the place; a name that starts with the query is first', () => {
  assert.deepEqual(ids('CUSTOMER'), ['customers', 'tags', 'import']);
  assert.deepEqual(ids('customers csv'), ['import']);
  assert.deepEqual(ids('routing'), ['queues']);
  assert.deepEqual(ids('nothing'), []);
});

test('#1187 U7.2 the place leaves out an area named like the page or the prefix', () => {
  const area = (label: string) => ({
    id: label,
    label,
    href: '/',
    external: false,
    sections: [
      { id: 's', label: 's', items: [{ id: 'p', label: 'Home', href: '/', external: false }] },
    ],
  });
  const places = (prefix?: string) =>
    menuSearchItems([area('Home'), area('Center'), area('Routing')], prefix ? { prefix } : {}).map(
      (entry) => entry.context,
    );
  assert.deepEqual(places('Center'), ['Center', 'Center', 'Center / Routing']);
  assert.deepEqual(places(), [undefined, 'Center', 'Routing']);
});

test('#1187 U7.2 pages of the areas become entries with unique ids; only links of this app open in place', () => {
  const entries = menuSearchItems(
    [
      {
        id: 'routing',
        label: 'Routing',
        href: '/',
        external: false,
        sections: [
          {
            id: 'configuration',
            label: 'Configuration',
            items: [
              { id: 'voice', pageId: 'queues', label: 'Queues', href: '/q', external: false },
              { id: 'voice', pageId: 'skills', label: 'Skills', href: '/s', external: false },
              {
                id: 'chat',
                label: 'Chat',
                href: 'https://w/',
                external: true,
                hostApp: 'workspace',
              },
            ],
          },
        ],
      },
    ],
    { prefix: 'Center', onSelect: () => () => undefined },
  );
  assert.deepEqual(
    entries.map((entry) => [entry.id, entry.context, Boolean(entry.onSelect), entry.hostApp]),
    [
      ['routing:voice:queues', 'Center / Routing', true, undefined],
      ['routing:voice:skills', 'Center / Routing', true, undefined],
      ['routing:chat', 'Center / Routing', false, 'workspace'],
    ],
  );
});
