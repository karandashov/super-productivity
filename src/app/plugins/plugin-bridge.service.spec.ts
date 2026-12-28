/* eslint-disable @typescript-eslint/naming-convention */
// Active tests for setCounter fix (issue #5812)
import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import {
  selectTaskByIdWithSubTaskData,
  selectTaskFeatureState,
} from '../features/tasks/store/task.selectors';
import { of } from 'rxjs';
import { PluginBridgeService } from './plugin-bridge.service';
import { PluginAppState, PluginShortcutCfg } from '@super-productivity/plugin-api';
import { selectAllSimpleCounters } from '../features/simple-counter/store/simple-counter.reducer';
import {
  updateSimpleCounter,
  upsertSimpleCounter,
} from '../features/simple-counter/store/simple-counter.actions';
import {
  SimpleCounter,
  SimpleCounterType,
} from '../features/simple-counter/simple-counter.model';
import { EMPTY_SIMPLE_COUNTER } from '../features/simple-counter/simple-counter.const';
import { SnackService } from '../core/snack/snack.service';
import { NotifyService } from '../core/notify/notify.service';
import { MatDialog, MatDialogRef } from '@angular/material/dialog';
import { DateAdapter } from '@angular/material/core';
import { DateService } from '../core/date/date.service';
import { PluginHooksService } from './plugin-hooks';
import { TaskService } from '../features/tasks/task.service';
import { TaskArchiveOrchestratorService } from '../features/tasks/task-archive-orchestrator.service';
import {
  DEFAULT_TASK,
  Task,
  TaskArchive,
  TaskWithSubTasks,
} from '../features/tasks/task.model';
import { WorkContextService } from '../features/work-context/work-context.service';
import { ProjectService } from '../features/project/project.service';
import { TagService } from '../features/tag/tag.service';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { PluginConfigService } from './plugin-config.service';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';
import { TaskArchiveService } from '../features/archive/task-archive.service';
import { Router } from '@angular/router';
import { TranslateService } from '@ngx-translate/core';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { GlobalThemeService } from '../core/theme/global-theme.service';
import { PluginIssueProviderRegistryService } from './issue-provider/plugin-issue-provider-registry.service';
import { IssueProviderPluginDefinition } from './issue-provider/plugin-issue-provider.model';
import { IssueSyncAdapterRegistryService } from '../features/issue/two-way-sync/issue-sync-adapter-registry.service';
import { PluginHttpService } from './issue-provider/plugin-http.service';
import { PluginService } from './plugin.service';
import { getDbDateStr } from '../util/get-db-date-str';
import { DataInitService } from '../core/data-init/data-init.service';
import { Log } from '../core/log';
import { showAddTaskBar, showPluginPanel } from '../core-ui/layout/store/layout.actions';
import { PluginDialogComponent } from './ui/plugin-dialog/plugin-dialog.component';
import { T } from '../t.const';
import { INBOX_PROJECT } from '../features/project/project.const';
import { Project } from '../features/project/project.model';
import { PluginTaskContextMenuRegistryService } from './plugin-task-context-menu-registry.service';
import { PluginManifest } from '@super-productivity/plugin-api';
import { TaskMoveToProjectService } from '../features/tasks/task-move-to-project.service';
import { TaskRepeatCfgService } from '../features/task-repeat-cfg/task-repeat-cfg.service';
import { TaskRepeatCfg } from '../features/task-repeat-cfg/task-repeat-cfg.model';
import {
  updateProjectTree,
  updateTagTree,
} from '../features/menu-tree/store/menu-tree.actions';
import { MenuTreeKind } from '../features/menu-tree/store/menu-tree.model';
import { deleteTag } from '../features/tag/store/tag.actions';
import {
  updateBoard,
  updatePanelCfgTaskIds,
} from '../features/boards/store/boards.actions';
import { ViewCriteriaContextService } from '../features/boards/view-criteria-context.service';
import { MenuTreeService } from '../features/menu-tree/menu-tree.service';
import { Tag } from '../features/tag/tag.model';

describe('PluginBridgeService - Counter Methods', () => {
  let service: PluginBridgeService;
  let store: MockStore;
  let dispatchSpy: jasmine.Spy;
  let dataInitService: jasmine.SpyObj<DataInitService>;
  let taskContextMenuRegistry: jasmine.SpyObj<PluginTaskContextMenuRegistryService>;

  it('lists previously unknown keys after remote state has been applied', async () => {
    const bound = service.createBoundMethods('plugin-a');
    const selector = store.overrideSelector(selectPluginUserDataFeatureState, []);
    expect(await bound.listSyncedDataKeys()).toEqual([]);
    selector.setResult([
      { id: 'plugin-a', data: 'legacy' },
      { id: 'plugin-ab:attachment:чужой', data: '{}' },
      { id: 'plugin-a:attachment:task:новый-uuid', data: '{}' },
      { id: 'plugin-a:settings', data: '{}' },
    ]);
    store.refreshState();
    expect(await bound.listSyncedDataKeys('attachment:task:')).toEqual([
      'attachment:task:новый-uuid',
    ]);
    expect(await service.createBoundMethods('plugin-ab').listSyncedDataKeys()).toEqual([
      'attachment:чужой',
    ]);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid prefixes through the public bridge', async () => {
    store.overrideSelector(selectPluginUserDataFeatureState, []);
    await expectAsync(
      service.createBoundMethods('plugin-a').listSyncedDataKeys(4 as unknown as string),
    ).toBeRejectedWithError(/must be a string/);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  const mockExistingCounter: SimpleCounter = {
    ...EMPTY_SIMPLE_COUNTER,
    id: 'existing-counter',
    title: 'Existing Counter',
    isEnabled: true,
    type: SimpleCounterType.ClickCounter,
    countOnDay: { '2025-12-30': 5 },
  };

  beforeEach(() => {
    const dataInitServiceSpy = jasmine.createSpyObj('DataInitService', ['reInit']);
    dataInitServiceSpy.reInit.and.resolveTo();
    taskContextMenuRegistry = jasmine.createSpyObj(
      'PluginTaskContextMenuRegistryService',
      ['register', 'unregisterPlugin'],
    );

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore({
          selectors: [
            { selector: selectAllSimpleCounters, value: [mockExistingCounter] },
          ],
        }),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        {
          provide: PluginHooksService,
          useValue: jasmine.createSpyObj('PluginHooksService', ['unregisterPluginHooks']),
        },
        { provide: TaskService, useValue: {} },
        // activeWorkContext$ must be a real Observable — the constructor
        // reads it via toSignal() at construction time.
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: {} },
        { provide: SyncWrapperService, useValue: {} },
        {
          provide: GlobalThemeService,
          useValue: jasmine.createSpyObj('GlobalThemeService', ['hasPluginIcon']),
        },
        {
          provide: PluginService,
          useValue: jasmine.createSpyObj('PluginService', ['getPluginPath']),
        },
        {
          provide: PluginIssueProviderRegistryService,
          useValue: jasmine.createSpyObj('PluginIssueProviderRegistryService', [
            'register',
            'getRegisteredKey',
            'unregister',
          ]),
        },
        {
          provide: IssueSyncAdapterRegistryService,
          useValue: jasmine.createSpyObj('IssueSyncAdapterRegistryService', [
            'unregister',
          ]),
        },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: dataInitServiceSpy },
        {
          provide: PluginTaskContextMenuRegistryService,
          useValue: taskContextMenuRegistry,
        },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
    store = TestBed.inject(MockStore);
    dataInitService = TestBed.inject(DataInitService) as jasmine.SpyObj<DataInitService>;
    dispatchSpy = spyOn(store, 'dispatch').and.callThrough();
  });

  afterEach(() => {
    store?.resetSelectors();
  });

  describe('setCounter', () => {
    it('should create a new counter with all mandatory fields when counter does not exist', async () => {
      // Arrange
      const counterId = 'new-counter';
      const value = 10;
      const today = getDbDateStr();

      // Act
      await service.setCounter(counterId, value);

      // Assert
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const dispatchedAction = dispatchSpy.calls.mostRecent().args[0];
      expect(dispatchedAction.type).toBe(upsertSimpleCounter.type);

      const counter = dispatchedAction.simpleCounter;
      expect(counter.id).toBe(counterId);
      expect(counter.title).toBe(counterId);
      expect(counter.isEnabled).toBe(true);
      expect(counter.type).toBe(SimpleCounterType.ClickCounter);
      expect(counter.countOnDay[today]).toBe(value);
      // Verify EMPTY_SIMPLE_COUNTER spread is applied
      expect(counter.isOn).toBe(false);
      expect(counter.isTrackStreaks).toBe(true);
    });

    it('should update only countOnDay when counter already exists', async () => {
      // Arrange
      const counterId = 'existing-counter';
      const value = 15;
      const today = getDbDateStr();

      // Act
      await service.setCounter(counterId, value);

      // Assert
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const dispatchedAction = dispatchSpy.calls.mostRecent().args[0];
      expect(dispatchedAction.type).toBe(updateSimpleCounter.type);

      const changes = dispatchedAction.simpleCounter.changes;
      expect(changes.countOnDay[today]).toBe(value);
      // Should preserve existing day values
      expect(changes.countOnDay['2025-12-30']).toBe(5);
    });

    it('should throw error for invalid counter key', async () => {
      await expectAsync(service.setCounter('invalid key!', 10)).toBeRejectedWithError(
        'Invalid counter key: must be alphanumeric with hyphens',
      );
    });

    it('should throw error for negative value', async () => {
      await expectAsync(service.setCounter('valid-key', -5)).toBeRejectedWithError(
        'Invalid counter value: must be a non-negative number',
      );
    });
  });

  describe('incrementCounter', () => {
    it('should increment existing counter value', async () => {
      // Arrange: existing counter has value 5 for today
      const today = getDbDateStr();
      store.overrideSelector(selectAllSimpleCounters, [
        { ...mockExistingCounter, countOnDay: { [today]: 5 } },
      ]);

      // Act
      const newValue = await service.incrementCounter('existing-counter', 3);

      // Assert
      expect(newValue).toBe(8);
    });

    it('should create counter when incrementing non-existent counter', async () => {
      // Act
      const newValue = await service.incrementCounter('new-counter', 5);

      // Assert
      expect(newValue).toBe(5);
      expect(dispatchSpy).toHaveBeenCalled();
      const dispatchedAction = dispatchSpy.calls.mostRecent().args[0];
      expect(dispatchedAction.type).toBe(upsertSimpleCounter.type);
    });

    it('should throw error for non-positive increment', async () => {
      await expectAsync(service.incrementCounter('valid-key', 0)).toBeRejectedWithError(
        'Invalid increment amount: must be a positive number',
      );
    });
  });

  describe('decrementCounter', () => {
    it('should decrement existing counter value', async () => {
      // Arrange
      const today = getDbDateStr();
      store.overrideSelector(selectAllSimpleCounters, [
        { ...mockExistingCounter, countOnDay: { [today]: 10 } },
      ]);

      // Act
      const newValue = await service.decrementCounter('existing-counter', 3);

      // Assert
      expect(newValue).toBe(7);
    });

    it('should not go below zero', async () => {
      // Arrange
      const today = getDbDateStr();
      store.overrideSelector(selectAllSimpleCounters, [
        { ...mockExistingCounter, countOnDay: { [today]: 2 } },
      ]);

      // Act
      const newValue = await service.decrementCounter('existing-counter', 10);

      // Assert
      expect(newValue).toBe(0);
    });

    it('should throw error for non-positive decrement', async () => {
      await expectAsync(service.decrementCounter('valid-key', -1)).toBeRejectedWithError(
        'Invalid decrement amount: must be a positive number',
      );
    });
  });

  describe('config handler', () => {
    it('should return false for hasConfigHandler when no handler is registered', () => {
      expect(service.hasConfigHandler('unknown-plugin')).toBe(false);
    });

    it('should return true for hasConfigHandler after registering a handler', () => {
      (service as any)._configHandlers.set('test-plugin', () => {});
      expect(service.hasConfigHandler('test-plugin')).toBe(true);
    });

    it('should invoke the registered config handler', () => {
      const handler = jasmine.createSpy('configHandler');
      (service as any)._configHandlers.set('test-plugin', handler);

      service.invokeConfigHandler('test-plugin');

      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('should not throw when invoking handler for unregistered plugin', () => {
      expect(() => service.invokeConfigHandler('unknown-plugin')).not.toThrow();
    });

    it('should remove config handler on cleanup', () => {
      (service as any)._configHandlers.set('test-plugin', () => {});
      expect(service.hasConfigHandler('test-plugin')).toBe(true);

      service.unregisterPluginHooks('test-plugin');

      expect(service.hasConfigHandler('test-plugin')).toBe(false);
    });
  });

  describe('shortcuts', () => {
    const shortcut = (
      pluginId: string,
      id: string,
      label: string,
    ): PluginShortcutCfg => ({
      pluginId,
      id,
      label,
      onExec: () => {},
    });

    it('replaces an existing shortcut when the same id is registered again', () => {
      const bound = service.createBoundMethods('test-plugin');

      bound.registerShortcut(shortcut('test-plugin', 'rule-1', 'Old label'));
      bound.registerShortcut(shortcut('test-plugin', 'rule-1', 'New label'));

      expect(service.shortcuts().length).toBe(1);
      expect(service.shortcuts()[0].label).toBe('New label');
    });

    it('keeps shortcuts of other plugins with the same id', () => {
      service
        .createBoundMethods('test-plugin')
        .registerShortcut(shortcut('test-plugin', 'rule-1', 'Mine'));
      service
        .createBoundMethods('other-plugin')
        .registerShortcut(shortcut('other-plugin', 'rule-1', 'Theirs'));

      expect(service.shortcuts().length).toBe(2);
    });

    it('unregisters a single shortcut of a plugin', () => {
      const bound = service.createBoundMethods('test-plugin');
      bound.registerShortcut(shortcut('test-plugin', 'rule-1', 'One'));
      bound.registerShortcut(shortcut('test-plugin', 'rule-2', 'Two'));

      bound.unregisterShortcut('rule-1');

      expect(service.shortcuts().map((s) => s.id)).toEqual(['rule-2']);
    });

    it('does not unregister the same id of another plugin', () => {
      service
        .createBoundMethods('test-plugin')
        .registerShortcut(shortcut('test-plugin', 'rule-1', 'Mine'));

      service.createBoundMethods('other-plugin').unregisterShortcut('rule-1');

      expect(service.shortcuts().length).toBe(1);
    });
  });

  describe('task context menu registrations', () => {
    const manifest = {
      id: 'test-plugin',
      name: 'Test Plugin',
    } as PluginManifest;
    const entry = {
      id: 'set-color',
      label: 'Set color',
      onClick: () => undefined,
    };

    it('binds the plugin identity when registering an entry', () => {
      service
        .createBoundMethods(manifest.id, manifest)
        .registerTaskContextMenuEntry(entry);

      expect(taskContextMenuRegistry.register).toHaveBeenCalledOnceWith(
        manifest.id,
        entry,
      );
    });

    it('removes task context menu entries during central plugin cleanup', () => {
      service.unregisterPluginHooks(manifest.id);

      expect(taskContextMenuRegistry.unregisterPlugin).toHaveBeenCalledOnceWith(
        manifest.id,
      );
    });
  });

  describe('issue provider key reservation (#8842)', () => {
    const definition = {
      getHeaders: () => ({}),
      searchIssues: async () => [],
      getById: async () => ({}),
      getIssueLink: () => '',
      issueDisplay: [],
      configFields: [],
    } as unknown as IssueProviderPluginDefinition;
    let registry: jasmine.SpyObj<PluginIssueProviderRegistryService>;

    const registerAs = (pluginPath: string, issueProviderKey: string): void => {
      const pluginService = TestBed.inject(
        PluginService,
      ) as jasmine.SpyObj<PluginService>;
      pluginService.getPluginPath.and.returnValue(pluginPath);
      const manifest = {
        id: 'test-plugin',
        name: 'Test Plugin',
        issueProvider: { issueProviderKey },
      } as PluginManifest;
      service.createBoundMethods(manifest.id, manifest).registerIssueProvider(definition);
    };

    beforeEach(() => {
      registry = TestBed.inject(
        PluginIssueProviderRegistryService,
      ) as jasmine.SpyObj<PluginIssueProviderRegistryService>;
    });

    it('rejects a custom key from an uploaded plugin', () => {
      for (const key of ['GITHUB', 'plugin:caldav-calendar-provider']) {
        expect(() => registerAs('uploaded://test-plugin', key)).toThrowError(
          /Plugin cannot register under/,
        );
      }
      expect(registry.register).not.toHaveBeenCalled();
    });

    it('lets a bundled plugin register under its migrated key', () => {
      registerAs('assets/bundled-plugins/github-issue-provider', 'GITHUB');

      expect(registry.register).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ issueProviderKey: 'GITHUB' }),
      );
    });

    it('rejects a built-in key even from a bundled plugin', () => {
      expect(() => registerAs('assets/bundled-plugins/test-plugin', 'JIRA')).toThrowError(
        /Plugin cannot register under/,
      );
    });
  });

  describe('reInitData', () => {
    it('should delegate to DataInitService.reInit', async () => {
      await service.reInitData();

      expect(dataInitService.reInit).toHaveBeenCalledTimes(1);
    });
  });
});

describe('PluginBridgeService - dispatchAction privacy (#7619)', () => {
  let service: PluginBridgeService;
  let store: MockStore;
  let translateService: jasmine.SpyObj<TranslateService>;
  let tagService: jasmine.SpyObj<TagService>;

  beforeEach(() => {
    translateService = jasmine.createSpyObj<TranslateService>('TranslateService', [
      'instant',
    ]);
    translateService.instant.and.returnValue('Action type is not allowed');
    const tagServiceSpy = jasmine.createSpyObj<TagService>('TagService', ['deleteTag']);
    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore({
          initialState: {
            tasks: {
              ids: ['task-1', 'task-2'],
              entities: {
                'task-1': { id: 'task-1' },
                'task-2': { id: 'task-2' },
              },
            },
            projects: {
              ids: ['project-1'],
              entities: { 'project-1': { id: 'project-1' } },
            },
            tag: {
              ids: ['tag-1'],
              entities: { 'tag-1': { id: 'tag-1' } },
            },
            globalConfig: { appFeatures: { isBoardsEnabled: true } },
            boards: {
              boardCfgs: [
                {
                  id: 'board-1',
                  title: 'Board',
                  cols: 1,
                  panels: [{ id: 'panel-1', title: 'Panel', taskIds: [] }],
                },
              ],
            },
          },
        }),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: {} },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: tagServiceSpy },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: translateService },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
    store = TestBed.inject(MockStore);
    tagService = TestBed.inject(TagService) as jasmine.SpyObj<TagService>;
    spyOn(store, 'dispatch');
    Log.clearLogHistory();
  });

  afterEach(() => Log.clearLogHistory());

  it('restricts board creation to the bound MCP plugin and rejects repeated snapshots', async () => {
    expect(service.createBoundMethods('other-plugin').createKanbanBoard).toBeUndefined();
    expect(
      (service as unknown as Record<string, unknown>)['createKanbanBoard'],
    ).toBeUndefined();
    const create = service.createBoundMethods('sp-mcp-bridge').createKanbanBoard!;
    const expected = [
      {
        id: 'board-1',
        title: 'Board',
        cols: 1,
        panels: [
          {
            id: 'panel-1',
            title: 'Panel',
            taskIds: [],
            includedTagIds: [],
            excludedTagIds: [],
            projectIds: undefined,
          },
        ],
      },
    ];
    const board = {
      id: 'new-board',
      title: 'New',
      cols: 2,
      panels: [
        {
          id: 'new-panel',
          title: 'Column',
          taskIds: [],
          includedTagIds: [],
          excludedTagIds: [],
          projectIds: [''],
          taskDoneState: 1,
          scheduledState: 1,
          backlogState: 1,
          isParentTasksOnly: false,
        },
      ],
    };
    const first = create(board, expected as never);
    const second = create(board, expected as never);
    await first;
    await expectAsync(second).toBeRejected();
    expect(store.dispatch).toHaveBeenCalledTimes(1);
    board.panels[0].title = 'mutated';
    const action = (store.dispatch as jasmine.Spy).calls.mostRecent().args[0];
    expect(action.board.panels[0].title).toBe('Column');
  });

  it('rejects stale snapshots without dispatching', async () => {
    const create = service.createBoundMethods('sp-mcp-bridge').createKanbanBoard!;
    await expectAsync(create({} as never, [])).toBeRejected();
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('allows retry after dispatch throws without changing state', async () => {
    store.setState({
      tasks: { ids: [], entities: {} },
      projects: { ids: [], entities: {} },
      tag: { ids: [], entities: {} },
      boards: { boardCfgs: [] },
      globalConfig: { appFeatures: { isBoardsEnabled: true } },
    });
    const create = service.createBoundMethods('sp-mcp-bridge').createKanbanBoard!;
    const board = {
      id: 'b',
      title: 'Board',
      cols: 2,
      panels: [
        {
          id: 'p',
          title: 'Panel',
          taskIds: [],
          includedTagIds: [],
          excludedTagIds: [],
          projectIds: [''],
          taskDoneState: 1,
          scheduledState: 1,
          backlogState: 1,
          isParentTasksOnly: false,
        },
      ],
    };
    (store.dispatch as jasmine.Spy).and.throwError('dispatch failed');
    await expectAsync(create(board, [])).toBeRejectedWithError('dispatch failed');
    (store.dispatch as jasmine.Spy).and.stub();
    await expectAsync(create(board, [])).toBeResolved();
    expect(store.dispatch).toHaveBeenCalledTimes(2);
  });

  it('refuses creation while Views is disabled', async () => {
    store.setState({
      tasks: { ids: [], entities: {} },
      projects: { ids: [], entities: {} },
      tag: { ids: [], entities: {} },
      boards: { boardCfgs: [] },
      globalConfig: { appFeatures: { isBoardsEnabled: false } },
    });
    const create = service.createBoundMethods('sp-mcp-bridge').createKanbanBoard!;
    await expectAsync(create({} as never, [])).toBeRejected();
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  // Exercises the REAL bridge (not a mock) — the wrapper PluginAPI fix is
  // bypassed if the bridge itself logs the action payload. See rule #9.
  it('does not write the dispatched action payload to the exportable log', () => {
    const SECRET = 'plugin-action-secret-abcdef-13579';
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({
      type: showAddTaskBar.type,
      secret: SECRET,
    });

    expect(Log.exportLogHistory()).not.toContain(SECRET);
  });

  it('still records the action type for diagnostics', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({ type: showAddTaskBar.type });

    expect(Log.exportLogHistory()).toContain(showAddTaskBar.type);
  });

  it('uses the English placeholder contract for rejected action types', () => {
    const bound = service.createBoundMethods('test-plugin');
    const type = '[Forbidden] Test Action';

    expect(() => bound.dispatchAction({ type })).toThrowError(
      'Action type is not allowed',
    );
    expect(translateService.instant).toHaveBeenCalledOnceWith(
      T.PLUGINS.ACTION_TYPE_NOT_ALLOWED,
      { type },
    );
  });

  it('rejects raw plugin global config actions', () => {
    const bound = service.createBoundMethods('test-plugin');

    expect(() =>
      bound.dispatchAction({
        type: '[Global Config] Update Global Config Section',
        sectionKey: 'misc',
        sectionCfg: { isDisableAnimations: true },
      }),
    ).toThrowError('Action type is not allowed');
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('rejects an accessor-backed action type before allowlist evaluation', () => {
    const bound = service.createBoundMethods('test-plugin');
    const action = Object.defineProperty({}, 'type', {
      enumerable: true,
      get: () => showAddTaskBar.type,
    }) as { type: string };

    expect(() => bound.dispatchAction(action)).toThrowError(
      'Invalid plugin action payload: type must be an own string data property',
    );
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('rejects proxy actions before dispatch', () => {
    const bound = service.createBoundMethods('test-plugin');
    const action = new Proxy(
      { type: showAddTaskBar.type },
      {
        get: (target, property, receiver) =>
          property === 'type'
            ? '[Global Config] Update Global Config Section'
            : Reflect.get(target, property, receiver),
      },
    );

    expect(() => bound.dispatchAction(action)).toThrowError(
      'Invalid plugin action payload: action must be cloneable',
    );
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('strips plugin-supplied meta from non-persistent allowed actions', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({
      type: showAddTaskBar.type,
      meta: {
        isPersistent: true,
        entityType: 'GLOBAL_CONFIG',
        entityId: 'misc',
        opType: 'Update',
      },
    });

    const dispatchSpy = store.dispatch as jasmine.Spy;
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const dispatchedAction = dispatchSpy.calls.mostRecent().args[0] as {
      type: string;
      meta?: unknown;
    };

    expect(dispatchedAction.type).toBe(showAddTaskBar.type);
    expect(dispatchedAction.meta).toBeUndefined();
  });

  it('routes deleteTag through TagService after validating the tag id', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({
      type: deleteTag.type,
      id: 'tag-1',
      meta: { isPersistent: false },
      extra: 'dropped',
    });

    expect(tagService.deleteTag).toHaveBeenCalledOnceWith('tag-1');
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('rejects deleteTag for an unknown tag before dispatch', () => {
    const bound = service.createBoundMethods('test-plugin');

    expect(() =>
      bound.dispatchAction({ type: deleteTag.type, id: 'missing-tag' }),
    ).toThrowError('Invalid delete tag action payload: unknown tag id');
    expect(tagService.deleteTag).not.toHaveBeenCalled();
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('normalizes board task order through the host action creator', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({
      type: updatePanelCfgTaskIds.type,
      panelId: 'panel-1',
      taskIds: ['task-2', 'task-1'],
      meta: { isPersistent: false },
      extra: 'dropped',
    });

    const dispatchSpy = store.dispatch as jasmine.Spy;
    const dispatchedAction = dispatchSpy.calls.mostRecent().args[0] as ReturnType<
      typeof updatePanelCfgTaskIds
    > & { extra?: unknown };
    expect(dispatchedAction.panelId).toBe('panel-1');
    expect(dispatchedAction.taskIds).toEqual(['task-2', 'task-1']);
    expect(dispatchedAction.meta.isPersistent).toBe(true);
    expect(dispatchedAction.meta.entityType).toBe('BOARD');
    expect(dispatchedAction.meta.entityId).toBe('panel-1');
    expect(dispatchedAction.extra).toBeUndefined();
  });

  [2, 101, 1000].forEach((boardCols) => {
    it(`accepts a board layout column count of ${boardCols}`, () => {
      const bound = service.createBoundMethods('test-plugin');
      bound.dispatchAction({
        type: updateBoard.type,
        id: 'board-1',
        updates: { panels: [], cols: 1, boardCols },
      });
      expect(store.dispatch).toHaveBeenCalledOnceWith(
        updateBoard({ id: 'board-1', updates: { panels: [], cols: 1, boardCols } }),
      );
    });
  });

  [101, 1000].forEach((cols) => {
    it(`accepts a native board layout with ${cols} columns`, () => {
      service.createBoundMethods('test-plugin').dispatchAction({
        type: updateBoard.type,
        id: 'board-1',
        updates: { panels: [], cols, boardCols: cols },
      });
      expect(store.dispatch).toHaveBeenCalledOnceWith(
        updateBoard({ id: 'board-1', updates: { panels: [], cols, boardCols: cols } }),
      );
    });
  });

  [
    null,
    undefined,
    0,
    -1,
    2.5,
    '2',
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    1001,
  ].forEach((cols) => {
    it(`rejects an invalid native layout column count: ${String(cols)}`, () => {
      expect(() =>
        service.createBoundMethods('test-plugin').dispatchAction({
          type: updateBoard.type,
          id: 'board-1',
          updates: { panels: [], cols },
        }),
      ).toThrowError('Invalid board update payload: invalid cols');
      expect(store.dispatch).not.toHaveBeenCalled();
    });
  });

  [
    null,
    undefined,
    0,
    1,
    2.5,
    '2',
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    1001,
  ].forEach((boardCols) => {
    it(`rejects an invalid board layout column count: ${String(boardCols)}`, () => {
      const bound = service.createBoundMethods('test-plugin');
      expect(() =>
        bound.dispatchAction({
          type: updateBoard.type,
          id: 'board-1',
          updates: { panels: [], cols: 1, boardCols },
        }),
      ).toThrowError('Invalid board update payload: invalid boardCols');
      expect(store.dispatch).not.toHaveBeenCalled();
    });
  });

  [
    {
      name: 'unknown panel',
      action: {
        type: updatePanelCfgTaskIds.type,
        panelId: 'missing-panel',
        taskIds: [],
      },
      error: 'Invalid board action payload: unknown panel id',
    },
    {
      name: 'non-array task ids',
      action: {
        type: updatePanelCfgTaskIds.type,
        panelId: 'panel-1',
        taskIds: 'task-1',
      },
      error: 'Invalid board action payload: taskIds must be an array',
    },
    {
      name: 'unknown task',
      action: {
        type: updatePanelCfgTaskIds.type,
        panelId: 'panel-1',
        taskIds: ['missing-task'],
      },
      error: 'Invalid board action payload: unknown task id',
    },
    {
      name: 'duplicate task',
      action: {
        type: updatePanelCfgTaskIds.type,
        panelId: 'panel-1',
        taskIds: ['task-1', 'task-1'],
      },
      error: 'Invalid board action payload: duplicate task id',
    },
    {
      name: 'sparse task ids',
      action: {
        type: updatePanelCfgTaskIds.type,
        panelId: 'panel-1',
        taskIds: new Array(1),
      },
      error: 'Invalid board action payload: taskIds contains sparse slots',
    },
    {
      name: 'oversized task ids',
      action: {
        type: updatePanelCfgTaskIds.type,
        panelId: 'panel-1',
        taskIds: Array.from({ length: 10_001 }, () => 'task-1'),
      },
      error: 'Invalid board action payload: taskIds is too large',
    },
  ].forEach(({ name, action, error }) => {
    it(`rejects malformed board task order before dispatch: ${name}`, () => {
      const bound = service.createBoundMethods('test-plugin');

      expect(() => bound.dispatchAction(action)).toThrowError(error);
      expect(store.dispatch).not.toHaveBeenCalled();
    });
  });

  it('normalizes plugin menu tree actions through host action creators', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({
      type: updateProjectTree.type,
      tree: [
        {
          id: 'folder-1',
          k: MenuTreeKind.FOLDER,
          name: 'Folder',
          children: [
            {
              id: 'nested-folder',
              k: MenuTreeKind.FOLDER,
              name: 'Nested',
              isExpanded: true,
              children: [
                {
                  id: 'project-1',
                  k: MenuTreeKind.PROJECT,
                  extra: 'dropped',
                },
              ],
            },
          ],
        },
      ],
      meta: { isPersistent: false },
    });

    const dispatchSpy = store.dispatch as jasmine.Spy;
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const dispatchedAction = dispatchSpy.calls.mostRecent().args[0] as ReturnType<
      typeof updateProjectTree
    >;

    expect(dispatchedAction.type).toBe(updateProjectTree.type);
    expect(dispatchedAction.meta?.isPersistent).toBe(true);
    expect(dispatchedAction.meta?.entityType).toBe('MENU_TREE');
    expect(dispatchedAction.meta?.entityId).toBe('projectTree');
    expect(dispatchedAction.tree).toEqual([
      {
        id: 'folder-1',
        k: MenuTreeKind.FOLDER,
        name: 'Folder',
        children: [
          {
            id: 'nested-folder',
            k: MenuTreeKind.FOLDER,
            name: 'Nested',
            isExpanded: true,
            children: [
              {
                id: 'project-1',
                k: MenuTreeKind.PROJECT,
              },
            ],
          },
        ],
      },
    ]);
  });

  it('normalizes plugin tag tree actions through host action creators', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({
      type: updateTagTree.type,
      tree: [
        {
          id: 'tag-folder',
          k: MenuTreeKind.FOLDER,
          name: 'Tags',
          children: [
            {
              id: 'nested-tag-folder',
              k: MenuTreeKind.FOLDER,
              name: 'Nested Tags',
              isExpanded: false,
              children: [
                {
                  id: 'tag-1',
                  k: MenuTreeKind.TAG,
                },
              ],
            },
          ],
        },
      ],
    });

    const dispatchSpy = store.dispatch as jasmine.Spy;
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const dispatchedAction = dispatchSpy.calls.mostRecent().args[0] as ReturnType<
      typeof updateTagTree
    >;

    expect(dispatchedAction.type).toBe(updateTagTree.type);
    expect(dispatchedAction.meta?.isPersistent).toBe(true);
    expect(dispatchedAction.meta?.entityType).toBe('MENU_TREE');
    expect(dispatchedAction.meta?.entityId).toBe('tagTree');
    expect(dispatchedAction.tree).toEqual([
      {
        id: 'tag-folder',
        k: MenuTreeKind.FOLDER,
        name: 'Tags',
        children: [
          {
            id: 'nested-tag-folder',
            k: MenuTreeKind.FOLDER,
            name: 'Nested Tags',
            isExpanded: false,
            children: [
              {
                id: 'tag-1',
                k: MenuTreeKind.TAG,
              },
            ],
          },
        ],
      },
    ]);
  });

  const buildTooDeepFolder = (depth: number): unknown => {
    let node: unknown = {
      id: `folder-${depth}`,
      k: MenuTreeKind.FOLDER,
      name: `Folder ${depth}`,
      children: [{ id: 'project-1', k: MenuTreeKind.PROJECT }],
    };
    for (let i = depth - 1; i >= 0; i--) {
      node = {
        id: `folder-${i}`,
        k: MenuTreeKind.FOLDER,
        name: `Folder ${i}`,
        children: [node],
      };
    }
    return node;
  };

  const sparseProjectTree: unknown[] = [];
  sparseProjectTree[1] = { id: 'project-1', k: MenuTreeKind.PROJECT };

  const sparseProjectFolderChildren: unknown[] = [];
  sparseProjectFolderChildren[1] = { id: 'project-1', k: MenuTreeKind.PROJECT };

  const malformedMenuTreeCases: {
    name: string;
    action: { type: string; [key: string]: unknown };
    error: string;
  }[] = [
    {
      name: 'non-array tree',
      action: { type: updateProjectTree.type, tree: {} },
      error: 'Invalid menu tree action payload: tree must be an array',
    },
    {
      name: 'non-object node',
      action: { type: updateProjectTree.type, tree: [null] },
      error: 'Invalid menu tree action payload: node must be an object',
    },
    {
      name: 'empty id',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: '', k: MenuTreeKind.PROJECT }],
      },
      error: 'Invalid menu tree action payload: node id must be a string',
    },
    {
      name: 'non-string id',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: 1, k: MenuTreeKind.PROJECT }],
      },
      error: 'Invalid menu tree action payload: node id must be a string',
    },
    {
      name: 'unknown project id',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: 'missing-project', k: MenuTreeKind.PROJECT }],
      },
      error: 'Invalid menu tree action payload: unknown project id',
    },
    {
      name: 'unknown tag id',
      action: {
        type: updateTagTree.type,
        tree: [{ id: 'missing-tag', k: MenuTreeKind.TAG }],
      },
      error: 'Invalid menu tree action payload: unknown tag id',
    },
    {
      name: 'duplicate project ref',
      action: {
        type: updateProjectTree.type,
        tree: [
          { id: 'project-1', k: MenuTreeKind.PROJECT },
          { id: 'project-1', k: MenuTreeKind.PROJECT },
        ],
      },
      error: 'Invalid menu tree action payload: duplicate node id',
    },
    {
      name: 'duplicate tag ref',
      action: {
        type: updateTagTree.type,
        tree: [
          { id: 'tag-1', k: MenuTreeKind.TAG },
          { id: 'tag-1', k: MenuTreeKind.TAG },
        ],
      },
      error: 'Invalid menu tree action payload: duplicate node id',
    },
    {
      name: 'duplicate folder id',
      action: {
        type: updateProjectTree.type,
        tree: [
          { id: 'folder-1', k: MenuTreeKind.FOLDER, name: 'One', children: [] },
          { id: 'folder-1', k: MenuTreeKind.FOLDER, name: 'Two', children: [] },
        ],
      },
      error: 'Invalid menu tree action payload: duplicate node id',
    },
    {
      name: 'folder and leaf id collision',
      action: {
        type: updateProjectTree.type,
        tree: [
          { id: 'project-1', k: MenuTreeKind.FOLDER, name: 'Folder', children: [] },
          { id: 'project-1', k: MenuTreeKind.PROJECT },
        ],
      },
      error: 'Invalid menu tree action payload: duplicate node id',
    },
    {
      name: 'tag node in project tree',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: 'tag-1', k: MenuTreeKind.TAG }],
      },
      error: 'Invalid menu tree action payload: tag node in project tree',
    },
    {
      name: 'project node in tag tree',
      action: {
        type: updateTagTree.type,
        tree: [{ id: 'project-1', k: MenuTreeKind.PROJECT }],
      },
      error: 'Invalid menu tree action payload: project node in tag tree',
    },
    {
      name: 'non-string folder name',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: 'folder-1', k: MenuTreeKind.FOLDER, name: 1, children: [] }],
      },
      error: 'Invalid menu tree action payload: folder name must be a string',
    },
    {
      name: 'missing folder children',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: 'folder-1', k: MenuTreeKind.FOLDER, name: 'Folder' }],
      },
      error: 'Invalid menu tree action payload: folder children must be an array',
    },
    {
      name: 'non-array folder children',
      action: {
        type: updateProjectTree.type,
        tree: [
          {
            id: 'folder-1',
            k: MenuTreeKind.FOLDER,
            name: 'Folder',
            children: {},
          },
        ],
      },
      error: 'Invalid menu tree action payload: folder children must be an array',
    },
    {
      name: 'non-boolean isExpanded',
      action: {
        type: updateProjectTree.type,
        tree: [
          {
            id: 'folder-1',
            k: MenuTreeKind.FOLDER,
            name: 'Folder',
            children: [],
            isExpanded: 'yes',
          },
        ],
      },
      error: 'Invalid menu tree action payload: folder isExpanded must be boolean',
    },
    {
      name: 'oversized id',
      action: {
        type: updateProjectTree.type,
        tree: [{ id: 'x'.repeat(513), k: MenuTreeKind.PROJECT }],
      },
      error: 'Invalid menu tree action payload: node id is too long',
    },
    {
      name: 'oversized folder name',
      action: {
        type: updateProjectTree.type,
        tree: [
          {
            id: 'folder-1',
            k: MenuTreeKind.FOLDER,
            name: 'x'.repeat(513),
            children: [],
          },
        ],
      },
      error: 'Invalid menu tree action payload: folder name is too long',
    },
    {
      name: 'oversized aggregate strings',
      action: {
        type: updateProjectTree.type,
        tree: Array.from({ length: 1000 }, (_, i) => ({
          id: `folder-${i}`,
          k: MenuTreeKind.FOLDER,
          name: 'x'.repeat(101),
          children: [],
        })),
      },
      error: 'Invalid menu tree action payload: tree strings are too large',
    },
    {
      name: 'sparse top-level tree',
      action: {
        type: updateProjectTree.type,
        tree: sparseProjectTree,
      },
      error: 'Invalid menu tree action payload: tree contains sparse slots',
    },
    {
      name: 'sparse folder children',
      action: {
        type: updateProjectTree.type,
        tree: [
          {
            id: 'folder-1',
            k: MenuTreeKind.FOLDER,
            name: 'Folder',
            children: sparseProjectFolderChildren,
          },
        ],
      },
      error: 'Invalid menu tree action payload: tree contains sparse slots',
    },
    {
      name: 'too deep tree',
      action: { type: updateProjectTree.type, tree: [buildTooDeepFolder(21)] },
      error: 'Invalid menu tree action payload: tree is too deep',
    },
    {
      name: 'too large tree',
      action: {
        type: updateProjectTree.type,
        tree: Array.from({ length: 1001 }, (_, i) => ({
          id: `folder-${i}`,
          k: MenuTreeKind.FOLDER,
          name: `Folder ${i}`,
          children: [],
        })),
      },
      error: 'Invalid menu tree action payload: tree is too large',
    },
    {
      name: 'nested tree exceeding the global node limit',
      action: {
        type: updateProjectTree.type,
        tree: [
          {
            id: 'root-folder',
            k: MenuTreeKind.FOLDER,
            name: 'Root',
            children: Array.from({ length: 999 }, (_, i) => ({
              id: `nested-folder-${i}`,
              k: MenuTreeKind.FOLDER,
              name: `Nested ${i}`,
              children: [],
            })),
          },
          ...Array.from({ length: 999 }, (_, i) => ({
            id: `sibling-folder-${i}`,
            k: MenuTreeKind.FOLDER,
            name: `Sibling ${i}`,
            children: [],
          })),
        ],
      },
      error: 'Invalid menu tree action payload: tree is too large',
    },
    {
      name: 'sparse oversized tree',
      action: { type: updateProjectTree.type, tree: new Array(1001) },
      error: 'Invalid menu tree action payload: tree is too large',
    },
  ];

  malformedMenuTreeCases.forEach(({ name, action, error }) => {
    it(`rejects malformed plugin menu tree actions before dispatch: ${name}`, () => {
      const bound = service.createBoundMethods('test-plugin');

      expect(() => bound.dispatchAction(action)).toThrowError(error);
      expect(store.dispatch).not.toHaveBeenCalled();
    });
  });
  it('lets a plugin open its own panel', () => {
    const bound = service.createBoundMethods('test-plugin');

    bound.dispatchAction({ type: showPluginPanel.type, pluginId: 'test-plugin' });

    expect(store.dispatch).toHaveBeenCalledOnceWith(showPluginPanel('test-plugin'));
  });

  it("refuses to open another plugin's panel", () => {
    const bound = service.createBoundMethods('test-plugin');

    expect(() =>
      bound.dispatchAction({ type: showPluginPanel.type, pluginId: 'other-plugin' }),
    ).toThrowError('Action type is not allowed');
    expect(store.dispatch).not.toHaveBeenCalled();
  });
});

describe('PluginBridgeService - iframe task selection methods', () => {
  const focusedTask = {
    ...DEFAULT_TASK,
    id: 'focused-task',
    title: 'Focused Task',
    projectId: 'INBOX_PROJECT',
  };
  const selectedTask: TaskWithSubTasks = {
    ...DEFAULT_TASK,
    id: 'selected-task',
    title: 'Selected Task',
    projectId: 'INBOX_PROJECT',
    subTasks: [],
  };

  let service: PluginBridgeService;
  let taskService: jasmine.SpyObj<TaskService>;
  let taskEl: HTMLElement | null = null;
  let activeElementStubbed = false;

  // getFocusedTask() reads the DOM, so a focused <task> has to actually exist.
  // activeElement is stubbed rather than set via el.focus() — headless Chrome
  // only updates it when the test iframe has window focus, which is not
  // guaranteed inside a large suite (same pattern as task-shortcut.service.spec).
  const focusTaskEl = (taskId: string): void => {
    taskEl = document.createElement('task');
    taskEl.setAttribute('data-task-id', taskId);
    document.body.appendChild(taskEl);
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get: () => taskEl,
    });
    activeElementStubbed = true;
  };

  afterEach(() => {
    taskEl?.remove();
    taskEl = null;
    if (activeElementStubbed) {
      delete (document as unknown as { activeElement?: unknown }).activeElement;
      activeElementStubbed = false;
    }
  });

  beforeEach(() => {
    taskService = jasmine.createSpyObj<TaskService>('TaskService', ['getByIdOnce$'], {
      allTasks$: of([]),
      selectedTask$: of(selectedTask),
    });
    taskService.getByIdOnce$.and.returnValue(of(focusedTask));

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: taskService },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: {} },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
  });

  it('exposes selected and focused task readers on iframe bound methods', async () => {
    focusTaskEl(focusedTask.id);
    const bound = service.createBoundMethods('iframe-plugin');

    const selectedResult = await bound.getSelectedTask();
    const selectedTaskWithoutSubTasks = Object.fromEntries(
      Object.entries(selectedTask).filter(([key]) => key !== 'subTasks'),
    ) as typeof selectedResult;
    expect(selectedResult).toEqual(selectedTaskWithoutSubTasks);
    expect((selectedResult as { subTasks?: unknown } | null)?.subTasks).toBeUndefined();
    await expectAsync(bound.getFocusedTask()).toBeResolvedTo(focusedTask);
    expect(taskService.getByIdOnce$).toHaveBeenCalledOnceWith(focusedTask.id);
  });

  it('returns null for stale focused task ids', async () => {
    focusTaskEl(focusedTask.id);
    taskService.getByIdOnce$.and.returnValue(
      of(undefined as unknown as TaskWithSubTasks),
    );
    const bound = service.createBoundMethods('iframe-plugin');

    await expectAsync(bound.getFocusedTask()).toBeResolvedTo(null);
    expect(taskService.getByIdOnce$).toHaveBeenCalledOnceWith(focusedTask.id);
  });

  // Focus tracking can keep pointing at a task that no longer holds focus after
  // a view change; acting on it would mutate the wrong task (#8851).
  it('returns null when no task row is focused', async () => {
    const bound = service.createBoundMethods('iframe-plugin');

    await expectAsync(bound.getFocusedTask()).toBeResolvedTo(null);
    expect(taskService.getByIdOnce$).not.toHaveBeenCalled();
  });
});

// #9946: deleteTask is the one live entry point that can hand an unknown id to
// TaskService.remove(). The selector used to answer with a truthy id-less stub,
// so this guard did nothing and the delete wiped every top-level task.
describe('PluginBridgeService - task deletion', () => {
  let service: PluginBridgeService;
  let taskService: jasmine.SpyObj<TaskService>;
  let archiveService: jasmine.SpyObj<TaskArchiveService>;
  let store: MockStore;

  beforeEach(() => {
    // Other suites override these shared selectors; test their real projectors here.
    selectTaskFeatureState.clearResult();
    selectTaskByIdWithSubTaskData.clearResult();
    taskService = jasmine.createSpyObj<TaskService>('TaskService', ['remove'], {
      allTasks$: of([]),
      selectedTask$: of(null),
    });
    archiveService = jasmine.createSpyObj<TaskArchiveService>('TaskArchiveService', [
      'load',
    ]);

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: taskService },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: archiveService },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: { instant: () => 'Task not found' } },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
    store = TestBed.inject(MockStore);
  });

  it('deleteTask throws for an unknown id and removes nothing', async () => {
    store.setState({ tasks: { ids: [], entities: {} } });

    await expectAsync(service.deleteTask('NO_SUCH_TASK')).toBeRejected();
    expect(taskService.remove).not.toHaveBeenCalled();
  });

  describe('deleteTaskIfUnchanged', () => {
    const task: Task = {
      ...DEFAULT_TASK,
      id: 'guarded',
      title: 'Fixture',
      projectId: 'p',
      created: 1,
    };
    const archive: TaskArchive = {
      ids: ['z', 'a'],
      entities: { a: { ...task, id: 'a' }, z: { ...task, id: 'z' } },
    };
    const snapshot: PluginAppState = {
      tasks: { [task.id]: task },
      projects: {
        p: {
          id: 'p',
          title: 'P',
          theme: {},
          isArchived: false,
          taskIds: [task.id],
          backlogTaskIds: [],
          noteIds: [],
          advancedCfg: {},
        },
      },
      tags: {},
      notes: {},
      taskRepeatCfgs: {
        r: {
          id: 'r',
          projectId: 'p',
          title: 'Repeat',
          tagIds: [],
          isPaused: false,
          repeatCycle: 'DAILY',
          repeatEvery: 1,
          skipOverdue: true,
          repeatFromCompletionDate: true,
          repeatUntilDay: '2027-01-01',
        },
      },
      simpleCounters: {},
      globalConfig: { unhashed: true },
      menuTree: { projectTree: [{ id: 'p', k: 'p' }], tagTree: [] },
      boards: { boardCfgs: [], contractVersion: 20 },
    };
    // Captured at the guarded host call of MCP Bridge 2.3.0-kanban20.2 on this fixture.
    const nativeHash = '221e0effb93bffb645551077f713c359b4e1632685c477b802912ad809923f2b';
    const setTasks = (tasks: Task[], currentTaskId: string | null = null): void =>
      store.setState({
        tasks: {
          ids: tasks.map((t) => t.id),
          entities: Object.fromEntries(tasks.map((t) => [t.id, t])),
          currentTaskId,
        },
      });

    beforeEach(() => {
      setTasks([task]);
      archiveService.load.and.resolveTo(archive);
      spyOn(service, 'getAppState').and.resolveTo(snapshot);
    });

    it('accepts the plugin snapshot and dispatches once even if removal changes the store', async () => {
      taskService.remove.and.callFake(() => setTasks([]));
      await service.deleteTaskIfUnchanged(task.id, nativeHash);
      expect(taskService.remove).toHaveBeenCalledOnceWith({ ...task, subTasks: [] });
    });

    it('rejects a stale hash without dispatching', async () => {
      await expectAsync(
        service.deleteTaskIfUnchanged(task.id, 'a'.repeat(64)),
      ).toBeRejectedWithError(/hash mismatch/);
      expect(taskService.remove).not.toHaveBeenCalled();
    });

    it('rejects a new store revision while waiting, even with the same projected hash', async () => {
      let releaseArchive!: (archive: TaskArchive) => void;
      archiveService.load.and.returnValue(
        new Promise<TaskArchive>((resolve) => {
          releaseArchive = resolve;
        }),
      );
      const pending = service.deleteTaskIfUnchanged(task.id, nativeHash);
      setTasks([task]);
      releaseArchive(archive);
      await expectAsync(pending).toBeRejectedWithError(/State changed/);
      expect(taskService.remove).not.toHaveBeenCalled();
    });

    for (const { name, tasks, current } of [
      { name: 'unknown', tasks: [] },
      { name: 'completed', tasks: [{ ...task, isDone: true }] },
      { name: 'subtask', tasks: [{ ...task, parentId: 'parent' }] },
      {
        name: 'parent',
        tasks: [
          { ...task, subTaskIds: ['child'] },
          { ...task, id: 'child', parentId: task.id },
        ],
      },
      { name: 'current', tasks: [task], current: task.id },
    ]) {
      it('refuses a ' + name + ' task even with a matching projected hash', async () => {
        setTasks(tasks, current);
        await expectAsync(
          service.deleteTaskIfUnchanged(task.id, nativeHash),
        ).toBeRejectedWithError(/inactive, open leaf/);
        expect(taskService.remove).not.toHaveBeenCalled();
      });
    }

    for (const ids of [[task.id], []]) {
      it('refuses an archived task with ' + ids.length + ' index entries', async () => {
        archiveService.load.and.resolveTo({ ids, entities: { [task.id]: task } });
        await expectAsync(
          service.deleteTaskIfUnchanged(task.id, nativeHash),
        ).toBeRejectedWithError(/Archived task/);
        expect(taskService.remove).not.toHaveBeenCalled();
      });
    }

    it('refuses an unreadable or inconsistent archive', async () => {
      archiveService.load.and.rejectWith(new Error('unreadable'));
      await expectAsync(
        service.deleteTaskIfUnchanged(task.id, nativeHash),
      ).toBeRejectedWithError(/unreadable/);
      archiveService.load.and.resolveTo({ ids: ['missing'], entities: {} });
      await expectAsync(
        service.deleteTaskIfUnchanged(task.id, nativeHash),
      ).toBeRejectedWithError(/Archive index/);
      expect(taskService.remove).not.toHaveBeenCalled();
    });

    it('refuses malformed input before reading anything', async () => {
      for (const [id, hash] of [
        [task.id + '\n', nativeHash],
        [task.id, nativeHash.toUpperCase()],
      ]) {
        await expectAsync(service.deleteTaskIfUnchanged(id, hash)).toBeRejectedWithError(
          /Invalid guarded/,
        );
      }
      expect(archiveService.load).not.toHaveBeenCalled();
      expect(taskService.remove).not.toHaveBeenCalled();
    });
  });
});

describe('PluginBridgeService - request()', () => {
  let service: PluginBridgeService;
  let pluginHttpService: jasmine.SpyObj<PluginHttpService>;
  let requestSpy: jasmine.Spy;

  beforeEach(() => {
    requestSpy = jasmine.createSpy('request').and.resolveTo({ ok: true });
    pluginHttpService = jasmine.createSpyObj<PluginHttpService>('PluginHttpService', [
      'createHttpHelper',
    ]);
    pluginHttpService.createHttpHelper.and.returnValue({
      request: requestSpy,
    } as any);

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: {} },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: {} },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: pluginHttpService },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
  });

  const boundFor = (
    allowedHosts?: string[],
    permissions: string[] = ['http'],
  ): { request: <T>(url: string, options?: unknown) => Promise<T> } =>
    service.createBoundMethods('test-plugin', {
      allowedHosts,
      permissions,
    } as any) as any;

  it('routes generic host HTTP requests through PluginHttpService without host auth injection', async () => {
    const bound = boundFor(['example.test']);
    const options = {
      method: 'POST',
      headers: { Authorization: 'Bearer plugin-token' },
      body: { hours: '1.50' },
      timeout: 15000,
    };

    const result = await bound.request<{ ok: boolean }>(
      'https://example.test/timesheet/entries.json',
      options,
    );

    expect(result).toEqual({ ok: true });
    expect(pluginHttpService.createHttpHelper).toHaveBeenCalledTimes(1);
    const getHeaders = pluginHttpService.createHttpHelper.calls.mostRecent().args[0] as
      | (() => Record<string, string>)
      | (() => Promise<Record<string, string>>);
    await expectAsync(Promise.resolve(getHeaders())).toBeResolvedTo({});
    expect(requestSpy).toHaveBeenCalledOnceWith(
      'POST',
      'https://example.test/timesheet/entries.json',
      { hours: '1.50' },
      {
        params: undefined,
        headers: { Authorization: 'Bearer plugin-token' },
        timeout: 15000,
        responseType: undefined,
      },
    );
  });

  it('is fail-closed: rejects when the plugin lacks the "http" permission', async () => {
    // Host is declared, but the http capability is not granted -> blocked before
    // the host check (network egress is an explicit, opt-in capability).
    const bound = boundFor(['example.test'], []);
    await expectAsync(bound.request('https://example.test/x')).toBeRejectedWithError(
      /does not declare the "http" permission/,
    );
    expect(pluginHttpService.createHttpHelper).not.toHaveBeenCalled();
  });

  it('rejects a request to a host not in the manifest allowedHosts', async () => {
    const bound = boundFor(['example.test']);
    await expectAsync(bound.request('https://evil.test/steal')).toBeRejectedWithError(
      /not in the plugin's declared allowedHosts/,
    );
    expect(pluginHttpService.createHttpHelper).not.toHaveBeenCalled();
  });

  it('is fail-closed: rejects when the plugin declares no allowedHosts', async () => {
    const bound = boundFor(undefined);
    await expectAsync(bound.request('https://example.test/x')).toBeRejectedWithError(
      /declares no "allowedHosts"/,
    );
    expect(pluginHttpService.createHttpHelper).not.toHaveBeenCalled();
  });

  it('is fail-closed: rejects when allowedHosts is empty', async () => {
    const bound = boundFor([]);
    await expectAsync(bound.request('https://example.test/x')).toBeRejectedWithError(
      /declares no "allowedHosts"/,
    );
    expect(pluginHttpService.createHttpHelper).not.toHaveBeenCalled();
  });

  it('matches hosts case-insensitively and tolerates a trailing dot', async () => {
    const bound = boundFor(['Example.Test']);
    await bound.request('https://example.test./x');
    expect(requestSpy).toHaveBeenCalled();
  });

  it('resolves the real host from userinfo tricks (blocks https://allowed@evil)', async () => {
    const bound = boundFor(['example.test']);
    await expectAsync(
      bound.request('https://example.test@evil.test/x'),
    ).toBeRejectedWithError(/"evil\.test" is blocked/);
    expect(pluginHttpService.createHttpHelper).not.toHaveBeenCalled();
  });
});

describe('PluginBridgeService - openDialog', () => {
  let service: PluginBridgeService;
  let matDialog: jasmine.SpyObj<MatDialog>;

  beforeEach(() => {
    matDialog = jasmine.createSpyObj('MatDialog', ['open']);

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: matDialog },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: {} },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: {} },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
  });

  it('resolves with the dialog close result', async () => {
    matDialog.open.and.returnValue({
      afterClosed: () => of('Confirm'),
    } as unknown as MatDialogRef<PluginDialogComponent>);

    const dialogCfg = {
      htmlContent: '<p>Continue?</p>',
      buttons: [{ label: 'Confirm' }],
    };

    const result = await service.openDialog(dialogCfg);

    expect(result).toBe('Confirm');
    expect(matDialog.open).toHaveBeenCalledOnceWith(
      PluginDialogComponent,
      jasmine.objectContaining({
        data: dialogCfg,
        restoreFocus: true,
        disableClose: false,
        closeOnNavigation: false,
      }),
    );
    // Plugin dialogs follow the touch-aware default (no keyboard on touch).
    // An explicit `autoFocus: undefined` would also override the default.
    expect(Object.keys(matDialog.open.calls.mostRecent().args[1] ?? {})).not.toContain(
      'autoFocus',
    );
  });

  it('resolves with undefined when the dialog is dismissed', async () => {
    matDialog.open.and.returnValue({
      afterClosed: () => of(undefined),
    } as unknown as MatDialogRef<PluginDialogComponent>);

    const result = await service.openDialog({
      htmlContent: '<p>Continue?</p>',
    });

    expect(result).toBeUndefined();
  });
});

describe('PluginBridgeService - nodeExecution grant tokens', () => {
  let service: PluginBridgeService;
  let originalElectronApi: typeof window.ea | undefined;
  let pluginExecNodeScriptSpy: jasmine.Spy;
  let clearConsentSpy: jasmine.Spy;
  let consumePluginNodeExecutionApiSpy: jasmine.Spy;

  beforeEach(() => {
    originalElectronApi = window.ea;
    pluginExecNodeScriptSpy = jasmine.createSpy('pluginExecNodeScript');
    clearConsentSpy = jasmine.createSpy('clearConsent').and.resolveTo(undefined);
    consumePluginNodeExecutionApiSpy = jasmine
      .createSpy('consumePluginNodeExecutionApi')
      .and.returnValue({
        requestGrant: jasmine.createSpy('requestGrant'),
        executeScript: pluginExecNodeScriptSpy,
        revokeGrant: jasmine.createSpy('revokeGrant'),
        clearConsent: clearConsentSpy,
      });
    window.ea = {
      ...(window.ea ?? {}),
      consumePluginNodeExecutionApi: consumePluginNodeExecutionApiSpy,
    } as typeof window.ea;

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: {} },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        {
          provide: TranslateService,
          useValue: { instant: (key: string): string => key },
        },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
  });

  afterEach(() => {
    window.ea = originalElectronApi as typeof window.ea;
  });

  it('stores and revokes nodeExecution grant tokens internally', () => {
    expect(consumePluginNodeExecutionApiSpy).toHaveBeenCalledTimes(1);

    service.setNodeExecutionGrantToken('node-plugin', 'token-1');

    expect(service.hasNodeExecutionGrantToken('node-plugin')).toBeTrue();
    expect(service.getNodeExecutionGrantToken('node-plugin')).toBe('token-1');
    expect(service.revokeNodeExecutionGrantToken('node-plugin')).toBe('token-1');
    expect(service.hasNodeExecutionGrantToken('node-plugin')).toBeFalse();
  });

  it('clearNodeExecutionConsent drops the local token and asks main to clear consent', async () => {
    service.setNodeExecutionGrantToken('node-plugin', 'token-1');
    expect(service.hasNodeExecutionGrantToken('node-plugin')).toBeTrue();

    await service.clearNodeExecutionConsent('node-plugin');

    expect(service.hasNodeExecutionGrantToken('node-plugin')).toBeFalse();
    expect(clearConsentSpy).toHaveBeenCalledOnceWith('node-plugin');
  });

  it('does not call Electron node execution in a web runtime', async () => {
    service.setNodeExecutionGrantToken('node-plugin', 'token-1');
    const bound = service.createBoundMethods('node-plugin', {
      id: 'node-plugin',
      name: 'Node Plugin',
      manifestVersion: 1,
      version: '1.0.0',
      minSupVersion: '1.0.0',
      permissions: ['nodeExecution'],
      hooks: [],
    });

    const result = await bound.executeNodeScript({ script: 'return true' });

    expect(result).toEqual({
      success: false,
      error: T.PLUGINS.NODE_ONLY_DESKTOP,
    });
    expect(pluginExecNodeScriptSpy).not.toHaveBeenCalled();
  });

  it('passes the stored grant token to Electron node execution', async () => {
    const runtime = service as unknown as { _isElectronRuntime: () => boolean };
    spyOn(runtime, '_isElectronRuntime').and.returnValue(true);
    const request = { script: 'return 42' };
    const electronResult = { success: true, result: 42 };
    pluginExecNodeScriptSpy.and.resolveTo(electronResult);
    service.setNodeExecutionGrantToken('node-plugin', 'token-1');
    const bound = service.createBoundMethods('node-plugin', {
      id: 'node-plugin',
      name: 'Node Plugin',
      manifestVersion: 1,
      version: '1.0.0',
      minSupVersion: '1.0.0',
      permissions: ['nodeExecution'],
      hooks: [],
    });

    await expectAsync(bound.executeNodeScript(request)).toBeResolvedTo(electronResult);
    expect(pluginExecNodeScriptSpy).toHaveBeenCalledOnceWith(
      'node-plugin',
      'token-1',
      request,
    );
  });
});

describe('PluginBridgeService - getAppState credential redaction', () => {
  let service: PluginBridgeService;
  let store: MockStore;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: {} },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: { getCurrentLang: () => 'ru' } },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
        {
          provide: ViewCriteriaContextService,
          useValue: {
            ctx: () => ({ todayStr: '2026-11-17', startOfNextDayDiffMs: 7_200_000 }),
          },
        },
        { provide: DateAdapter, useValue: { getFirstDayOfWeek: () => 1 } },
        { provide: DateService, useValue: { todayStr: () => '2026-11-17' } },
        {
          provide: MenuTreeService,
          useValue: { buildTagListInTreeOrder: (tags: Tag[]) => [...tags].reverse() },
        },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
    store = TestBed.inject(MockStore);
  });

  it('exposes the actual board semantics and detached capabilities and tag order', async () => {
    store.setState({
      tasks: { entities: {}, ids: [] },
      projects: { entities: {}, ids: [] },
      tag: {
        entities: {
          first: { id: 'first' },
          TODAY: { id: 'TODAY' },
          last: { id: 'last' },
        },
        ids: ['first', 'TODAY', 'last'],
      },
      note: { entities: {}, ids: [] },
      taskRepeatCfg: { entities: {}, ids: [] },
      simpleCounter: { entities: {}, ids: [] },
      globalConfig: {},
      menuTree: { projectTree: [], tagTree: [] },
      boards: {
        boardCfgs: [
          {
            id: 'existing-large-board',
            title: 'Existing',
            cols: 1001,
            boardCols: 1001,
            panels: [],
          },
        ],
      },
    });
    const snapshot = await service.getAppState();
    expect(snapshot.boards.contractVersion).toBe(20);
    expect(snapshot.boards.boardCfgs[0].cols).toBe(1001);
    expect(snapshot.boards.boardCfgs[0].boardCols).toBe(1001);
    expect(snapshot.boards.capabilities?.updateBoardFields).toEqual([
      'panels',
      'cols',
      'boardCols',
    ]);
    expect(snapshot.boards.semanticContext).toEqual({
      todayStr: '2026-11-17',
      startOfNextDayDiffMs: 7_200_000,
      firstDayOfWeek: 1,
      language: new Intl.Collator('ru', {
        sensitivity: 'base',
        numeric: true,
      }).resolvedOptions().locale,
      tagOrderIds: ['last', 'first'],
    });
    const mutableContext = snapshot.boards.semanticContext as unknown as {
      tagOrderIds: string[];
    };
    mutableContext.tagOrderIds.push('plugin-only');
    const mutableCapabilities = snapshot.boards.capabilities as {
      updateBoardFields: string[];
    };
    mutableCapabilities.updateBoardFields.length = 0;
    expect((await service.getAppState()).boards.semanticContext?.tagOrderIds).toEqual([
      'last',
      'first',
    ]);
    expect((await service.getAppState()).boards.capabilities?.updateBoardFields).toEqual([
      'panels',
      'cols',
      'boardCols',
    ]);
  });

  it('drops sync, misc.unsplashApiKey, and project.issueIntegrationCfgs', async () => {
    store.setState({
      tasks: { entities: {}, ids: [] },
      projects: {
        entities: {
          'p-1': {
            id: 'p-1',
            title: 'Work',
            issueIntegrationCfgs: {
              JIRA: { password: 'JIRA-PWD' },
              GITLAB: { token: 'GITLAB-TOKEN' },
            },
          },
        },
        ids: ['p-1'],
      },
      tag: { entities: {}, ids: [] },
      note: { entities: {}, ids: [], todayOrder: [] },
      taskRepeatCfg: { entities: {}, ids: [] },
      simpleCounter: { entities: {}, ids: [] },
      globalConfig: {
        misc: { isDarkMode: false, unsplashApiKey: 'UNSPLASH-KEY' },
        sync: {
          encryptKey: 'ENCRYPT-KEY',
          webDav: { password: 'WEBDAV-PWD' },
        },
      },
      menuTree: { projectTree: [], tagTree: [] },
      boards: { boardCfgs: [{ id: 'board-1', title: 'Board', cols: 1, panels: [] }] },
    });

    const snapshot = await service.getAppState();
    const json = JSON.stringify(snapshot);

    // Sentinels from the seeded credential surfaces must not appear anywhere.
    expect(json).not.toContain('JIRA-PWD');
    expect(json).not.toContain('GITLAB-TOKEN');
    expect(json).not.toContain('UNSPLASH-KEY');
    expect(json).not.toContain('ENCRYPT-KEY');
    expect(json).not.toContain('WEBDAV-PWD');

    expect(snapshot.globalConfig.sync).toBeUndefined();
    expect((snapshot.globalConfig.misc as Record<string, unknown>).unsplashApiKey).toBe(
      undefined,
    );
    expect(
      (snapshot.projects['p-1'] as Record<string, unknown>).issueIntegrationCfgs,
    ).toBe(undefined);

    // Non-sensitive data still flows through.
    expect(snapshot.projects['p-1'].title).toBe('Work');
    expect((snapshot.globalConfig.misc as Record<string, unknown>).isDarkMode).toBe(
      false,
    );
    expect(snapshot.boards.boardCfgs).toEqual([
      { id: 'board-1', title: 'Board', cols: 1, panels: [] },
    ]);
  });

  it('detaches state and reports the effective pause without changing a series', async () => {
    const taskTagIds = ['tag-1'];
    const tagTaskIds = ['task-1'];
    const repeatTagIds = ['tag-1'];
    const counterCountOnDay = { '2026-07-12': 3 };
    const miscNested = { enabled: true };
    const taskEntities = {
      'task-1': { ...DEFAULT_TASK, id: 'task-1', tagIds: taskTagIds },
    };
    const tagEntities = {
      'tag-1': { id: 'tag-1', title: 'Tag', taskIds: tagTaskIds },
    };
    const noteEntities = {
      'note-1': { id: 'note-1', content: 'Note', projectId: null },
    };
    const repeatEntities = {
      'repeat-1': {
        id: 'repeat-1',
        projectId: null,
        title: 'Repeat',
        tagIds: repeatTagIds,
        isPaused: true,
        resumeOnDay: '2026-11-17',
        repeatCycle: 'DAILY',
        repeatEvery: 1,
      },
    };
    const simpleCounterEntities = {
      'counter-1': {
        id: 'counter-1',
        title: 'Counter',
        type: SimpleCounterType.ClickCounter,
        isEnabled: true,
        countOnDay: counterCountOnDay,
      },
    };
    const globalConfig = { misc: { nested: miscNested } };
    store.setState({
      tasks: { entities: taskEntities, ids: ['task-1'] },
      projects: { entities: {}, ids: [] },
      tag: { entities: tagEntities, ids: ['tag-1'] },
      note: { entities: noteEntities, ids: ['note-1'], todayOrder: [] },
      taskRepeatCfg: { entities: repeatEntities, ids: ['repeat-1'] },
      simpleCounter: { entities: simpleCounterEntities, ids: ['counter-1'] },
      globalConfig,
      menuTree: { projectTree: [], tagTree: [] },
      boards: { boardCfgs: [] },
    });

    const snapshot = await service.getAppState();

    expect(Object.is(snapshot.tasks, taskEntities)).toBe(false);
    expect(Object.is(snapshot.tasks['task-1'].tagIds, taskTagIds)).toBe(false);
    expect(Object.is(snapshot.tags, tagEntities)).toBe(false);
    expect(Object.is(snapshot.tags['tag-1'].taskIds, tagTaskIds)).toBe(false);
    expect(Object.is(snapshot.notes, noteEntities)).toBe(false);
    expect(Object.is(snapshot.taskRepeatCfgs, repeatEntities)).toBe(false);
    expect(snapshot.taskRepeatCfgs['repeat-1'].isPaused).toBe(false);
    expect(repeatEntities['repeat-1'].isPaused).toBe(true);
    expect(Object.is(snapshot.taskRepeatCfgs['repeat-1'].tagIds, repeatTagIds)).toBe(
      false,
    );
    expect(
      Object.is(snapshot.simpleCounters['counter-1'].countOnDay, counterCountOnDay),
    ).toBe(false);
    expect(
      Object.is((snapshot.globalConfig.misc as { nested: object }).nested, miscNested),
    ).toBe(false);
  });

  it('returns a cloned menu tree snapshot', async () => {
    const projectTree = [
      {
        id: 'folder-1',
        k: MenuTreeKind.FOLDER,
        name: 'Folder',
        isExpanded: true,
        children: [
          {
            id: 'nested-project-folder',
            k: MenuTreeKind.FOLDER,
            name: 'Nested Project Folder',
            children: [
              {
                id: 'p-1',
                k: MenuTreeKind.PROJECT,
              },
            ],
          },
        ],
      },
    ];
    const tagTree = [
      {
        id: 'tag-folder',
        k: MenuTreeKind.FOLDER,
        name: 'Tag Folder',
        children: [
          {
            id: 'nested-tag-folder',
            k: MenuTreeKind.FOLDER,
            name: 'Nested Tag Folder',
            children: [
              {
                id: 't-1',
                k: MenuTreeKind.TAG,
              },
            ],
          },
        ],
      },
    ];
    store.setState({
      tasks: { entities: {}, ids: [] },
      projects: { entities: {}, ids: [] },
      tag: { entities: {}, ids: [] },
      note: { entities: {}, ids: [], todayOrder: [] },
      taskRepeatCfg: { entities: {}, ids: [] },
      simpleCounter: { entities: {}, ids: [] },
      globalConfig: {},
      menuTree: { projectTree, tagTree },
      boards: { boardCfgs: [] },
    });

    const snapshot = await service.getAppState();

    expect(snapshot.menuTree).toEqual({
      projectTree: [
        {
          id: 'folder-1',
          k: 'f',
          name: 'Folder',
          isExpanded: true,
          children: [
            {
              id: 'nested-project-folder',
              k: 'f',
              name: 'Nested Project Folder',
              children: [{ id: 'p-1', k: 'p' }],
            },
          ],
        },
      ],
      tagTree: [
        {
          id: 'tag-folder',
          k: 'f',
          name: 'Tag Folder',
          children: [
            {
              id: 'nested-tag-folder',
              k: 'f',
              name: 'Nested Tag Folder',
              children: [{ id: 't-1', k: 't' }],
            },
          ],
        },
      ],
    });
    expect(Object.is(snapshot.menuTree?.projectTree, projectTree)).toBe(false);
    expect(Object.is(snapshot.menuTree?.tagTree, tagTree)).toBe(false);

    const folder = snapshot.menuTree?.projectTree[0];
    expect(folder?.k).toBe(MenuTreeKind.FOLDER);
    if (folder?.k === MenuTreeKind.FOLDER) {
      expect(Object.is(folder.children, projectTree[0].children)).toBe(false);
      const nestedFolder = folder.children[0];
      if (nestedFolder?.k === MenuTreeKind.FOLDER) {
        expect(
          Object.is(nestedFolder.children, projectTree[0].children[0].children),
        ).toBe(false);
      }
    }

    const tagFolder = snapshot.menuTree?.tagTree[0];
    expect(tagFolder?.k).toBe(MenuTreeKind.FOLDER);
    if (tagFolder?.k === MenuTreeKind.FOLDER) {
      expect(Object.is(tagFolder.children, tagTree[0].children)).toBe(false);
      const nestedTagFolder = tagFolder.children[0];
      if (nestedTagFolder?.k === MenuTreeKind.FOLDER) {
        expect(Object.is(nestedTagFolder.children, tagTree[0].children[0].children)).toBe(
          false,
        );
      }
    }
  });

  it('returns a deeply cloned boards snapshot', async () => {
    const boardCfgs = [
      {
        id: 'board-1',
        title: 'Board',
        cols: 1,
        boardCols: 3,
        panels: [
          {
            id: 'panel-1',
            title: 'Panel',
            taskIds: ['task-1'],
            includedTagIds: ['tag-1'],
            excludedTagIds: ['tag-2'],
            projectIds: ['project-1'],
            dueState: 'thisWeek',
            deadlineState: 'today',
            estimateRule: '1800000',
            timeSpentRule: 'none',
            priorityRule: '3',
            isUntagged: false,
            sortKey: 'deadline',
            taskDoneState: 1,
            scheduledState: 1,
            isParentTasksOnly: false,
          },
        ],
      },
    ];
    store.setState({
      tasks: { entities: {}, ids: [] },
      projects: { entities: {}, ids: [] },
      tag: { entities: {}, ids: [] },
      note: { entities: {}, ids: [], todayOrder: [] },
      taskRepeatCfg: { entities: {}, ids: [] },
      simpleCounter: { entities: {}, ids: [] },
      globalConfig: {},
      menuTree: { projectTree: [], tagTree: [] },
      boards: { boardCfgs },
    });

    const snapshot = await service.getAppState();
    const panel = snapshot.boards.boardCfgs[0].panels[0];

    expect(snapshot.boards.boardCfgs).toEqual(boardCfgs);
    expect(Object.is(snapshot.boards.boardCfgs, boardCfgs)).toBe(false);
    expect(Object.is(snapshot.boards.boardCfgs[0], boardCfgs[0])).toBe(false);
    expect(Object.is(snapshot.boards.boardCfgs[0].panels, boardCfgs[0].panels)).toBe(
      false,
    );
    expect(Object.is(panel, boardCfgs[0].panels[0])).toBe(false);
    expect(Object.is(panel.taskIds, boardCfgs[0].panels[0].taskIds)).toBe(false);
    expect(Object.is(panel.includedTagIds, boardCfgs[0].panels[0].includedTagIds)).toBe(
      false,
    );
    expect(Object.is(panel.excludedTagIds, boardCfgs[0].panels[0].excludedTagIds)).toBe(
      false,
    );
    expect(Object.is(panel.projectIds, boardCfgs[0].panels[0].projectIds)).toBe(false);
  });
});

describe('PluginBridgeService - deleteProject', () => {
  let service: PluginBridgeService;
  let projectServiceSpy: jasmine.SpyObj<ProjectService>;

  const mockProject = { id: 'project-1', title: 'Work' } as Project;

  beforeEach(() => {
    projectServiceSpy = jasmine.createSpyObj('ProjectService', [
      'getByIdOnce$',
      'remove',
    ]);
    projectServiceSpy.getByIdOnce$.and.returnValue(of(mockProject));
    projectServiceSpy.remove.and.resolveTo();

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: {} },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        { provide: ProjectService, useValue: projectServiceSpy },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        {
          provide: TranslateService,
          useValue: { instant: (key: string): string => key },
        },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
  });

  it('deletes via ProjectService so the cascade stays in one place', async () => {
    await service.deleteProject('project-1', ['deleteProject']);

    expect(projectServiceSpy.remove).toHaveBeenCalledOnceWith(mockProject);
  });

  it('refuses to delete the Inbox', async () => {
    await expectAsync(
      service.deleteProject(INBOX_PROJECT.id, ['deleteProject']),
    ).toBeRejectedWithError(T.PLUGINS.CANNOT_DELETE_INBOX);

    expect(projectServiceSpy.remove).not.toHaveBeenCalled();
  });

  it('throws for an unknown project instead of removing nothing silently', async () => {
    projectServiceSpy.getByIdOnce$.and.returnValue(of(undefined as unknown as Project));

    await expectAsync(
      service.deleteProject('does-not-exist', ['deleteProject']),
    ).toBeRejectedWithError(T.PLUGINS.PROJECT_NOT_FOUND);

    expect(projectServiceSpy.remove).not.toHaveBeenCalled();
  });

  it('rejects a plugin that does not declare the deleteProject permission', async () => {
    await expectAsync(service.deleteProject('project-1')).toBeRejectedWithError(
      /does not declare the "deleteProject" permission/,
    );

    expect(projectServiceSpy.remove).not.toHaveBeenCalled();
  });

  it('passes the manifest permissions through the bound method', async () => {
    const granted = service.createBoundMethods('plugin-a', {
      permissions: ['deleteProject'],
    } as PluginManifest);
    await granted.deleteProject('project-1');

    expect(projectServiceSpy.remove).toHaveBeenCalledOnceWith(mockProject);

    // Same call shape, manifest without the capability: the bridge must still refuse,
    // which is what keeps iframe plugins (routed through boundMethods) gated.
    const ungranted = service.createBoundMethods('plugin-b', {
      permissions: [],
    } as unknown as PluginManifest);

    await expectAsync(ungranted.deleteProject('project-1')).toBeRejectedWithError(
      /does not declare the "deleteProject" permission/,
    );
  });
});

// #10489: a plugin move must take the same path as a UI move, so a recurring
// task's repeat config and other instances follow it to the new project.
describe('PluginBridgeService - updateTask() with a new projectId', () => {
  let service: PluginBridgeService;
  let taskService: jasmine.SpyObj<TaskService>;
  let taskArchiveOrchestrator: jasmine.SpyObj<TaskArchiveOrchestratorService>;
  let repeatCfgService: jasmine.SpyObj<TaskRepeatCfgService>;
  let dialogOpen: jasmine.Spy;
  let store: MockStore;
  const instance = (id: string): TaskWithSubTasks =>
    ({
      ...DEFAULT_TASK,
      id,
      projectId: 'p1',
      repeatCfgId: 'cfg',
      subTasks: [],
    }) as TaskWithSubTasks;
  const task = instance('t1');
  const otherInstance = instance('t2');

  beforeEach(() => {
    taskService = jasmine.createSpyObj<TaskService>(
      'TaskService',
      ['moveToProject', 'update', 'getTasksWithSubTasksByRepeatCfgId$'],
      { allTasks$: of([]), selectedTask$: of(null) },
    );
    taskArchiveOrchestrator = jasmine.createSpyObj('TaskArchiveOrchestratorService', [
      'getArchiveTasksForRepeatCfgId',
      'updateArchiveTasks',
    ]);
    taskService.getTasksWithSubTasksByRepeatCfgId$.and.returnValue(
      of([task, otherInstance]),
    );
    taskArchiveOrchestrator.getArchiveTasksForRepeatCfgId.and.resolveTo([]);
    repeatCfgService = jasmine.createSpyObj<TaskRepeatCfgService>(
      'TaskRepeatCfgService',
      ['getTaskRepeatCfgByIdAllowUndefined$', 'updateTaskRepeatCfg'],
    );
    repeatCfgService.getTaskRepeatCfgByIdAllowUndefined$.and.returnValue(
      of({ id: 'cfg' } as TaskRepeatCfg),
    );
    dialogOpen = jasmine.createSpy('open');

    TestBed.configureTestingModule({
      providers: [
        PluginBridgeService,
        provideMockStore(),
        { provide: SnackService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: MatDialog, useValue: { open: dialogOpen } },
        { provide: PluginHooksService, useValue: {} },
        { provide: TaskService, useValue: taskService },
        { provide: TaskArchiveOrchestratorService, useValue: taskArchiveOrchestrator },
        { provide: TaskRepeatCfgService, useValue: repeatCfgService },
        { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
        {
          provide: ProjectService,
          useValue: { list$: of([{ id: 'p2' }]), getByIdOnce$: () => of({ id: 'p2' }) },
        },
        { provide: TagService, useValue: {} },
        { provide: PluginUserPersistenceService, useValue: {} },
        { provide: PluginConfigService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: TranslateService, useValue: { instant: (key: string) => key } },
        { provide: SyncWrapperService, useValue: {} },
        { provide: GlobalThemeService, useValue: {} },
        { provide: PluginIssueProviderRegistryService, useValue: {} },
        { provide: IssueSyncAdapterRegistryService, useValue: {} },
        { provide: PluginHttpService, useValue: {} },
        { provide: DataInitService, useValue: {} },
      ],
    });

    service = TestBed.inject(PluginBridgeService);
    store = TestBed.inject(MockStore);
    store.overrideSelector(selectTaskByIdWithSubTaskData, task);
  });

  it('moves through TaskMoveToProjectService without a confirmation', async () => {
    const moveSpy = spyOn(
      TestBed.inject(TaskMoveToProjectService),
      'moveToProject',
    ).and.callThrough();

    await service.updateTask('t1', { projectId: 'p2' });

    expect(moveSpy).toHaveBeenCalledOnceWith(task, 'p2', { isSkipConfirm: true });
    expect(dialogOpen).not.toHaveBeenCalled();
    expect(repeatCfgService.updateTaskRepeatCfg).toHaveBeenCalledOnceWith('cfg', {
      projectId: 'p2',
    });
    expect(taskService.moveToProject).toHaveBeenCalledWith(task, 'p2');
    expect(taskService.moveToProject).toHaveBeenCalledWith(otherInstance, 'p2');
  });
});
