'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const native = require('./test-native-update.cjs');
const source = fs.readFileSync(process.env.SP_PLUGIN_JS || path.join(__dirname, 'release/plugin/plugin.js'), 'utf8');

function fixture() {
  const state = {
    tags: { next: { id: 'next' }, active: { id: 'active' }, wait: { id: 'wait' } },
    projects: { p: { id: 'p', title: 'Личное', taskIds: ['a', 'b', 'c'], backlogTaskIds: [] } },
    tasks: ['next', 'active', 'wait'].map((tag, i) => ({
      id: 'abc'[i], projectId: 'p', title: 'Тест ' + i, tagIds: [tag], isDone: false,
    })),
    menuTree: { projectTree: [{ k: 'p', id: 'p' }] },
    boards: {
      contractVersion: 20,
      capabilities: { createBoardVersion: 1, viewsEnabled: true, updateBoardFields: ['cols', 'panels', 'boardCols'] },
      semanticContext: { todayStr: '2026-12-28', startOfNextDayDiffMs: 0, firstDayOfWeek: 1, language: 'ru', tagOrderIds: ['next', 'active', 'wait'] },
      boardCfgs: [{ id: 'old', title: 'Архив', cols: 2, panels: [{ id: 'old-col', title: 'Важное', taskIds: ['c'] }] }],
    },
  };
  const writes = [];
  const api = {
    getAppState: () => native.snapshot(state),
    getAllProjects: () => structuredClone(Object.values(state.projects)),
    getTasks: () => structuredClone(state.tasks),
    createKanbanBoard: native.createWriter(state, action => writes.push(action)),
    dispatchAction: () => assert.fail('No raw dispatch'),
  };
  const bridge = vm.runInNewContext(source + '\nmcpBridge;', {
    PluginAPI: api, plugin: { onReady() {} }, TextEncoder, crypto: require('node:crypto').webcrypto,
  });
  const command = {
    requiredContractVersion: 20, requiredProjectSortVersion: 1, requiredCreateBoardVersion: 1,
    boardId: 'owner', title: 'Мой ход',
    columns: [
      { columnId: 'todo', title: 'Взять', includedTagIds: ['next'], sortKey: 'project', sortDir: 'asc' },
      { columnId: 'doing', title: 'Делаю', includedTagIds: ['active'] },
      { columnId: 'waiting', title: 'Жду', includedTagIds: ['wait'] },
    ],
  };
  const preview = (overrides = {}) => bridge.createKanbanBoard({ ...command, ...overrides });
  const live = (snapshot, overrides = {}) => preview({
    dryRun: false, expectedCurrentHash: snapshot.previousHash, confirm: 'CREATE_SP_KANBAN_BOARD', ...overrides,
  });
  return { state, api, command, writes, preview, live };
}

test('Creation only adds the requested view. Exact replay is read-only.', async () => {
  const f = fixture();
  const before = structuredClone(f.state);
  const preview = await f.preview();
  assert.match(preview.previousHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(structuredClone(preview.board.columns.map(c => c.visibleTaskIds)), [['a'], ['b'], ['c']]);
  assert.deepEqual(before, f.state);
  assert.equal(f.writes.length, 0);
  const result = await f.live(preview);
  assert.ok(result.verified && result.created && !result.dryRun);
  assert.deepEqual(structuredClone(result.board), structuredClone(preview.board));
  assert.equal(f.writes.length, 1);
  assert.equal(f.state.boards.boardCfgs.length, 2);
  assert.deepEqual(f.state.boards.boardCfgs[1].panels.map(p => p.taskIds), [[], [], []]);
  assert.equal(f.state.boards.boardCfgs[1].panels[0].sortKey, 'project');
  const repeated = await f.live(preview, { returnBoard: false });
  assert.ok(repeated.alreadyExists && !repeated.created && repeated.verified);
  assert.ok(!('board' in repeated));
  assert.equal(f.writes.length, 1);
  const after = structuredClone(f.state);
  after.boards.boardCfgs.pop();
  assert.deepEqual(after, before);
});

test('Reject incompatible versions, disabled Views and invalid or conflicting columns before dispatch', async () => {
  const f = fixture();
  const c = f.command.columns[0];
  const overrides = [
    { requiredContractVersion: 19 }, { requiredCreateBoardVersion: true }, { requiredProjectSortVersion: undefined },
    { boardId: 'old-col' }, { boardId: '__proto__' }, { boardId: 'todo' }, { boardId: 'bad/path' },
    { title: '  арХив  ' }, { title: ' ' }, { columns: [] }, { columns: [c, c] }, { cols: 1 }, { cols: 13 },
    { dryRun: 'false' }, { dryRun: false }, { dryRun: null }, { title: 'a\nb' }, { boardSelector: 'old' },
    { expectedCurrentHash: 'no' }, { metadata: { isPersistent: true } },
    ...[{ columnId: 'old' }, { taskIds: ['a'] }, { taskIds: [] }, { taskDoneState: true },
      { includedTagIds: ['missing'] }, { excludedTagIds: ['next'] }, { includedTagIds: ['next', 'next'] },
      { projectIds: ['p', ''] }, { projectIds: [] }, { projectIds: ['missing'] }, { sortBy: 'title' },
      { isUntagged: true }, { dueState: 'today', scheduledState: 3 }, { priorityRule: '0' },
      { estimateRule: '9999999999999999999' }, { columnId: 'not valid' }, { sortKey: null },
    ].map(fields => ({ columns: [{ ...c, ...fields }] })),
  ];
  for (const change of overrides) await assert.rejects(() => f.preview(change), JSON.stringify(change));
  f.state.boards.capabilities.viewsEnabled = false;
  await assert.rejects(f.preview(), /Представления/);
  f.state.boards.capabilities.viewsEnabled = true;
  delete f.state.boards.capabilities.createBoardVersion;
  await assert.rejects(f.preview(), /does not support/);
  f.state.boards.capabilities.createBoardVersion = 1;
  delete f.api.createKanbanBoard;
  await assert.rejects(f.preview(), /does not support/);
  assert.equal(f.writes.length, 0);
});

test('A confirmation covers the exact proposal, current views and projected membership', async () => {
  const f = fixture();
  const p = await f.preview();
  for (const change of [
    { title: 'Новый вариант' }, { cols: 2 }, { boardId: 'renamed' }, { columns: [...f.command.columns].reverse() },
    { confirm: 'UPDATE_SP_KANBAN_COLUMNS' }, { expectedCurrentHash: '0'.repeat(64) },
  ]) await assert.rejects(() => f.live(p, change));
  f.state.tasks[0].tagIds = [];
  await assert.rejects(f.live(p), /preview changed/);
  f.state.tasks[0].tagIds = ['next'];
  f.state.boards.boardCfgs[0].title = 'Изменено вручную';
  await assert.rejects(f.live(p), /preview changed/);
  assert.equal(f.writes.length, 0);
});

test('Host rejects a view inserted between the last preview and native dispatch', async () => {
  const f = fixture();
  const p = await f.preview();
  const actual = f.api.createKanbanBoard;
  f.api.createKanbanBoard = (...args) => {
    f.state.boards.boardCfgs.push({ id: 'manual', title: 'Другая', cols: 2, panels: [] });
    return actual(...args);
  };
  await assert.rejects(f.live(p), /readback mismatch/);
  assert.equal(f.writes.length, 0);
});

test('Two competing live calls cause a single native creation', async () => {
  const f = fixture();
  const p = await f.preview();
  const attempts = await Promise.allSettled([f.live(p), f.live(p)]);
  assert.equal(f.writes.length, 1);
  assert.equal(attempts.filter(x => x.status === 'fulfilled' && x.value.created).length, 1);
  assert.equal(f.state.boards.boardCfgs.length, 2);
});

test('Lost acknowledgements and readback failure never cause a second write', async () => {
  for (const readback of ['exact', 'changed', 'missing']) {
    const f = fixture();
    const p = await f.preview();
    const actual = f.api.createKanbanBoard;
    f.api.createKanbanBoard = async (...args) => {
      await actual(...args);
      if (readback === 'changed') f.state.boards.boardCfgs[0].title = 'Не совпадает';
      if (readback === 'missing') f.api.getAppState = () => { throw Error('unavailable'); };
      throw Error('bridge disconnected');
    };
    if (readback === 'exact') {
      const result = await f.live(p);
      assert.ok(result.verified && result.acknowledgementLost && !result.created);
    } else {
      await assert.rejects(f.live(p), /readback mismatch|outcome unknown/);
    }
    assert.equal(f.writes.length, 1);
  }
});
