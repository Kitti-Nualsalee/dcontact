import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileFlow,
  dataTableOf,
  type FlowDocumentV1,
  type FlowNode,
} from '@d-contact/flow-engine';
import { simStart, type SimSettings } from './flows/simulator.js';
import { nodeSummary, portLabel } from './flows/labels.js';
import { defaultNode, paletteFor } from './flows/model.js';
import {
  addColumn,
  draftOf,
  fromCsv,
  inputOf,
  parseCsv,
  placeOf,
  problemsOf,
  removeColumn,
  toCsv,
} from './flows/data-tables-model.js';
import type { DataTableDetail } from './flows/data-tables-api.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';
const TABLE = '88888888-8888-4888-8888-000000000001';

const branches: DataTableDetail = {
  id: TABLE,
  name: 'Branches',
  description: '',
  columns: [
    { key: 'hours', label: 'Opening hours', type: 'string' },
    { key: 'staffed', type: 'boolean' },
    { key: 'seats', type: 'number' },
  ],
  rows: [
    ['BKK', '08:00-20:00', true, 12],
    ['HKT', null, false, 0],
  ],
  rowCount: 2,
  revision: 1,
  updatedAt: '2026-12-24T09:00:00.000Z',
  usedBy: [],
};

/** lookup the branch → found: queue / notFound: end */
const lookupFlow: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [
    { key: 'branch', type: 'string', defaultValue: ' bkk ' },
    { key: 'hours', type: 'string' },
    { key: 'seats', type: 'number' },
  ],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [
    {
      nodeId: 'find',
      type: 'LOOKUP',
      config: {
        tableId: TABLE,
        key: { var: 'branch' },
        assign: [
          { column: 'hours', var: 'hours' },
          { column: 'seats', var: 'seats' },
        ],
      },
    },
    { nodeId: 'queue', type: 'QUEUE', config: { queue: { value: QUEUE } } },
    { nodeId: 'closed', type: 'END', config: {} },
  ],
  edges: [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'find' } },
    { edgeId: 'e2', source: { nodeId: 'find', portId: 'found' }, target: { nodeId: 'queue' } },
    { edgeId: 'e3', source: { nodeId: 'find', portId: 'notFound' }, target: { nodeId: 'closed' } },
    { edgeId: 'e4', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'closed' } },
  ],
  settings: { fallbackNodeId: 'closed' },
};

const settings = (dataTables?: SimSettings['dataTables']): SimSettings => ({
  language: 'en',
  channel: 'LINE',
  entryPointId: 'entry-1',
  customerName: 'Ann',
  at: new Date('2026-12-24T03:00:00Z'),
  queueStatus: {},
  ...(dataTables ? { dataTables } : {}),
});

test('#1372 6f both families offer Look up a table; a new one is not set up yet', () => {
  assert.ok(paletteFor('CHAT').advanced.includes('LOOKUP'));
  assert.ok(paletteFor('VOICE').advanced.includes('LOOKUP'));
  const node = defaultNode('LOOKUP', 'find');
  assert.deepEqual(node, {
    nodeId: 'find',
    type: 'LOOKUP',
    config: { tableId: '', key: { var: '' }, assign: [] },
  });
  assert.equal(
    compileFlow({ ...lookupFlow, nodes: [node, ...lookupFlow.nodes.slice(1)] }).ok,
    false,
  );
  assert.ok(compileFlow(lookupFlow).ok);
});

test('#1372 6f the step names its table and its exits', () => {
  const t = ((key: string) => key) as never;
  const find = lookupFlow.nodes[0] as FlowNode;
  assert.equal(
    nodeSummary(t, find, 'en', undefined, undefined, () => 'Branches'),
    'Branches',
  );
  assert.equal(nodeSummary(t, find, 'en'), 'nodeSummary.tableMissing');
  assert.equal(nodeSummary(t, defaultNode('LOOKUP', 'x'), 'en'), 'nodeSummary.noTable');
  assert.equal(portLabel(t, find, 'found', 'en'), 'port.lookup.found');
  assert.equal(portLabel(t, find, 'notFound', 'en'), 'port.lookup.notFound');
});

test('#1372 6f the trial reads the table as saved; a table not loaded fails to the fallback', () => {
  const found = simStart(lookupFlow, settings({ [TABLE]: dataTableOf(branches) }), []);
  assert.ok(found.ok);
  assert.equal(found.session.run.vars.hours, '08:00-20:00');
  assert.equal(found.session.run.vars.seats, 12);
  assert.equal((found.session.run.wait as { nodeId: string }).nodeId, 'queue');
  const gone = simStart(lookupFlow, settings(), []);
  assert.ok(gone.ok);
  assert.equal(gone.session.run.vars.hours, null);
  assert.equal(gone.session.run.status, 'ENDED');
});

test('#1372 6f the editor checks keys as a lookup compares them, and cells by their column type', () => {
  const draft = draftOf(branches);
  assert.deepEqual(problemsOf(draft), []);
  assert.deepEqual(inputOf(draft).rows, branches.rows);
  const broken = {
    ...draft,
    rows: [
      ...draft.rows,
      { uid: 'a', cells: [' bkk', 'x', 'yes', '1,200'] },
      { uid: 'b', cells: ['', '', 'maybe', 'many'] },
    ],
  };
  assert.deepEqual(
    problemsOf(broken).map((problem) => problem.kind),
    ['keyDuplicate', 'keyEmpty', 'boolean', 'number'],
  );
  assert.deepEqual(inputOf({ ...draft, rows: [broken.rows[2]!] }).rows, [
    [' bkk'.trim(), 'x', true, 1200],
  ]);
  // a column added or removed keeps every row's cells with their column
  const wider = addColumn(draft);
  assert.equal(wider.rows[0]!.cells.length, 5);
  assert.deepEqual(
    problemsOf(wider).map((problem) => problem.kind),
    ['columnKey'],
  );
  const narrower = removeColumn(draft, 1);
  assert.deepEqual(narrower.rows[0]!.cells, ['BKK', '08:00-20:00', '12']);
  assert.deepEqual(placeOf('rows.1.seats', draft), { row: 1, column: 2 });
  assert.deepEqual(placeOf('columns.hours', draft), { column: 0 });
});

test('#1372 6f CSV goes out and comes back the same, and a formula is never run', () => {
  const draft = draftOf({
    ...branches,
    rows: [...branches.rows, ['=cmd', 'a, "quoted"\nline', null, null]],
  });
  const csv = toCsv(draft);
  assert.ok(csv.startsWith('\ufeffkey,hours,staffed,seats\r\n'));
  assert.ok(csv.includes(`"'=cmd"`) || csv.includes(`'=cmd`));
  const back = fromCsv(draftOf({ ...branches, rows: [] }), csv);
  assert.ok(back.ok);
  assert.deepEqual(
    back.draft.rows.map((row) => row.cells),
    draft.rows.map((row) => row.cells),
  );
  assert.deepEqual(back.added, []);
  // a header the table lacks becomes a text column; a bad header or no key column is refused
  const added = fromCsv(draftOf(branches), 'key,city\nBKK,Bangkok\n');
  assert.ok(added.ok);
  assert.deepEqual(added.added, ['city']);
  assert.deepEqual(added.draft.rows[0]!.cells, ['BKK', '', '', '', 'Bangkok']);
  assert.deepEqual(fromCsv(draft, 'name,hours\n'), { ok: false, problem: 'noKey' });
  assert.equal((fromCsv(draft, 'key,Bad Name\n') as { problem: string }).problem, 'badHeader');
  assert.deepEqual(parseCsv('a,"b ""c"""\r\n\r\n1,2'), [
    ['a', 'b "c"'],
    ['1', '2'],
  ]);
});

test('#1372 6f CSV keeps a value that starts with a quote or spaces before a formula', () => {
  const values = ["'=abc", ' =cmd', "'hello", '\tx', '-5', 'plain'];
  const draft = draftOf({
    ...branches,
    rows: values.map((value, i) => [`k${i}`, value, null, null]),
  });
  const csv = toCsv(draft);
  assert.ok(!/\n =cmd/.test(csv) && csv.includes("' =cmd"));
  const back = fromCsv(draftOf({ ...branches, rows: [] }), csv);
  assert.ok(back.ok);
  assert.deepEqual(
    back.draft.rows.map((row) => row.cells[1]),
    values,
  );
  // a quote someone typed in a hand-made file stays
  const hand = fromCsv(draftOf(branches), "key,hours\nBKK,'open\n");
  assert.ok(hand.ok);
  assert.equal(hand.draft.rows[0]!.cells[1], "'open");
});

test('#1372 6f a number cell takes commas only as thousands separators', () => {
  const draft = draftOf(branches);
  const withSeats = (seats: string) => ({
    ...draft,
    rows: [{ uid: 'r', cells: ['BKK', '', '', seats] }],
  });
  assert.deepEqual(inputOf(withSeats('1,200')).rows[0]!.at(-1), 1200);
  assert.deepEqual(
    problemsOf(withSeats('1,2')).map((problem) => problem.kind),
    ['number'],
  );
  assert.deepEqual(problemsOf(withSeats('  ')), []);
});
