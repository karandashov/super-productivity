const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = __dirname;
const code = fs.readFileSync(process.env.SP_PLUGIN_JS || path.join(root, 'release/plugin/plugin.js'), 'utf8').split('// ── Bootstrap')[0];
const clone = value => JSON.parse(JSON.stringify(value));
const plain = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const panel = { id: 'c', title: 'Column', taskIds: [], includedTagIds: [], excludedTagIds: [], projectIds: [''], taskDoneState: 1, scheduledState: 1, backlogState: 1, isParentTasksOnly: false };
  const board = { id: 'b', title: 'Board', cols: 2, panels: [panel] };
  const tasks = [
    { id: 'a', title: 'Задача 10', projectId: 'p', tagIds: ['x'], isDone: false, created: 1, timeEstimate: 100, timeSpent: 20, timeSpentOnDay: { '2026-11-17': 20 }, priority: 1, dueDay: '2026-11-17' },
    { id: 'z', title: 'Задача 2', projectId: 'p', tagIds: [], isDone: true, created: 2, timeEstimate: 0, timeSpent: 0, timeSpentOnDay: {}, priority: 3, deadlineDay: '2026-11-17' },
  ];
  const projects = [{ id: 'p', taskIds: ['a', 'z'], backlogTaskIds: [], isEnableBacklog: true }];
  const semantic = { todayStr: '2026-11-17', startOfNextDayDiffMs: 0, firstDayOfWeek: 1, language: 'ru', tagOrderIds: ['x'] };
  const state = { boards: { contractVersion: 20, capabilities: { updateBoardFields: ['panels', 'cols', 'boardCols'], createBoardVersion: 1, viewsEnabled: true }, semanticContext: semantic, boardCfgs: [board] }, projects: { p: projects[0] }, menuTree: { projectTree: [] } };
  const writes = [];
  const api = {
    getAppState: async () => clone(state), getAllProjects: async () => clone(projects),
    getTasks: async () => clone(tasks), getArchivedTasks: async () => [],
    dispatchAction: action => { writes.push(clone(action)); if (action.type === '[Boards] Update Board') Object.assign(board, clone(action.updates)); },
    updateTask: async (id, updates) => { writes.push({ id, updates }); Object.assign(tasks.find(t => t.id === id), updates); },
  };
  const sandbox = { PluginAPI: api, console, Intl, Date, crypto: require('node:crypto').webcrypto };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nglobalThis.instance = new MCPBridgePlugin();', sandbox);
  const instance = sandbox.instance;
  for (const name of ['getKanbanColumns', 'createKanbanColumn', 'updateKanbanColumn', 'deleteKanbanColumn', 'reorderKanbanColumns', 'updateKanbanBoard', 'moveTaskToKanbanColumn']) {
    const method = instance[name];
    instance[name] = command => method.call(instance, { requiredContractVersion: 20, requiredProjectSortVersion: 1, ...command });
  }
  const runtime = instance._kanbanRuntime(state, projects);
  return { instance, panel, board, tasks, projects, semantic, state, writes, runtime, api, lib: sandbox.SPKanban20 };
}
test('new rules use upstream and expose complete persisted fields', async () => {
  const f = fixture(); f.panel.deadlineState = 'today'; f.panel.sortKey = 'priority'; f.board.boardCols = 101;
  const result = await f.instance.getKanbanColumns({ boardId: 'b' });
  assert.equal(result.contractVersion, 20);
  assert.deepEqual(plain(result.board.columns[0].visibleTaskIds), ['z']);
  assert.equal(result.board.columns[0].deadlineState, 'today');
  assert.equal(result.board.columns[0].sortKey, 'priority');
  assert.equal(result.board.boardCols, 101);
});
test('all declared date rules execute through exact upstream functions', () => {
  const f = fixture();
  const expected = { overdue: [], todayOrOverdue: ['a'], today: ['a'], tomorrow: [], next7Days: ['a'], thisWeek: ['a'], nextWeek: [], thisMonth: ['a'], nextMonth: [], none: ['z'] };
  for (const [rule, ids] of Object.entries(expected)) {
    assert.deepEqual(plain(f.instance._orderedKanbanPanelTasks({ ...f.panel, dueState: rule }, f.tasks, f.projects, f.runtime).map(t => t.id)), ids, rule);
  }
});
test('stale due and untagged rules follow upstream precedence', () => {
  const f = fixture();
  assert.deepEqual(plain(f.instance._orderedKanbanPanelTasks({ ...f.panel, dueState: 'today', scheduledState: 3 }, f.tasks, f.projects, f.runtime).map(t => t.id)), ['z']);
  assert.deepEqual(plain(f.instance._orderedKanbanPanelTasks({ ...f.panel, includedTagIds: ['x'], isUntagged: true }, f.tasks, f.projects, f.runtime).map(t => t.id)), ['a']);
});
test('amount none and numeric use different upstream time fields', () => {
  const f = fixture(); f.tasks[0].timeSpent = 0; f.tasks[0].timeSpentOnDay = { today: 50 };
  assert.equal(f.instance._taskMatchesKanbanPanel(f.tasks[0], { ...f.panel, timeSpentRule: 'none' }, f.projects, f.runtime), true);
  assert.equal(f.instance._taskMatchesKanbanPanel(f.tasks[0], { ...f.panel, timeSpentRule: '40' }, f.projects, f.runtime), true);
});
test('sortBy wins over sortKey; numeric collation and priority match UI', () => {
  const f = fixture();
  assert.deepEqual(plain(f.instance._orderedKanbanPanelTasks({ ...f.panel, sortBy: 'title', sortKey: 'priority' }, f.tasks, f.projects, f.runtime).map(t => t.id)), ['z', 'a']);
  assert.deepEqual(plain(f.instance._orderedKanbanPanelTasks({ ...f.panel, sortKey: 'priority' }, f.tasks, f.projects, f.runtime).map(t => t.id)), ['z', 'a']);
});
test('list rows hide matched child and append done group', () => {
  const f = fixture(); f.board.cols = 1;
  f.tasks.push({ id: 'child', title: 'Child', projectId: 'p', parentId: 'a', tagIds: [], isDone: false });
  const state = f.instance._kanbanBoardState(f.board, f.tasks, f.projects, true, f.runtime);
  assert.deepEqual(plain(state.columns[0].visibleTaskIds), ['a', 'z']);
  assert.deepEqual(plain(state.columns[0].matchingTaskIds), ['a', 'z', 'child']);
  assert.equal(state.columns[0].headerCount, 1);
});
test('full hash covers future board fields and all semantic inputs', () => {
  for (const [field, value] of Object.entries({ deadlineDay: '2026-12-01', deadlineWithTime: 123, timeEstimate: 500, timeSpent: 800, timeSpentOnDay: { day: 900 }, priority: 'high', created: 999 })) {
    const f = fixture(); const previous = f.instance._kanbanBoardState(f.board, f.tasks, f.projects, false, f.runtime).boardStateHash;
    f.tasks[0][field] = value;
    assert.notEqual(f.instance._kanbanBoardState(f.board, f.tasks, f.projects, false, f.runtime).boardStateHash, previous, field);
  }
  for (const [where, key, value] of [['board', 'futureRule', { value: true }], ['panel', 'deadlineState', 'today'], ['board', 'boardCols', 101], ['semantic', 'todayStr', '2026-11-18'], ['semantic', 'tagOrderIds', ['y', 'x']]]) {
    const f = fixture(); const before = f.instance._kanbanBoardState(f.board, f.tasks, f.projects, false, f.runtime).boardStateHash;
    f[where][key] = value;
    const runtime = f.instance._kanbanRuntime(f.state, f.projects);
    assert.notEqual(f.instance._kanbanBoardState(f.board, f.tasks, f.projects, false, runtime).boardStateHash, before, key);
  }
});
test('title-only update preserves optional parent filter and rules; null clears', async () => {
  const f = fixture(); f.panel.isParentTasksOnly = true; f.panel.deadlineState = 'today';
  const dry = await f.instance.updateKanbanColumn({ boardId: 'b', columnId: 'c', title: 'New', returnBoard: true });
  assert.equal(dry.board.columns[0].isParentTasksOnly, true);
  assert.equal(dry.board.columns[0].deadlineState, 'today');
  const clear = await f.instance.updateKanbanColumn({ boardId: 'b', columnId: 'c', deadlineState: null, returnBoard: true });
  assert.equal(clear.board.columns[0].deadlineState, undefined);
  assert.equal(f.writes.length, 0);
});
test('requested rule and sort changes cannot be shadowed by existing fields', async () => {
  const f = fixture(); f.panel.sortBy = 'title'; f.panel.scheduledState = 3; f.panel.includedTagIds = ['x'];
  const sort = await f.instance.updateKanbanColumn({ columnId: 'c', sortKey: 'priority', returnBoard: true });
  assert.equal(sort.board.columns[0].sortBy, undefined);
  assert.equal(sort.board.columns[0].sortKey, 'priority');
  const due = await f.instance.updateKanbanColumn({ columnId: 'c', dueState: 'today', returnBoard: true });
  assert.equal(due.board.columns[0].scheduledState, 2);
  const untagged = await f.instance.updateKanbanColumn({ columnId: 'c', isUntagged: true, returnBoard: true });
  assert.deepEqual(plain(untagged.board.columns[0].includedTagIds), []);
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', dueState: 'today', scheduledState: 3 }), /conflicts/);
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', sortBy: 'title', sortKey: 'priority' }), /not both/);
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', isUntagged: true, includedTagIds: ['x'] }), /conflicts/);
  assert.equal(f.writes.length, 0);
});
test('unknown command fields and invalid rule values reject before writes', async () => {
  const f = fixture();
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', madeUp: true }), /Unsupported/);
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', deadlineState: 'someday' }), /Invalid/);
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', includedTagIds: [123] }), /only strings/);
  assert.equal(f.writes.length, 0);
});
test('missing host contract fails closed', async () => {
  const f = fixture(); delete f.state.boards.semanticContext;
  await assert.rejects(f.instance.getKanbanCapabilities(), /context/);
  await assert.rejects(f.instance.getKanbanColumns(), /context/);
  assert.equal(f.writes.length, 0);
});
test('layout dry-run and guarded write preserve boardCols and panel rules', async () => {
  const f = fixture(); f.panel.priorityRule = '3';
  const dry = await f.instance.updateKanbanBoard({ boardId: 'b', layout: 'list', returnBoard: true });
  assert.equal(dry.board.cols, 1); assert.equal(dry.board.boardCols, 2); assert.equal(f.writes.length, 0);
  const applied = await f.instance.updateKanbanBoard({ boardId: 'b', layout: 'list', dryRun: false, expectedCurrentHash: dry.previousHash, confirm: 'UPDATE_SP_KANBAN_COLUMNS', returnBoard: true });
  assert.equal(applied.verified, true); assert.equal(f.board.cols, 1); assert.equal(f.board.panels[0].priorityRule, '3');
});
test('changed rules invalidate live guard without dispatch', async () => {
  const f = fixture(); const dry = await f.instance.updateKanbanColumn({ columnId: 'c', title: 'New' }); f.panel.deadlineState = 'today';
  await assert.rejects(f.instance.updateKanbanColumn({ columnId: 'c', title: 'New', dryRun: false, expectedCurrentHash: dry.previousHash, confirm: 'UPDATE_SP_KANBAN_COLUMNS' }), /hash mismatch/);
  assert.equal(f.writes.length, 0);
});
test('archived project tasks excluded from saved views', async () => {
  const f = fixture(); f.projects[0].isArchived = true;
  assert.deepEqual(plain((await f.instance.getKanbanColumns()).board.columns[0].visibleTaskIds), []);
});
test('new rule mismatch and sorted placement cannot silently move task', async () => {
  const f = fixture(); f.panel.deadlineState = 'tomorrow';
  const preview = await f.instance.moveTaskToKanbanColumn({ taskId: 'a', columnId: 'c' });
  assert.equal(preview.unsupported, true); assert.equal(f.writes.length, 0);
  f.panel.sortKey = 'priority';
  await assert.rejects(f.instance.moveTaskToKanbanColumn({ taskId: 'a', columnId: 'c' }), /sorted/);
});
test('hidden nested list row rejects placement before any write', async () => {
  const f = fixture(); f.board.cols = 1;
  f.tasks.push({ id: 'child', title: 'Child', projectId: 'p', parentId: 'a', tagIds: [], isDone: false });
  const result = await f.instance.moveTaskToKanbanColumn({ taskId: 'child', columnId: 'c' });
  assert.equal(result.unsupported, true); assert.match(result.error, /nested row/);
  assert.equal(f.writes.length, 0);
});
test('create/reorder/delete preserve list layout rather than inventing columns', async () => {
  const f = fixture(); f.board.cols = 1;
  const result = await f.instance.createKanbanColumn({ title: 'Next', columnId: 'new', returnBoard: true });
  assert.equal(result.board.cols, 1); assert.equal(f.writes.length, 0);
});
test('independent source-derived critical oracle cases', () => {
  const { critical_cases: cases, case_count } = JSON.parse(fs.readFileSync(path.join(root, 'semantics-oracle.json'), 'utf8'));
  assert.equal(cases.length, case_count);
  for (const item of cases) {
    const f = fixture();
    if ('expected_match' in item) {
      const task = { id: 'oracle', projectId: 'p', tagIds: [], isDone: false, ...item.task };
      assert.equal(f.instance._taskMatchesKanbanPanel(task, { ...f.panel, ...item.panel }, f.projects, f.runtime), item.expected_match, item.id);
    } else if ('expected_sort_key' in item) {
      assert.equal(f.lib.getPanelSortKey(item.panel), item.expected_sort_key, item.id);
    } else if ('expected_changes' in item) {
      assert.deepEqual(plain(f.lib.getLayoutChanges(item.board, item.layout)), item.expected_changes, item.id);
    } else if ('expected_ids' in item) {
      assert.deepEqual(plain(f.lib.orderPanelTasks(item.matched_ids.map(id => ({ id })), item.manual_ids).map(t => t.id)), item.expected_ids, item.id);
    } else throw new Error(`Unknown oracle shape ${item.id}`);
  }
});
test('logical-day offset, week start and tag order are supplied by host', () => {
  const f = fixture();
  f.semantic.startOfNextDayDiffMs = 4 * 3600000;
  f.semantic.firstDayOfWeek = 0;
  const runtime = f.instance._kanbanRuntime(f.state, f.projects);
  const timed = { id: 'night', projectId: 'p', tagIds: [], dueWithTime: new Date(2026, 10, 18, 1).getTime() };
  assert.equal(f.instance._taskMatchesKanbanPanel(timed, { ...f.panel, dueState: 'today' }, f.projects, runtime), true);
  f.tasks[0].tagIds = ['y']; f.tasks[1].tagIds = ['x'];
  assert.deepEqual(plain(f.instance._orderedKanbanPanelTasks({ ...f.panel, sortKey: 'tag' }, f.tasks, f.projects, runtime).map(t => t.id)), ['z', 'a']);
});
test('layout write safety limit allows 101 but reads preserve larger existing views', async () => {
  const f = fixture(); f.board.cols = 1; f.board.boardCols = 101;
  const dry = await f.instance.updateKanbanBoard({ boardId: 'b', layout: 'board', returnBoard: true });
  assert.equal(dry.board.cols, 101);
  await assert.rejects(f.instance.updateKanbanBoard({ boardId: 'b', cols: 1001 }), /safety limit/);
  await assert.rejects(f.instance.updateKanbanBoard({ boardId: 'b', boardCols: 1001 }), /safety limit/);
  f.board.boardCols = 1001;
  assert.equal((await f.instance.getKanbanColumns()).board.boardCols, 1001);
  await assert.rejects(f.instance.updateKanbanBoard({ boardId: 'b', layout: 'board' }), /safety limit/);
  assert.equal(f.writes.length, 0);
});
test('old MCP cannot mutate new plugin even with a fresh hash', async () => {
  const f = fixture();
  const directMethod = Object.getPrototypeOf(f.instance).updateKanbanColumn;
  await assert.rejects(directMethod.call(f.instance, { columnId: 'c', title: 'New' }), /version-20 MCP/);
  assert.equal(f.writes.length, 0);
});

function projectFixture() {
  const f = fixture();
  for (const id of ['second', 'INBOX_PROJECT', '10', '2']) {
    const project = { id, title: id, backlogTaskIds: [], taskIds: [] };
    f.projects.push(project);
    f.state.projects[id] = project;
  }
  f.state.projects.archive = { id: 'archive', isArchived: true };
  f.state.menuTree.projectTree = [
    { k: 'f', id: 'f', name: 'F', children: [
      { k: 'f', id: 'nested', name: 'N', children: [{ k: 'p', id: 'second' }] },
      { k: 'p', id: 'archive' },
    ] },
    { k: 'p', id: 'p' }, { k: 'p', id: 'second' }, { k: 'p', id: 'INBOX_PROJECT' },
  ];
  f.tasks[1].isDone = false;
  f.panel.taskIds = ['z', 'hidden', 'a', 'unknown', 'inbox'];
  for (const [id, projectId] of [['unknown', 'missing'], ['loose', undefined], ['hidden', 'archive'],
    ['two', '2'], ['ten', '10'], ['inbox', 'INBOX_PROJECT'], ['other', 'second']]) {
    f.tasks.push({ id, title: id, tagIds: [], isDone: false, projectId });
  }
  return f;
}

const request = { boardId: 'b', columnId: 'c', sortKey: 'project', returnBoard: true };
const apply = dry => ({ dryRun: false, expectedCurrentHash: dry.previousHash, confirm: 'UPDATE_SP_KANBAN_COLUMNS' });
const ascending = ['inbox', 'other', 'z', 'a', 'ten', 'two', 'unknown', 'loose'];

test('project ranking: nested menu, Inbox, numeric ids in store order, ties and orphans', async () => {
  const f = projectFixture();
  f.panel.sortKey = 'project';
  const raw = clone(f.state);
  const result = await f.instance.getKanbanColumns({ includeTasks: true });
  const col = result.board.columns[0];
  assert.equal(result.projectSortVersion, 1);
  assert.equal(result.pluginVersion, '2.3.0-kanban20.4');
  assert.deepEqual(plain(col.matchingTaskIds), ascending);
  assert.deepEqual(plain(col.visibleTaskIds), ascending);
  assert.deepEqual(plain(col.tasks.map(t => t.id)), ascending);
  assert.deepEqual(plain(f.state), raw);
  f.panel.sortDir = 'desc';
  const desc = (await f.instance.getKanbanColumns()).board.columns[0];
  assert.deepEqual(plain(desc.matchingTaskIds), ['loose', 'unknown', 'two', 'ten', 'z', 'a', 'other', 'inbox']);
  assert.equal(f.writes.length, 0);
});

test('enable project sort, reverse and clear through guarded updates with independent readback', async () => {
  const f = projectFixture();
  f.panel.sortBy = 'title';
  f.panel.sortByDue = 'desc';
  const before = clone(f.board);
  const dry = await f.instance.updateKanbanColumn({ ...request, sortDir: 'asc' });
  assert.deepEqual(f.board, before);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(plain(dry.board.columns[0].visibleTaskIds), ascending);
  const result = await f.instance.updateKanbanColumn({ ...request, sortDir: 'asc', ...apply(dry) });
  assert.equal(result.verified, true);
  assert.equal(result.readbackHash, dry.nextHash);
  assert.equal(result.readbackColumn.sortKey, 'project');
  assert.equal(result.readbackColumn.sortBy, undefined);
  assert.equal(result.readbackColumn.sortByDue, undefined);
  assert.deepEqual(plain(result.readbackColumn.taskIds), before.panels[0].taskIds);
  const reverse = { boardId: 'b', columnId: 'c', sortDir: 'desc' };
  const rev = await f.instance.updateKanbanColumn({ ...reverse, ...apply(await f.instance.updateKanbanColumn(reverse)) });
  assert.equal(rev.verified, true);
  assert.equal(rev.readbackColumn.visibleTaskIds.at(-1), 'inbox');
  const clear = { boardId: 'b', columnId: 'c', sortKey: null, sortDir: null };
  const cleared = await f.instance.updateKanbanColumn({ ...clear, ...apply(await f.instance.updateKanbanColumn(clear)) });
  assert.equal(cleared.verified, true);
  assert.equal(cleared.readbackColumn.sortKey, undefined);
  assert.equal(cleared.readbackColumn.sortDir, undefined);
  assert.equal(cleared.readbackColumn.visibleTaskIds[0], 'z');
  assert.equal(f.writes.length, 3);
  assert.ok(f.writes.every(action => action.type === '[Boards] Update Board'));
});

test('create sorted panel; unsupported key and manual placements rejected before dispatch', async () => {
  const f = projectFixture();
  const create = { ...request, title: 'Группы', columnId: 'sorted', sortDir: 'asc' };
  const dry = await f.instance.createKanbanColumn(create);
  const result = await f.instance.createKanbanColumn({ ...create, ...apply(dry) });
  assert.equal(result.verified, true);
  assert.equal(result.readbackColumn.sortKey, 'project');
  assert.equal(result.readbackColumn.matchingTaskIds[0], 'inbox');
  for (const sortKey of ['Project', 'projects', 'unknown', false]) {
    await assert.rejects(f.instance.updateKanbanColumn({ ...request, sortKey }), /Invalid Kanban sortKey/);
  }
  await assert.rejects(f.instance.updateKanbanColumn({ ...request, sortBy: 'project' }), /sortBy/);
  for (const mode of [{}, { dryRun: false, expectedCurrentHash: result.readbackHash, confirm: 'MOVE_SP_TASK_TO_KANBAN_COLUMN' }]) {
    await assert.rejects(f.instance.moveTaskToKanbanColumn({ boardId: 'b', columnId: 'sorted', taskId: 'a', ...mode }), /sorted/);
  }
  assert.equal(f.writes.length, 1);
});

test('a project move or different tie order invalidates even the preview that enables sorting', async () => {
  for (const change of [
    f => f.state.menuTree.projectTree.unshift({ k: 'p', id: 'p' }),
    f => f.projects.reverse(),
    f => f.tasks.reverse(),
  ]) {
    const f = projectFixture();
    f.panel.taskIds = [];
    const dry = await f.instance.updateKanbanColumn(request);
    change(f);
    await assert.rejects(f.instance.updateKanbanColumn({ ...request, ...apply(dry) }), /hash mismatch/);
    assert.equal(f.writes.length, 0);
  }
});

test('menu reordered during dispatch never produces a verified readback', async () => {
  const f = projectFixture();
  const dispatch = f.api.dispatchAction;
  f.api.dispatchAction = action => {
    dispatch(action);
    f.state.menuTree.projectTree.unshift({ k: 'p', id: 'p' });
  };
  const dry = await f.instance.updateKanbanColumn(request);
  const result = await f.instance.updateKanbanColumn({ ...request, ...apply(dry) });
  assert.equal(result.updated, true);
  assert.equal(result.verified, false);
  assert.notEqual(result.readbackHash, dry.nextHash);
  assert.equal(f.writes.length, 1);
});

test('a concurrent edit after the initial live snapshot blocks dispatch and preserves the edit', async () => {
  for (const change of [
    f => { f.panel.title = 'Правка коллеги'; },
    f => { f.panel.includedTagIds = ['x']; },
    f => { f.state.menuTree.projectTree.unshift({ k: 'p', id: 'p' }); },
    f => { f.tasks.reverse(); },
    f => { f.board.panels.push({ ...clone(f.panel), id: 'another' }); },
  ]) {
    const f = projectFixture();
    const dry = await f.instance.updateKanbanColumn(request);
    const getState = f.api.getAppState;
    let edited;
    f.api.getAppState = async () => {
      const state = await getState();
      if (!edited) {
        change(f);
        edited = clone(f.state);
      }
      return state;
    };
    await assert.rejects(f.instance.updateKanbanColumn({ ...request, ...apply(dry) }), /hash mismatch before dispatch/);
    assert.deepEqual(f.state, edited);
    assert.equal(f.writes.length, 0);
  }
});

test('configuration reads never require the archive; a missing moved task is checked separately', async () => {
  const f = projectFixture();
  let archiveReads = 0;
  f.api.getArchivedTasks = async () => { archiveReads++; return [{ id: 'old' }]; };
  await f.instance.getKanbanColumns({ boardId: 'b' });
  const dry = await f.instance.updateKanbanColumn(request);
  const result = await f.instance.updateKanbanColumn({ ...request, ...apply(dry) });
  assert.equal(result.verified, true);
  assert.equal(archiveReads, 0);
  await assert.rejects(f.instance.moveTaskToKanbanColumn({ taskId: 'old', columnId: 'c' }), /archived/);
  assert.equal(archiveReads, 1);
  assert.equal(f.writes.length, 1);
});

test('sort-only changes keep empty, padded and omitted fields exactly as stored', async () => {
  for (const title of ['', '  Важное  ', 'Основная']) {
    const f = projectFixture();
    f.panel.title = title;
    f.panel.deadlineState = 'today';
    f.panel.futureRule = { id: 'keep' };
    delete f.panel.backlogState;
    delete f.panel.isParentTasksOnly;
    const original = clone(f.panel);
    const dry = await f.instance.updateKanbanColumn(request);
    assert.equal(dry.board.columns[0].title, title);
    const applied = await f.instance.updateKanbanColumn({ ...request, ...apply(dry) });
    assert.equal(applied.verified, true);
    assert.deepEqual(f.board.panels[0], { ...original, sortKey: 'project' });
    const clear = { boardId: 'b', columnId: 'c', sortBy: null, sortKey: null, sortDir: null };
    const back = await f.instance.updateKanbanColumn({ ...clear, ...apply(await f.instance.updateKanbanColumn(clear)) });
    assert.equal(back.verified, true);
    assert.deepEqual(f.board.panels[0], original);
    await assert.rejects(f.instance.updateKanbanColumn({ ...request, title: '  ' }), /title is required/);
    assert.equal(f.writes.length, 2);
  }
});

test('explicit clear never restores a legacy due sort', async () => {
  const f = projectFixture();
  f.panel.sortByDue = 'desc';
  const clear = { ...request, sortBy: null, sortKey: null, sortDir: null };
  const dry = await f.instance.updateKanbanColumn(clear);
  const result = await f.instance.updateKanbanColumn({ ...clear, ...apply(dry) });
  assert.equal(result.verified, true);
  for (const key of ['sortByDue', 'sortBy', 'sortKey', 'sortDir']) {
    assert.equal(Object.hasOwn(f.board.panels[0], key), false);
  }
});

test('the 100-panel host limit is checked in previews separately from layout width', async () => {
  const f = projectFixture();
  f.board.boardCols = 101;
  f.board.panels = Array.from({ length: 99 }, (_, n) => ({ ...clone(f.panel), id: 'existing' + n }));
  const create = { ...request, title: 'Новая', columnId: 'hundredth' };
  const dry = await f.instance.createKanbanColumn(create);
  assert.equal(dry.nextColumnIds.length, 100);
  f.api.dispatchAction = action => {
    f.writes.push(clone(action));
    Object.assign(f.board, require('./test-native-update.cjs')(f.board, action));
  };
  const applied = await f.instance.createKanbanColumn({ ...create, ...apply(dry) });
  assert.equal(applied.verified, true);
  await assert.rejects(f.instance.createKanbanColumn({ ...create, columnId: 'over' }), /at most 100 panels/);
  f.board.panels.push({ ...clone(f.panel), id: 'outside' });
  assert.equal((await f.instance.getKanbanColumns()).board.columns.length, 101);
  await assert.rejects(f.instance.updateKanbanColumn({ ...request, columnId: 'outside' }), /at most 100 panels/);
  assert.equal(f.writes.length, 1);
});

test('an invalid neighbouring panel blocks a board-wide write already during preview', async () => {
  for (const partial of [{ title: null }, { id: '' }, { taskIds: 'broken' }]) {
    const f = projectFixture();
    f.board.panels.push({ ...clone(f.panel), id: 'other', ...partial });
    await assert.rejects(f.instance.updateKanbanColumn(request), /Invalid Kanban panel/);
    assert.equal(f.writes.length, 0);
  }
});

test('selectors must agree; only the generic board selector may resolve an ID or a title', async () => {
  const f = projectFixture();
  const dry = await f.instance.updateKanbanColumn(request);
  for (const selectors of [
    { columnId: 'wrong', columnTitle: 'Column' },
    { columnId: 'c', columnTitle: 'wrong' },
    { boardId: 'wrong', boardTitle: 'Board' },
    { boardId: 'Board' },
    { boardId: 'b', boardSelector: 'wrong' },
    { boardId: 'b', boardTitle: 'wrong' },
    { columnId: '  ', columnTitle: 'Column' },
    { boardSelector: ' ' },
  ]) {
    await assert.rejects(f.instance.updateKanbanColumn({ ...request, ...selectors, ...apply(dry) }), /not found|must not be blank/);
  }
  for (const selector of ['b', 'Board', ' board ']) {
    const preview = await f.instance.updateKanbanColumn({ boardSelector: selector, columnTitle: 'Column', sortKey: 'project' });
    assert.equal(preview.previousHash, dry.previousHash);
    assert.equal(preview.nextHash, dry.nextHash);
  }
  assert.equal(f.writes.length, 0);
});

test('IDs are literal: a padded ID cannot target its unpadded neighbour', async () => {
  const f = projectFixture();
  await assert.rejects(f.instance.createKanbanColumn({ ...request, title: 'Вторая', columnId: ' c ' }), /whitespace/);
  await assert.rejects(f.instance.updateKanbanColumn({ ...request, columnId: ' c ' }), /not found/);
  await assert.rejects(f.instance.getKanbanColumns({ boardId: ' b ' }), /not found/);
  assert.equal(f.writes.length, 0);
  f.state.boards.boardCfgs.push({ ...clone(f.board), id: ' b ', panels: [] });
  assert.equal((await f.instance.getKanbanColumns({ boardId: ' b ' })).board.id, ' b ');
  assert.equal((await f.instance.getKanbanColumns({ boardSelector: ' b ' })).board.id, ' b ');
  f.board.panels.push({ ...clone(f.panel), id: ' c ', title: 'Вторая' });
  const update = { ...request, columnId: ' c ' };
  const dry = await f.instance.updateKanbanColumn(update);
  const applied = await f.instance.updateKanbanColumn({ ...update, ...apply(dry) });
  assert.equal(applied.verified, true);
  assert.equal(applied.columnId, ' c ');
  assert.equal(f.board.panels[0].sortKey, undefined);
  assert.equal(f.board.panels[1].sortKey, 'project');
  assert.equal(f.writes.length, 1);
  assert.deepEqual(plain(f.instance._insertKanbanTaskId(['n', ' n '], 'x', { beforeTaskId: ' n ' })), ['n', 'x', ' n ']);
  assert.deepEqual(plain(f.instance._insertKanbanTaskId(['n', ' n '], 'x', { afterTaskId: ' n ' })), ['n', ' n ', 'x']);
});

const moveZ = { boardId: 'b', columnId: 'c', taskId: 'z', position: 'top' };
const moveLive = dry => ({ ...moveZ, ...apply(dry), confirm: 'MOVE_SP_TASK_TO_KANBAN_COLUMN' });
function addOtherBoard(f, id) {
  const other = { ...clone(f.board), id: 'other', title: 'Вторая',
    panels: [{ ...clone(f.panel), id, sortKey: 'project', taskIds: ['a', 'z'] }] };
  f.state.boards.boardCfgs.unshift(other);
  return other;
}

test('a project-sorted column may not reuse a manual panel ID from another board', async () => {
  const f = fixture();
  addOtherBoard(f, 'other-panel');
  const create = { boardId: 'other', columnId: 'c', title: 'По проектам', sortKey: 'project' };
  await assert.rejects(f.instance.createKanbanColumn(create), /already exists/);
  const read = await f.instance.getKanbanColumns({ boardId: 'other' });
  await assert.rejects(f.instance.createKanbanColumn({ ...create, ...apply({ previousHash: read.boardStateHash }) }), /already exists/);
  assert.equal(f.writes.length, 0);
});

test('pre-existing collisions block even an explicitly scoped manual move before editing the task', async () => {
  const f = fixture();
  f.panel.includedTagIds = ['x'];
  const dry = await f.instance.moveTaskToKanbanColumn(moveZ);
  assert.deepEqual(plain(dry.taskUpdates.tagIds), ['x']);
  const other = addOtherBoard(f, 'c');
  const state = clone(f.state);
  for (const command of [moveZ, moveLive(dry)]) {
    await assert.rejects(f.instance.moveTaskToKanbanColumn(command), /unique panel ID/);
  }
  assert.deepEqual(f.state, state);
  assert.deepEqual(other.panels[0].taskIds, ['a', 'z']);
  assert.deepEqual(f.tasks[1].tagIds, []);
  assert.equal(f.writes.length, 0);
});

test('another board claiming a panel ID between snapshot and dispatch blocks create and move', async () => {
  for (const create of [false, true]) {
    const f = fixture();
    const req = { ...request, title: 'Проекты', columnId: 'free' };
    const dry = create ? await f.instance.createKanbanColumn(req) : await f.instance.moveTaskToKanbanColumn(moveZ);
    const read = f.api.getAppState;
    f.api.getAppState = async () => {
      const state = await read();
      f.api.getAppState = read;
      addOtherBoard(f, create ? 'free' : 'c');
      return state;
    };
    await assert.rejects(create ? f.instance.createKanbanColumn({ ...req, ...apply(dry) })
      : f.instance.moveTaskToKanbanColumn(moveLive(dry)), create ? /already exists/ : /unique panel ID/);
    assert.equal(f.writes.length, 0);
  }
});

test('a new sort or collision during the task update prevents the second write and reports the partial result', async () => {
  for (const change of [f => addOtherBoard(f, 'c'), f => { f.panel.sortKey = 'project'; }]) {
    const f = fixture();
    f.panel.includedTagIds = ['x'];
    const dry = await f.instance.moveTaskToKanbanColumn(moveZ);
    const update = f.api.updateTask;
    f.api.updateTask = async (...args) => { await update(...args); change(f); };
    await assert.rejects(f.instance.moveTaskToKanbanColumn(moveLive(dry)), /Task updated, manual placement not sent/);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].id, 'z');
    assert.deepEqual(f.panel.taskIds, []);
  }
});

test('a valid manual move still works beside a differently identified project-sorted column', async () => {
  for (const editTags of [false, true]) {
    const f = fixture();
    const other = addOtherBoard(f, 'other-panel');
    const original = clone(other);
    if (editTags) f.panel.includedTagIds = ['x'];
    f.api.dispatchAction = action => {
      assert.equal(action.type, '[Boards] Update Panel Cfg TaskIds');
      assert.equal(action.panelId, 'c');
      f.panel.taskIds = clone(action.taskIds);
      f.writes.push(clone(action));
    };
    const dry = await f.instance.moveTaskToKanbanColumn(moveZ);
    const saved = await f.instance.moveTaskToKanbanColumn(moveLive(dry));
    assert.equal(saved.verified, true);
    assert.equal(saved.readbackHash, dry.nextHash);
    assert.deepEqual(f.panel.taskIds, ['z', 'a']);
    assert.deepEqual(other, original);
    assert.equal(f.writes.length, editTags ? 2 : 1);
  }
});

test('a concurrent ID collision cannot produce a positive readback, even when the target board hash matches', async () => {
  for (const create of [false, true]) {
    const f = fixture();
    const req = { ...request, title: 'Проекты', columnId: 'free' };
    const dry = create ? await f.instance.createKanbanColumn(req) : await f.instance.moveTaskToKanbanColumn(moveZ);
    const dispatch = f.api.dispatchAction;
    f.api.dispatchAction = action => {
      dispatch(action);
      if (!create) f.panel.taskIds = clone(action.taskIds);
      addOtherBoard(f, create ? 'free' : 'c');
    };
    const res = create ? await f.instance.createKanbanColumn({ ...req, ...apply(dry) })
      : await f.instance.moveTaskToKanbanColumn(moveLive(dry));
    assert.equal(res.readbackHash, dry.nextHash);
    assert.equal(res.updated, true);
    assert.equal(res.verified, false);
    assert.equal(f.writes.length, 1);
  }
});

test('column reorder and delete still verify actual presence after a project-sorted create', async () => {
  const f = fixture();
  const create = { ...request, columnId: 'new', title: 'Проекты', projectIds: ['absent'] };
  const reorder = { boardId: 'b', columnIds: ['new', 'c'] };
  const remove = { boardId: 'b', columnId: 'new' };
  for (const [command, options] of [['createKanbanColumn', create], ['reorderKanbanColumns', reorder], ['deleteKanbanColumn', remove]]) {
    const dry = await f.instance[command](options);
    const saved = await f.instance[command]({ ...options, ...apply(dry) });
    assert.equal(saved.verified, true, command);
    assert.equal(saved.readbackHash, dry.nextHash, command);
  }
  assert.deepEqual(f.board.panels.map(p => p.id), ['c']);
  assert.equal(f.writes.length, 3);
});

test('both version gates are strict on every Kanban command; old clients cannot send writes', async () => {
  const f = fixture();
  const caps = await f.instance.getKanbanCapabilities();
  assert.equal(caps.projectSortVersion, 1);
  assert.equal(caps.createBoardVersion, 1);
  assert.equal(caps.capabilities.createBoardVersion, 1);
  assert.equal(caps.capabilities.viewsEnabled, true);
  assert.equal(caps.contractVersion, 20);
  const methods = Object.getPrototypeOf(f.instance);
  for (const name of ['getKanbanColumns', 'moveTaskToKanbanColumn', 'createKanbanColumn',
    'updateKanbanColumn', 'deleteKanbanColumn', 'reorderKanbanColumns', 'updateKanbanBoard']) {
    for (const requiredProjectSortVersion of [null, undefined, true, '1', 0, 2]) {
      await assert.rejects(methods[name].call(f.instance, { requiredContractVersion: 20, requiredProjectSortVersion }), /matching version-20 MCP/);
    }
    await assert.rejects(methods[name].call(f.instance, { requiredContractVersion: 19, requiredProjectSortVersion: 1 }), /matching version-20 MCP/);
  }
  assert.equal(f.writes.length, 0);
});

test('missing project tree, invalid folder or inconsistent project sets fail before writing', async () => {
  for (const corrupt of [
    f => { delete f.state.menuTree; },
    f => { f.state.menuTree.projectTree = [{ k: 'f', id: 'bad' }]; },
    f => { f.state.menuTree.projectTree = [{ k: 't', id: 'x' }]; },
    f => { delete f.state.projects.second; },
    f => { f.projects.pop(); },
  ]) {
    const f = projectFixture();
    const dry = await f.instance.updateKanbanColumn(request);
    corrupt(f);
    await assert.rejects(f.instance.updateKanbanColumn({ ...request, ...apply(dry) }), /project|menu|tree|folder|проект|дерев/i);
    assert.equal(f.writes.length, 0);
  }
});
