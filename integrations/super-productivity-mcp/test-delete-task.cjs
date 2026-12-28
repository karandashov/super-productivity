const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(process.env.SP_PLUGIN_JS || join(__dirname, 'release/plugin/plugin.js'), 'utf8')
  .split('const mcpBridge = new MCPBridgePlugin();')[0];
const id = 'clean-id';

function fixture() {
  let calls = 0;
  const state = {
    tasks: { [id]: { id, title: 'Clean', projectId: 'p', isDone: false, timeSpent: 0,
      timeSpentOnDay: {}, subTaskIds: [], attachments: [], tagIds: ['t'] } },
    projects: { p: { id: 'p', title: 'P', isArchived: false, taskIds: [], backlogTaskIds: [id] } },
    tags: { t: { id: 't', taskIds: [id] } },
    notes: {}, taskRepeatCfgs: {}, boards: { boardCfgs: [] },
  };
  const archived = [];
  const PluginAPI = {
    getAppState: () => structuredClone(state),
    getArchivedTasks: () => structuredClone(archived),
    deleteTaskIfUnchanged: (argument, stateHash) => {
      assert.equal(argument, id);
      assert.match(stateHash, /^[a-f0-9]{64}$/);
      calls++;
      delete state.tasks[id];
      state.projects.p.backlogTaskIds = [];
      state.tags.t.taskIds = [];
    },
  };
  const bridge = vm.runInNewContext(source + '\nObject.create(MCPBridgePlugin.prototype);', {
    PluginAPI, TextEncoder, crypto: webcrypto,
  });
  const execute = (overrides = {}) => bridge.deleteTaskSafe({ requiredDeleteTaskContract: 1, taskId: id, ...overrides });
  return { state, archived, PluginAPI, execute, calls: () => calls };
}

const live = hash => ({ dryRun: false, confirm: 'DELETE_SP_TASK', expectedCurrentHash: hash });

test('dry run is default; exact hash deletes only one task and verifies membership cleanup', async () => {
  const f = fixture();
  f.state.tasks.other = { id: 'other' };
  const preview = await f.execute();
  assert.match(preview.previousHash, /^[a-f0-9]{64}$/);
  assert.equal(preview.deleted, false);
  assert.equal(preview.verified, false);
  assert.equal(preview.archiveVerified, false);
  assert.equal(f.calls(), 0);
  const result = await f.execute(live(preview.previousHash));
  assert.equal(result.deleted, true);
  assert.equal(result.verified, true);
  assert.equal(f.calls(), 1);
  assert.deepEqual(Object.keys(f.state.tasks), ['other']);
  await assert.rejects(f.execute(live(preview.previousHash)), /not found/);
  assert.equal(f.calls(), 1);
});

test('malformed and stale inputs never dispatch', async () => {
  const f = fixture();
  const preview = await f.execute();
  await assert.rejects(f.execute({ dryRun: 'false' }), /Invalid/);
  await assert.rejects(f.execute({ dryRun: false }), /requires confirm/);
  await assert.rejects(f.execute({ taskId: id + '\n' }), /Invalid/);
  f.state.tasks[id].title = 'Renamed';
  await assert.rejects(f.execute(live(preview.previousHash)), /hash mismatch/);
  assert.equal(f.calls(), 0);
});

for (const [name, mutate] of Object.entries({
  completed: f => { f.state.tasks[id].isDone = true; },
  archived: f => { f.archived.push({ id }); },
  child: f => { f.state.tasks[id].parentId = 'parent'; },
  parent: f => { f.state.tasks[id].subTaskIds.push('child'); },
  attachment: f => { f.state.tasks[id].attachments.push({ id: 'a' }); },
  issue: f => { f.state.tasks[id].issueId = 'issue'; },
  reminder: f => { f.state.tasks[id].deadlineRemindAt = 1; },
  time: f => { f.state.tasks[id].timeSpent = 1; },
  membership: f => { f.state.projects.p.taskIds.push(id); },
  notes: f => { f.state.notes.n = { text: 'sp://' + id }; },
  board: f => { f.state.boards.boardCfgs.push({ taskIds: [id] }); },
})) {
  test('refuses ' + name, async () => {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.execute());
    assert.equal(f.calls(), 0);
  });
}

test('reports uncertain and does not retry native mutation if readback fails', async () => {
  const f = fixture();
  const preview = await f.execute();
  let attempts = 0;
  f.PluginAPI.deleteTaskIfUnchanged = () => { attempts++; };
  await assert.rejects(f.execute(live(preview.previousHash)), /uncertain/);
  assert.equal(attempts, 1);
});

test('old host can preview, cannot dispatch even through its unguarded method', async () => {
  const f = fixture();
  let attempts = 0;
  delete f.PluginAPI.deleteTaskIfUnchanged;
  f.PluginAPI.deleteTask = () => { attempts++; };
  const preview = await f.execute();
  assert.equal(preview.canDelete, false);
  await assert.rejects(f.execute(live(preview.previousHash)), /guarded host API/);
  assert.equal(attempts, 0);
});

const upstream = require('./test-upstream.cjs');
const ts = upstream.dependency('typescript');
const methodSource = (file, className) => {
  const source = upstream.read('plugins/' + file);
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const declaration = ast.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === className);
  assert.ok(declaration, className);
  const methods = declaration.members.filter(node =>
    ts.isMethodDeclaration(node) && node.name.getText(ast) === 'deleteTaskIfUnchanged');
  assert.equal(methods.length, 1);
  return methods[0].getText(ast);
};
const facade = methodSource('plugin-bridge.service.ts', 'PluginBridgeService');
const service = methodSource('plugin-bridge-task-deletion.service.ts', 'PluginBridgeTaskDeletionService');
// В 20.4.0 фасад передаёт удаление сервису. Тест использует оба настоящих метода.
const compiledHost = ts.transpileModule(`
  class ActiveDeletionService { ${service} }
  class GuardedHost {
    get _taskDeletionBridge() {
      return {
        deleteTaskIfUnchanged: (...args) =>
          ActiveDeletionService.prototype.deleteTaskIfUnchanged.call(this, ...args),
      };
    }
    ${facade}
  }
`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function hostFixture(f, crypto = webcrypto) {
  const host = vm.runInNewContext(compiledHost + '\nnew GuardedHost();', {
    pluginAssert: { string: value => assert.equal(typeof value, 'string') },
    selectTaskFeatureState: state => state,
    selectTaskByIdWithSubTaskData: (state, { id: taskId }) => state.tasks[taskId],
    TextEncoder, crypto,
  });
  let state = { tasks: { [id]: { ...f.state.tasks[id], subTasks: [] } } };
  const nativeMock = f.PluginAPI.deleteTaskIfUnchanged;
  host._store = { selectSignal: selector => () => selector(state) };
  host._taskArchiveService = { load: async () => ({ ids: [], entities: {} }) };
  host.getAppState = f.PluginAPI.getAppState;
  host._taskService = {
    remove: task => {
      state = { tasks: {} };
      nativeMock(task.id, 'a'.repeat(64));
    },
  };
  return { host, replaceState: updates => { state = { ...state, ...updates }; } };
}

test('staged host and plugin hash the same snapshot; synchronous dispatch bumps state without false error', async () => {
  const f = fixture();
  const { host } = hostFixture(f);
  f.PluginAPI.deleteTaskIfUnchanged = host.deleteTaskIfUnchanged.bind(host);
  const preview = await f.execute();
  const result = await f.execute(live(preview.previousHash));
  assert.equal(result.deleted, true);
  assert.equal(f.calls(), 1);
});

test('staged host refuses queued state changes even if current snapshot hash matches', async () => {
  const f = fixture();
  let changeState;
  const { host, replaceState } = hostFixture(f, { subtle: { digest: async (_, bytes) => {
    const digest = createHash('sha256').update(bytes).digest();
    changeState();
    return digest;
  } } });
  changeState = () => replaceState({ currentTaskId: id });
  let error;
  f.PluginAPI.deleteTaskIfUnchanged = async (...args) => {
    try {
      await host.deleteTaskIfUnchanged(...args);
    } catch (caught) {
      error = caught;
      throw caught;
    }
  };
  const preview = await f.execute();
  await assert.rejects(f.execute(live(preview.previousHash)), /uncertain/);
  assert.match(error.message, /State changed/);
  assert.equal(f.calls(), 0);
});

test('staged host archive load failure leaves task unchanged', async () => {
  const f = fixture();
  const { host } = hostFixture(f);
  host._taskArchiveService.load = async () => { throw new Error('unreadable'); };
  await assert.rejects(host.deleteTaskIfUnchanged(id, 'a'.repeat(64)), /unreadable/);
  assert.equal(f.calls(), 0);
});
