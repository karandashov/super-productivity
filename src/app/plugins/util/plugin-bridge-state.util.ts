import { Action } from '@ngrx/store';
import {
  PluginBoardCfg,
  PluginProjectMenuTreeNode,
  PluginSimpleCounterFull,
  PluginTagMenuTreeNode,
} from '@super-productivity/plugin-api';
import { TaskCopy } from '../../features/tasks/task.model';
import { parseTimeSpentChanges } from '../../features/tasks/short-syntax';
import { ProjectCopy } from '../../features/project/project.model';
import { SimpleCounter } from '../../features/simple-counter/simple-counter.model';
import { deleteTag } from '../../features/tag/store/tag.actions';
import {
  updateBoard,
  updatePanelCfgTaskIds,
} from '../../features/boards/store/boards.actions';
import {
  updateProjectTree,
  updateTagTree,
} from '../../features/menu-tree/store/menu-tree.actions';
import {
  MenuTreeKind,
  MenuTreeTreeNode,
} from '../../features/menu-tree/store/menu-tree.model';
import { MAX_BATCH_OPERATIONS_SIZE } from '../../op-log/core/operation-log.const';

/**
 * Relational fields `updateTask` refuses: they are applied to the store as
 * plain values, so writing them corrupts the parent<->child links rather than
 * moving a task. Mirrors `REJECTED_TASK_FIELDS` in the local REST API.
 */
export const REJECTED_UPDATE_FIELDS = ['parentId', 'subTaskIds', 'wontDoOn'] as const;

export const toPluginTaskCopy = (
  task: (TaskCopy & { subTasks?: unknown }) | null | undefined,
): TaskCopy | null => {
  if (!task) {
    return null;
  }

  const taskCopy = { ...task };
  delete taskCopy.subTasks;
  return taskCopy;
};

type PluginDispatchAction = { type: string; [key: string]: unknown };
const MAX_PLUGIN_MENU_TREE_DEPTH = 20;
const MAX_PLUGIN_MENU_TREE_NODES = 1000;
const MAX_PLUGIN_MENU_TREE_STRING_LENGTH = 512;
const MAX_PLUGIN_MENU_TREE_TOTAL_STRING_CHARS = 100_000;
const MAX_PLUGIN_BOARD_TASK_IDS = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOwnProperty = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

export const normalizePluginDispatchActionEnvelope = (
  value: unknown,
): { action: PluginDispatchAction; actionType: string } => {
  if (!isRecord(value)) {
    throw new Error('Invalid plugin action payload: action must be an object');
  }

  let descriptors: PropertyDescriptorMap;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('Invalid plugin action payload: action must be a plain object');
    }
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    throw new Error('Invalid plugin action payload: action must be a plain object');
  }

  const typeDescriptor = descriptors['type'];
  if (
    !typeDescriptor ||
    !hasOwnProperty(typeDescriptor, 'value') ||
    typeof typeDescriptor.value !== 'string' ||
    typeDescriptor.value.length === 0
  ) {
    throw new Error(
      'Invalid plugin action payload: type must be an own string data property',
    );
  }
  if (
    Object.values(descriptors).some(
      (descriptor) =>
        hasOwnProperty(descriptor, 'get') || hasOwnProperty(descriptor, 'set'),
    )
  ) {
    throw new Error('Invalid plugin action payload: accessors are not allowed');
  }

  const actionType = typeDescriptor.value;
  let clonedValue: unknown;
  try {
    clonedValue = structuredClone(value);
  } catch {
    throw new Error('Invalid plugin action payload: action must be cloneable');
  }
  if (!isRecord(clonedValue) || clonedValue['type'] !== actionType) {
    throw new Error('Invalid plugin action payload: action type changed while reading');
  }

  return {
    action: { ...clonedValue, type: actionType } as PluginDispatchAction,
    actionType,
  };
};

const normalizePluginMenuTree = (
  tree: unknown,
  treeType: MenuTreeKind.PROJECT | MenuTreeKind.TAG,
  existingItemIds: ReadonlySet<string>,
): MenuTreeTreeNode[] => {
  if (!Array.isArray(tree)) {
    throw new Error('Invalid menu tree action payload: tree must be an array');
  }

  let nodeCount = 0;
  let totalStringChars = 0;
  const seenNodeIds = new Set<string>();
  const validateStringSize = (value: string, label: string): void => {
    if (value.length > MAX_PLUGIN_MENU_TREE_STRING_LENGTH) {
      throw new Error(`Invalid menu tree action payload: ${label} is too long`);
    }
    totalStringChars += value.length;
    if (totalStringChars > MAX_PLUGIN_MENU_TREE_TOTAL_STRING_CHARS) {
      throw new Error('Invalid menu tree action payload: tree strings are too large');
    }
  };

  const normalizeNodeArray = (
    nodes: readonly unknown[],
    depth: number,
  ): MenuTreeTreeNode[] => {
    if (nodeCount + nodes.length > MAX_PLUGIN_MENU_TREE_NODES) {
      throw new Error('Invalid menu tree action payload: tree is too large');
    }

    const normalizedNodes: MenuTreeTreeNode[] = [];
    for (let i = 0; i < nodes.length; i++) {
      if (!hasOwnProperty(nodes, i)) {
        throw new Error('Invalid menu tree action payload: tree contains sparse slots');
      }
      nodeCount++;
      if (nodeCount > MAX_PLUGIN_MENU_TREE_NODES) {
        throw new Error('Invalid menu tree action payload: tree is too large');
      }
      normalizedNodes.push(normalizeNode(nodes[i], depth));
    }

    return normalizedNodes;
  };

  const normalizeNode = (node: unknown, depth: number): MenuTreeTreeNode => {
    if (depth > MAX_PLUGIN_MENU_TREE_DEPTH) {
      throw new Error('Invalid menu tree action payload: tree is too deep');
    }
    if (!isRecord(node)) {
      throw new Error('Invalid menu tree action payload: node must be an object');
    }

    const id = node['id'];
    const kind = node['k'];
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Invalid menu tree action payload: node id must be a string');
    }
    validateStringSize(id, 'node id');
    if (seenNodeIds.has(id)) {
      throw new Error('Invalid menu tree action payload: duplicate node id');
    }
    seenNodeIds.add(id);

    if (kind === MenuTreeKind.PROJECT) {
      if (treeType !== MenuTreeKind.PROJECT) {
        throw new Error('Invalid menu tree action payload: project node in tag tree');
      }
      if (!existingItemIds.has(id)) {
        throw new Error('Invalid menu tree action payload: unknown project id');
      }
      return { id, k: MenuTreeKind.PROJECT };
    }

    if (kind === MenuTreeKind.TAG) {
      if (treeType !== MenuTreeKind.TAG) {
        throw new Error('Invalid menu tree action payload: tag node in project tree');
      }
      if (!existingItemIds.has(id)) {
        throw new Error('Invalid menu tree action payload: unknown tag id');
      }
      return { id, k: MenuTreeKind.TAG };
    }

    if (kind === MenuTreeKind.FOLDER) {
      const name = node['name'];
      const children = node['children'];
      const isExpanded = node['isExpanded'];
      if (typeof name !== 'string') {
        throw new Error('Invalid menu tree action payload: folder name must be a string');
      }
      validateStringSize(name, 'folder name');
      if (!Array.isArray(children)) {
        throw new Error(
          'Invalid menu tree action payload: folder children must be an array',
        );
      }
      if (isExpanded !== undefined && typeof isExpanded !== 'boolean') {
        throw new Error(
          'Invalid menu tree action payload: folder isExpanded must be boolean',
        );
      }

      const normalizedFolder: MenuTreeTreeNode = {
        id,
        k: MenuTreeKind.FOLDER,
        name,
        children: normalizeNodeArray(children, depth + 1),
      };

      return isExpanded === undefined
        ? normalizedFolder
        : {
            ...normalizedFolder,
            isExpanded,
          };
    }

    throw new Error('Invalid menu tree action payload: unknown node kind');
  };

  return normalizeNodeArray(tree, 0);
};

export const cloneProjectMenuTree = (
  tree: readonly MenuTreeTreeNode[] | undefined,
): PluginProjectMenuTreeNode[] =>
  (tree ?? []).map((node) => {
    if (node.k === MenuTreeKind.FOLDER) {
      return {
        id: node.id,
        k: 'f',
        name: node.name,
        children: cloneProjectMenuTree(node.children),
        ...(node.isExpanded === undefined ? {} : { isExpanded: node.isExpanded }),
      };
    }
    if (node.k !== MenuTreeKind.PROJECT) {
      throw new Error('Invalid menu tree state: tag node in project tree');
    }
    return { id: node.id, k: 'p' };
  });

export const cloneTagMenuTree = (
  tree: readonly MenuTreeTreeNode[] | undefined,
): PluginTagMenuTreeNode[] =>
  (tree ?? []).map((node) => {
    if (node.k === MenuTreeKind.FOLDER) {
      return {
        id: node.id,
        k: 'f',
        name: node.name,
        children: cloneTagMenuTree(node.children),
        ...(node.isExpanded === undefined ? {} : { isExpanded: node.isExpanded }),
      };
    }
    if (node.k !== MenuTreeKind.TAG) {
      throw new Error('Invalid menu tree state: project node in tag tree');
    }
    return { id: node.id, k: 't' };
  });

export const cloneBoardCfgs = (
  boardCfgs: readonly PluginBoardCfg[] | undefined,
): PluginBoardCfg[] =>
  structuredClone(
    (boardCfgs ?? []).map((board) => ({
      ...board,
      panels: (board.panels ?? []).map((panel) => ({
        ...panel,
        taskIds: [...(panel.taskIds ?? [])],
        includedTagIds: [...(panel.includedTagIds ?? [])],
        excludedTagIds: [...(panel.excludedTagIds ?? [])],
        projectIds: panel.projectIds === undefined ? undefined : [...panel.projectIds],
      })),
    })),
  );

export const clonePluginStateValue = <T>(value: T): T => structuredClone(value);

export const normalizeDeleteTagAction = (
  action: PluginDispatchAction,
  tagIds: ReadonlySet<string>,
): ReturnType<typeof deleteTag> => {
  const id = action['id'];
  if (typeof id !== 'string' || id.length === 0 || !tagIds.has(id)) {
    throw new Error('Invalid delete tag action payload: unknown tag id');
  }
  return deleteTag({ id });
};

const normalizeUpdateBoardAction = (
  action: PluginDispatchAction,
  boardIds: ReadonlySet<string>,
): ReturnType<typeof updateBoard> => {
  const id = action['id'];
  const updates = action['updates'];
  if (typeof id !== 'string' || !boardIds.has(id)) {
    throw new Error('Invalid board update payload: unknown board id');
  }
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new Error('Invalid board update payload: updates must be an object');
  }
  const value = updates as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) => key !== 'panels' && key !== 'cols' && key !== 'boardCols',
    )
  ) {
    throw new Error('Invalid board update payload: unsupported update field');
  }
  if (!Array.isArray(value['panels']) || value['panels'].length > 100) {
    throw new Error('Invalid board update payload: panels must be a bounded array');
  }
  // Plugin writes are bounded independently of the native layout model.
  if (
    !Number.isSafeInteger(value['cols']) ||
    Number(value['cols']) < 1 ||
    Number(value['cols']) > 1000
  ) {
    throw new Error('Invalid board update payload: invalid cols');
  }
  if (
    'boardCols' in value &&
    (!Number.isSafeInteger(value['boardCols']) ||
      Number(value['boardCols']) < 2 ||
      Number(value['boardCols']) > 1000)
  ) {
    throw new Error('Invalid board update payload: invalid boardCols');
  }
  const panelIds = new Set<string>();
  for (const panel of value['panels']) {
    if (!panel || typeof panel !== 'object' || Array.isArray(panel)) {
      throw new Error('Invalid board update payload: invalid panel');
    }
    const candidate = panel as Record<string, unknown>;
    if (
      typeof candidate['id'] !== 'string' ||
      !candidate['id'] ||
      panelIds.has(candidate['id'])
    ) {
      throw new Error('Invalid board update payload: invalid panel id');
    }
    if (typeof candidate['title'] !== 'string' || !Array.isArray(candidate['taskIds'])) {
      throw new Error('Invalid board update payload: invalid panel fields');
    }
    panelIds.add(candidate['id']);
  }
  return updateBoard({ id, updates: structuredClone(value) });
};

const normalizeUpdatePanelCfgTaskIdsAction = (
  action: PluginDispatchAction,
  context: {
    panelIds: ReadonlySet<string>;
    taskIds: ReadonlySet<string>;
  },
): ReturnType<typeof updatePanelCfgTaskIds> => {
  const panelId = action['panelId'];
  const taskIds = action['taskIds'];
  if (
    typeof panelId !== 'string' ||
    panelId.length === 0 ||
    !context.panelIds.has(panelId)
  ) {
    throw new Error('Invalid board action payload: unknown panel id');
  }
  if (!Array.isArray(taskIds)) {
    throw new Error('Invalid board action payload: taskIds must be an array');
  }
  if (taskIds.length > MAX_PLUGIN_BOARD_TASK_IDS) {
    throw new Error('Invalid board action payload: taskIds is too large');
  }

  const normalizedTaskIds: string[] = [];
  const seenTaskIds = new Set<string>();
  for (let i = 0; i < taskIds.length; i++) {
    if (!hasOwnProperty(taskIds, i)) {
      throw new Error('Invalid board action payload: taskIds contains sparse slots');
    }
    const taskId = taskIds[i];
    if (typeof taskId !== 'string' || taskId.length === 0) {
      throw new Error('Invalid board action payload: task id must be a string');
    }
    if (!context.taskIds.has(taskId)) {
      throw new Error('Invalid board action payload: unknown task id');
    }
    if (seenTaskIds.has(taskId)) {
      throw new Error('Invalid board action payload: duplicate task id');
    }
    seenTaskIds.add(taskId);
    normalizedTaskIds.push(taskId);
  }

  return updatePanelCfgTaskIds({ panelId, taskIds: normalizedTaskIds });
};

export const normalizePluginDispatchAction = (
  action: PluginDispatchAction,
  actionType: string,
  context: {
    boardIds: ReadonlySet<string>;
    panelIds: ReadonlySet<string>;
    projectIds: ReadonlySet<string>;
    tagIds: ReadonlySet<string>;
    taskIds: ReadonlySet<string>;
  },
): Action => {
  if (actionType === updateProjectTree.type) {
    return updateProjectTree({
      tree: normalizePluginMenuTree(
        action['tree'],
        MenuTreeKind.PROJECT,
        context.projectIds,
      ),
    });
  }

  if (actionType === updateTagTree.type) {
    return updateTagTree({
      tree: normalizePluginMenuTree(action['tree'], MenuTreeKind.TAG, context.tagIds),
    });
  }

  if (actionType === updateBoard.type) {
    return normalizeUpdateBoardAction(action, context.boardIds);
  }

  if (actionType === updatePanelCfgTaskIds.type) {
    return normalizeUpdatePanelCfgTaskIdsAction(action, context);
  }

  const actionWithoutPluginMeta: PluginDispatchAction = { ...action, type: actionType };
  delete actionWithoutPluginMeta['meta'];
  return actionWithoutPluginMeta;
};

export const clonePluginSimpleCounters = (
  allSimpleCounters: readonly SimpleCounter[] | null | undefined,
): Record<string, PluginSimpleCounterFull> => {
  const simpleCounters: Record<string, PluginSimpleCounterFull> = {};
  (allSimpleCounters ?? []).forEach((counter) => {
    simpleCounters[counter.id] = {
      id: counter.id,
      title: counter.title,
      type: String(counter.type),
      isEnabled: counter.isEnabled,
      isOn: (counter as { isOn?: boolean }).isOn,
      countOnDay: clonePluginStateValue(counter.countOnDay ?? {}),
    };
  });
  return simpleCounters;
};

export const clonePluginProjects = (
  projectEntities: Record<string, ProjectCopy | undefined> | null | undefined,
): Record<string, ProjectCopy> => {
  const projects: Record<string, ProjectCopy> = {};
  const rawProjects = (projectEntities ?? {}) as Record<string, ProjectCopy | undefined>;
  for (const id of Object.keys(rawProjects)) {
    const p = rawProjects[id];
    if (!p) continue;
    const safe = clonePluginStateValue(p);
    delete (safe as { issueIntegrationCfgs?: unknown }).issueIntegrationCfgs;
    projects[id] = safe as ProjectCopy;
  }
  return projects;
};

export const clonePluginGlobalConfig = (
  globalConfig: unknown,
): Record<string, unknown> => {
  const safeGlobalConfig = clonePluginStateValue(
    (globalConfig ?? {}) as Record<string, unknown>,
  );
  delete safeGlobalConfig['sync'];
  if (safeGlobalConfig['misc']) {
    const safeMisc = { ...(safeGlobalConfig['misc'] as Record<string, unknown>) };
    delete safeMisc['unsplashApiKey'];
    safeGlobalConfig['misc'] = safeMisc;
  }

  return safeGlobalConfig;
};

/**
 * Chunks operations array into smaller batches to prevent oversized payloads
 */
export const chunkPluginOperations = <T>(operations: T[]): T[][] => {
  if (operations.length <= MAX_BATCH_OPERATIONS_SIZE) {
    return [operations];
  }

  const chunks: T[][] = [];
  for (let i = 0; i < operations.length; i += MAX_BATCH_OPERATIONS_SIZE) {
    chunks.push(operations.slice(i, i + MAX_BATCH_OPERATIONS_SIZE));
  }
  return chunks;
};

// Mirrors MarkdownPasteService._parseTimeProps: respects the user's
// shortSyntax.isEnableDue config, returns the cleaned title and any parsed
// time fields. Used for subtasks created via the plugin API, which opt out of
// the ShortSyntaxEffects pipeline (isIgnoreShortSyntax) to parse time only and
// keep tags/project inherited from the parent.
export const parsePluginSubTaskTitleTimeProps = (
  originalTitle: string,
  isEnableDue: boolean,
): {
  title: string;
  timeProps: Partial<TaskCopy>;
} => {
  if (!isEnableDue) {
    return { title: originalTitle, timeProps: {} };
  }
  const { title: cleanedTitle, ...timeProps } = parseTimeSpentChanges({
    title: originalTitle,
  });
  return { title: cleanedTitle ?? originalTitle, timeProps };
};
