// Изолированный PluginAPI. Ни реестра плагинов, ни сети, ни профиля пользователя.
const fs = require('node:fs');
const vm = require('node:vm');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const nativeUpdate = require('./test-native-update.cjs');

const projects = ['p', 'q', 'INBOX_PROJECT'].map(id => ({
  id, title: id, backlogTaskIds: [], taskIds: [], isArchived: false,
}));
const tasks = ['p', 'q', 'INBOX_PROJECT', 'p'].map((projectId, index) => ({
  id: 't' + index, projectId, title: 'Проверка ' + index, tagIds: [], isDone: false,
}));
const board = {
  id: 'b', title: 'Тест', cols: 2,
  panels: [{
    id: 'c', title: 'Задачи', taskIds: ['t3', 't0'], projectIds: [''],
    includedTagIds: [], excludedTagIds: [], taskDoneState: 1, scheduledState: 1,
    backlogState: 1, isParentTasksOnly: false,
  }],
};
const state = {
  projects: Object.fromEntries(projects.map(p => [p.id, p])),
  menuTree: { projectTree: [{ k: 'f', id: 'folder', name: 'Папка', children: [{ k: 'p', id: 'q' }] }] },
  boards: {
    boardCfgs: [{ id: 'other', title: 'Вторая', cols: 2,
      panels: [{ ...structuredClone(board.panels[0]), id: 'reserved', sortKey: 'project' }] }, board],
    contractVersion: 20,
    capabilities: { updateBoardFields: ['panels', 'cols', 'boardCols'], createBoardVersion: 1, viewsEnabled: true },
    semanticContext: { todayStr: '2026-12-20', startOfNextDayDiffMs: 0, firstDayOfWeek: 1, language: 'ru', tagOrderIds: [] },
  },
};
if (process.env.SP_TEST_LEGACY_CAPABILITIES === 'host') {
  delete state.boards.capabilities.createBoardVersion;
  delete state.boards.capabilities.viewsEnabled;
}
let writes = 0;
const context = vm.createContext({
  plugin: { onReady() {} },
  PluginAPI: {
    getAppState: () => nativeUpdate.snapshot(state),
    getAllProjects: () => structuredClone(projects),
    getTasks: () => structuredClone(tasks),
    getArchivedTasks: () => [],
    createKanbanBoard: nativeUpdate.createWriter(state, () => writes++),
    dispatchAction(action) {
      assert.equal(action.type, '[Boards] Update Board');
      assert.equal(action.id, board.id);
      const current = structuredClone(board);
      const saved = nativeUpdate(board, action);
      for (const prior of current.panels) {
        assert.deepEqual(saved.panels.find(p => p.id === prior.id).taskIds, prior.taskIds);
      }
      Object.assign(board, saved);
      writes++;
    },
  },
  crypto: require('node:crypto').webcrypto,
  TextEncoder,
});
const api = vm.runInContext(fs.readFileSync(process.argv[2], 'utf8') + '\nmcpBridge;', context);
api.log = async () => {};
async function run() {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const command = JSON.parse(line);
    let response;
    api.writeCommandResponse = async (id, value) => {
      assert.equal(id, command.id);
      assert.equal(response, undefined);
      response = value;
    };
    await api.executeCommand(command);
    assert.ok(response);
    if (process.env.SP_TEST_LEGACY_CAPABILITIES === 'plugin' && command.action === 'getKanbanCapabilities' && response.success) {
      delete response.result.createBoardVersion;
    }
    process.stdout.write(JSON.stringify({ response, writes, nativeUpdate: true }) + '\n');
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
