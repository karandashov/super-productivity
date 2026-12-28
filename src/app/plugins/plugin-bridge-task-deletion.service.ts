import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import { TranslateService } from '@ngx-translate/core';
import { PluginAppState } from '@super-productivity/plugin-api';
import { first } from 'rxjs/operators';
import { PluginLog } from '../core/log';
import { TaskArchiveService } from '../features/archive/task-archive.service';
import {
  selectTaskByIdWithSubTaskData,
  selectTaskFeatureState,
} from '../features/tasks/store/task.selectors';
import { TaskService } from '../features/tasks/task.service';
import { T } from '../t.const';
import { pluginAssert } from './plugin-bridge-asserts';

@Injectable({ providedIn: 'root' })
export class PluginBridgeTaskDeletionService {
  private readonly _store = inject(Store);
  private readonly _taskService = inject(TaskService);
  private readonly _taskArchiveService = inject(TaskArchiveService);
  private readonly _translateService = inject(TranslateService);

  /**
   * Delete a task
   */
  async deleteTask(taskId: string): Promise<void> {
    pluginAssert.string(taskId);

    try {
      // Get the task with its subtasks
      const taskWithSubTasks = await this._store
        .select(selectTaskByIdWithSubTaskData, { id: taskId })
        .pipe(first())
        .toPromise();

      if (!taskWithSubTasks) {
        throw new Error(
          this._translateService.instant(T.PLUGINS.TASK_NOT_FOUND, { taskId }),
        );
      }

      // Use the TaskService remove method which handles deletion properly
      this._taskService.remove(taskWithSubTasks);

      PluginLog.log('PluginBridge: Task deleted successfully', {
        taskId,
        hadSubTasks: taskWithSubTasks.subTasks.length > 0,
      });
    } catch (error) {
      PluginLog.err('PluginBridge: Failed to delete task:', error);
      throw error;
    }
  }

  async deleteTaskIfUnchanged(
    taskId: string,
    expectedStateHash: string,
    readAppState: () => Promise<PluginAppState>,
  ): Promise<void> {
    pluginAssert.string(taskId);
    pluginAssert.string(expectedStateHash);
    if (
      !taskId.length ||
      taskId.length > 128 ||
      /[^A-Za-z0-9_-]/.test(taskId) ||
      expectedStateHash.length !== 64 ||
      /[^a-f0-9]/.test(expectedStateHash)
    ) {
      throw new Error('Invalid guarded task deletion parameters');
    }

    const readState = this._store.selectSignal((state) => state);
    const stateRevision = readState();
    // The public archive reader masks load errors as []; a guarded write must not.
    const archive = await this._taskArchiveService.load();
    if (Object.prototype.hasOwnProperty.call(archive.entities, taskId)) {
      throw new Error('Archived task cannot be deleted');
    }
    const archived = archive.ids.map((id) => {
      const task = archive.entities[id];
      if (!task || task.id !== id) {
        throw new Error('Archive index is inconsistent');
      }
      return task;
    });

    // This projection and canonical JSON are the MCP Bridge v1 wire contract.
    const {
      tasks,
      projects,
      tags,
      notes,
      taskRepeatCfgs,
      simpleCounters,
      menuTree,
      boards,
    } = await readAppState();
    const snapshot = {
      tasks,
      projects,
      tags,
      notes,
      taskRepeatCfgs,
      simpleCounters,
      menuTree,
      boardCfgs: boards.boardCfgs,
      archived,
    };
    const serialized = JSON.stringify(snapshot, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(serialized),
    );
    const actualHash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (actualHash !== expectedStateHash) {
      throw new Error('Guarded task state hash mismatch');
    }

    // No await or subscription between checking the immutable store revision and dispatch.
    const state = readState();
    if (state !== stateRevision) {
      throw new Error('State changed before task deletion');
    }
    const taskState = selectTaskFeatureState(state);
    const task = selectTaskByIdWithSubTaskData(state, { id: taskId });
    if (
      !task ||
      task.id !== taskId ||
      task.parentId != null ||
      task.subTaskIds.length ||
      task.subTasks.length ||
      task.isDone !== false ||
      taskState.currentTaskId === taskId
    ) {
      throw new Error('Only inactive, open leaf tasks may be deleted');
    }
    this._taskService.remove(task);
  }
}
