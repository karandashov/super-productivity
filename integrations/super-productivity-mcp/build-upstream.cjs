const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const upstream = require('./test-upstream.cjs');

const root = __dirname;
const { revision } = upstream;
const esbuild = upstream.dependency('esbuild');
const ts = upstream.dependency('typescript');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const provenance = [];

// Контроль чистоты исходников выполняется перед запуском сборки; хеш каждого файла сохраняется.
function readTree(relative, declarations) {
  const blob = Buffer.from(upstream.read(relative));
  const tree = ts.createSourceFile(relative, blob.toString('utf8'), ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics.length) throw new Error('Ошибка разбора ' + relative);
  provenance.push({ file: relative, revision, sha256: sha256(blob), declarations });
  return tree;
}

const selections = {
  'features/menu-tree/store/menu-tree.model.ts': ['MenuTreeKind'],
  'util/get-db-date-str.ts': ['getDbDateStr', 'isDBDateStr'],
  'util/date-str-to-utc-date.ts': ['dateStrToUtcDate'],
  'util/get-week-start-date.ts': ['getWeekStartDate'],
  'features/tasks/task-priority.const.ts': ['getTaskPriority'],
  'features/tasks/util/is-task-overdue.ts': ['getLogicalTodayStartMs', 'isTaskOverdueByThreshold'],
  'features/tasks/task-criteria/task-criteria.model.ts': ['TASK_DATE_RULES'],
  'features/boards/boards.model.ts': ['BoardPanelCfgTaskDoneState', 'BoardPanelCfgScheduledState', 'BoardPanelCfgTaskTypeFilter'],
  'features/tasks/task-criteria/task-criteria.ts': ['addDaysToDbDateStr', 'createTaskCriteriaCtx', 'getLogicalDay', 'matchesDateRule', 'getTimeSpent', 'matchesTags', 'matchesTaskCriteria', 'toSortTs', 'compareNullableTs', 'buildTaskComparator'],
  'features/boards/boards.util.ts': ['VALID_SORT_FIELDS', 'SORT_BY_TO_KEY', 'NEW_SORT_KEYS', 'OPTIONAL_STRING_FIELDS', 'isAllProjects', 'sanitizePanelCfg', 'isPanelUntagged', 'hasStaleDueState', 'parseDateRule', 'isScheduledDateRule', 'parseAmountRule', 'parsePriorityRule', 'panelToCriteria', 'getPanelSortKey', 'getProjectRankById', 'getPanelRowIds', 'isPanelDoneSplit', 'getPanelItems', 'isBoardColCount', 'getViewLayout', 'getLayoutChanges'],
  'features/boards/board-panel/panel-rules.ts': ['orderPanelTasks'],
};

const parts = ['const devError = (message: string) => { console.error(message); };'];

// Для getProjectRankById нужен только литерал id, без зависимостей темы и оформления.
const constants = readTree('features/project/project.const.ts', ['INBOX_PROJECT.id']);
const inbox = constants.statements.filter(ts.isVariableStatement)
  .flatMap(statement => [...statement.declarationList.declarations])
  .find(declaration => declaration.name.getText(constants) === 'INBOX_PROJECT')?.initializer;
const id = inbox && ts.isObjectLiteralExpression(inbox) &&
  inbox.properties.find(prop => ts.isPropertyAssignment(prop) && prop.name.getText(constants) === 'id');
if (!id || !ts.isStringLiteral(id.initializer)) throw new Error('Не найден INBOX_PROJECT.id');
parts.push('const INBOX_PROJECT = { ' + id.getText(constants) + ' };');

for (const [relative, names] of Object.entries(selections)) {
  const tree = readTree(relative, names);
  const found = new Set();
  for (const statement of tree.statements) {
    const symbols = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map(d => d.name.text)
      : statement.name ? [statement.name.text] : [];
    if (!symbols.some(name => names.includes(name))) continue;
    for (const name of symbols) found.add(name);
    parts.push(statement.getText(tree));
  }
  for (const name of names) if (!found.has(name)) throw new Error(`Нет объявления ${relative}:${name}`);
}

// Штатные методы используют только this.projectTree() и друг друга, без Angular.
const methodNames = ['buildProjectListInTreeOrder', '_buildListInTreeOrder'];
const menu = readTree('features/menu-tree/menu-tree.service.ts',
  methodNames.map(name => 'MenuTreeService.' + name));
const service = menu.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'MenuTreeService');
const methods = methodNames.map(name => {
  const method = service?.members.find(node => ts.isMethodDeclaration(node) && node.name.getText(menu) === name);
  if (!method?.body) throw new Error('Нет метода MenuTreeService.' + name);
  return method.getText(menu);
});
parts.push('class ProjectMenuOrder {',
  'constructor(readonly projectTree: () => MenuTreeTreeNode[]) {}',
  ...methods, '}');
parts.push(fs.readFileSync(path.join(root, 'source/project-order.ts'), 'utf8'));
parts.push('export const contractVersion = 20;');

const selected = path.join(root, 'source/kanban20-selected-upstream.ts');
const file = path.join(root, 'source/kanban20-upstream.js');
const source = parts.join('\n\n') + '\n';
const result = esbuild.buildSync({
  stdin: { contents: source, loader: 'ts', sourcefile: path.basename(selected) },
  write: false,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'SPKanban20',
  target: 'es2022',
  treeShaking: true,
  minify: true,
  legalComments: 'inline',
});
const bytes = result.outputFiles[0].contents;
fs.writeFileSync(selected, source);
fs.writeFileSync(file, bytes);
fs.writeFileSync(path.join(root, 'upstream-source-manifest.json'), JSON.stringify(provenance, null, 2) + '\n');
console.log(JSON.stringify({ revision, bytes: bytes.length, sha256: sha256(bytes), esbuild: esbuild.version, typescript: ts.version }));
