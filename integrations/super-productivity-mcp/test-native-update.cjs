'use strict';

// Входная проверка и обработчик [Boards] Update Board из той же версии, что и у пользователя.
const assert = require('node:assert/strict');
const upstream = require('./test-upstream.cjs');
const ts = upstream.dependency('typescript');

function source(file) {
  const text = upstream.read(file);
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  assert.equal(tree.parseDiagnostics.length, 0, file);
  return tree;
}

function declaration(tree, name) {
  const hits = tree.statements.filter(s => ts.isVariableStatement(s) &&
    s.declarationList.declarations.some(d => d.name.text === name));
  assert.equal(hits.length, 1, tree.fileName + ':' + name);
  return hits[0];
}

function declarations(tree, names) {
  return names.map(name => declaration(tree, name).getText(tree)).join('\n');
}

const reducer = source('features/boards/store/boards.reducer.ts');
const registration = declaration(reducer, 'boardsReducer').declarationList.declarations[0].initializer;
const updates = registration.arguments.filter(a => ts.isCallExpression(a) &&
  a.expression.getText(reducer) === 'on' && a.arguments[0].getText(reducer) === 'BoardsActions.updateBoard');
assert.equal(updates.length, 1);
const creates = registration.arguments.filter(a => ts.isCallExpression(a) &&
  a.expression.getText(reducer) === 'on' && a.arguments[0].getText(reducer) === 'BoardsActions.addBoard');
assert.equal(creates.length, 1);
const code = [
  declarations(source('features/boards/store/boards.actions.ts'), ['updateBoard', 'addBoard']),
  declarations(source('plugins/util/plugin-bridge-state.util.ts'),
    ['isRecord', 'hasOwnProperty', 'normalizePluginDispatchActionEnvelope', 'normalizeUpdateBoardAction', 'cloneBoardCfgs']),
  declarations(source('features/boards/boards.util.ts'),
    ['VALID_SORT_FIELDS', 'OPTIONAL_STRING_FIELDS', 'isAllProjects', 'sanitizePanelCfg']),
  declarations(reducer, ['keepStoredTaskIds', 'sanitizeBoard']),
  'export const applyCreate = ' + creates[0].arguments[1].getText(reducer) + ';',
  'export const applyUpdate = ' + updates[0].arguments[1].getText(reducer) + ';',
  'export const normalizeUpdate = normalizeUpdateBoardAction;',
].join('\n');
const compiled = ts.transpileModule(code, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  reportDiagnostics: true,
});
assert.deepEqual(compiled.diagnostics, []);
// Только механизм регистрации NgRx заменён локальной фабрикой. Проверка
// прототипа в normalizePluginDispatchActionEnvelope должна работать в том же JS realm.
const native = {};
const createAction = (type, creator) => Object.assign(data => ({ ...creator(data), type }), { type });
new Function('exports', 'createAction', 'OpType', compiled.outputText)(native, createAction, { Update: 'UPDATE', Create: 'CREATE' });

module.exports = (board, input) => {
  const { actionType, action } = native.normalizePluginDispatchActionEnvelope(structuredClone(input));
  assert.equal(actionType, native.updateBoard.type);
  const normalized = native.normalizeUpdate(action, new Set([board.id]));
  assert.equal(normalized.meta.entityId, board.id);
  assert.equal(normalized.meta.isPersistent, true);
  return native.applyUpdate({ boardCfgs: [board] }, normalized).boardCfgs[0];
};

// Run the actual host writer with synchronous selector stand-ins. Only the
// fixture store is mutable; no SP process, browser or IPC daemon is involved.
const writerModule = {};
const writer = ts.transpileModule(upstream.read('plugins/util/create-kanban-board.util.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  reportDiagnostics: true,
});
assert.deepEqual(writer.diagnostics, []);
const deps = {
  '@angular/core/rxjs-interop': { toSignal: selector => selector },
  './plugin-bridge-state.util': native,
  '../../features/boards/store/boards.selectors': { selectBoardsState: 'boards' },
  '../../features/project/store/project.selectors': { selectProjectFeatureState: 'projects' },
  '../../features/tag/store/tag.reducer': { selectTagFeatureState: 'tags' },
  '../../features/config/store/global-config.reducer': { selectConfigFeatureState: 'config' },
  '../../features/boards/store/boards.actions': { BoardsActions: native },
};
new Function('exports', 'require', writer.outputText)(writerModule, name => {
  assert.ok(Object.hasOwn(deps, name), name);
  return deps[name];
});

module.exports.snapshot = state => ({
  ...structuredClone(state),
  boards: { ...structuredClone(state.boards), boardCfgs: native.cloneBoardCfgs(state.boards.boardCfgs) },
});

module.exports.createWriter = (state, onDispatch) => {
  const sources = {
    projects: { entities: state.projects },
    tags: { entities: state.tags || {} },
    config: { appFeatures: { isBoardsEnabled: state.boards.capabilities.viewsEnabled } },
  };
  const host = writerModule.createKanbanBoardWriter({
    select(key) {
      assert.ok(key === 'boards' || Object.hasOwn(sources, key));
      return () => key === 'boards' ? state.boards : sources[key];
    },
    dispatch(action) {
      assert.equal(action.type, '[Boards] Add Board');
      assert.deepEqual(action.meta, {
        isPersistent: true, entityId: action.board.id, entityType: 'BOARD', opType: 'CREATE',
      });
      state.boards = native.applyCreate(state.boards, action);
      onDispatch(action);
    },
  });
  return (board, expectedBoards) => host(structuredClone(board), structuredClone(expectedBoards));
};
