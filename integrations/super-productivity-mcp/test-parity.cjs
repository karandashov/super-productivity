'use strict';

// Синтетический снимок PluginAPI и независимый эталон из кода SP, без запуска приложения.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const upstream = require('./test-upstream.cjs');
const SHA = upstream.revision;
const ts = upstream.dependency('typescript');
const VERSION = '2.3.0-kanban20.4';
const CONTRACT = { requiredContractVersion: 20, requiredProjectSortVersion: 1 };
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const plain = value => JSON.parse(JSON.stringify(value));
const ids = items => Array.from(items, item => item.id);
const byId = items => Object.fromEntries(items.map(item => [item.id, item]));

const args = process.argv.slice(2);
const output = args.find(arg => arg.startsWith('--output='))?.slice(9);
const input = args.filter(arg => !arg.startsWith('--output='));
assert.ok(input.length <= 1 && (!input[0] || !input[0].startsWith('-')),
  'node test-parity.cjs [путь/plugin.js] [--output=parity.json]');
if (output !== undefined) assert.match(output, /^parity[\w-]*\.json$/);
const pluginPath = input[0] ? path.resolve(input[0]) : path.join(__dirname, 'release/plugin/plugin.js');
const pluginCode = fs.readFileSync(pluginPath, 'utf8');

// Имена деклараций нужны только для выборки из чистого checkout.
// Ни манифест сборки Bridge, ни его экспортированные функции эталон не использует.
const nativeSources = {};
const ast = new Map();
function source(file) {
  if (!ast.has(file)) {
    const text = upstream.read(file);
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    assert.equal(tree.parseDiagnostics.length, 0, file);
    nativeSources[file] = { sha256: sha256(text), symbols: [] };
    ast.set(file, tree);
  }
  return ast.get(file);
}
function symbol(file, name) {
  const tree = source(file);
  const matches = tree.statements.filter(s => ts.isVariableStatement(s)
    ? s.declarationList.declarations.some(d => d.name.text === name)
    : s.name?.text === name);
  assert.equal(matches.length, 1, file + ':' + name);
  nativeSources[file].symbols.push(name);
  return matches[0];
}
function declarations(file, names) {
  return names.map(name => symbol(file, name).getText(source(file))).join('\n');
}
function idConstant(file, name) {
  const init = symbol(file, name).declarationList.declarations[0].initializer;
  const id = init.properties.find(p => p.name?.text === 'id')?.initializer;
  assert.ok(id && ts.isStringLiteral(id), name + '.id');
  return 'const ' + name + ' = { id: ' + id.getText(source(file)) + ' };';
}
function component(file, name, fields) {
  const original = symbol(file, name);
  const parts = fields.map(key => {
    const matches = original.members.filter(m => m.name?.text === key);
    assert.equal(matches.length, 1, name + '.' + key);
    nativeSources[file].symbols.push(name + '.' + key);
    return matches[0].getText(source(file));
  });
  return 'class ' + name + ' extends Fixture {\n' + parts.join('\n') + '\n}';
}
function compileNative() {
  // Сигналы здесь читают один неизменяемый снимок. Функции проекторов NgRx,
  // вычисления компонента и тела методов обхода дерева остаются исходными.
  const code = [
    `class Fixture { constructor(inputs) { Object.assign(this, inputs); } }
    class DateAdapter {}
    class TranslateService {}
    const computed = fn => fn;
    const createSelector = (...parts) => {
      const projector = parts.pop();
      return state => projector(...parts.map(read => read(state)));
    };
    const selectAllProjects = state => state.projects;
    const selectAllTasks = state => state.tasks;
    const devError = message => { throw new Error(message); };`,
    idConstant('features/project/project.const.ts', 'INBOX_PROJECT'),
    idConstant('features/tag/tag.const.ts', 'TODAY_TAG'),
    declarations('features/menu-tree/store/menu-tree.model.ts', ['MenuTreeKind']),
    component('features/menu-tree/menu-tree.service.ts', 'MenuTreeService',
      ['buildProjectListInTreeOrder', 'buildTagListInTreeOrder', '_buildListInTreeOrder']),
    declarations('features/project/store/project.selectors.ts', [
      'selectUnarchivedProjects', 'selectArchivedProjects', 'selectArrayOfArchivedProjectIds', 'selectArchivedProjectIds',
    ]),
    declarations('features/tasks/store/task.selectors.ts', ['selectAllTasksInActiveProjects']),
    declarations('util/get-db-date-str.ts', ['getDbDateStr', 'isDBDateStr']),
    declarations('util/date-str-to-utc-date.ts', ['dateStrToUtcDate']),
    declarations('util/get-week-start-date.ts', ['getWeekStartDate']),
    declarations('features/tasks/task-priority.const.ts', ['getTaskPriority']),
    declarations('features/tasks/util/is-task-overdue.ts', ['getLogicalTodayStartMs', 'isTaskOverdueByThreshold']),
    declarations('features/tasks/task-criteria/task-criteria.model.ts', ['TASK_DATE_RULES']),
    declarations('features/boards/boards.model.ts', [
      'BoardPanelCfgTaskDoneState', 'BoardPanelCfgScheduledState', 'BoardPanelCfgTaskTypeFilter',
    ]),
    declarations('features/tasks/task-criteria/task-criteria.ts', [
      'addDaysToDbDateStr', 'createTaskCriteriaCtx', 'getLogicalDay', 'matchesDateRule', 'getTimeSpent',
      'matchesTags', 'matchesTaskCriteria', 'toSortTs', 'compareNullableTs', 'buildTaskComparator',
    ]),
    declarations('features/boards/boards.util.ts', [
      'VALID_SORT_FIELDS', 'SORT_BY_TO_KEY', 'NEW_SORT_KEYS', 'OPTIONAL_STRING_FIELDS', 'isAllProjects',
      'sanitizePanelCfg', 'isPanelUntagged', 'hasStaleDueState', 'parseDateRule', 'isScheduledDateRule',
      'parseAmountRule', 'parsePriorityRule', 'panelToCriteria', 'getPanelSortKey', 'getProjectRankById',
      'matchPanelTasks', 'getPanelRowIds', 'isPanelDoneSplit', 'getPanelItems', 'getViewLayout', 'withPanelSortKey',
    ]),
    declarations('features/boards/board-panel/panel-rules.ts', ['orderPanelTasks']),
    component('features/boards/view-criteria-context.service.ts', 'ViewCriteriaContextService',
      ['projectById', '_backlogTaskIds', 'ctx', 'isInBacklog']),
    component('features/boards/board-panel/board-panel.component.ts', 'BoardPanelComponent', [
      'criteria', 'criteriaCtx', 'sortKey', '_collator', '_tagRankById', '_projectRankById', 'tasks', '_items',
    ]),
    declarations('plugins/util/plugin-bridge-state.util.ts', [
      'cloneProjectMenuTree', 'cloneTagMenuTree', 'cloneBoardCfgs', 'clonePluginStateValue', 'clonePluginProjects',
    ]),
    declarations('plugins/util/plugin-bridge-board-state.util.ts', ['createPluginBoardsState']),
    `globalThis.native = {
      INBOX_PROJECT, TODAY_TAG, DateAdapter, TranslateService, MenuTreeService, ViewCriteriaContextService,
      BoardPanelComponent, selectUnarchivedProjects, selectAllTasksInActiveProjects, getViewLayout,
      withPanelSortKey, sanitizePanelCfg, createPluginBoardsState, cloneProjectMenuTree, cloneTagMenuTree,
      clonePluginProjects,
    };`,
  ].join('\n');
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
  });
  assert.deepEqual(js.diagnostics, []);
  const scope = vm.createContext({ exports: {}, Intl, Date, structuredClone });
  vm.runInContext(js.outputText, scope, { filename: 'SP-20.4.0-native.js', timeout: 5000 });
  return scope.native;
}

const sp = compileNative();
const inbox = sp.INBOX_PROJECT.id;
const p = id => ({ k: 'p', id });
const folder = (id, children) => ({ k: 'f', id, name: id, isExpanded: false, children });
const trees = {
  nested: [folder('one', [p('z'), folder('two', [p('hidden'), p('deleted'), p('archived')]), p('a')]),
    p(inbox), p('z'), folder('empty', [])],
  reversed: [p('a'), folder('one', [p(inbox), p('hidden'), folder('two', [p('z')])]), p('archived')],
  sparse: [folder('one', [folder('two', [folder('three', [p('2'), p('deleted')])])]), p('10')],
  empty: [],
};
const projects = ['a', '10', 'z', '2', 'archived', inbox, 'hidden'].map((id, index) => ({
  id, title: 'Проект ' + (8 - index), isArchived: id === 'archived', isHiddenFromMenu: id === 'hidden',
  isEnableBacklog: id === 'a', backlogTaskIds: id === 'a' ? ['parent'] : [], taskIds: [],
}));
const tags = [{ id: 'blue' }, { id: sp.TODAY_TAG.id }, { id: 'red' }, { id: 'green' }];
const tagTree = [folder('tags', [{ k: 't', id: 'red' }, { k: 't', id: 'blue' }])];
const tasks = [
  ['a1', 'a', { title: 'Задача 10', dueDay: '2026-12-19', tagIds: ['red'] }],
  ['z1', 'z', { tagIds: ['blue'], deadlineDay: '2026-12-20' }],
  ['none', undefined, {}],
  ['missing1', 'deleted', { tagIds: ['red', 'blue'] }],
  ['hidden', 'hidden', { dueDay: '2026-12-18' }],
  ['archived', 'archived', { tagIds: ['red'] }],
  ['parent', 'a', { subTaskIds: ['open-child', 'done-child'], tagIds: ['red', 'blue'] }],
  ['open-child', 'a', { parentId: 'parent', tagIds: ['blue'] }],
  ['done-child', 'a', { parentId: 'parent', isDone: true, tagIds: ['red'] }],
  ['done-parent', 'z', { isDone: true, subTaskIds: ['lone-child'] }],
  ['lone-child', 'z', { parentId: 'done-parent', tagIds: ['blue'] }],
  ['z2', 'z', { title: 'Задача 2', dueDay: '2026-12-20', tagIds: ['blue'] }],
  ['inbox', inbox, { tagIds: ['green'] }],
  ['ten', '10', { dueDay: '2026-12-19', deadlineDay: '2026-12-22' }],
  ['two', '2', { deadlineDay: '2026-12-20' }],
  ['a2', 'a', { title: 'Задача 2', tagIds: ['red'] }],
  ['null', null, { tagIds: ['red'] }],
  ['missing2', 'missing', { tagIds: ['blue'] }],
  ['inbox-done', inbox, { isDone: true }],
  ['a3', 'a', {}],
  ['orphan-done', 'missing', { isDone: true }],
].map(([id, projectId, attrs], i) => ({
  id, projectId, title: 'Пункт ' + (22 - i), created: 100 + i, tagIds: [], isDone: false, subTaskIds: [],
  timeEstimate: (i % 5) * 1000, timeSpent: (i % 4) * 500, timeSpentOnDay: { '2026-12-19': (i % 4) * 500 },
  priority: [1, 3, 2, undefined][i % 4], ...attrs,
}));
for (const project of projects) {
  project.taskIds = ids(tasks.filter(t => t.projectId === project.id && !t.parentId && !project.backlogTaskIds.includes(t.id)));
}
const manuals = {
  partial: ['missing2', 'a2', 'z2', 'null', 'deleted-task', 'a1', 'open-child', 'z2', 'a3', 'done-parent'],
  reverse: ids(tasks).reverse(),
  empty: [],
};
const filters = {
  all: {}, projects: { projectIds: ['z', 'a'] }, hidden: { projectIds: ['hidden'] },
  missing: { projectIds: ['missing', 'deleted'] }, parents: { isParentTasksOnly: true },
  open: { taskDoneState: 3 }, done: { taskDoneState: 2 },
  tagged: { includedTagIds: ['red', 'blue'], includedTagsMatch: 'any' },
  bothTags: { includedTagIds: ['red', 'blue'], includedTagsMatch: 'all' },
  excluded: { excludedTagIds: ['blue'] }, untagged: { isUntagged: true },
  backlog: { backlogState: 3 }, noBacklog: { backlogState: 2 },
  planned: { scheduledState: 2 }, due: { dueState: 'today' }, deadline: { deadlineState: 'tomorrow' },
  priority: { priorityRule: '2' }, estimate: { estimateRule: '2000' }, spent: { timeSpentRule: '1000' },
};
const modes = [
  ['manual', {}],
  ...['dueDate', 'created', 'title', 'timeEstimate'].map(key => [key, { sortBy: key }]),
  ...['deadline', 'timeSpent', 'priority', 'tag', 'project'].map(key => [key, { sortKey: key }]),
  ['legacy-wins', { sortBy: 'title', sortKey: 'project' }],
].flatMap(([name, sort]) => ['asc', 'desc'].map(sortDir => [name + '-' + sortDir, { ...sort, sortDir }]));
modes.push(['project-default', { sortKey: 'project' }]);

function fixture(tree, allProjects = projects, allTasks = tasks) {
  const state = { projects: allProjects, tasks: allTasks };
  const active = sp.selectUnarchivedProjects(state);
  const selectedTasks = sp.selectAllTasksInActiveProjects(state);
  const menu = new sp.MenuTreeService({ projectTree: () => tree, tagTree: () => tagTree });
  const date = { getFirstDayOfWeek: () => 1 };
  const context = new sp.ViewCriteriaContextService({
    projects: () => active, _todayStr: () => '2026-12-19', _startOfNextDayDiffMs: () => 7200000, _dateAdapter: date,
  });
  const services = new Map([
    [sp.MenuTreeService, menu], [sp.DateAdapter, date], [sp.ViewCriteriaContextService, context],
    [sp.TranslateService, { getCurrentLang: () => 'ru' }],
  ]);
  const injector = { get: service => { assert.ok(services.has(service)); return services.get(service); } };
  const snapshot = board => ({
    boards: sp.createPluginBoardsState(injector, [board], { ids: ids(tags), entities: byId(tags) }, 'ru', true),
    projects: sp.clonePluginProjects(byId([...allProjects].reverse())),
    tasks: byId([...allTasks].reverse()), tags: byId(tags),
    menuTree: { projectTree: sp.cloneProjectMenuTree(tree), tagTree: sp.cloneTagMenuTree(tagTree) },
  });
  function expected(board, panel) {
    const component = new sp.BoardPanelComponent({
      panelCfg: () => panel, isListLayout: () => sp.getViewLayout(board) === 'list',
      _viewCtx: context, _injector: injector, _allProjects: () => allProjects,
      _allTags: () => tags, allTasks: () => selectedTasks,
    });
    const { main, done } = component._items();
    return {
      matchingTaskIds: ids(component.tasks()), mainTaskIds: ids(main), doneTaskIds: ids(done),
      visibleTaskIds: ids([...main, ...done]), headerCount: main.length,
    };
  }
  return { active, allTasks, snapshot, expected, treeOrder: ids(menu.buildProjectListInTreeOrder(allProjects)) };
}

function bridge() {
  const current = { writes: [], reads: 0 };
  const failWrite = () => {
    current.writes.push('write');
    throw new Error('Вызов записи в тесте чтения');
  };
  const api = {
    getAppState: async () => { current.reads++; return structuredClone(current.snapshot); },
    getAllProjects: async () => structuredClone(current.fixture.active),
    getTasks: async () => structuredClone(current.fixture.allTasks),
    getArchivedTasks: async () => [{ id: 'archived-task', projectId: 'a', title: 'Не из активного хранилища' }],
    updateTask: failWrite, dispatchAction: failWrite,
  };
  const scope = vm.createContext({
    plugin: { onReady: callback => { current.ready = callback; }, onUnload: () => {} },
    PluginAPI: api, window: {}, Intl, Date, TextEncoder, structuredClone, crypto: crypto.webcrypto,
  });
  // Исполняется весь файл, включая встроенные библиотеки и регистрацию экземпляра.
  // Не вызываем onReady: в этом тесте нет ни опроса MCP, ни сетевого окружения.
  vm.runInContext(pluginCode, scope, { filename: pluginPath, timeout: 5000 });
  assert.equal(typeof current.ready, 'function');
  const instance = scope.window.mcpBridge;
  assert.equal(typeof instance?.getKanbanColumns, 'function');
  return {
    current, instance,
    set(f, board) { current.fixture = f; current.snapshot = f.snapshot(board); },
    read: (extra = {}) => instance.getKanbanColumns({ ...CONTRACT, boardId: 'b', includeTasks: true, ...extra }),
  };
}

function makeBoard(cols, manual, filter) {
  const panels = modes.map(([id, sort]) => sp.sanitizePanelCfg({
    id, title: id, includedTagIds: [], excludedTagIds: [], projectIds: [''], taskDoneState: 1,
    scheduledState: 1, backlogState: 1, isParentTasksOnly: false, taskIds: [...manual], ...filter, ...sort,
  }));
  return { id: 'b', title: 'Проверка', cols, panels };
}
function compare(column, expected, message) {
  for (const [field, value] of Object.entries(expected)) {
    assert.deepEqual(plain(column[field]), value, message + ':' + field);
  }
  assert.deepEqual(ids(column.tasks), expected.visibleTaskIds, message + ':tasks');
}

async function main() {
  const b = bridge();
  const counts = { boards: 0, columns: 0, project: 0, other: 0, cardinality: 0 };
  const examples = {};
  const treeOrders = {};
  const coverage = {};
  async function check(f, board, name) {
    b.set(f, board);
    const result = await b.read();
    assert.equal(result.contractVersion, CONTRACT.requiredContractVersion);
    assert.equal(result.pluginVersion, VERSION);
    assert.equal(result.ok, true);
    assert.equal(result.boardCount, 1);
    assert.equal(result.board.layout, sp.getViewLayout(board), name);
    assert.equal(result.boardStateHash, result.board.boardStateHash);
    assert.ok(result.boardStateHash);
    assert.deepEqual(ids(result.board.columns), ids(board.panels), name);
    for (const [i, panel] of board.panels.entries()) {
      const actual = result.board.columns[i];
      const expected = f.expected(board, panel);
      compare(actual, expected, name + ':' + panel.id);
      assert.deepEqual(Array.from(actual.taskIds), Array.from(panel.taskIds), name + ':' + panel.id + ':taskIds');
      for (const field of ['sortKey', 'sortBy', 'sortDir']) {
        assert.equal(actual[field], panel[field], name + ':' + panel.id + ':' + field);
      }
      const isProject = panel.sortKey === 'project' && !panel.sortBy;
      counts[isProject ? 'project' : 'other']++;
      counts.columns++;
      counts.cardinality += expected.matchingTaskIds.length;
      coverage[panel.id] = (coverage[panel.id] || 0) + 1;
      if (name === 'nested/board/partial/all' && ['manual-asc', 'project-asc', 'project-desc'].includes(panel.id)) {
        examples[panel.id] = expected;
      }
    }
    counts.boards++;
    return result;
  }
  for (const [treeName, tree] of Object.entries(trees)) {
    const f = fixture(tree);
    treeOrders[treeName] = f.treeOrder;
    for (const cols of [3, 1]) for (const [order, manual] of Object.entries(manuals)) {
      for (const [filterName, filter] of Object.entries(filters)) {
        const board = makeBoard(cols, manual, filter);
        const name = [treeName, sp.getViewLayout(board), order, filterName].join('/');
        await check(f, board, name);
      }
    }
  }
  const board = makeBoard(3, manuals.partial, {});
  await check(fixture(trees.nested, projects.filter(project => project.id !== inbox)), board, 'without-inbox-record');
  await check(fixture(trees.nested, [...projects].reverse(), [...tasks].reverse()), board, 'reordered-store');
  await check(fixture([], [], tasks.filter(t => !t.projectId || t.projectId === 'missing')), board, 'empty-project-store');
  assert.notDeepEqual(examples['manual-asc'].matchingTaskIds, examples['project-asc'].matchingTaskIds);
  assert.notDeepEqual(examples['project-asc'].matchingTaskIds, examples['project-desc'].matchingTaskIds);
  assert.ok(examples['project-asc'].matchingTaskIds.includes('none'));
  assert.ok(examples['project-asc'].matchingTaskIds.includes('missing1'));
  assert.ok(!examples['project-asc'].matchingTaskIds.includes('archived'));
  const first = fixture(trees.nested);
  b.set(first, board);
  const baseline = await b.read();
  const sparse = await b.read({ includeTasks: false });
  assert.equal(sparse.boardStateHash, baseline.boardStateHash);
  assert.ok(!('tasks' in sparse.board.columns[0]));
  const command = { ...CONTRACT, boardId: 'b', columnId: 'project-asc', taskId: 'a1', position: 'top' };
  await assert.rejects(b.instance.moveTaskToKanbanColumn(command), /sorted/i);
  await assert.rejects(b.read({ requiredContractVersion: 21 }), /contract|version/i);
  await assert.rejects(b.read({ requiredProjectSortVersion: 99 }), /project|version/i);
  const update = { ...CONTRACT, boardId: 'b', columnId: 'title-asc', sortKey: 'project', sortDir: 'desc', returnBoard: true };
  const preview = await b.instance.updateKanbanColumn(update);
  assert.equal(preview.dryRun, true);
  const from = board.panels.find(panel => panel.id === update.columnId);
  const to = { ...sp.withPanelSortKey(from, 'project'), sortDir: 'desc' };
  const column = preview.board.columns.find(item => item.id === update.columnId);
  assert.equal(column.sortKey, to.sortKey);
  assert.equal(column.sortBy, undefined);
  compare(column, first.expected(board, to), 'preview:project-desc');
  const ordered = result => plain(result.board.columns.find(c => c.id === 'project-asc').matchingTaskIds);
  const staleChecks = {};
  for (const [reason, changed] of Object.entries({
    treeOrder: fixture(trees.reversed),
    unlistedProjectOrder: fixture(trees.nested, [...projects].reverse()),
    equalRankTaskOrder: fixture(trees.nested, projects, [...tasks].reverse()),
  })) {
    b.set(changed, board);
    const after = await b.read();
    assert.notDeepEqual(ordered(baseline), ordered(after), reason + ': порядок должен измениться');
    assert.notEqual(after.boardStateHash, baseline.boardStateHash, reason + ': устаревший хеш');
    await assert.rejects(b.instance.updateKanbanColumn({
      ...update, dryRun: false, expectedCurrentHash: baseline.boardStateHash, confirm: 'UPDATE_SP_KANBAN_COLUMNS',
    }), /hash mismatch/i);
    staleChecks[reason] = { before: baseline.boardStateHash, after: after.boardStateHash };
  }
  assert.deepEqual(b.current.writes, []);
  const evidence = {
    status: 'PASS', commit: SHA, pluginPath, pluginSha256: sha256(pluginCode), pluginVersion: VERSION,
    required: CONTRACT, node: process.version, typescript: ts.version, counts, coverage, treeOrders, examples,
    checks: {
      boardReads: b.current.reads, attemptedWrites: b.current.writes.length, sortPreview: true,
      rejectsManualPlacement: true, staleChecks, rejectsIncompatibleVersions: true,
    },
    nativeSources,
  };
  const json = JSON.stringify(evidence, null, 2) + '\n';
  if (output) fs.writeFileSync(path.join(__dirname, output), json);
  process.stdout.write(output ? JSON.stringify({ output, status: evidence.status, counts, pluginSha256: evidence.pluginSha256 }) + '\n' : json);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
