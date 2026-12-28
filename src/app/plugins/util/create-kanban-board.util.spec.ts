import { equalBoardSnapshots, validateNewKanbanBoard } from './create-kanban-board.util';
import { BoardCfg } from '../../features/boards/boards.model';
import { PluginBoardCfg } from '@super-productivity/plugin-api';

describe('create Kanban board validation', () => {
  const makeBoard = (): BoardCfg => ({
    id: 'board',
    title: 'Board',
    cols: 2,
    panels: [
      {
        id: 'col',
        title: 'Column',
        taskIds: [],
        includedTagIds: ['tag'],
        excludedTagIds: [],
        projectIds: ['project'],
        taskDoneState: 1,
        scheduledState: 1,
        backlogState: 1,
        isParentTasksOnly: false,
      },
    ],
  });
  const validate = (board: unknown, existing: PluginBoardCfg[] = []): BoardCfg =>
    validateNewKanbanBoard(board, existing, new Set(['project']), new Set(['tag']));

  it('accepts a normalized single-panel board', () =>
    expect(validate(makeBoard())).toEqual(makeBoard()));
  it('compares objects independently of key order but preserves array order', () => {
    expect(equalBoardSnapshots([{ a: 1, b: [1, 2] }], [{ b: [1, 2], a: 1 }])).toBeTrue();
    expect(equalBoardSnapshots([{ b: [2, 1], a: 1 }], [{ b: [1, 2], a: 1 }])).toBeFalse();
    expect(equalBoardSnapshots([{ optional: undefined }], [{}])).toBeTrue();
  });
  it('rejects duplicate IDs, titles and unsupported fields', () => {
    for (const board of [
      { ...makeBoard(), id: '__proto__' },
      { ...makeBoard(), panels: [{ ...makeBoard().panels[0], id: 'board' }] },
      { ...makeBoard(), boardCols: 2 },
      { ...makeBoard(), title: ' Board ' },
      { ...makeBoard(), panels: [{ ...makeBoard().panels[0], sortByDue: 'asc' }] },
    ])
      expect(() => validate(board)).toThrow();
    expect(() =>
      validate(makeBoard(), [
        { id: 'other', title: 'BOARD', cols: 2, panels: [] },
      ] as never[]),
    ).toThrow();
    expect(() =>
      validate({ ...makeBoard(), title: 'Cafe\u0301' }, [
        { id: 'old', title: 'Caf\u00e9', cols: 2, panels: [] },
      ] as never[]),
    ).toThrow();
    expect(() =>
      validate(makeBoard(), [
        { id: 'old', title: 'Old', cols: 2, panels: [{ id: 'col' }] },
      ] as never[]),
    ).toThrow();
  });
  it('rejects invalid filters, nonempty tasks and conflicting sorts', () => {
    for (const change of [
      { taskIds: ['task'] },
      { projectIds: ['', 'project'] },
      { projectIds: ['missing'] },
      { includedTagIds: ['TODAY'] },
      { excludedTagIds: ['tag'] },
      { isUntagged: true },
      { dueState: 'today', scheduledState: 3 },
      { sortBy: 'title', sortKey: 'tag' },
      { sortDir: 'asc' },
      { includedTagsMatch: 'some' },
      { deadlineState: 'later' },
      { priorityRule: '4' },
      { backlogState: 4 },
      { estimateRule: '0' },
      { raw: true },
    ])
      expect(() =>
        validate({ ...makeBoard(), panels: [{ ...makeBoard().panels[0], ...change }] }),
      ).toThrow();
  });
});
