import {
  setCurrentTask,
  setSelectedTask,
  toggleStart,
} from '../features/tasks/store/task.actions';
import {
  hideFocusOverlay,
  showFocusOverlay,
} from '../features/focus-mode/store/focus-mode.actions';
import { setActiveWorkContext } from '../features/work-context/store/work-context.actions';
import {
  hideAddTaskBar,
  hideNonTaskSidePanelContent,
  hidePluginPanel,
  showAddTaskBar,
  showPluginPanel,
  toggleIssuePanel,
  toggleShowNotes,
} from '../core-ui/layout/store/layout.actions';
import {
  updateProjectTree,
  updateTagTree,
} from '../features/menu-tree/store/menu-tree.actions';
import {
  updateBoard,
  updatePanelCfgTaskIds,
} from '../features/boards/store/boards.actions';
import { deleteTag } from '../features/tag/store/tag.actions';

/**
 * List of NgRx actions that plugins are allowed to dispatch.
 * This provides controlled access to app functionality while preventing
 * plugins from accessing sensitive or dangerous actions.
 */
export const ALLOWED_PLUGIN_ACTIONS = [
  // Layout
  showAddTaskBar,
  hideAddTaskBar,
  toggleShowNotes,
  hideNonTaskSidePanelContent,
  toggleIssuePanel,
  hidePluginPanel,
  // Only for the dispatching plugin's own panel, enforced in PluginBridgeService.
  showPluginPanel,

  // Focus Mode
  showFocusOverlay,
  hideFocusOverlay,
  // startFocusSession,
  // cancelFocusSession,
  // pauseFocusSession,
  // completeFocusSession,

  // Task Management
  // addTask,
  // updateTask,
  // deleteTask,
  // moveToArchive,
  // restoreTask,
  toggleStart,
  setCurrentTask,
  setSelectedTask,
  // addSubTask,

  // Project Management
  // addProject,
  // updateProject,
  // archiveProject,
  // unarchiveProject,

  // Tag Management
  // addTag,
  // updateTag,
  deleteTag,

  // Menu Tree
  updateProjectTree,
  updateTagTree,

  // Boards
  updateBoard,
  updatePanelCfgTaskIds,

  // Note Management
  // addNote,
  // updateNote,
  // deleteNote,

  // Simple Counter
  // addSimpleCounter,
  // increaseSimpleCounterCounterToday,
  // decreaseSimpleCounterCounterToday,
  // toggleSimpleCounterCounter,

  // Work Context
  setActiveWorkContext,

  // Configuration changes require section-specific host APIs and are not exposed
  // through raw plugin action dispatch.
] as const;

// Create a type for the allowed action types
export type AllowedPluginAction = (typeof ALLOWED_PLUGIN_ACTIONS)[number];

// Helper to check if an action is allowed for the dispatching plugin
export const isAllowedPluginAction = (
  action: { type?: string; pluginId?: unknown },
  pluginId: string,
): boolean => {
  // A plugin may open its own panel (e.g. from a shortcut), never another
  // plugin's: no plugin should surface another plugin's UI to the user.
  if (action.type === showPluginPanel.type && action.pluginId !== pluginId) {
    return false;
  }
  return ALLOWED_PLUGIN_ACTIONS.some(
    (allowedAction) => action.type === allowedAction.type,
  );
};
