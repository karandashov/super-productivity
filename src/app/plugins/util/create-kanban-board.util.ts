import { PluginBoardCfg } from '@super-productivity/plugin-api';
import { BoardCfg } from '../../features/boards/boards.model';
import { cloneBoardCfgs } from './plugin-bridge-state.util';
import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';
import { selectBoardsState } from '../../features/boards/store/boards.selectors';
import { BoardsActions } from '../../features/boards/store/boards.actions';
import { selectProjectFeatureState } from '../../features/project/store/project.selectors';
import { selectTagFeatureState } from '../../features/tag/store/tag.reducer';
import { selectConfigFeatureState } from '../../features/config/store/global-config.reducer';

const fail = (): never => {
  throw new Error('Invalid Kanban board');
};
const record = (v: unknown): v is Record<string, unknown> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;
const keys = (v: Record<string, unknown>, allowed: readonly string[]): void => {
  if (Object.keys(v).some((key) => !allowed.includes(key))) fail();
};
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[A-Za-z0-9_-]{1,100}$/.test(v) &&
  !['__proto__', 'constructor', 'prototype'].includes(v);
const title = (v: unknown): v is string =>
  typeof v === 'string' &&
  v === v.trim() &&
  v.length > 0 &&
  v.length <= 200 &&
  !/[\x00-\x1f\x7f]/.test(v);
const titleKey = (v: string): string => v.trim().normalize('NFC').toLowerCase();
const arrayOfStrings = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.every((x) => typeof x === 'string') &&
  new Set(v).size === v.length;
const oneOf = (v: unknown, values: readonly unknown[]): boolean => values.includes(v);
const dates = [
  'overdue',
  'todayOrOverdue',
  'today',
  'tomorrow',
  'next7Days',
  'thisWeek',
  'nextWeek',
  'thisMonth',
  'nextMonth',
  'none',
];
const panelKeys = [
  'id',
  'title',
  'taskIds',
  'includedTagIds',
  'excludedTagIds',
  'projectIds',
  'includedTagsMatch',
  'excludedTagsMatch',
  'taskDoneState',
  'scheduledState',
  'backlogState',
  'isParentTasksOnly',
  'dueState',
  'deadlineState',
  'estimateRule',
  'timeSpentRule',
  'priorityRule',
  'isUntagged',
  'sortBy',
  'sortKey',
  'sortDir',
];

export const assertPlainBoardInput = (value: unknown, depth = 0): void => {
  if (value === null || typeof value !== 'object') return;
  if (depth > 5) fail();
  if (!Array.isArray(value) && !record(value)) fail();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return fail();
    const descriptor = descriptors[key];
    if (Array.isArray(value) && key === 'length') continue;
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return fail();
    assertPlainBoardInput(descriptor.value, depth + 1);
  }
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) fail();
    for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) fail();
  }
};

// Match JSON transport: absent and undefined object fields are equivalent.
export const equalBoardSnapshots = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => equalBoardSnapshots(x, b[i]))
    );
  if (!record(a) || !record(b)) return false;
  const ak = Object.keys(a)
    .filter((k) => a[k] !== undefined)
    .sort();
  const bk = Object.keys(b)
    .filter((k) => b[k] !== undefined)
    .sort();
  return (
    ak.length === bk.length &&
    ak.every((k, i) => k === bk[i] && equalBoardSnapshots(a[k], b[k]))
  );
};

export const validateNewKanbanBoard = (
  input: unknown,
  boards: readonly PluginBoardCfg[],
  projectIds: ReadonlySet<string>,
  tagIds: ReadonlySet<string>,
): BoardCfg => {
  if (!record(input)) return fail();
  keys(input, ['id', 'title', 'cols', 'panels']);
  if (
    !id(input['id']) ||
    !title(input['title']) ||
    !Number.isInteger(input['cols']) ||
    (input['cols'] as number) < 2 ||
    (input['cols'] as number) > 12 ||
    !Array.isArray(input['panels']) ||
    input['panels'].length < 1 ||
    input['panels'].length > 12
  )
    return fail();
  const occupied = new Set(boards.flatMap((b) => [b.id, ...b.panels.map((p) => p.id)]));
  if (
    occupied.has(input['id']) ||
    boards.some((b) => titleKey(b.title) === titleKey(input['title'] as string))
  )
    return fail();
  occupied.add(input['id']);
  for (const p of input['panels']) {
    if (!record(p)) return fail();
    keys(p, panelKeys);
    if (!id(p['id']) || occupied.has(p['id']) || !title(p['title'])) return fail();
    occupied.add(p['id']);
    if (
      !Array.isArray(p['taskIds']) ||
      p['taskIds'].length !== 0 ||
      !arrayOfStrings(p['includedTagIds']) ||
      !arrayOfStrings(p['excludedTagIds']) ||
      !arrayOfStrings(p['projectIds']) ||
      p['projectIds'].length === 0
    )
      return fail();
    const included = p['includedTagIds'];
    const excluded = p['excludedTagIds'];
    if (
      [...included, ...excluded].some((x) => x === 'TODAY' || !tagIds.has(x)) ||
      included.some((x) => excluded.includes(x))
    )
      return fail();
    if (
      p['projectIds'].includes('')
        ? p['projectIds'].length !== 1
        : p['projectIds'].some((x) => !projectIds.has(x))
    )
      return fail();
    for (const k of ['includedTagsMatch', 'excludedTagsMatch'])
      if (k in p && !oneOf(p[k], ['all', 'any'])) return fail();
    for (const k of ['taskDoneState', 'scheduledState', 'backlogState'])
      if (!oneOf(p[k], [1, 2, 3])) return fail();
    if (typeof p['isParentTasksOnly'] !== 'boolean') return fail();
    for (const k of ['dueState', 'deadlineState'])
      if (k in p && !oneOf(p[k], dates)) return fail();
    for (const k of ['estimateRule', 'timeSpentRule'])
      if (
        k in p &&
        (typeof p[k] !== 'string' ||
          !/^(none|[1-9][0-9]*)$/.test(p[k] as string) ||
          (p[k] !== 'none' && !Number.isSafeInteger(Number(p[k]))))
      )
        return fail();
    if ('priorityRule' in p && !oneOf(p['priorityRule'], ['none', '1', '2', '3']))
      return fail();
    if ('isUntagged' in p && typeof p['isUntagged'] !== 'boolean') return fail();
    if (
      p['isUntagged'] === true &&
      (included.length ||
        excluded.length ||
        'includedTagsMatch' in p ||
        'excludedTagsMatch' in p)
    )
      return fail();
    if (
      'sortBy' in p &&
      !oneOf(p['sortBy'], ['dueDate', 'created', 'title', 'timeEstimate'])
    )
      return fail();
    if (
      'sortKey' in p &&
      !oneOf(p['sortKey'], ['deadline', 'timeSpent', 'priority', 'tag', 'project'])
    )
      return fail();
    if ('sortDir' in p && !oneOf(p['sortDir'], ['asc', 'desc'])) return fail();
    if (
      ('sortBy' in p && 'sortKey' in p) ||
      ('sortDir' in p && !('sortBy' in p) && !('sortKey' in p))
    )
      return fail();
    if (
      p['dueState'] !== undefined &&
      p['dueState'] !== 'none' &&
      p['scheduledState'] !== 2
    )
      return fail();
  }
  return input as unknown as BoardCfg;
};

interface BoardWriteState {
  boards: { boardCfgs: readonly PluginBoardCfg[] } | undefined;
  projects:
    | {
        entities: Record<
          string,
          { id: string; isArchived?: boolean; isDone?: boolean } | undefined
        >;
      }
    | undefined;
  tags: { entities: Record<string, { id: string } | undefined> } | undefined;
  viewsEnabled: boolean;
}

export const createKanbanBoardWriter = (
  store: Store,
): ((board: PluginBoardCfg, expected: readonly PluginBoardCfg[]) => Promise<void>) => {
  const boards = toSignal(store.select(selectBoardsState));
  const projects = toSignal(store.select(selectProjectFeatureState));
  const tags = toSignal(store.select(selectTagFeatureState));
  const config = toSignal(store.select(selectConfigFeatureState));
  const getState = (): BoardWriteState => ({
    boards: boards(),
    projects: projects(),
    tags: tags(),
    viewsEnabled: config()?.appFeatures?.isBoardsEnabled === true,
  });
  let writing = false;
  let lastState: BoardWriteState['boards'];
  return async (board, expectedBoards) => {
    if (writing) throw new Error('Kanban board creation is already in progress');
    writing = true;
    try {
      assertPlainBoardInput(board);
      const boardCopy: unknown = structuredClone(board);
      const expectedCopy: unknown = structuredClone(expectedBoards);
      const state = getState();
      if (
        !state.boards ||
        !state.projects ||
        !state.tags ||
        !Array.isArray(expectedCopy) ||
        !state.viewsEnabled ||
        state.boards === lastState
      )
        throw new Error('Kanban board state unavailable or Views disabled');
      const current = cloneBoardCfgs(state.boards.boardCfgs);
      if (!equalBoardSnapshots(expectedCopy, current))
        throw new Error('Kanban board snapshot changed');
      const activeProjects = new Set(
        Object.values(state.projects.entities)
          .filter((p) => p && !p.isArchived && !p.isDone)
          .map((p) => p!.id),
      );
      const knownTags = new Set(
        Object.values(state.tags.entities)
          .filter((t) => !!t)
          .map((t) => t!.id),
      );
      const valid = validateNewKanbanBoard(boardCopy, current, activeProjects, knownTags);
      const fresh = getState();
      if (
        !fresh.viewsEnabled ||
        fresh.boards !== state.boards ||
        fresh.projects !== state.projects ||
        fresh.tags !== state.tags
      )
        throw new Error('Kanban state changed before dispatch');
      lastState = state.boards;
      try {
        store.dispatch(BoardsActions.addBoard({ board: valid }));
      } catch (error) {
        lastState = undefined;
        throw error;
      }
    } finally {
      writing = false;
    }
  };
};
