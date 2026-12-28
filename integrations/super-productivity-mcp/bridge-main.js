// MCP Bridge Plugin for Super Productivity — HTTP IPC edition

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const BRIDGE_PORT_START = 27833;
const BRIDGE_PORT_END   = 27841; // exclusive
const KANBAN_CONTRACT = Object.freeze({
  contractVersion: 20,
  projectSortVersion: 1,
  createBoardVersion: 1,
  pluginVersion: '2.3.0-kanban20.4',
});

const KANBAN_FILTER_FIELDS = Object.freeze(['includedTagIds', 'excludedTagIds', 'includedTagsMatch', 'excludedTagsMatch', 'projectIds', 'taskDoneState', 'scheduledState', 'backlogState', 'isParentTasksOnly', 'dueState', 'deadlineState', 'estimateRule', 'timeSpentRule', 'priorityRule', 'isUntagged', 'sortBy', 'sortKey', 'sortDir']);

function canonicalJson(input) {
  return JSON.stringify(input, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}

async function sha256Json(input) {
  if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is unavailable');
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(input)));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
}

class MCPBridgePlugin {
  constructor() {
    this.bridgeUrl = null;  // set by setupBridgeConnection()
    this.commandWatchInterval = null;
    this.lastNoCommandsLog = 0;
    this.isInitialized = false;

    this.config = {
      commandCheckIntervalMs: 2000,
      logLevel: 'info',
    };

    this.stats = {
      commandsProcessed: 0,
      lastCommandTime: null,
      errors: 0,
      startTime: Date.now()
    };

    this.connectionState = 'connecting';
    this._backoffMs = 2000;
    this._backoffStart = null;
    this._retryTimeout = null;
    this._consecutivePollErrors = 0;

    this.logSeq = 0;
    this.logBuffer = [];
  }

  // ── HTTP helpers ─────────────────────────────────────────────────────────

  async _get(path) {
    if (!this.bridgeUrl) throw new Error('Bridge not connected');
    const res = await fetch(`${this.bridgeUrl}${path}`);
    if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
    return res.json();
  }

  async _post(path, body) {
    if (!this.bridgeUrl) throw new Error('Bridge not connected');
    const res = await fetch(`${this.bridgeUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`POST ${path} → ${res.status}`);
    return res.json();
  }

  // ── Reconnect state machine ───────────────────────────────────────────────

  _connectWithBackoff(isReconnect = false) {
    this._backoffStart = this._backoffStart || Date.now();
    if (!isReconnect) {
      this._backoffStart = Date.now();
      this._backoffMs = 2000;
    }
    this._attemptConnect(isReconnect);
  }

  async _attemptConnect(isReconnect) {
    this.connectionState = isReconnect ? 'reconnecting' : 'connecting';
    const label = isReconnect ? '⚠️ Reconnecting' : 'Connecting';
    this.updateUI({ status: { type: this.connectionState, message: `${label}…` } });

    // Try last-known port first when reconnecting
    const portsToTry = [];
    if (isReconnect && this.bridgeUrl) {
      try {
        const lastPort = parseInt(new URL(this.bridgeUrl).port);
        portsToTry.push(lastPort);
      } catch (_) {}
    }
    for (let p = BRIDGE_PORT_START; p < BRIDGE_PORT_END; p++) {
      if (!portsToTry.includes(p)) portsToTry.push(p);
    }

    for (const port of portsToTry) {
      try {
        const url = `http://localhost:${port}`;
        const res = await fetch(`${url}/status`);
        if (res.ok) {
          const data = await res.json();
          if (data.status === 'ok') {
            await this._onConnected(url);
            return;
          }
        }
      } catch (_) {}
    }
    this._scheduleRetry(isReconnect);
  }

  _scheduleRetry(isReconnect) {
    const elapsed = Date.now() - (this._backoffStart || Date.now());
    if (elapsed >= 5 * 60 * 1000) {
      this.connectionState = 'failed';
      this.updateUI({
        status: { type: 'failed', message: '❌ Bridge not found — click Reconnect' }
      });
      return;
    }
    const delay = this._backoffMs;
    this._backoffMs = Math.min(this._backoffMs * 2, 30000);
    const label = isReconnect ? '⚠️ Reconnecting' : 'Connecting';
    this.updateUI({
      status: {
        type: this.connectionState,
        message: `${label}… retry in ${Math.round(delay / 1000)}s`
      }
    });
    if (this._retryTimeout) clearTimeout(this._retryTimeout);
    this._retryTimeout = setTimeout(() => this._attemptConnect(isReconnect), delay);
  }

  async _onConnected(url) {
    this.bridgeUrl = url;
    this.connectionState = 'connected';
    this._backoffMs = 2000;
    this._backoffStart = null;
    this._consecutivePollErrors = 0;
    if (this._retryTimeout) {
      clearTimeout(this._retryTimeout);
      this._retryTimeout = null;
    }
    await this.loadConfig();
    this.startCommandProcessing();
    this.isInitialized = true;
    const port = new URL(url).port;
    await this.log(`Bridge connected on port ${port}`, 'info');
    this.updateUI({
      status: { type: 'connected', message: '✅ Connected and ready' },
      config: { pollingFrequency: Math.floor(this.config.commandCheckIntervalMs / 1000) }
    });
  }

  _onConnectionLost() {
    if (this.commandWatchInterval) {
      clearInterval(this.commandWatchInterval);
      this.commandWatchInterval = null;
    }
    this.isInitialized = false;
    this._consecutivePollErrors = 0;
    this.log('Connection lost — starting reconnect loop', 'warn');
    this._connectWithBackoff(true);
  }

  manualReconnect() {
    if (this._retryTimeout) clearTimeout(this._retryTimeout);
    this._retryTimeout = null;
    this._backoffMs = 2000;
    this._backoffStart = null;
    this._connectWithBackoff(true);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async init() {
    await this.log('MCP Bridge initializing…', 'info');
    this.registerUI();
    this.registerHooks();
    this._connectWithBackoff(false);
  }

  async loadConfig() {
    try {
      const cfg = await this._get('/config');
      this.config.commandCheckIntervalMs = cfg.commandCheckIntervalMs || 2000;
      this.config.logLevel = cfg.logLevel || 'info';
    } catch (e) {
      await this.log(`Config load failed (using defaults): ${e.message}`, 'warn');
    }
  }

  async saveConfig() {
    try {
      await this._post('/config', {
        commandCheckIntervalMs: this.config.commandCheckIntervalMs,
        logLevel: this.config.logLevel,
      });
    } catch (e) {
      await this.log(`Config save failed: ${e.message}`, 'warn');
    }
  }

  // ── Command polling ───────────────────────────────────────────────────────

  startCommandProcessing() {
    if (this.commandWatchInterval) clearInterval(this.commandWatchInterval);
    this.commandWatchInterval = setInterval(
      () => this.processNewCommands(),
      this.config.commandCheckIntervalMs
    );
  }

  async processNewCommands() {
    try {
      const commands = await this._get('/commands');
      this._consecutivePollErrors = 0;
      if (!Array.isArray(commands) || commands.length === 0) return;
      await this.log(`Processing ${commands.length} command(s)`, 'debug');
      for (const command of commands) {
        try {
          await this.executeCommand(command);
        } catch (error) {
          await this.log(`Command ${command.action} failed: ${error.message}`, 'error');
        }
      }
    } catch (error) {
      await this.log(`Poll error: ${error.message}`, 'error');
      this.stats.errors++;
      this._consecutivePollErrors++;
      if (this._consecutivePollErrors >= 3) {
        await this.log('3 consecutive poll failures — reconnecting', 'warn');
        this._onConnectionLost();
      }
    }
  }

  async writeCommandResponse(commandId, response) {
    try {
      await this._post(`/response/${commandId}`, response);
    } catch (e) {
      await this.log(`Response write failed: ${e.message}`, 'error');
    }
  }

  // ── Native menuTree helpers ───────────────────────────────────────────────

  get MENU_TREE_LIMITS() {
    return {
      maxDepth: 20,
      maxNodes: 1000,
      maxStringLength: 512,
      maxTotalStringChars: 100000,
    };
  }

  _cloneTree(tree) {
    return JSON.parse(JSON.stringify(tree || []));
  }

  _hashTree(tree) {
    const text = JSON.stringify(tree || []);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  _createId(prefix = 'mcp-folder') {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  _treeKey(treeKind) {
    if (treeKind === 'project') return 'projectTree';
    if (treeKind === 'tag') return 'tagTree';
    throw new Error(`Unknown menu tree kind: ${treeKind}`);
  }

  _itemKind(treeKind) {
    return treeKind === 'project' ? 'p' : 't';
  }

  _updateActionType(treeKind) {
    return treeKind === 'project'
      ? '[MenuTree] Update Project Tree'
      : '[MenuTree] Update Tag Tree';
  }

  async _getMenuTreeState() {
    const appState = await PluginAPI.getAppState();
    if (
      !appState ||
      !appState.menuTree ||
      !Array.isArray(appState.menuTree.projectTree) ||
      !Array.isArray(appState.menuTree.tagTree)
    ) {
      throw new Error(
        'This Super Productivity build does not expose menuTree through PluginAPI.getAppState(). Apply the SP PluginAPI menuTree patch and reinstall this plugin.'
      );
    }
    return appState;
  }

  _findFolder(tree, folderId) {
    for (const node of tree) {
      if (node.k === 'f') {
        if (node.id === folderId) return node;
        const nested = this._findFolder(node.children || [], folderId);
        if (nested) return nested;
      }
    }
    return null;
  }

  _insertNode(tree, node, parentFolderId, position = 'end') {
    if (!['start', 'end'].includes(position)) {
      throw new Error('menuTree insert position must be start or end');
    }
    const target = parentFolderId ? this._findFolder(tree, parentFolderId) : { children: tree };
    if (!target) {
      throw new Error(`Target folder not found: ${parentFolderId}`);
    }
    if (!Array.isArray(target.children)) target.children = [];
    if (target.k === 'f') target.isExpanded = true;
    if (position === 'start') target.children.unshift(node);
    else target.children.push(node);
  }

  _removeItemNode(tree, itemKind, itemId) {
    let removed = false;
    for (let i = tree.length - 1; i >= 0; i--) {
      const node = tree[i];
      if (node.k === itemKind && node.id === itemId) {
        tree.splice(i, 1);
        removed = true;
      } else if (node.k === 'f' && Array.isArray(node.children)) {
        removed = this._removeItemNode(node.children, itemKind, itemId) || removed;
      }
    }
    return removed;
  }

  _containsItemNode(tree, itemKind, itemId) {
    for (const node of tree || []) {
      if (node.k === itemKind && node.id === itemId) return true;
      if (node.k === 'f' && this._containsItemNode(node.children || [], itemKind, itemId)) {
        return true;
      }
    }
    return false;
  }

  _validateMenuTree(tree, treeKind, appState) {
    if (!Array.isArray(tree)) throw new Error('menuTree value must be an array');
    const expectedItemKind = this._itemKind(treeKind);
    const entities = treeKind === 'project' ? appState.projects || {} : appState.tags || {};
    const limits = this.MENU_TREE_LIMITS;
    const seenNodeIds = new Set();
    let nodeCount = 0;
    let totalStringChars = 0;

    const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
    const validateStringSize = (value, label) => {
      if (value.length > limits.maxStringLength) {
        throw new Error(`${label} is too long`);
      }
      totalStringChars += value.length;
      if (totalStringChars > limits.maxTotalStringChars) {
        throw new Error('menuTree strings are too large');
      }
    };

    const walkArray = (nodes, depth) => {
      if (!Array.isArray(nodes)) throw new Error('menuTree value must be an array');
      if (nodeCount + nodes.length > limits.maxNodes) {
        throw new Error('menuTree is too large');
      }

      const normalized = [];
      for (let i = 0; i < nodes.length; i++) {
        if (!hasOwn(nodes, i)) throw new Error('menuTree contains sparse slots');
        nodeCount++;
        normalized.push(walkNode(nodes[i], depth));
      }
      return normalized;
    };

    const walkNode = (node, depth) => {
      if (depth > limits.maxDepth) throw new Error('menuTree is too deep');
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        throw new Error('Invalid menuTree node');
      }
      if (!node.id || typeof node.id !== 'string') throw new Error('menuTree node id is required');
      validateStringSize(node.id, 'menuTree node id');
      if (seenNodeIds.has(node.id)) throw new Error(`Duplicate menuTree node id: ${node.id}`);
      seenNodeIds.add(node.id);

      if (node.k === 'f') {
        if (typeof node.name !== 'string' || !node.name.trim()) {
          throw new Error(`Folder ${node.id} needs a non-empty name`);
        }
        validateStringSize(node.name, 'folder name');
        if (!Array.isArray(node.children)) {
          throw new Error(`Folder ${node.id} children must be an array`);
        }
        if (node.isExpanded !== undefined && typeof node.isExpanded !== 'boolean') {
          throw new Error(`Folder ${node.id} isExpanded must be boolean`);
        }
        const folder = {
          id: node.id,
          k: 'f',
          name: node.name,
          children: walkArray(node.children, depth + 1),
        };
        if (node.isExpanded !== undefined) folder.isExpanded = node.isExpanded;
        return folder;
      }

      if (node.k === expectedItemKind) {
        if (!entities[node.id]) {
          throw new Error(`${treeKind} menuTree references unknown ${treeKind} id: ${node.id}`);
        }
        return { id: node.id, k: expectedItemKind };
      }

      throw new Error(`Invalid node kind '${node.k}' for ${treeKind} menuTree`);
    };

    return walkArray(tree, 0);
  }

  async getMenuTree(command = {}) {
    const appState = await this._getMenuTreeState();
    const tree = command.tree || 'both';
    const result = {};
    if (tree === 'both' || tree === 'project') {
      result.projectTree = appState.menuTree.projectTree;
      result.projectTreeHash = this._hashTree(appState.menuTree.projectTree);
    }
    if (tree === 'both' || tree === 'tag') {
      result.tagTree = appState.menuTree.tagTree;
      result.tagTreeHash = this._hashTree(appState.menuTree.tagTree);
    }
    if (command.includeEntities) {
      result.projects = appState.projects;
      result.tags = appState.tags;
    }
    return result;
  }

  async setMenuTree(treeKind, tree, command = {}) {
    const appState = await this._getMenuTreeState();
    const nextTree = this._validateMenuTree(this._cloneTree(tree), treeKind, appState);
    const currentTree = appState.menuTree[this._treeKey(treeKind)];
    const currentHash = this._hashTree(currentTree);
    if (command.expectedCurrentHash && command.expectedCurrentHash !== currentHash) {
      throw new Error(
        `Current ${treeKind} tree hash mismatch: expected ${command.expectedCurrentHash}, got ${currentHash}`
      );
    }

    const dryRun = command.dryRun !== false;
    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error(`expectedCurrentHash is required for live ${treeKind} menuTree writes`);
    }

    const nextHash = this._hashTree(nextTree);
    let readbackHash = null;
    let verified = dryRun;
    if (!dryRun) {
      PluginAPI.dispatchAction({
        type: this._updateActionType(treeKind),
        tree: nextTree,
      });
      const readbackState = await this._getMenuTreeState();
      readbackHash = this._hashTree(readbackState.menuTree[this._treeKey(treeKind)]);
      verified = readbackHash === nextHash;
    }

    const response = {
      treeKind,
      dryRun,
      updated: !dryRun,
      verified,
      previousHash: currentHash,
      nextHash,
    };
    if (readbackHash) response.readbackHash = readbackHash;
    if (command.returnTree !== false) response[this._treeKey(treeKind)] = nextTree;
    return response;
  }

  async createMenuFolder(command) {
    const treeKind = command.tree || 'project';
    const name = String(command.name || '').trim();
    if (!name) throw new Error('Folder name is required');
    const appState = await this._getMenuTreeState();
    const treeKey = this._treeKey(treeKind);
    const nextTree = this._cloneTree(appState.menuTree[treeKey]);
    const folder = {
      id: command.folderId || this._createId(`${treeKind}-folder`),
      k: 'f',
      name,
      children: [],
      isExpanded: true,
    };
    this._insertNode(nextTree, folder, command.parentFolderId || null, command.position || 'end');
    const result = await this.setMenuTree(treeKind, nextTree, {
      ...command,
      dryRun: command.dryRun,
      expectedCurrentHash: command.expectedCurrentHash,
    });
    return { folderId: folder.id, ...result };
  }

  async moveMenuTreeItem(command) {
    const treeKind = command.tree || 'project';
    const itemKind = this._itemKind(treeKind);
    const itemId = command.itemId;
    if (!itemId) throw new Error('itemId is required');
    const appState = await this._getMenuTreeState();
    const entities = treeKind === 'project' ? appState.projects || {} : appState.tags || {};
    if (!entities[itemId]) throw new Error(`Unknown ${treeKind} id: ${itemId}`);

    const treeKey = this._treeKey(treeKind);
    const nextTree = this._cloneTree(appState.menuTree[treeKey]);
    const removed = this._removeItemNode(nextTree, itemKind, itemId);
    if (!removed && command.createMissingNode === false) {
      throw new Error(`${treeKind} node is not present in menuTree: ${itemId}`);
    }
    this._insertNode(
      nextTree,
      { k: itemKind, id: itemId },
      command.targetFolderId || null,
      command.position || 'end'
    );
    return this.setMenuTree(treeKind, nextTree, {
      ...command,
      dryRun: command.dryRun,
      expectedCurrentHash: command.expectedCurrentHash,
    });
  }

  // ── Native project backlog helpers ───────────────────────────────────────

  _projectBacklogState(project) {
    return {
      projectId: project.id,
      isEnableBacklog: project.isEnableBacklog === true,
      taskIds: Array.isArray(project.taskIds) ? [...project.taskIds] : [],
      backlogTaskIds: Array.isArray(project.backlogTaskIds) ? [...project.backlogTaskIds] : [],
    };
  }

  _hashProjectBacklogState(state) {
    return this._hashTree({
      isEnableBacklog: state.isEnableBacklog === true,
      taskIds: state.taskIds || [],
      backlogTaskIds: state.backlogTaskIds || [],
    });
  }

  _findProject(projects, projectId) {
    const project = projects.find(p => p.id === projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    return project;
  }

  _projectsFromAppState(appState) {
    const projects = appState && appState.projects;
    if (Array.isArray(projects)) return projects.filter(Boolean);
    if (!projects || typeof projects !== 'object') return [];
    return Object.values(projects).filter(Boolean);
  }

  _allProjectsIncludingArchived(activeProjects, appState) {
    if (!Array.isArray(activeProjects)) {
      throw new Error('PluginAPI.getAllProjects() did not return an array');
    }
    const byId = new Map();
    this._projectsFromAppState(appState).forEach(project => {
      if (project && project.id) byId.set(project.id, project);
    });
    activeProjects.forEach(project => {
      if (project && project.id) byId.set(project.id, project);
    });
    return [...byId.values()];
  }

  _findTask(tasks, taskId) {
    const task = tasks.find(t => t.id === taskId);
    if (!task) throw new Error(`Task not found in open task list: ${taskId}`);
    return task;
  }

  _isSubtask(task, tasks) {
    if (task.parentId) return true;
    return tasks.some(t => Array.isArray(t.subTaskIds) && t.subTaskIds.includes(task.id));
  }

  _insertTaskId(list, taskId, position = 'top') {
    if (!['top', 'bottom'].includes(position)) {
      throw new Error('backlog position must be top or bottom');
    }
    const cleaned = list.filter(id => id !== taskId);
    return position === 'top' ? [taskId, ...cleaned] : [...cleaned, taskId];
  }

  async _getBacklogMoveContext(command) {
    const taskId = command.taskId;
    if (!taskId) throw new Error('taskId is required');

    const [projects, tasks] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
    ]);
    if (!Array.isArray(projects)) throw new Error('PluginAPI.getAllProjects() did not return an array');
    if (!Array.isArray(tasks)) throw new Error('PluginAPI.getTasks() did not return an array');

    const task = this._findTask(tasks, taskId);
    if (this._isSubtask(task, tasks)) {
      throw new Error('Project backlog moves support top-level tasks only');
    }

    const projectId = command.projectId || task.projectId;
    if (!projectId) throw new Error('projectId is required when the task has no projectId');
    if (task.projectId && task.projectId !== projectId) {
      throw new Error(`Task ${taskId} belongs to project ${task.projectId}, not ${projectId}`);
    }

    const project = this._findProject(projects, projectId);
    return { task, project, current: this._projectBacklogState(project) };
  }

  async _applyProjectBacklogState(project, current, next, command) {
    const dryRun = command.dryRun !== false;
    const previousHash = this._hashProjectBacklogState(current);
    const nextHash = this._hashProjectBacklogState(next);
    const changed = previousHash !== nextHash;

    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error('expectedCurrentHash is required for live project backlog writes');
    }
    if (!dryRun && command.expectedCurrentHash !== previousHash) {
      throw new Error(
        `Current project backlog hash mismatch: expected ${command.expectedCurrentHash}, got ${previousHash}`
      );
    }

    const response = {
      dryRun,
      updated: false,
      verified: dryRun || !changed,
      projectId: project.id,
      taskId: command.taskId || null,
      previousHash,
      nextHash,
      previous: current,
      next,
    };

    if (dryRun || !changed) {
      if (command.returnProject !== false) {
        response.project = {
          ...project,
          isEnableBacklog: next.isEnableBacklog,
          taskIds: next.taskIds,
          backlogTaskIds: next.backlogTaskIds,
        };
      }
      return response;
    }

    await PluginAPI.updateProject(project.id, {
      isEnableBacklog: next.isEnableBacklog,
      taskIds: next.taskIds,
      backlogTaskIds: next.backlogTaskIds,
    });

    const readbackProjects = await PluginAPI.getAllProjects();
    const readbackProject = this._findProject(readbackProjects, project.id);
    const readback = this._projectBacklogState(readbackProject);
    const readbackHash = this._hashProjectBacklogState(readback);
    response.updated = true;
    response.verified = readbackHash === nextHash;
    response.readbackHash = readbackHash;
    response.readback = readback;
    if (command.returnProject !== false) response.project = readbackProject;
    return response;
  }

  async enableProjectBacklog(command = {}) {
    const projectId = command.projectId;
    if (!projectId) throw new Error('projectId is required');
    const projects = await PluginAPI.getAllProjects();
    if (!Array.isArray(projects)) throw new Error('PluginAPI.getAllProjects() did not return an array');
    const project = this._findProject(projects, projectId);
    const current = this._projectBacklogState(project);
    const next = {
      ...current,
      isEnableBacklog: true,
    };
    return this._applyProjectBacklogState(project, current, next, command);
  }

  async moveTaskToBacklog(command = {}) {
    const { task, project, current } = await this._getBacklogMoveContext(command);
    const alreadyBacklog = current.backlogTaskIds.includes(task.id);
    const active = current.taskIds.includes(task.id);

    if (!current.isEnableBacklog && command.enableBacklogIfNeeded !== true) {
      throw new Error(`Project backlog is disabled for ${project.id}; enable it first or pass enableBacklogIfNeeded=true`);
    }
    if (alreadyBacklog && !active) {
      return this._applyProjectBacklogState(project, current, current, command);
    }
    if (!active) {
      throw new Error(`Task ${task.id} is not in project taskIds for ${project.id}`);
    }

    const next = {
      projectId: project.id,
      isEnableBacklog: current.isEnableBacklog || command.enableBacklogIfNeeded === true,
      taskIds: current.taskIds.filter(id => id !== task.id),
      backlogTaskIds: this._insertTaskId(current.backlogTaskIds, task.id, command.position || 'top'),
    };
    return this._applyProjectBacklogState(project, current, next, command);
  }

  async moveTaskFromBacklog(command = {}) {
    const { task, project, current } = await this._getBacklogMoveContext(command);
    const alreadyActive = current.taskIds.includes(task.id);
    const inBacklog = current.backlogTaskIds.includes(task.id);

    if (alreadyActive && !inBacklog) {
      return this._applyProjectBacklogState(project, current, current, command);
    }
    if (!inBacklog) {
      throw new Error(`Task ${task.id} is not in project backlogTaskIds for ${project.id}`);
    }

    const next = {
      projectId: project.id,
      isEnableBacklog: current.isEnableBacklog,
      taskIds: this._insertTaskId(current.taskIds, task.id, command.position || 'top'),
      backlogTaskIds: current.backlogTaskIds.filter(id => id !== task.id),
    };
    return this._applyProjectBacklogState(project, current, next, command);
  }

  _taskDeletionContext(state, archived, id, mustExist) {
    const objectMap = value => value && typeof value === 'object' && !Array.isArray(value);
    if (![state?.tasks, state?.projects, state?.tags, state?.notes, state?.taskRepeatCfgs].every(objectMap)
      || !Array.isArray(state?.boards?.boardCfgs) || !Array.isArray(archived)) {
      throw new Error('Host does not expose the state needed for guarded task deletion');
    }
    const task = Object.hasOwn(state.tasks, id) ? state.tasks[id] : undefined;
    if (archived.some(row => row?.id === id)) throw new Error('Archived task cannot be deleted');
    if (mustExist && (!task || task.id !== id)) throw new Error('Exact active task ID not found');
    const project = task && state.projects[task.projectId];
    const projectMembers = Object.values(state.projects).flatMap(row =>
      ['taskIds', 'backlogTaskIds'].flatMap(field => {
        if (row[field] == null && field === 'backlogTaskIds') return [];
        if (!Array.isArray(row[field])) throw new Error('Project membership unavailable');
        return row[field].filter(item => item === id).map(() => [row.id, field]);
      }),
    );
    const tagMembers = Object.values(state.tags).flatMap(row => {
      if (!Array.isArray(row.taskIds)) throw new Error('Tag membership unavailable');
      return row.taskIds.filter(item => item === id).map(() => row.id);
    }).sort();
    const reference = new RegExp('(^|[^A-Za-z0-9_-])' + id + '($|[^A-Za-z0-9_-])');
    const contains = value => {
      if (typeof value === 'string') return reference.test(value);
      return value && typeof value === 'object' && Object.entries(value)
        .some(([key, child]) => key === id || contains(child));
    };
    if ([...Object.entries(state.tasks).filter(([key]) => key !== id).map(([, row]) => row),
      ...archived, state.notes, state.taskRepeatCfgs, state.boards.boardCfgs,
      state.simpleCounters, state.menuTree].some(contains)) {
      throw new Error('Task has references in another task, archive, note, repeat configuration or board');
    }
    if (!mustExist) return { absent: !task && projectMembers.length === 0 && tagMembers.length === 0 };
    if (!project || project.id !== task.projectId || project.isArchived !== false
      || projectMembers.length !== 1 || projectMembers[0][0] !== project.id) {
      throw new Error('Task lacks exactly one membership in its active project');
    }
    if (task.isDone !== false || task.doneOn != null || task.wontDoOn != null || task.parentId != null
      || !Array.isArray(task.subTaskIds) || task.subTaskIds.length !== 0
      || (task.attachments != null && (!Array.isArray(task.attachments) || task.attachments.length !== 0))
      || Object.keys(task).some(key =>
        (/issue|calendar|remind/i.test(key)
          || /^(repeatCfgId|dueWithTime|dueDay|deadlineWithTime|deadlineDay|plannedAt|plannedForDay|hasPlannedTime)$/.test(key))
        && task[key] !== null && task[key] !== undefined && task[key] !== false && task[key] !== ''
      )
      || task.timeSpent !== 0
      || typeof task.timeSpentOnDay !== 'object' || !task.timeSpentOnDay
      || Object.values(task.timeSpentOnDay).some(value => value !== 0)
      || !Array.isArray(task.tagIds) || tagMembers.includes('TODAY')
      || JSON.stringify([...task.tagIds].sort()) !== JSON.stringify(tagMembers)) {
      throw new Error('Protected task: completed, linked, scheduled, recurring, tracked, attached, nested or inconsistent tags');
    }
    return { task, project: { id: project.id, title: project.title }, projectMembers, tagMembers };
  }

  async deleteTaskSafe(command = {}) {
    const { taskId, dryRun = true, expectedCurrentHash, confirm } = command;
    if (command.requiredDeleteTaskContract !== 1 || typeof taskId !== 'string'
      || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || /[^A-Za-z0-9_-]/.test(taskId)
      || typeof dryRun !== 'boolean') {
      throw new Error('Invalid guarded task deletion contract or task ID');
    }
    if (expectedCurrentHash != null && (typeof expectedCurrentHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(expectedCurrentHash))) throw new Error('Invalid expectedCurrentHash');
    if (!dryRun && (confirm !== 'DELETE_SP_TASK' || !expectedCurrentHash)) {
      throw new Error('Live deletion requires confirm=DELETE_SP_TASK and expectedCurrentHash');
    }
    if (!globalThis.crypto?.subtle) {
      throw new Error('Hashing for guarded task deletion is unavailable');
    }
    const canDelete = typeof PluginAPI.deleteTaskIfUnchanged === 'function';
    if (!dryRun && !canDelete) {
      throw new Error('Live deletion requires the guarded host API; no mutation was attempted');
    }
    const capture = async mustExist => {
      const archived = await PluginAPI.getArchivedTasks();
      // Read live state last, as close to the native dispatch as possible.
      const state = await PluginAPI.getAppState();
      const { tasks, projects, tags, notes, taskRepeatCfgs, simpleCounters, menuTree, boards } = state;
      return {
        context: this._taskDeletionContext(state, archived, taskId, mustExist),
        snapshot: { tasks, projects, tags, notes, taskRepeatCfgs, simpleCounters, menuTree,
          boardCfgs: boards.boardCfgs, archived },
      };
    };
    const hash = sha256Json;
    const before = (await capture(true)).context;
    const previousHash = await hash(before);
    if (expectedCurrentHash && expectedCurrentHash !== previousHash) throw new Error('Task deletion hash mismatch');
    const result = { ok: true, dryRun, deleted: false, verified: false, taskId,
      projectId: before.project.id, previousHash, canDelete };
    // Native preview archive reads can mask an archive error as an empty list.
    if (dryRun) return { ...result, archiveVerified: false };

    if (this._deletingTask) throw new Error('Another guarded task deletion is already in progress');
    this._deletingTask = true;
    try {
      const current = await capture(true);
      if (await hash(current.context) !== previousHash) {
        throw new Error('Task deletion state changed before native dispatch');
      }
      try {
        await PluginAPI.deleteTaskIfUnchanged(taskId, await hash(current.snapshot));
        if (!(await capture(false)).context.absent) throw new Error('Task still present in app state');
      } catch {
        throw new Error('Task deletion outcome uncertain: read back exact ID before taking any further action; do not retry');
      }
    } finally {
      this._deletingTask = false;
    }
    return { ...result, deleted: true, verified: true };
  }

  // ── Guarded tag deletion helpers ────────────────────────────────────────────

  _findTagByTitleOrId(tags, command = {}) {
    if (!Array.isArray(tags)) throw new Error('PluginAPI.getAllTags() did not return an array');
    if (command.tagId) {
      const tag = tags.find(item => item && item.id === command.tagId);
      if (!tag) throw new Error(`Tag not found: ${command.tagId}`);
      const expectedTitle = String(command.tagTitle || '').trim();
      if (
        expectedTitle &&
        String(tag.title || '').trim().toLowerCase() !== expectedTitle.toLowerCase()
      ) {
        throw new Error(`Tag title mismatch for ${tag.id}: expected "${expectedTitle}", got "${tag.title || ''}"`);
      }
      return tag;
    }
    const title = String(command.tagTitle || command.tag || '').trim();
    if (!title) throw new Error('tagId or tagTitle is required');
    const exact = tags.filter(item => String(item.title || '').toLowerCase() === title.toLowerCase());
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error(`Ambiguous tagTitle: ${title}`);
    throw new Error(`Tag title not found: ${title}`);
  }

  _tagUsage(tagId, openTasks = [], archivedTasks = []) {
    const byId = new Map();
    for (const task of [...(openTasks || []), ...(archivedTasks || [])]) {
      if (task && task.id && !byId.has(task.id)) byId.set(task.id, task);
    }
    return [...byId.values()]
      .filter(task => Array.isArray(task.tagIds) && task.tagIds.includes(tagId))
      .map(task => ({
        id: task.id,
        title: task.title || '',
        projectId: task.projectId || null,
        isDone: task.isDone === true,
      }));
  }

  async deleteTag(command = {}) {
    const [tags, openTasks, archivedTasks, appState] = await Promise.all([
      PluginAPI.getAllTags(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    const tag = this._findTagByTitleOrId(tags, command);
    const dryRun = command.dryRun !== false;
    const tagTree = appState.menuTree.tagTree;
    const previousHash = this._hashTree(tagTree);
    const expected = command.expectedCurrentHash;
    const systemTagIds = new Set(['TODAY', 'EM_URGENT', 'EM_IMPORTANT', 'KANBAN_IN_PROGRESS']);

    if (systemTagIds.has(tag.id)) {
      throw new Error(`System tag cannot be deleted: ${tag.id}`);
    }
    if (!dryRun && command.confirm !== 'DELETE_SP_TAG') {
      throw new Error('confirm must be DELETE_SP_TAG for live tag deletion');
    }
    if (!dryRun && !expected) {
      throw new Error('expectedCurrentHash is required for live tag deletion writes');
    }
    if (expected && expected !== previousHash) {
      throw new Error(`Current tag tree hash mismatch: expected ${expected}, got ${previousHash}`);
    }

    const usage = this._tagUsage(tag.id, openTasks, archivedTasks);
    if (command.requireNoTasks !== false && usage.length > 0) {
      throw new Error(`Tag ${tag.id} is used by ${usage.length} task(s)`);
    }

    const nextTree = this._cloneTree(tagTree);
    const removedFromTree = this._removeItemNode(nextTree, 't', tag.id);
    const nextHash = this._hashTree(nextTree);
    const response = {
      ok: true,
      dryRun,
      deleted: false,
      updated: false,
      verified: dryRun,
      tagId: tag.id,
      tagTitle: tag.title,
      usageCount: usage.length,
      usage,
      removedFromTree,
      previousHash,
      nextHash,
    };
    if (command.returnTree === true) response.nextTree = nextTree;
    if (dryRun) return response;

    PluginAPI.dispatchAction({
      type: '[Tag] Delete Tag',
      id: tag.id,
      meta: {
        isPersistent: true,
        entityType: 'TAG',
        entityId: tag.id,
        opType: 'DEL',
      },
    });
    PluginAPI.dispatchAction({
      type: '[MenuTree] Update Tag Tree',
      tree: nextTree,
    });

    const [readbackTags, readbackOpenTasks, readbackArchivedTasks, readbackState] = await Promise.all([
      PluginAPI.getAllTags(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    const readbackUsage = this._tagUsage(tag.id, readbackOpenTasks, readbackArchivedTasks);
    const readbackHash = this._hashTree(readbackState.menuTree.tagTree);
    const readbackContainsTag = readbackTags.some(item => item && item.id === tag.id);
    const readbackTreeContainsTag = this._containsItemNode(readbackState.menuTree.tagTree, 't', tag.id);
    response.deleted = !readbackContainsTag;
    response.updated = true;
    response.verified = (
      !readbackContainsTag &&
      !readbackTreeContainsTag &&
      readbackUsage.length === 0 &&
      readbackHash === nextHash
    );
    response.readbackHash = readbackHash;
    response.readbackContainsTag = readbackContainsTag;
    response.readbackTreeContainsTag = readbackTreeContainsTag;
    response.readbackUsageCount = readbackUsage.length;
    if (command.returnTree === true) response.readbackTree = readbackState.menuTree.tagTree;
    return response;
  }

  // ── Native Boards/Kanban helpers ───────────────────────────────────────────

  _boardsFromAppState(appState) {
    const boards = appState && appState.boards;
    const boardCfgs = boards && boards.boardCfgs;
    if (Array.isArray(boardCfgs)) return boardCfgs.filter(Boolean);
    if (boardCfgs && typeof boardCfgs === 'object') return Object.values(boardCfgs).filter(Boolean);
    throw new Error(
      'This Super Productivity build does not expose boards.boardCfgs through PluginAPI.getAppState(). Apply the SP PluginAPI boards patch and reinstall this plugin.'
    );
  }

  _selectKanbanBoards(boards, command = {}) {
    const boardId = String(command.boardId || '');
    const boardTitle = String(command.boardTitle || '').trim();
    const selector = String(command.boardSelector || '');
    if (!boardId && !boardTitle && !selector) return boards;

    // Only the generic "board" argument may fall back from ID to title.
    let selected = boards;
    if (selector) {
      const byId = boards.filter(board => board.id === selector);
      selected = byId.length ? byId : boards.filter(
        board => String(board.title || '').trim().toLowerCase() === selector.trim().toLowerCase()
      );
    }
    if (boardId) selected = selected.filter(board => board.id === boardId);
    if (boardTitle) {
      selected = selected.filter(
        board => String(board.title || '').trim().toLowerCase() === boardTitle.toLowerCase()
      );
    }

    if (selected.length === 0) {
      throw new Error(`Kanban board not found: ${boardId || boardTitle || selector}`);
    }
    return selected;
  }

  _singleKanbanBoard(selectedBoards, command = {}) {
    if (selectedBoards.length !== 1) {
      const hint = command.boardId || command.boardTitle
        ? `${command.boardId || command.boardTitle}`
        : 'pass boardId or boardTitle';
      throw new Error(`Kanban column writes require exactly one board (${hint}); matched ${selectedBoards.length}`);
    }
    return selectedBoards[0];
  }

  _resolveKanbanPanel(boards, command = {}) {
    const columnId = String(command.columnId || '');
    const columnTitle = String(command.columnTitle || '').trim();
    if (!columnId && !columnTitle) throw new Error('columnId or columnTitle is required');

    const matches = [];
    for (const board of boards) {
      for (const panel of board.panels || []) {
        const idMatches = !columnId || panel.id === columnId;
        const titleMatches = !columnTitle || String(panel.title || '').trim().toLowerCase() === columnTitle.toLowerCase();
        if (idMatches && titleMatches) matches.push({ board, panel });
      }
    }
    if (matches.length === 0) {
      throw new Error(`Kanban column not found: ${columnId || columnTitle}`);
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous Kanban column: ${columnId || columnTitle}; pass boardId or boardTitle`);
    }
    return matches[0];
  }

  _matchesKanbanPanelOwner(boards, panelId, expectedBoardId) {
    // updatePanelCfgTaskIds uses only the panel ID and operates on the first
    // matching board. A board-scoped lookup alone cannot make a move safe.
    const owners = boards.flatMap(board =>
      (board.panels || []).filter(panel => panel.id === panelId).map(() => board.id));
    return expectedBoardId === null ? owners.length === 0 : owners.length === 1 && owners[0] === expectedBoardId;
  }

  _checkKanbanPanelOwner(boards, panelId, expectedBoardId = null) {
    if (this._matchesKanbanPanelOwner(boards, panelId, expectedBoardId)) return;
    if (expectedBoardId === null) throw new Error(`Kanban column already exists: ${panelId}`);
    throw new Error(`Kanban move requires a unique panel ID across all boards: ${panelId}`);
  }

  _hasCommandKey(command, key) {
    return Object.prototype.hasOwnProperty.call(command, key) &&
      command[key] !== undefined &&
      command[key] !== null;
  }

  _normalizedKanbanArray(command, key) {
    if (!Array.isArray(command[key])) {
      throw new Error(`${key} must be an array`);
    }
    if (!command[key].every(item => typeof item === 'string')) throw new Error(`${key} must contain only strings`);
    return [...command[key]];
  }

  _normalizedKanbanMatch(command, key) {
    const value = command[key];
    if (value !== 'all' && value !== 'any') {
      throw new Error(`${key} must be all or any`);
    }
    return value;
  }

  _normalizedKanbanState(command, key) {
    const value = command[key];
    if (typeof value !== 'number' || ![1, 2, 3].includes(value)) {
      throw new Error(`${key} must be 1, 2, or 3`);
    }
    return value;
  }

  _normalizedKanbanPanel(command = {}, existing = null) {
    if (Object.prototype.hasOwnProperty.call(command, 'isParentTasksOnly') && typeof command.isParentTasksOnly !== 'boolean') {
      throw new Error('isParentTasksOnly must be boolean');
    }
    // Defaults belong to new columns. A sort change must not rename an existing
    // column, add omitted filters or replace its stored manual task order.
    const panel = existing ? { ...existing } : {
      id: command.columnId || this._createId('mcp-kanban-column'),
      taskIds: [], includedTagIds: [], excludedTagIds: [], projectIds: [''],
      taskDoneState: 1, scheduledState: 1, backlogState: 1, isParentTasksOnly: false,
    };
    if (!existing || this._hasCommandKey(command, 'title')) {
      panel.title = String(command.title || '').trim();
      if (!panel.title) throw new Error('Kanban column title is required');
    }
    for (const key of ['includedTagIds', 'excludedTagIds', 'projectIds']) {
      if (this._hasCommandKey(command, key)) panel[key] = this._normalizedKanbanArray(command, key);
    }
    for (const key of ['includedTagsMatch', 'excludedTagsMatch']) {
      if (this._hasCommandKey(command, key)) panel[key] = this._normalizedKanbanMatch(command, key);
    }
    for (const key of ['taskDoneState', 'scheduledState', 'backlogState']) {
      if (this._hasCommandKey(command, key)) panel[key] = this._normalizedKanbanState(command, key);
    }
    if (this._hasCommandKey(command, 'isParentTasksOnly')) panel.isParentTasksOnly = command.isParentTasksOnly;
    const enums = {
      dueState: ['overdue', 'todayOrOverdue', 'today', 'tomorrow', 'next7Days', 'thisWeek', 'nextWeek', 'thisMonth', 'nextMonth', 'none'],
      deadlineState: ['overdue', 'todayOrOverdue', 'today', 'tomorrow', 'next7Days', 'thisWeek', 'nextWeek', 'thisMonth', 'nextMonth', 'none'],
      priorityRule: ['none', '1', '2', '3'],
      sortBy: ['dueDate', 'created', 'title', 'timeEstimate'],
      sortKey: ['deadline', 'timeSpent', 'priority', 'tag', 'project'],
      sortDir: ['asc', 'desc'],
    };
    for (const key of [...Object.keys(enums), 'estimateRule', 'timeSpentRule']) {
      if (!Object.prototype.hasOwnProperty.call(command, key)) continue;
      const value = command[key];
      if (value === null) { delete panel[key]; continue; }
      if (enums[key] ? !enums[key].includes(value) : typeof value !== 'string' || !/^(none|[1-9][0-9]*)$/.test(value) || (value !== 'none' && !Number.isSafeInteger(Number(value)))) {
        throw new Error(`Invalid Kanban ${key}`);
      }
      panel[key] = value;
    }
    if (Object.prototype.hasOwnProperty.call(command, 'isUntagged')) {
      if (typeof command.isUntagged !== 'boolean') throw new Error('isUntagged must be boolean');
      panel.isUntagged = command.isUntagged;
    }
    if (command.sortBy != null && command.sortKey != null) throw new Error('Choose sortBy or sortKey, not both');
    // A legacy sortByDue would otherwise restore its own sortBy during sanitization.
    if (Object.prototype.hasOwnProperty.call(command, 'sortBy') || command.sortKey != null) delete panel.sortByDue;
    if (command.sortKey != null) delete panel.sortBy;
    if (command.sortBy != null) delete panel.sortKey;
    if (command.isUntagged === true) {
      if ((command.includedTagIds?.length || 0) + (command.excludedTagIds?.length || 0) > 0) {
        throw new Error('isUntagged conflicts with tag filters');
      }
      panel.includedTagIds = [];
      panel.excludedTagIds = [];
      delete panel.includedTagsMatch;
      delete panel.excludedTagsMatch;
    } else if (command.includedTagIds?.length) {
      delete panel.isUntagged;
    }
    if (command.dueState != null && command.dueState !== 'none') {
      if (command.scheduledState === 3) throw new Error('dueState conflicts with not-scheduled state');
      panel.scheduledState = 2;
    } else if (command.scheduledState === 3 && panel.dueState !== 'none') {
      delete panel.dueState;
    }
    return SPKanban20.sanitizePanelCfg(panel);
  }

  _assertKanbanCommand(command, kind) {
    const base = ['id', 'action', 'timestamp', '_timeout', 'requiredContractVersion', 'requiredProjectSortVersion', 'boardId', 'boardTitle', 'boardSelector', 'dryRun', 'expectedCurrentHash', 'confirm', 'returnBoard'];
    const filters = KANBAN_FILTER_FIELDS;
    const extra = {
      read: ['includeTasks'], create: ['title', 'columnId', 'position', ...filters],
      update: ['title', 'columnId', 'columnTitle', ...filters],
      delete: ['columnId', 'columnTitle', 'requireNoVisibleTasks'], reorder: ['columnIds'],
      board: ['layout', 'cols', 'boardCols'],
      newBoard: ['title', 'columns', 'cols', 'requiredCreateBoardVersion'],
      move: ['taskId', 'columnId', 'columnTitle', 'position', 'index', 'beforeTaskId', 'afterTaskId'],
    };
    const allowed = new Set([...base, ...extra[kind]]);
    const unknown = Object.keys(command).filter(key => !allowed.has(key));
    if (unknown.length) throw new Error(`Unsupported Kanban command fields: ${unknown.join(', ')}`);
    if (command.requiredContractVersion !== KANBAN_CONTRACT.contractVersion ||
        command.requiredProjectSortVersion !== KANBAN_CONTRACT.projectSortVersion) {
      throw new Error('Kanban requires the matching version-20 MCP with project sorting support');
    }
    for (const key of ['dryRun', 'returnBoard', 'includeTasks', 'requireNoVisibleTasks']) {
      if (command[key] !== undefined && command[key] !== null && typeof command[key] !== 'boolean') throw new Error(`${key} must be boolean`);
    }
    for (const key of ['boardId', 'boardTitle', 'boardSelector', 'columnId', 'columnTitle', 'title', 'taskId', 'beforeTaskId', 'afterTaskId', 'expectedCurrentHash', 'confirm']) {
      if (command[key] !== undefined && command[key] !== null && typeof command[key] !== 'string') throw new Error(`${key} must be string`);
    }
    for (const key of ['boardId', 'boardTitle', 'boardSelector', 'columnId', 'columnTitle', 'taskId', 'beforeTaskId', 'afterTaskId']) {
      if (command[key] != null && !command[key].trim()) throw new Error(`${key} must not be blank`);
    }
    if (kind === 'create' && command.columnId != null && command.columnId.trim() !== command.columnId) {
      throw new Error('New columnId must not contain surrounding whitespace');
    }
    if (command.index != null && (!Number.isInteger(command.index) || command.index < 0)) throw new Error('index must be a non-negative integer');
    if (command.columnIds !== undefined && (!Array.isArray(command.columnIds) || !command.columnIds.every(id => typeof id === 'string'))) throw new Error('columnIds must contain only strings');
    if (command.position != null && !(kind === 'create' ? ['start', 'end'] : ['top', 'bottom']).includes(command.position)) throw new Error('Invalid Kanban position');
  }

  _kanbanColumnLiveGate(command = {}, previousHash) {
    const dryRun = command.dryRun !== false;
    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error('expectedCurrentHash is required for live Kanban column config writes');
    }
    if (command.expectedCurrentHash && command.expectedCurrentHash !== previousHash) {
      throw new Error(`Current Kanban board hash mismatch: expected ${command.expectedCurrentHash}, got ${previousHash}`);
    }
    if (!dryRun && command.confirm !== 'UPDATE_SP_KANBAN_COLUMNS') {
      throw new Error('confirm must be UPDATE_SP_KANBAN_COLUMNS for live Kanban column config writes');
    }
    return dryRun;
  }

  async _freshKanbanContext(boardId, expectedHash) {
    const ctx = await this._getKanbanContext();
    const board = this._singleKanbanBoard(ctx.boards.filter(item => item.id === boardId), { boardId });
    const hash = this._hashTree(this._kanbanBoardSnapshot(board, ctx.tasks, ctx.projects, ctx.runtime));
    if (hash !== expectedHash) {
      throw new Error(`Current Kanban board hash mismatch before dispatch: expected ${expectedHash}, got ${hash}`);
    }
    return ctx;
  }

  async _dispatchKanbanBoardUpdate(board, nextBoard, expectedHash, createdPanelId = null) {
    const fresh = await this._freshKanbanContext(board.id, expectedHash);
    if (createdPanelId !== null) this._checkKanbanPanelOwner(fresh.boards, createdPanelId);
    if (!fresh.runtime?.capabilities?.updateBoardFields?.includes('boardCols')) {
      throw new Error('SP 20 host board update capability is missing');
    }
    return PluginAPI.dispatchAction({
      type: '[Boards] Update Board',
      id: board.id,
      updates: {
        panels: nextBoard.panels || [],
        cols: nextBoard.cols,
        ...(nextBoard.boardCols !== undefined ? { boardCols: nextBoard.boardCols } : {}),
      },
      meta: {
        isPersistent: true,
        entityType: 'BOARD',
        entityId: board.id,
        opType: 'UPDATE',
      },
    });
  }

  _kanbanBoardColumnIds(board) {
    return (board.panels || []).map(panel => panel.id);
  }

  _uniqueIds(ids) {
    const out = [];
    for (const id of ids || []) {
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  rewriteTagIdsForPanel(currentTagIds, panelCfg) {
    let next = [...(currentTagIds || [])];

    if (panelCfg.includedTagIds && panelCfg.includedTagIds.length) {
      if (panelCfg.includedTagsMatch === 'any') {
        const hasAny = panelCfg.includedTagIds.some(id => next.includes(id));
        if (!hasAny) next = next.concat(panelCfg.includedTagIds[0]);
      } else {
        next = next.concat(panelCfg.includedTagIds);
      }
    }

    if (panelCfg.excludedTagIds && panelCfg.excludedTagIds.length) {
      if (panelCfg.excludedTagsMatch === 'all') {
        const hasAll = panelCfg.excludedTagIds.every(id => next.includes(id));
        if (hasAll) {
          const firstExcluded = panelCfg.excludedTagIds[0];
          next = next.filter(id => id !== firstExcluded);
        }
      } else {
        const excluded = panelCfg.excludedTagIds;
        next = next.filter(id => !excluded.includes(id));
      }
    }

    return this._uniqueIds(next);
  }

  _isAllProjects(projectIds) {
    return !Array.isArray(projectIds) || projectIds.includes('');
  }

  _isTaskInAnyProjectBacklog(task, projects = []) {
    const backlogTaskId = task.parentId || task.id;
    return projects.some(project => {
      if (!project || project.id !== task.projectId) return false;
      return Array.isArray(project.backlogTaskIds) && project.backlogTaskIds.includes(backlogTaskId);
    });
  }

  _taskMatchesKanbanPanel(task, panelCfg, projects = [], runtime) {
    if (!runtime?.criteria) throw new Error('SP 20 Kanban semantic context is missing');
    return SPKanban20.matchesTaskCriteria(task, SPKanban20.panelToCriteria(panelCfg), runtime.criteria);
  }

  _orderedKanbanPanelTasks(panelCfg, tasks = [], projects = [], runtime) {
    if (!runtime?.criteria) throw new Error('SP 20 Kanban semantic context is missing');
    const filtered = tasks.filter(task => this._taskMatchesKanbanPanel(task, panelCfg, projects, runtime));
    const key = SPKanban20.getPanelSortKey(panelCfg);
    return SPKanban20.orderPanelTasks(filtered, panelCfg.taskIds || [], key ? {
      cmp: SPKanban20.buildTaskComparator(key, {
        collator: new Intl.Collator(runtime.semantic.language || undefined, { sensitivity: 'base', numeric: true }),
        tagRankById: new Map(runtime.semantic.tagOrderIds.map((id, index) => [id, index])),
        projectRankById: runtime.projectRankById,
      }),
      dir: panelCfg.sortDir === 'desc' ? -1 : 1,
    } : undefined);
  }

  _kanbanBoardSnapshot(board, tasks = [], projects = [], runtime) {
    // Hash every persisted board field, including future fields this client does not interpret.
    // Equal ranks keep the incoming task order when panel.taskIds has no position.
    const taskSummaries = tasks.filter(task => task?.id).map(task => ({
      id: task.id, title: task.title, projectId: task.projectId, parentId: task.parentId,
      tagIds: task.tagIds, isDone: task.isDone, dueDay: task.dueDay, dueWithTime: task.dueWithTime,
      deadlineDay: task.deadlineDay, deadlineWithTime: task.deadlineWithTime,
      timeEstimate: task.timeEstimate, timeSpent: task.timeSpent, timeSpentOnDay: task.timeSpentOnDay,
      priority: task.priority, created: task.created,
    }));
    return {
      contractVersion: 20,
      board: JSON.parse(JSON.stringify(board)),
      taskSummaries,
      projectBacklogs: projects.map(project => ({
        id: project.id, isArchived: project.isArchived, taskIds: project.taskIds,
        backlogTaskIds: project.backlogTaskIds, isEnableBacklog: project.isEnableBacklog,
      })).sort((a, b) => a.id.localeCompare(b.id)),
      semanticContext: runtime.semantic,
    };
  }

  _kanbanBoardState(board, tasks = [], projects = [], includeTasks = false, runtime) {
    const columns = (board.panels || []).map(panel => {
      const matchingTasks = this._orderedKanbanPanelTasks(panel, tasks, projects, runtime);
      const items = SPKanban20.getPanelItems(matchingTasks, panel, board.cols <= 1);
      const rendered = [...items.main, ...items.done];
      const column = {
        ...JSON.parse(JSON.stringify(panel)),
        visibleTaskIds: rendered.map(task => task.id),
        matchingTaskIds: matchingTasks.map(task => task.id),
        mainTaskIds: items.main.map(task => task.id),
        doneTaskIds: items.done.map(task => task.id),
        headerCount: items.main.length,
      };
      if (includeTasks) column.tasks = rendered.map(task => ({
        id: task.id, title: task.title, projectId: task.projectId, tagIds: task.tagIds,
        isDone: task.isDone, dueDay: task.dueDay, dueWithTime: task.dueWithTime,
        deadlineDay: task.deadlineDay, deadlineWithTime: task.deadlineWithTime,
        priority: task.priority, timeEstimate: task.timeEstimate, timeSpent: task.timeSpent,
      }));
      return column;
    });
    return {
      id: board.id, title: board.title || '', cols: board.cols,
      ...(board.boardCols !== undefined ? { boardCols: board.boardCols } : {}),
      layout: board.cols > 1 ? 'board' : 'list',
      columns, contractVersion: 20,
      boardStateHash: this._hashTree(this._kanbanBoardSnapshot(board, tasks, projects, runtime)),
    };
  }

  _kanbanRuntime(appState, projects) {
    const state = appState?.boards;
    const semantic = state?.semanticContext;
    if (state?.contractVersion !== KANBAN_CONTRACT.contractVersion || !semantic || !/^\d{4}-\d{2}-\d{2}$/.test(semantic.todayStr || '') ||
        !Number.isFinite(semantic.startOfNextDayDiffMs) || !Number.isInteger(semantic.firstDayOfWeek) ||
        semantic.firstDayOfWeek < 0 || semantic.firstDayOfWeek > 6 || typeof semantic.language !== 'string' ||
        !Array.isArray(semantic.tagOrderIds) || !semantic.tagOrderIds.every(id => typeof id === 'string')) {
      throw new Error('SP 20 Kanban host semantic context is missing or invalid; install the matching host patch');
    }
    const snapshot = JSON.parse(JSON.stringify(semantic));
    // Include ranks even before enabling the sort: a menu reorder invalidates a preview.
    snapshot.projectOrderIds = SPKanban20.projectOrderIds(appState, projects);
    const backlogs = new Set(projects.flatMap(project => project.backlogTaskIds || []));
    return {
      semantic: snapshot,
      projectRankById: SPKanban20.getProjectRankById(snapshot.projectOrderIds.map(id => ({ id }))),
      capabilities: state.capabilities,
      criteria: SPKanban20.createTaskCriteriaCtx({
        ...snapshot,
        isInBacklog: task => backlogs.has(task.parentId || task.id),
        isBacklogEnabled: id => projects.some(project => project.id === id && project.isEnableBacklog),
      }),
    };
  }

  async getKanbanCapabilities() {
    const appState = await PluginAPI.getAppState();
    this._kanbanRuntime(appState, this._projectsFromAppState(appState).filter(project => !project.isArchived));
    return { ...KANBAN_CONTRACT, capabilities: appState.boards.capabilities };
  }

  async _getKanbanContext() {
    const [projects, openTasks] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
    ]);
    if (!Array.isArray(projects)) throw new Error('PluginAPI.getAllProjects() did not return an array');
    if (!Array.isArray(openTasks)) throw new Error('PluginAPI.getTasks() did not return an array');
    // Read the board and menu last. Loading the task archive here used to keep
    // an obsolete board alive while waiting for an unrelated IndexedDB query.
    const appState = await PluginAPI.getAppState();
    const boards = this._boardsFromAppState(appState);
    // getAllProjects preserves store order, including projects missing from the menu.
    const activeProjects = projects.filter(project => !project.isArchived);
    const archivedProjectIds = new Set(this._projectsFromAppState(appState)
      .filter(project => project.isArchived).map(project => project.id));
    const runtime = this._kanbanRuntime(appState, activeProjects);
    const activeTasksById = new Map();
    for (const task of openTasks) {
      if (task && task.id && !archivedProjectIds.has(task.projectId) && !activeTasksById.has(task.id)) activeTasksById.set(task.id, task);
    }
    return {
      boards,
      projects: activeProjects,
      tagIds: new Set(Object.values(appState.tags || {}).filter(Boolean).map(tag => tag.id)),
      runtime,
      tasks: [...activeTasksById.values()],
    };
  }

  async getKanbanColumns(command = {}) {
    this._assertKanbanCommand(command, 'read');
    return this._readKanbanColumns(command);
  }

  async _readKanbanColumns(command, checkOwnerOf = null) {
    const ctx = await this._getKanbanContext();
    const selectedBoards = this._selectKanbanBoards(ctx.boards, command);
    const includeTasks = command.includeTasks === true;
    const boards = selectedBoards.map(board => this._kanbanBoardState(board, ctx.tasks, ctx.projects, includeTasks, ctx.runtime));
    return {
      ok: true,
      ...KANBAN_CONTRACT,
      boardCount: boards.length,
      boards,
      board: boards.length === 1 ? boards[0] : null,
      boardStateHash: boards.length === 1 ? boards[0].boardStateHash : null,
      ...(checkOwnerOf === null ? {} : {
        panelOwnerVerified: this._matchesKanbanPanelOwner(ctx.boards, checkOwnerOf, command.boardId),
      }),
    };
  }

  _buildKanbanColumnConfigResponse(ctx, board, nextBoard, command = {}, columnId = null) {
    // Same limits as the host's normalizeUpdateBoardAction. The number of
    // saved panels is independent of the number of columns in the layout.
    if (!Array.isArray(nextBoard.panels) || nextBoard.panels.length > 100) {
      throw new Error('Kanban board updates support at most 100 panels; larger boards remain readable');
    }
    const seen = new Set();
    for (const panel of nextBoard.panels) {
      if (!panel || typeof panel.id !== 'string' || !panel.id || seen.has(panel.id) ||
          typeof panel.title !== 'string' || !Array.isArray(panel.taskIds)) {
        throw new Error('Invalid Kanban panel ID, title or manual task order');
      }
      seen.add(panel.id);
    }
    if (!Number.isInteger(nextBoard.cols) || nextBoard.cols < 1 || nextBoard.cols > 1000 ||
        (nextBoard.boardCols !== undefined && (!Number.isInteger(nextBoard.boardCols) || nextBoard.boardCols < 2 || nextBoard.boardCols > 1000))) {
      throw new Error('Kanban adapter write safety limit: cols 1..1000 and boardCols 2..1000; larger existing views remain readable');
    }
    const previousHash = this._kanbanBoardState(board, ctx.tasks, ctx.projects, false, ctx.runtime).boardStateHash;
    const dryRun = this._kanbanColumnLiveGate(command, previousHash);
    const nextHash = this._kanbanBoardState(nextBoard, ctx.tasks, ctx.projects, false, ctx.runtime).boardStateHash;
    const response = {
      ok: true,
      dryRun,
      updated: false,
      verified: dryRun || previousHash === nextHash,
      boardId: board.id,
      boardTitle: board.title || '',
      columnId,
      previousHash,
      nextHash,
      previousColumnIds: this._kanbanBoardColumnIds(board),
      nextColumnIds: this._kanbanBoardColumnIds(nextBoard),
      nextBoard,
    };
    if (command.returnBoard === true) {
      response.board = this._kanbanBoardState(nextBoard, ctx.tasks, ctx.projects, true, ctx.runtime);
    }
    return response;
  }

  _insertKanbanPanel(panels, panel, command = {}) {
    const existing = panels || [];
    const position = command.position || 'end';
    if (!['end', 'start'].includes(position)) {
      throw new Error('Kanban column position must be end or start');
    }
    return position === 'start' ? [panel, ...existing] : [...existing, panel];
  }

  async _verifyKanbanBoardConfigUpdate(boardId, nextHash, columnId = null, mode = 'present') {
    const readback = await this._readKanbanColumns({
      boardId,
      includeTasks: true,
    }, mode === 'created' ? columnId : null);
    const readbackBoard = readback.board;
    const readbackHash = readbackBoard ? readbackBoard.boardStateHash : null;
    const readbackColumn = readbackBoard && columnId
      ? readbackBoard.columns.find(column => column.id === columnId)
      : null;
    return {
      readbackBoard,
      readbackHash,
      verified: readbackHash === nextHash && readback.panelOwnerVerified !== false && (
        !columnId ||
        (mode === 'deleted' ? !readbackColumn : !!readbackColumn)
      ),
      readbackColumn,
    };
  }

  _newKanbanBoard(command) {
    this._assertKanbanCommand(command, 'newBoard');
    if (command.requiredCreateBoardVersion !== 1 || 'boardSelector' in command || 'boardTitle' in command ||
        Object.values(command).some(value => value === null)) {
      throw new Error('Invalid Kanban board creation contract');
    }
    const ids = new Set();
    const id = value => {
      if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value) ||
          ['__proto__', 'prototype', 'constructor'].includes(value) || ids.has(value)) {
        throw new Error('Invalid or duplicate board/column ID');
      }
      ids.add(value);
      return value;
    };
    const title = value => {
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 200 ||
          /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid Kanban title');
      return value.trim();
    };
    const columns = command.columns;
    if (!Array.isArray(columns) || columns.length < 1 || columns.length > 12) {
      throw new Error('Expected 1 to 12 Kanban columns');
    }
    const cols = command.cols ?? Math.max(2, columns.length);
    if (!Number.isInteger(cols) || cols < 2 || cols > 12) throw new Error('Invalid Kanban cols');
    const allowed = new Set(['columnId', 'title', ...KANBAN_FILTER_FIELDS]);
    const board = { id: id(command.boardId), title: title(command.title), cols, panels: [] };
    for (const column of columns) {
      if (!column || typeof column !== 'object' || Array.isArray(column) ||
          Object.entries(column).some(([key, value]) => !allowed.has(key) || value == null)) {
        throw new Error('Invalid Kanban column configuration');
      }
      if ((column.sortDir && !column.sortBy && !column.sortKey) ||
          (column.isUntagged && (column.includedTagsMatch || column.excludedTagsMatch))) {
        throw new Error('Conflicting Kanban column filters');
      }
      const panel = this._normalizedKanbanPanel({
        ...column, columnId: id(column.columnId), title: title(column.title),
      });
      const { projectIds, includedTagIds, excludedTagIds } = panel;
      if ((column.projectIds && (!column.projectIds.length ||
          (column.projectIds.includes('') && column.projectIds.length !== 1))) ||
          [projectIds, includedTagIds, excludedTagIds].some(list => new Set(list).size !== list.length) ||
          includedTagIds.some(tag => excludedTagIds.includes(tag))) {
        throw new Error('Ambiguous project or tag filters');
      }
      board.panels.push(panel);
    }
    return board;
  }

  _checkNewKanbanBoard(ctx, board) {
    const caps = ctx.runtime.capabilities;
    if (caps?.createBoardVersion !== 1 || typeof PluginAPI.createKanbanBoard !== 'function') {
      throw new Error('The SP host does not support createKanbanBoard');
    }
    if (caps.viewsEnabled !== true) throw new Error('Включите «Представления» в SP и повторите предпросмотр');
    const key = value => value.trim().normalize('NFC').toLowerCase();
    const used = new Set([board.id, ...board.panels.map(panel => panel.id)]);
    let existing = false;
    for (const current of ctx.boards) {
      if (current.id === board.id && !existing && canonicalJson(current) === canonicalJson(board)) {
        existing = true;
        continue;
      }
      if (key(current.title) === key(board.title) || used.has(current.id) ||
          current.panels.some(panel => used.has(panel.id))) {
        throw new Error('Board title or board/column ID is already in use');
      }
    }
    const projects = new Set(ctx.projects.filter(p => !p.isDone).map(p => p.id));
    for (const panel of board.panels) {
      if (panel.projectIds.some(p => p !== '' && !projects.has(p)) ||
          [...panel.includedTagIds, ...panel.excludedTagIds].some(t => !t || t === 'TODAY' || !ctx.tagIds.has(t))) {
        throw new Error('Unknown project or tag in a Kanban column');
      }
    }
    return existing;
  }

  async createKanbanBoard(command = {}) {
    const board = this._newKanbanBoard(command);
    const dryRun = command.dryRun !== false;
    const { expectedCurrentHash, confirm } = command;
    if ((confirm !== undefined && confirm !== 'CREATE_SP_KANBAN_BOARD') ||
        (expectedCurrentHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedCurrentHash)) ||
        (!dryRun && (!expectedCurrentHash || !confirm))) {
      throw new Error('Live creation requires CREATE_SP_KANBAN_BOARD and expectedCurrentHash from preview');
    }

    const ctx = await this._getKanbanContext();
    const existing = this._checkNewKanbanBoard(ctx, board);
    const view = this._kanbanBoardState(board, ctx.tasks, ctx.projects, false, ctx.runtime);
    const result = {
      dryRun, boardId: board.id, created: false, alreadyExists: existing, verified: existing,
      ...(command.returnBoard === false ? {} : { board: view }),
    };
    // A replay of this exact board is a read, even after its original preview expired.
    if (existing) return result;
    const previousHash = await sha256Json({
      operation: 'createKanbanBoard/v1', existing: ctx.boards, board,
      visible: view.columns.map(c => [c.mainTaskIds, c.doneTaskIds]),
    });
    if (expectedCurrentHash && expectedCurrentHash !== previousHash) {
      throw new Error('Kanban preview changed; run dry_run again');
    }
    if (dryRun) return { ...result, previousHash };

    // The host checks this same snapshot synchronously with dispatch. Never retry
    // the write after a lost reply. Verify the entire set, not just the new ID.
    let acknowledged = true;
    try {
      await PluginAPI.createKanbanBoard(board, ctx.boards);
    } catch {
      acknowledged = false;
    }
    let fresh;
    try {
      fresh = await this._getKanbanContext();
    } catch {
      throw new Error('Kanban creation outcome unknown: read the board by ID before any retry');
    }
    if (canonicalJson(fresh.boards) !== canonicalJson([...ctx.boards, board])) {
      throw new Error('Kanban board readback mismatch: inspect the saved views before any retry');
    }
    return {
      ...result, previousHash, created: acknowledged, verified: true,
      ...(acknowledged ? {} : { acknowledgementLost: true }),
      ...(command.returnBoard === false ? {} : {
        board: this._kanbanBoardState(fresh.boards.at(-1), fresh.tasks, fresh.projects, false, fresh.runtime),
      }),
    };
  }

  async createKanbanColumn(command = {}) {
    this._assertKanbanCommand(command, 'create');
    const ctx = await this._getKanbanContext();
    const board = this._singleKanbanBoard(this._selectKanbanBoards(ctx.boards, command), command);
    const previousHash = this._kanbanBoardState(board, ctx.tasks, ctx.projects, false, ctx.runtime).boardStateHash;
    const dryRun = this._kanbanColumnLiveGate(command, previousHash);
    const title = String(command.title || '').trim();
    if (!title) throw new Error('Kanban column title is required');
    if (!dryRun && !command.columnId) {
      throw new Error('columnId is required for live Kanban column creation');
    }

    const columnId = command.columnId || this._createId('mcp-kanban-column');
    this._checkKanbanPanelOwner(ctx.boards, columnId);
    const panel = this._normalizedKanbanPanel({ ...command, columnId, title }, null);
    const nextPanels = this._insertKanbanPanel(board.panels || [], panel, command);
    const nextBoard = {
      ...board,
      panels: nextPanels,
      cols: board.cols,
    };
    const response = this._buildKanbanColumnConfigResponse(ctx, board, nextBoard, command, columnId);
    response.columnTitle = panel.title || '';
    response.nextBoard = undefined;
    if (dryRun || response.previousHash === response.nextHash) return response;

    await this._dispatchKanbanBoardUpdate(board, nextBoard, response.previousHash, columnId);
    const readback = await this._verifyKanbanBoardConfigUpdate(board.id, response.nextHash, columnId, 'created');
    response.updated = true;
    response.verified = readback.verified;
    response.readbackHash = readback.readbackHash;
    response.readbackColumn = readback.readbackColumn;
    if (command.returnBoard === true) response.readbackBoard = readback.readbackBoard;
    return response;
  }

  async updateKanbanColumn(command = {}) {
    this._assertKanbanCommand(command, 'update');
    const ctx = await this._getKanbanContext();
    const selectedBoards = this._selectKanbanBoards(ctx.boards, command);
    const { board, panel } = this._resolveKanbanPanel(selectedBoards, command);
    const nextPanel = this._normalizedKanbanPanel(command, panel);
    const nextBoard = {
      ...board,
      panels: (board.panels || []).map(item => item.id === panel.id ? nextPanel : item),
    };
    const response = this._buildKanbanColumnConfigResponse(ctx, board, nextBoard, command, panel.id);
    response.columnTitle = nextPanel.title || '';
    response.nextBoard = undefined;
    if (response.dryRun || response.previousHash === response.nextHash) return response;

    await this._dispatchKanbanBoardUpdate(board, nextBoard, response.previousHash);
    const readback = await this._verifyKanbanBoardConfigUpdate(board.id, response.nextHash, panel.id);
    response.updated = true;
    response.verified = readback.verified;
    response.readbackHash = readback.readbackHash;
    response.readbackColumn = readback.readbackColumn;
    if (command.returnBoard === true) response.readbackBoard = readback.readbackBoard;
    return response;
  }

  async deleteKanbanColumn(command = {}) {
    this._assertKanbanCommand(command, 'delete');
    const ctx = await this._getKanbanContext();
    const selectedBoards = this._selectKanbanBoards(ctx.boards, command);
    const { board, panel } = this._resolveKanbanPanel(selectedBoards, command);
    const currentVisibleTaskIds = this._orderedKanbanPanelTasks(panel, ctx.tasks, ctx.projects, ctx.runtime).map(item => item.id);
    const previousHash = this._kanbanBoardState(board, ctx.tasks, ctx.projects, false, ctx.runtime).boardStateHash;
    const dryRun = this._kanbanColumnLiveGate(command, previousHash);
    if (command.requireNoVisibleTasks !== false && currentVisibleTaskIds.length > 0) {
      return {
        ok: false,
        dryRun,
        updated: false,
        verified: false,
        blocked: true,
        error: 'Kanban column has visible tasks',
        boardId: board.id,
        boardTitle: board.title || '',
        columnId: panel.id,
        columnTitle: panel.title || '',
        previousHash,
        visibleTaskIds: currentVisibleTaskIds,
      };
    }

    const nextPanels = (board.panels || []).filter(item => item.id !== panel.id);
    const nextBoard = {
      ...board,
      panels: nextPanels,
      cols: board.cols,
    };
    const response = this._buildKanbanColumnConfigResponse(ctx, board, nextBoard, command, panel.id);
    response.columnTitle = panel.title || '';
    response.visibleTaskIds = currentVisibleTaskIds;
    response.nextBoard = undefined;
    if (dryRun || response.previousHash === response.nextHash) return response;

    await this._dispatchKanbanBoardUpdate(board, nextBoard, response.previousHash);
    const readback = await this._verifyKanbanBoardConfigUpdate(board.id, response.nextHash, panel.id, 'deleted');
    response.updated = true;
    response.verified = readback.verified;
    response.readbackHash = readback.readbackHash;
    response.readbackColumn = readback.readbackColumn;
    if (command.returnBoard === true) response.readbackBoard = readback.readbackBoard;
    return response;
  }

  async reorderKanbanColumns(command = {}) {
    this._assertKanbanCommand(command, 'reorder');
    const ctx = await this._getKanbanContext();
    const board = this._singleKanbanBoard(this._selectKanbanBoards(ctx.boards, command), command);
    if (!Array.isArray(command.columnIds) || command.columnIds.length === 0) {
      throw new Error('columnIds must be a non-empty array');
    }
    const columnIds = command.columnIds.map(id => String(id));
    const duplicateColumnIds = columnIds.filter((id, index) => columnIds.indexOf(id) !== index);
    if (duplicateColumnIds.length > 0) {
      throw new Error(`Duplicate Kanban column IDs: ${this._uniqueIds(duplicateColumnIds).join(', ')}`);
    }
    const existingIds = this._kanbanBoardColumnIds(board);
    const unknownIds = columnIds.filter(id => !existingIds.includes(id));
    const missingIds = existingIds.filter(id => !columnIds.includes(id));
    if (unknownIds.length > 0 || missingIds.length > 0) {
      return {
        ok: false,
        dryRun: command.dryRun !== false,
        updated: false,
        verified: false,
        blocked: true,
        error: 'columnIds must contain exactly the current Kanban columns',
        boardId: board.id,
        boardTitle: board.title || '',
        unknownIds,
        missingIds,
        previousColumnIds: existingIds,
        requestedColumnIds: columnIds,
      };
    }
    const panelById = new Map((board.panels || []).map(panel => [panel.id, panel]));
    const nextPanels = columnIds.map(id => panelById.get(id));
    const nextBoard = {
      ...board,
      panels: nextPanels,
      cols: board.cols,
    };
    const response = this._buildKanbanColumnConfigResponse(ctx, board, nextBoard, command, null);
    response.nextBoard = undefined;
    if (response.dryRun || response.previousHash === response.nextHash) return response;

    await this._dispatchKanbanBoardUpdate(board, nextBoard, response.previousHash);
    const readback = await this._verifyKanbanBoardConfigUpdate(board.id, response.nextHash);
    response.updated = true;
    response.verified = readback.verified;
    response.readbackHash = readback.readbackHash;
    if (command.returnBoard === true) response.readbackBoard = readback.readbackBoard;
    return response;
  }

  async updateKanbanBoard(command = {}) {
    this._assertKanbanCommand(command, 'board');
    const ctx = await this._getKanbanContext();
    const board = this._singleKanbanBoard(this._selectKanbanBoards(ctx.boards, command), command);
    const nextBoard = { ...board };
    if (command.layout !== undefined) {
      if (!['list', 'board'].includes(command.layout)) throw new Error('Invalid Kanban layout');
      Object.assign(nextBoard, SPKanban20.getLayoutChanges(board, command.layout));
    }
    if (command.cols !== undefined) {
      if (!Number.isInteger(command.cols) || command.cols < 1 || command.cols > 1000) throw new Error('cols write safety limit is 1..1000');
      if (command.layout && (command.cols > 1) !== (command.layout === 'board')) throw new Error('cols contradicts layout');
      nextBoard.cols = command.cols;
    }
    if (command.boardCols !== undefined) {
      if (!Number.isInteger(command.boardCols) || command.boardCols < 2 || command.boardCols > 1000) throw new Error('boardCols write safety limit is 2..1000');
      nextBoard.boardCols = command.boardCols;
    }
    const response = this._buildKanbanColumnConfigResponse(ctx, board, nextBoard, command);
    response.nextBoard = undefined;
    if (response.dryRun || response.previousHash === response.nextHash) return response;
    await this._dispatchKanbanBoardUpdate(board, nextBoard, response.previousHash);
    const readback = await this._verifyKanbanBoardConfigUpdate(board.id, response.nextHash);
    return { ...response, updated: true, verified: readback.verified, readbackHash: readback.readbackHash,
      ...(command.returnBoard ? { readbackBoard: readback.readbackBoard } : {}) };
  }

  _insertKanbanTaskId(taskIds, taskId, command = {}) {
    const position = command.position || 'top';
    if (!['top', 'bottom'].includes(position)) {
      throw new Error('Kanban column position must be top or bottom');
    }
    const cleaned = (taskIds || []).filter(id => id !== taskId);
    if (command.index !== undefined && command.index !== null) {
      const index = Number(command.index);
      if (!Number.isInteger(index) || index < 0) {
        throw new Error('Kanban column index must be a non-negative integer');
      }
      const boundedIndex = Math.min(index, cleaned.length);
      return [...cleaned.slice(0, boundedIndex), taskId, ...cleaned.slice(boundedIndex)];
    }
    const beforeTaskId = String(command.beforeTaskId || '');
    if (beforeTaskId) {
      const index = cleaned.indexOf(beforeTaskId);
      if (index < 0) throw new Error(`Kanban beforeTaskId not found in target column: ${beforeTaskId}`);
      return [...cleaned.slice(0, index), taskId, ...cleaned.slice(index)];
    }
    const afterTaskId = String(command.afterTaskId || '');
    if (afterTaskId) {
      const index = cleaned.indexOf(afterTaskId);
      if (index < 0) throw new Error(`Kanban afterTaskId not found in target column: ${afterTaskId}`);
      return [...cleaned.slice(0, index + 1), taskId, ...cleaned.slice(index + 1)];
    }
    return position === 'top' ? [taskId, ...cleaned] : [...cleaned, taskId];
  }

  _kanbanTaskUpdatesForPanel(task, panelCfg) {
    const updates = {};
    const nextTagIds = this.rewriteTagIdsForPanel(task.tagIds || [], panelCfg);
    if (JSON.stringify(nextTagIds) !== JSON.stringify(task.tagIds || [])) {
      updates.tagIds = nextTagIds;
    }
    if (panelCfg.taskDoneState === 2 && !task.isDone) {
      updates.isDone = true;
      updates.doneOn = Date.now();
    } else if (panelCfg.taskDoneState === 3 && task.isDone) {
      updates.isDone = false;
      updates.doneOn = null;
    }
    if (updates.isDone === true) {
      const sourceTagIds = Array.isArray(updates.tagIds) ? updates.tagIds : (task.tagIds || []);
      if (sourceTagIds.includes('KANBAN_IN_PROGRESS')) {
        updates.tagIds = sourceTagIds.filter(tagId => tagId !== 'KANBAN_IN_PROGRESS');
      }
    }
    if (panelCfg.scheduledState === 3 && (task.dueDay || task.dueWithTime)) {
      updates.dueDay = null;
      updates.dueWithTime = null;
    }
    return updates;
  }

  _requiredKanbanSideEffects(task, panelCfg, projects = []) {
    const requiredSideEffects = [];
    if (
      panelCfg.projectIds &&
      panelCfg.projectIds.length > 0 &&
      !this._isAllProjects(panelCfg.projectIds) &&
      !panelCfg.projectIds.includes(task.projectId)
    ) {
      requiredSideEffects.push({
        type: 'project_move',
        message: 'Target Kanban panel requires moving the task to one of its projectIds first',
        projectIds: panelCfg.projectIds,
      });
    }
    if (panelCfg.scheduledState === 2 && !(task.dueWithTime || task.dueDay)) {
      requiredSideEffects.push({
        type: 'schedule_task',
        message: 'Target Kanban panel requires scheduling the task before the column move',
      });
    }
    const isBacklog = this._isTaskInAnyProjectBacklog(task, projects);
    if (panelCfg.backlogState === 2 && isBacklog) {
      requiredSideEffects.push({
        type: 'move_from_project_backlog',
        message: 'Target Kanban panel requires moving the task out of the project backlog first',
      });
    }
    if (panelCfg.backlogState === 3 && !isBacklog) {
      requiredSideEffects.push({
        type: 'move_to_project_backlog',
        message: 'Target Kanban panel requires moving the task into the project backlog first',
      });
    }
    return requiredSideEffects;
  }

  _buildKanbanMovePreview(ctx, board, panel, task, command = {}) {
    const dryRun = command.dryRun !== false;
    const position = command.position || 'top';
    const previousHash = this._kanbanBoardState(board, ctx.tasks, ctx.projects, false, ctx.runtime).boardStateHash;
    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error('expectedCurrentHash is required for live Kanban column moves');
    }
    if (command.expectedCurrentHash && command.expectedCurrentHash !== previousHash) {
      throw new Error(`Current Kanban board hash mismatch: expected ${command.expectedCurrentHash}, got ${previousHash}`);
    }
    if (!dryRun && command.confirm !== 'MOVE_SP_TASK_TO_KANBAN_COLUMN') {
      throw new Error('confirm must be MOVE_SP_TASK_TO_KANBAN_COLUMN for live Kanban column moves');
    }
    if (SPKanban20.getPanelSortKey(panel)) {
      throw new Error('Manual Kanban placement is unavailable in a sorted saved-view section; clear the sort first');
    }

    const currentVisibleTaskIds = this._orderedKanbanPanelTasks(panel, ctx.tasks, ctx.projects, ctx.runtime).map(item => item.id);
    const requiredSideEffects = this._requiredKanbanSideEffects(task, panel, ctx.projects);
    if (requiredSideEffects.length > 0) {
      return {
        ok: false,
        dryRun,
        updated: false,
        verified: false,
        unsupported: true,
        error: 'Kanban column move requires side effects not implemented by move_task_to_kanban_column',
        requiredSideEffects,
        boardId: board.id,
        boardTitle: board.title || '',
        columnId: panel.id,
        columnTitle: panel.title || '',
        taskId: task.id,
        taskTitle: task.title || '',
        position,
        previousHash,
        previousVisibleTaskIds: currentVisibleTaskIds,
      };
    }
    const nextPanelTaskIds = this._insertKanbanTaskId(currentVisibleTaskIds, task.id, command);
    const taskUpdates = this._kanbanTaskUpdatesForPanel(task, panel);
    const nextPanel = { ...panel, taskIds: nextPanelTaskIds };
    const nextBoard = {
      ...board,
      panels: (board.panels || []).map(item => item.id === panel.id ? nextPanel : item),
    };
    const nextTask = { ...task, ...taskUpdates };
    if (!this._taskMatchesKanbanPanel(nextTask, panel, ctx.projects, ctx.runtime)) {
      return {
        ok: false, dryRun, updated: false, verified: false, unsupported: true,
        error: 'The task does not satisfy the target saved-view rules after supported changes; no write was made',
        requiredSideEffects: [{ type: 'match_saved_view_rules', criteria: SPKanban20.panelToCriteria(panel) }],
        boardId: board.id, columnId: panel.id, taskId: task.id, previousHash,
      };
    }
    const nextTasks = ctx.tasks.map(item => item.id === task.id ? nextTask : item);
    const nextState = this._kanbanBoardState(nextBoard, nextTasks, ctx.projects, false, ctx.runtime);
    const nextColumn = nextState.columns.find(column => column.id === panel.id);
    if (!nextColumn?.visibleTaskIds.includes(task.id)) {
      return {
        ok: false, dryRun, updated: false, verified: false, unsupported: true,
        error: 'Manual placement is unavailable for a nested row hidden under a matching parent in list layout; no write was made',
        boardId: board.id, columnId: panel.id, taskId: task.id, previousHash,
      };
    }
    const nextHash = nextState.boardStateHash;
    return {
      ok: true,
      dryRun,
      updated: false,
      verified: dryRun || previousHash === nextHash,
      boardId: board.id,
      boardTitle: board.title || '',
      columnId: panel.id,
      columnTitle: panel.title || '',
      taskId: task.id,
      taskTitle: task.title || '',
      position,
      previousHash,
      nextHash,
      previousVisibleTaskIds: currentVisibleTaskIds,
      nextPanelTaskIds,
      taskUpdates,
      nextBoard,
      nextTasks,
    };
  }

  async moveTaskToKanbanColumn(command = {}) {
    this._assertKanbanCommand(command, 'move');
    const ctx = await this._getKanbanContext();
    const selectedBoards = this._selectKanbanBoards(ctx.boards, command);
    const { board, panel } = this._resolveKanbanPanel(selectedBoards, command);
    this._checkKanbanPanelOwner(ctx.boards, panel.id, board.id);
    const task = ctx.tasks.find(item => item && item.id === command.taskId);
    if (!task) {
      const archivedTasks = await PluginAPI.getArchivedTasks();
      if (!Array.isArray(archivedTasks)) throw new Error('PluginAPI.getArchivedTasks() did not return an array');
      if (archivedTasks.some(item => item && item.id === command.taskId)) {
        throw new Error(`Task ${command.taskId} is archived; live Kanban moves support open tasks only`);
      }
      throw new Error(`Task not found in active projects: ${command.taskId}`);
    }

    const preview = this._buildKanbanMovePreview(ctx, board, panel, task, command);
    const response = {
      ...preview,
      nextBoard: undefined,
      nextTasks: undefined,
    };
    if (command.returnBoard === true && preview.nextBoard && preview.nextTasks) {
      response.board = this._kanbanBoardState(preview.nextBoard, preview.nextTasks, ctx.projects, true, ctx.runtime);
    }
    if (preview.unsupported) {
      return response;
    }
    if (preview.dryRun || preview.previousHash === preview.nextHash) {
      return response;
    }

    const fresh = await this._freshKanbanContext(board.id, preview.previousHash);
    this._checkKanbanPanelOwner(fresh.boards, panel.id, board.id);
    if (Object.keys(preview.taskUpdates).length > 0) {
      await PluginAPI.updateTask(task.id, preview.taskUpdates);
      // The task and the manual order are two separate host actions.
      try {
        const boards = this._boardsFromAppState(await PluginAPI.getAppState());
        this._checkKanbanPanelOwner(boards, panel.id, board.id);
        const current = this._singleKanbanBoard(boards.filter(b => b.id === board.id), { boardId: board.id });
        if (this._hashTree(current) !== this._hashTree(board)) throw new Error('Kanban board changed');
      } catch (error) {
        throw new Error(`Task updated, manual placement not sent. Read back the task and board: ${error.message}`);
      }
    }
    await PluginAPI.dispatchAction({
      type: '[Boards] Update Panel Cfg TaskIds',
      panelId: panel.id,
      taskIds: preview.nextPanelTaskIds,
      meta: {
        isPersistent: true,
        entityType: 'BOARD',
        entityId: panel.id,
        opType: 'UPDATE',
      },
    });

    const readback = await this._readKanbanColumns({
      boardId: board.id,
      includeTasks: true,
    }, panel.id);
    const readbackBoard = readback.board;
    const readbackColumn = readbackBoard.columns.find(column => column.id === panel.id);
    const readbackTaskInTargetColumn = !!readbackColumn && readbackColumn.visibleTaskIds.includes(task.id);
    const readbackHash = readbackBoard.boardStateHash;
    response.updated = true;
    response.verified = readback.panelOwnerVerified && readbackTaskInTargetColumn && readbackHash === preview.nextHash;
    response.readbackHash = readbackHash;
    response.readbackTaskInTargetColumn = readbackTaskInTargetColumn;
    response.readbackColumnTaskIds = readbackColumn ? readbackColumn.visibleTaskIds : [];
    if (command.returnBoard === true) response.readbackBoard = readbackBoard;
    return response;
  }

  // ── Project support-index helpers ─────────────────────────────────────────

  _supportIndexKey(projectId, command = {}) {
    return command.supportIndexKey || `codex_sp_v5_support_index:${projectId}`;
  }

  _findProjectByTitleOrId(projects, command = {}) {
    if (!Array.isArray(projects)) throw new Error('Project list did not return an array');
    if (command.projectId) {
      const project = this._findProject(projects, command.projectId);
      const expectedTitle = String(command.projectTitle || '').trim();
      if (
        expectedTitle &&
        String(project.title || '').trim().toLowerCase() !== expectedTitle.toLowerCase()
      ) {
        throw new Error(`Project title mismatch for ${project.id}: expected "${expectedTitle}", got "${project.title || ''}"`);
      }
      return project;
    }
    const title = String(command.projectTitle || '').trim();
    if (!title) throw new Error('projectId or projectTitle is required');
    const exact = projects.filter(p => String(p.title || '').toLowerCase() === title.toLowerCase());
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error(`Ambiguous projectTitle: ${title}`);
    throw new Error(`Project title not found: ${title}`);
  }

  _normalizeSupportRecord(record = {}) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('support index record must be an object');
    }
    const payloadSize = JSON.stringify(record).length;
    if (payloadSize > 300000) throw new Error('support index record is too large');
    return this._normalizeSupportRecordShape(record, true);
  }

  _normalizeStoredSupportRecord(record = {}) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('stored support index record must be an object');
    }
    return this._normalizeSupportRecordShape(record, false);
  }

  _normalizeSupportRecordShape(record, wrapPayload) {
    const recordId = String(record.supportIndexRecordId || record.support_index_record_id || '').trim();
    if (!recordId) throw new Error('supportIndexRecordId is required');
    const logicalProjectId = String(record.logicalProjectId || record.logical_project_id || '').trim();
    const sourceKeys = record.sourceKeys || record.source_keys || (
      record.source_key ? [record.source_key] : []
    );
    if (!Array.isArray(sourceKeys)) throw new Error('sourceKeys must be an array');
    const targetLayer = String(record.targetLayer || record.target_layer || '').trim();
    const promotionDecision = String(record.promotionDecision || record.promotion_decision || '').trim();
    const sourceLedgerSha256 = String(record.sourceLedgerSha256 || record.source_ledger_sha256 || '').trim();
    const generatedAt = String(record.generatedAt || record.generated_at || '').trim();
    const recordType = String(record.recordType || record.record_type || 'project-support').trim();

    const normalized = {
      ...record,
      schema: record.schema || 'codex_sp_v5_support_record/v1',
      record_type: recordType,
      recordType,
      support_index_record_id: recordId,
      supportIndexRecordId: recordId,
      logical_project_id: logicalProjectId,
      logicalProjectId,
      source_keys: sourceKeys.map(String),
      sourceKeys: sourceKeys.map(String),
      target_layer: targetLayer,
      targetLayer,
      promotion_decision: promotionDecision,
      promotionDecision,
      source_ledger_sha256: sourceLedgerSha256,
      sourceLedgerSha256,
      generated_at: generatedAt,
      generatedAt,
    };
    if (wrapPayload) normalized.payload = record;
    return normalized;
  }

  _emptySupportIndex(project) {
    return {
      schema: 'codex_sp_v5_support_index/v1',
      storage: 'plugin_synced_data',
      projectId: project.id,
      projectTitle: project.title,
      supportIndexBlock: 'codex_sp_v5_support_index',
      updatedAt: null,
      records: [],
    };
  }

  _normalizeSupportIndex(raw, project) {
    if (raw == null || raw === '') return this._emptySupportIndex(project);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('support index storage must be a JSON object');
    }
    if (raw.schema && raw.schema !== 'codex_sp_v5_support_index/v1') {
      throw new Error(`unsupported support index schema: ${raw.schema}`);
    }
    if (!Array.isArray(raw.records)) throw new Error('support index records must be an array');
    if (raw.records.length > 1000) throw new Error('support index contains too many records');
    const records = raw.records.map(item => this._normalizeStoredSupportRecord(item));
    const index = {
      ...raw,
      schema: 'codex_sp_v5_support_index/v1',
      storage: 'plugin_synced_data',
      projectId: project.id,
      projectTitle: project.title,
      supportIndexBlock: raw.supportIndexBlock || 'codex_sp_v5_support_index',
      updatedAt: raw.updatedAt || null,
      records,
    };
    this._serializeSupportIndex(index);
    return index;
  }

  _parseSupportIndexData(dataStr, project, key) {
    if (dataStr == null || dataStr === '') return this._emptySupportIndex(project);
    if (typeof dataStr !== 'string') {
      throw new Error(`PluginAPI.loadSyncedData(${key}) returned non-string support index data`);
    }
    let raw;
    try {
      raw = JSON.parse(dataStr);
    } catch (e) {
      throw new Error(`Malformed support index JSON for ${key}: ${e.message}`);
    }
    return this._normalizeSupportIndex(raw, project);
  }

  async _loadSupportIndex(project, key) {
    return this._parseSupportIndexData(await PluginAPI.loadSyncedData(key), project, key);
  }

  _serializeSupportIndex(index) {
    const dataStr = JSON.stringify(index);
    if (dataStr.length > 500000) throw new Error('support index is too large');
    return dataStr;
  }

  async updateProjectSupportIndex(command = {}) {
    const projects = await PluginAPI.getAllProjects();
    const project = this._findProjectByTitleOrId(projects, command);
    const key = this._supportIndexKey(project.id, command);
    const dryRun = command.dryRun !== false;
    const record = this._normalizeSupportRecord(command.record);
    const previous = await this._loadSupportIndex(project, key);
    const previousHash = this._hashTree(previous);
    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error('expectedCurrentHash is required for live support-index writes');
    }
    if (command.expectedCurrentHash && command.expectedCurrentHash !== previousHash) {
      throw new Error(
        `Current support-index hash mismatch: expected ${command.expectedCurrentHash}, got ${previousHash}`
      );
    }

    const records = previous.records
      .filter(item => item && item.supportIndexRecordId !== record.supportIndexRecordId)
      .concat(record)
      .sort((a, b) => String(a.supportIndexRecordId).localeCompare(String(b.supportIndexRecordId)));
    const candidate = {
      ...previous,
      supportIndexBlock: command.supportIndexBlock || previous.supportIndexBlock || 'codex_sp_v5_support_index',
      records,
    };
    const candidateChanged = previousHash !== this._hashTree(candidate);
    const next = candidateChanged
      ? { ...candidate, updatedAt: command.generatedAt || record.generatedAt || new Date().toISOString() }
      : candidate;
    const nextHash = this._hashTree(next);
    const changed = previousHash !== nextHash;
    const nextDataStr = this._serializeSupportIndex(next);
    const response = {
      dryRun,
      updated: false,
      verified: dryRun || !changed,
      storage: 'plugin_synced_data',
      supportIndexKey: key,
      supportIndexBlock: next.supportIndexBlock,
      projectId: project.id,
      projectTitle: project.title,
      supportIndexRecordId: record.supportIndexRecordId,
      previousHash,
      nextHash,
      previousRecordCount: previous.records.length,
      nextRecordCount: next.records.length,
      containsRecord: next.records.some(item => item.supportIndexRecordId === record.supportIndexRecordId),
    };
    if (command.returnIndex === true) response.index = next;
    if (dryRun || !changed) return response;

    await PluginAPI.persistDataSynced(nextDataStr, key);
    const readback = await this._loadSupportIndex(project, key);
    const readbackHash = this._hashTree(readback);
    response.updated = true;
    response.verified = readbackHash === nextHash;
    response.readbackHash = readbackHash;
    response.readbackRecordCount = readback.records.length;
    response.readbackContainsRecord = readback.records.some(
      item => item.supportIndexRecordId === record.supportIndexRecordId
    );
    if (command.returnIndex === true) response.readbackIndex = readback;
    return response;
  }

  async pruneSupportIndexRecords(command = {}) {
    const projects = await PluginAPI.getAllProjects();
    const project = this._findProjectByTitleOrId(projects, command);
    const key = this._supportIndexKey(project.id, command);
    const dryRun = command.dryRun !== false;
    const recordIds = Array.isArray(command.recordIds)
      ? command.recordIds.map(id => String(id).trim()).filter(Boolean)
      : [];
    if (recordIds.length === 0) throw new Error('recordIds must contain at least one support-index record id');

    const previous = await this._loadSupportIndex(project, key);
    const previousHash = this._hashTree(previous);
    if (!dryRun && command.confirm !== 'PRUNE_SP_SUPPORT_INDEX_RECORDS') {
      throw new Error('confirm must be PRUNE_SP_SUPPORT_INDEX_RECORDS for live support-index prune writes');
    }
    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error('expectedCurrentHash is required for live support-index prune writes');
    }
    if (command.expectedCurrentHash && command.expectedCurrentHash !== previousHash) {
      throw new Error(`Current support-index hash mismatch: expected ${command.expectedCurrentHash}, got ${previousHash}`);
    }

    const removeSet = new Set(recordIds);
    const previousRecordIds = previous.records.map(item => item.supportIndexRecordId).filter(Boolean);
    const removedRecordIds = previousRecordIds.filter(id => removeSet.has(id));
    const missingRecordIds = recordIds.filter(id => !previousRecordIds.includes(id));
    const candidate = {
      ...previous,
      records: previous.records.filter(item => !removeSet.has(item.supportIndexRecordId)),
    };
    const candidateChanged = previousHash !== this._hashTree(candidate);
    const next = candidateChanged
      ? { ...candidate, updatedAt: command.generatedAt || new Date().toISOString() }
      : candidate;
    const nextHash = this._hashTree(next);
    const changed = previousHash !== nextHash;
    const nextDataStr = this._serializeSupportIndex(next);
    const response = {
      dryRun,
      operation: 'prune-records',
      updated: false,
      verified: dryRun || !changed,
      storage: 'plugin_synced_data',
      supportIndexKey: key,
      supportIndexBlock: next.supportIndexBlock,
      projectId: project.id,
      projectTitle: project.title,
      recordIds,
      removedRecordIds,
      missingRecordIds,
      previousHash,
      nextHash,
      previousRecordCount: previous.records.length,
      nextRecordCount: next.records.length,
    };
    if (command.returnIndex === true) response.index = next;
    if (dryRun || !changed) return response;

    await PluginAPI.persistDataSynced(nextDataStr, key);
    const readback = await this._loadSupportIndex(project, key);
    const readbackHash = this._hashTree(readback);
    const readbackRecordIds = readback.records.map(item => item.supportIndexRecordId).filter(Boolean);
    response.updated = true;
    response.verified = readbackHash === nextHash && removedRecordIds.every(id => !readbackRecordIds.includes(id));
    response.readbackHash = readbackHash;
    response.readbackRecordCount = readback.records.length;
    response.readbackRemovedRecordIdsMissing = removedRecordIds.every(id => !readbackRecordIds.includes(id));
    if (command.returnIndex === true) response.readbackIndex = readback;
    return response;
  }

  async deleteSupportIndexKey(command = {}) {
    const projects = await PluginAPI.getAllProjects();
    const project = this._findProjectByTitleOrId(projects, command);
    const key = this._supportIndexKey(project.id, command);
    const dryRun = command.dryRun !== false;
    const rawData = await PluginAPI.loadSyncedData(key);
    const rawHadValue = rawData != null && rawData !== '';
    const previous = this._parseSupportIndexData(rawData, project, key);
    const previousHash = this._hashTree(previous);
    if (!dryRun && command.confirm !== 'DELETE_SP_SUPPORT_INDEX_KEY') {
      throw new Error('confirm must be DELETE_SP_SUPPORT_INDEX_KEY for live support-index key delete writes');
    }
    if (!dryRun && !command.expectedCurrentHash) {
      throw new Error('expectedCurrentHash is required for live support-index key delete writes');
    }
    if (command.expectedCurrentHash && command.expectedCurrentHash !== previousHash) {
      throw new Error(`Current support-index hash mismatch: expected ${command.expectedCurrentHash}, got ${previousHash}`);
    }

    const next = this._emptySupportIndex(project);
    const nextHash = this._hashTree(next);
    const changed = previousHash !== nextHash || rawHadValue;
    const response = {
      dryRun,
      operation: 'delete-key',
      updated: false,
      verified: dryRun || !changed,
      storage: 'plugin_synced_data',
      storageAction: 'persist-empty-string',
      physicalDelete: false,
      supportIndexKey: key,
      supportIndexBlock: previous.supportIndexBlock,
      projectId: project.id,
      projectTitle: project.title,
      previousHash,
      nextHash,
      previousRecordCount: previous.records.length,
      nextRecordCount: 0,
      rawHadValue,
    };
    if (command.returnIndex === true) response.index = next;
    if (dryRun || !changed) return response;

    await PluginAPI.persistDataSynced('', key);
    const readback = await this._loadSupportIndex(project, key);
    const readbackHash = this._hashTree(readback);
    response.updated = true;
    response.verified = readbackHash === nextHash && readback.records.length === 0;
    response.readbackHash = readbackHash;
    response.readbackRecordCount = readback.records.length;
    if (command.returnIndex === true) response.readbackIndex = readback;
    return response;
  }

  async readbackProjectAndTaskState(command = {}) {
    const [projects, tasks, appState] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
      this._getMenuTreeState(),
    ]);
    const project = this._findProjectByTitleOrId(projects, command);
    const key = this._supportIndexKey(project.id, command);
    const index = await this._loadSupportIndex(project, key);
    const indexHash = this._hashTree(index);
    const recordIds = Array.isArray(command.recordIds) ? command.recordIds.map(String) : [];
    const storedRecordIds = index.records.map(item => item.supportIndexRecordId).filter(Boolean);
    const missingRecordIds = recordIds.filter(id => !storedRecordIds.includes(id));
    const openProjectTasks = Array.isArray(tasks)
      ? tasks.filter(task => task.projectId === project.id && !task.isDone)
      : [];
    const notes = appState.notes || {};
    const projectNotes = (project.noteIds || [])
      .map(id => notes[id])
      .filter(Boolean);

    const response = {
      success: true,
      storage: 'plugin_synced_data',
      supportIndexKey: key,
      supportIndexHash: indexHash,
      supportIndexBlock: index.supportIndexBlock,
      supportIndexRecordCount: index.records.length,
      supportIndexRecordIds: storedRecordIds,
      requestedRecordIds: recordIds,
      missingRecordIds,
      requestedRecordsPresent: missingRecordIds.length === 0,
      project: {
        id: project.id,
        title: project.title,
        isArchived: project.isArchived === true,
        isDone: project.isDone === true,
        isEnableBacklog: project.isEnableBacklog === true,
        taskIds: Array.isArray(project.taskIds) ? [...project.taskIds] : [],
        backlogTaskIds: Array.isArray(project.backlogTaskIds) ? [...project.backlogTaskIds] : [],
        noteIds: Array.isArray(project.noteIds) ? [...project.noteIds] : [],
      },
      taskCounts: {
        openProjectTasks: openProjectTasks.length,
        projectTaskIds: Array.isArray(project.taskIds) ? project.taskIds.length : 0,
        projectBacklogTaskIds: Array.isArray(project.backlogTaskIds) ? project.backlogTaskIds.length : 0,
      },
      noteCount: projectNotes.length,
      verified: missingRecordIds.length === 0,
    };
    if (command.includeTasks === true) {
      response.openProjectTasks = openProjectTasks.map(task => ({
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        parentId: task.parentId || null,
        subTaskIds: Array.isArray(task.subTaskIds) ? [...task.subTaskIds] : [],
      }));
    }
    if (command.returnIndex === true) response.supportIndex = index;
    return response;
  }

  // ── Project archive helpers ──────────────────────────────────────────────

  _treeContainsItem(nodes, itemKind, itemId) {
    if (!Array.isArray(nodes)) return false;
    return nodes.some(node => {
      if (!node || typeof node !== 'object') return false;
      if (node.k === itemKind && node.id === itemId) return true;
      return node.k === 'f' && this._treeContainsItem(node.children || [], itemKind, itemId);
    });
  }

  _collectStringValues(value, result = []) {
    if (typeof value === 'string') {
      result.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(item => this._collectStringValues(item, result));
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(item => this._collectStringValues(item, result));
    }
    return result;
  }

  _projectMarkerPresent(project, appState, marker) {
    const needle = String(marker || '').trim();
    if (!needle) return null;
    const notes = appState.notes || {};
    const projectNotes = (Array.isArray(project.noteIds) ? project.noteIds : [])
      .map(id => notes[id])
      .filter(Boolean);
    const sources = [];
    ['description', 'notes', 'note'].forEach(key => {
      if (project[key]) this._collectStringValues(project[key], sources);
    });
    projectNotes.forEach(note => this._collectStringValues(note, sources));
    return sources.some(text => String(text)
      .replace(/\r\n/g, '\n')
      .split('\n')
      .some(line => line.trim() === needle));
  }

  _projectArchiveState(project, tasks, archivedTasks, appState, command = {}, activeProjects = []) {
    const openProjectTasks = Array.isArray(tasks)
      ? tasks.filter(task => task.projectId === project.id && !task.isDone)
      : [];
    const doneProjectTasks = Array.isArray(archivedTasks)
      ? archivedTasks.filter(task => task.projectId === project.id)
      : [];
    const backlogTaskIds = Array.isArray(project.backlogTaskIds) ? [...project.backlogTaskIds] : [];
    const taskIds = Array.isArray(project.taskIds) ? [...project.taskIds] : [];
    const projectTree = appState.menuTree && Array.isArray(appState.menuTree.projectTree)
      ? appState.menuTree.projectTree
      : [];
    const presentInProjectTree = this._treeContainsItem(projectTree, 'p', project.id);
    const presentInActiveProjects = Array.isArray(activeProjects)
      ? activeProjects.some(item => item && item.id === project.id)
      : false;
    const marker = command.requireMarker ? String(command.requireMarker) : '';
    const markerPresent = this._projectMarkerPresent(project, appState, marker);
    const state = {
      project: {
        id: project.id,
        title: project.title,
        description: typeof project.description === 'string' ? project.description : '',
        color: project.color || null,
        isArchived: project.isArchived === true,
        isDone: project.isDone === true,
        doneOn: project.doneOn || null,
        isEnableBacklog: project.isEnableBacklog === true,
        taskIds,
        backlogTaskIds,
        noteIds: Array.isArray(project.noteIds) ? [...project.noteIds] : [],
      },
      counts: {
        openTasks: openProjectTasks.length,
        doneTasks: doneProjectTasks.length,
        projectTaskIds: taskIds.length,
        backlogTasks: backlogTaskIds.length,
      },
      tree: {
        visibleInActiveProjectTree: presentInProjectTree && presentInActiveProjects && project.isArchived !== true,
        visibleInMenuTree: presentInProjectTree,
        presentInProjectTree,
        projectTreeHash: this._hashTree(projectTree),
      },
      marker: marker ? {
        required: marker,
        present: markerPresent === true,
      } : null,
    };
    if (command.includeTasks === true) {
      state.openProjectTasks = openProjectTasks.map(task => ({
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        parentId: task.parentId || null,
        subTaskIds: Array.isArray(task.subTaskIds) ? [...task.subTaskIds] : [],
      }));
    }
    state.stateHash = this._hashTree(state);
    return state;
  }

  async readbackProjectArchiveState(command = {}) {
    const [projects, tasks, archivedTasks, appState] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    if (!Array.isArray(projects)) throw new Error('PluginAPI.getAllProjects() did not return an array');
    const allProjects = this._allProjectsIncludingArchived(projects, appState);
    const project = this._findProjectByTitleOrId(allProjects, command);
    const state = this._projectArchiveState(project, tasks, archivedTasks, appState, command, projects);
    return { ok: true, ...state };
  }

  async readbackProjectState(command = {}) {
    return this.readbackProjectArchiveState(command);
  }

  async _setProjectArchived(command = {}, archived) {
    const [projects, tasks, archivedTasks, appState] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    if (!Array.isArray(projects)) throw new Error('PluginAPI.getAllProjects() did not return an array');
    const allProjects = this._allProjectsIncludingArchived(projects, appState);
    const project = this._findProjectByTitleOrId(allProjects, command);
    const dryRun = command.dryRun !== false;
    const before = this._projectArchiveState(project, tasks, archivedTasks, appState, command, projects);
    const expected = command.expectedStateHash || command.expectedCurrentHash;
    const confirmToken = archived ? 'ARCHIVE_SP_PROJECT' : 'UNARCHIVE_SP_PROJECT';
    const warnings = [];

    if (archived && project.id === 'INBOX_PROJECT') {
      throw new Error('Inbox project cannot be archived');
    }
    if (!dryRun && command.confirm !== confirmToken) {
      throw new Error(`confirm must be ${confirmToken} for live ${archived ? 'archive' : 'unarchive'} writes`);
    }
    if (!dryRun && !expected) {
      throw new Error('expectedStateHash is required for live project archive writes');
    }
    if (expected && expected !== before.stateHash) {
      throw new Error(`Current project archive hash mismatch: expected ${expected}, got ${before.stateHash}`);
    }
    if (archived && command.requireNoOpenTasks !== false && before.counts.openTasks > 0) {
      throw new Error(`Project ${project.id} has ${before.counts.openTasks} open task(s)`);
    }
    if (archived && Array.isArray(command.keepProjectIds) && command.keepProjectIds.includes(project.id)) {
      throw new Error(`Project ${project.id} is in keepProjectIds`);
    }
    if (archived && command.requireMarker && (!before.marker || before.marker.present !== true)) {
      throw new Error(`Required marker not found for project ${project.id}: ${command.requireMarker}`);
    }

    const nextProjectPreview = {
      ...before.project,
      isArchived: archived,
      isDone: archived ? before.project.isDone : false,
      doneOn: archived ? before.project.doneOn : null,
    };
    const alreadyInTargetState = archived
      ? before.project.isArchived === true
      : before.project.isArchived === false
        && before.project.isDone === false
        && before.project.doneOn === null;
    const nextPreview = {
      ...before,
      project: nextProjectPreview,
      tree: {
        ...before.tree,
        visibleInActiveProjectTree: archived ? false : before.tree.presentInProjectTree === true,
      },
    };
    delete nextPreview.stateHash;
    nextPreview.stateHash = this._hashTree(nextPreview);

    const response = {
      ok: true,
      dryRun,
      updated: false,
      verified: dryRun || alreadyInTargetState,
      projectId: project.id,
      title: project.title,
      operation: archived ? 'archive' : 'unarchive',
      previousHash: before.stateHash,
      nextHash: nextPreview.stateHash,
      previous: before,
      nextPreview,
      warnings,
    };

    if (dryRun || alreadyInTargetState) {
      if (command.returnProject !== false) response.project = nextProjectPreview;
      return response;
    }

    const updates = archived
      ? { isArchived: true }
      : { isArchived: false, isDone: false, doneOn: null };
    await PluginAPI.updateProject(project.id, updates);

    const [readbackProjects, readbackTasks, readbackArchivedTasks, readbackAppState] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    const allReadbackProjects = this._allProjectsIncludingArchived(readbackProjects, readbackAppState);
    const readbackProject = this._findProject(allReadbackProjects, project.id);
    const readback = this._projectArchiveState(
      readbackProject,
      readbackTasks,
      readbackArchivedTasks,
      readbackAppState,
      command,
      readbackProjects
    );
    if (archived && readback.tree.visibleInActiveProjectTree) {
      warnings.push('Project is archived but still visible in project menu tree');
    }
    response.updated = true;
    response.verified = readback.project.isArchived === archived && readback.stateHash === response.nextHash;
    response.readbackHash = readback.stateHash;
    response.readback = readback;
    if (readback.stateHash !== response.nextHash) {
      warnings.push('Project archive readback hash differs from planned nextHash');
    }
    if (command.returnProject !== false) response.project = readback.project;
    return response;
  }

  _normalizeProjectUpdates(command = {}, renameOnly = false) {
    const rawUpdates = command.updates || {};
    if (!rawUpdates || typeof rawUpdates !== 'object' || Array.isArray(rawUpdates)) {
      throw new Error('updates must be an object');
    }
    const input = { ...rawUpdates };
    if (renameOnly) input.title = command.newTitle;

    const updates = {};
    Object.keys(input).forEach(key => {
      const value = input[key];
      if (key === 'title') {
        const title = String(value || '');
        if (!title.trim()) throw new Error('title must be a non-empty string');
        if (title.trim().length > 512) throw new Error('title is too long');
        updates.title = title.trim();
      } else if (key === 'isEnableBacklog' || key === 'is_enable_backlog') {
        if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
        updates.isEnableBacklog = value;
      } else if (key === 'description' || key === 'notes' || key === 'note') {
        const description = String(value || '');
        if (description.length > 20000) throw new Error('description is too long');
        updates.description = description;
      } else {
        throw new Error(`Unsupported project update field: ${key}`);
      }
    });
    if (!Object.keys(updates).length) {
      throw new Error(renameOnly ? 'newTitle is required' : 'updates must not be empty');
    }
    return updates;
  }

  async _setProjectUpdated(command = {}, renameOnly = false) {
    const [projects, tasks, archivedTasks, appState] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    if (!Array.isArray(projects)) throw new Error('PluginAPI.getAllProjects() did not return an array');
    const allProjects = this._allProjectsIncludingArchived(projects, appState);
    const project = this._findProjectByTitleOrId(allProjects, command);
    const dryRun = command.dryRun !== false;
    const updates = this._normalizeProjectUpdates(command, renameOnly);
    const before = this._projectArchiveState(project, tasks, archivedTasks, appState, command, projects);
    const expected = command.expectedStateHash || command.expectedCurrentHash;
    const confirmToken = renameOnly ? 'RENAME_SP_PROJECT' : 'UPDATE_SP_PROJECT';
    const warnings = [];

    if (!dryRun && command.confirm !== confirmToken) {
      throw new Error(`confirm must be ${confirmToken} for live project ${renameOnly ? 'rename' : 'update'} writes`);
    }
    if (!dryRun && !expected) {
      throw new Error('expectedStateHash is required for live project update writes');
    }
    if (expected && expected !== before.stateHash) {
      throw new Error(`Current project update hash mismatch: expected ${expected}, got ${before.stateHash}`);
    }

    const nextProjectPreview = {
      ...before.project,
      ...updates,
    };
    const alreadyInTargetState = Object.keys(updates).every(key => before.project[key] === nextProjectPreview[key]);
    const nextPreview = {
      ...before,
      project: nextProjectPreview,
    };
    delete nextPreview.stateHash;
    nextPreview.stateHash = this._hashTree(nextPreview);

    const response = {
      ok: true,
      dryRun,
      updated: false,
      verified: dryRun || alreadyInTargetState,
      projectId: project.id,
      title: project.title,
      operation: renameOnly ? 'rename' : 'update',
      updates,
      previousHash: before.stateHash,
      nextHash: nextPreview.stateHash,
      previous: before,
      nextPreview,
      warnings,
    };

    if (dryRun || alreadyInTargetState) {
      if (command.returnProject !== false) response.project = nextProjectPreview;
      return response;
    }

    await PluginAPI.updateProject(project.id, updates);

    const [readbackProjects, readbackTasks, readbackArchivedTasks, readbackAppState] = await Promise.all([
      PluginAPI.getAllProjects(),
      PluginAPI.getTasks(),
      PluginAPI.getArchivedTasks(),
      this._getMenuTreeState(),
    ]);
    const allReadbackProjects = this._allProjectsIncludingArchived(readbackProjects, readbackAppState);
    const readbackProject = this._findProject(allReadbackProjects, project.id);
    const readback = this._projectArchiveState(
      readbackProject,
      readbackTasks,
      readbackArchivedTasks,
      readbackAppState,
      command,
      readbackProjects
    );
    const matchesUpdates = (
      (updates.title === undefined || readback.project.title === nextProjectPreview.title) &&
      (updates.description === undefined || readback.project.description === nextProjectPreview.description) &&
      (updates.isEnableBacklog === undefined || readback.project.isEnableBacklog === nextProjectPreview.isEnableBacklog)
    );
    response.updated = true;
    response.verified = matchesUpdates && readback.stateHash === response.nextHash;
    response.readbackHash = readback.stateHash;
    response.readback = readback;
    if (readback.stateHash !== response.nextHash) {
      warnings.push('Project update readback hash differs from planned nextHash');
    }
    if (command.returnProject !== false) response.project = readback.project;
    return response;
  }

  async updateProjectSafe(command = {}) {
    return this._setProjectUpdated(command, false);
  }

  async renameProject(command = {}) {
    return this._setProjectUpdated(command, true);
  }

  async archiveProject(command = {}) {
    return this._setProjectArchived(command, true);
  }

  async unarchiveProject(command = {}) {
    return this._setProjectArchived(command, false);
  }

  async triggerSync() {
    try {
      await PluginAPI.triggerSync();
      return { ok: true, triggeredAt: new Date().toISOString() };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'SYNC_TRIGGER_FAILED',
          message: err && err.message ? err.message : String(err),
        },
      };
    }
  }

  // ── Command dispatch ──────────────────────────────────────────────────────

  async executeCommand(command) {
    await this.log(`→ ${command.action}`, 'info');
    const argSummary = command.data
      ? JSON.stringify(command.data).slice(0, 120)
      : command.taskId ? `taskId=${command.taskId}` : '';
    if (argSummary) await this.log(`  args: ${argSummary}`, 'debug');

    const startTime = Date.now();
    let result;

    try {
      switch (command.action) {
        case 'getTasks':
          result = await PluginAPI.getTasks(); break;
        case 'getArchivedTasks':
          result = await PluginAPI.getArchivedTasks(); break;
        case 'getCurrentContextTasks':
          result = await PluginAPI.getCurrentContextTasks(); break;
        case 'addTask':
          if (command.data.parentId) {
            const { parentId, title, ...rest } = command.data;
            const hasSyntax = /[@#+]/.test(title);
            const createTitle = hasSyntax
              ? title.replace(/@\w+/g, '').replace(/#\w+/g, '').replace(/\+\w+/g, '').trim()
              : title;
            const subtaskId = await PluginAPI.addTask({ ...rest, title: createTitle, parentId });
            if (hasSyntax) await PluginAPI.updateTask(subtaskId, { title });
            result = subtaskId;
          } else {
            result = await PluginAPI.addTask(command.data);
          }
          break;
        case 'updateTask':
          result = await PluginAPI.updateTask(command.taskId, command.data); break;
        case 'deleteProject':
          result = await PluginAPI.deleteProject(command.projectId); break;
        case 'deleteTask':
        case 'removeTask':
          result = { success: false, error: 'Task deletion not supported. Use updateTask({isDone: true}).' };
          break;
        case 'setTaskDone':
        case 'markTaskDone':
        case 'completeTask':
          result = await PluginAPI.updateTask(command.taskId, { isDone: true, doneOn: Date.now() }); break;
        case 'setTaskUndone':
        case 'markTaskUndone':
        case 'uncompleteTask':
          result = await PluginAPI.updateTask(command.taskId, { isDone: false, doneOn: null }); break;
        case 'addTimeToTask':
        case 'addTimeSpent': {
          const tasks = await PluginAPI.getTasks();
          const task = tasks.find(t => t.id === command.taskId);
          result = task
            ? await PluginAPI.updateTask(command.taskId, { timeSpent: task.timeSpent + (command.timeMs || 0) })
            : { error: 'Task not found' };
          break;
        }
        case 'setTimeEstimate':
          result = await PluginAPI.updateTask(command.taskId, { timeEstimate: command.timeMs || 0 }); break;
        case 'moveTaskToProject':
          result = await PluginAPI.updateTask(command.taskId, { projectId: command.projectId }); break;
        case 'addTagToTask': {
          const tasks = await PluginAPI.getTasks();
          const task = tasks.find(t => t.id === command.taskId);
          if (task) {
            const ids = [...task.tagIds];
            if (!ids.includes(command.tagId)) ids.push(command.tagId);
            result = await PluginAPI.updateTask(command.taskId, { tagIds: ids });
          } else {
            result = { error: 'Task not found' };
          }
          break;
        }
        case 'removeTagFromTask': {
          const tasks = await PluginAPI.getTasks();
          const task = tasks.find(t => t.id === command.taskId);
          result = task
            ? await PluginAPI.updateTask(command.taskId, { tagIds: task.tagIds.filter(id => id !== command.tagId) })
            : { error: 'Task not found' };
          break;
        }
        case 'getAllProjects':
          result = await PluginAPI.getAllProjects(); break;
        case 'addProject':
          result = await PluginAPI.addProject(command.data); break;
        case 'updateProject':
          result = await PluginAPI.updateProject(command.projectId, command.data); break;
        case 'enableProjectBacklog':
          result = await this.enableProjectBacklog(command); break;
        case 'moveTaskToBacklog':
          result = await this.moveTaskToBacklog(command); break;
        case 'moveTaskFromBacklog':
          result = await this.moveTaskFromBacklog(command); break;
        case 'updateProjectSupportIndex':
          result = await this.updateProjectSupportIndex(command); break;
        case 'readbackProjectAndTaskState':
          result = await this.readbackProjectAndTaskState(command); break;
        case 'pruneSupportIndexRecords':
          result = await this.pruneSupportIndexRecords(command); break;
        case 'deleteSupportIndexKey':
          result = await this.deleteSupportIndexKey(command); break;
        case 'readbackProjectState':
          result = await this.readbackProjectState(command); break;
        case 'updateProjectSafe':
          result = await this.updateProjectSafe(command); break;
        case 'renameProject':
          result = await this.renameProject(command); break;
        case 'readbackProjectArchiveState':
          result = await this.readbackProjectArchiveState(command); break;
        case 'archiveProject':
          result = await this.archiveProject(command); break;
        case 'unarchiveProject':
          result = await this.unarchiveProject(command); break;
        case 'triggerSync':
          result = await this.triggerSync();
          if (result && result.ok === false) {
            const message = result.error && result.error.message ? result.error.message : 'Sync trigger failed';
            throw new Error(`SYNC_TRIGGER_FAILED: ${message}`);
          }
          break;
        case 'getMenuTree':
          result = await this.getMenuTree(command); break;
        case 'setProjectTree':
          result = await this.setMenuTree('project', command.tree, command); break;
        case 'setTagTree':
          result = await this.setMenuTree('tag', command.tree, command); break;
        case 'createMenuFolder':
          result = await this.createMenuFolder(command); break;
        case 'moveMenuTreeItem':
          result = await this.moveMenuTreeItem(command); break;
        case 'getAllTags':
          result = await PluginAPI.getAllTags(); break;
        case 'addTag':
          result = await PluginAPI.addTag(command.data); break;
        case 'updateTag':
          result = await PluginAPI.updateTag(command.tagId, command.data); break;
        case 'deleteTag':
          result = await this.deleteTag(command); break;
        case 'deleteTaskSafe':
          result = await this.deleteTaskSafe(command); break;
        case 'getKanbanColumns':
          result = await this.getKanbanColumns(command); break;
        case 'getKanbanCapabilities':
          result = await this.getKanbanCapabilities(); break;
        case 'createKanbanBoard':
          result = await this.createKanbanBoard(command); break;
        case 'updateKanbanBoard':
          result = await this.updateKanbanBoard(command); break;
        case 'moveTaskToKanbanColumn':
          result = await this.moveTaskToKanbanColumn(command); break;
        case 'createKanbanColumn':
          result = await this.createKanbanColumn(command); break;
        case 'updateKanbanColumn':
          result = await this.updateKanbanColumn(command); break;
        case 'deleteKanbanColumn':
          result = await this.deleteKanbanColumn(command); break;
        case 'reorderKanbanColumns':
          result = await this.reorderKanbanColumns(command); break;
        case 'showSnack':
          try {
            result = await PluginAPI.showSnack({ msg: command.message, type: command.snackType || 'SUCCESS' });
          } catch (e) {
            result = { success: true, fallback: true };
          }
          break;
        case 'persistDataSynced':
          result = await PluginAPI.persistDataSynced(
            typeof command.data === 'string' ? command.data : JSON.stringify(command.data ?? null),
            command.key
          ); break;
        case 'loadSyncedData':
          result = await PluginAPI.loadSyncedData(command.key); break;
        case 'batchOperation':
          result = await this.executeBatchOperation(command.operations, command); break;
        default:
          throw new Error(`Unknown command action: ${command.action}`);
      }

      const ms = Date.now() - startTime;
      await this.writeCommandResponse(command.id, { success: true, result, executionTime: ms, timestamp: Date.now() });
      this.stats.commandsProcessed++;
      this.stats.lastCommandTime = Date.now();
      await this.log(`✓ ${command.action} [${ms}ms]`, 'info');

    } catch (error) {
      await this.log(`✗ ${command.action}: ${error.message}`, 'error');
      await this.writeCommandResponse(command.id, { success: false, error: error.message, timestamp: Date.now() });
      this.stats.errors++;
    }
  }

  async executeBatchOperation(operations, batchCommand = {}) {
    if (!Array.isArray(operations)) throw new Error('batchOperation operations must be an array');
    const menuTreeOps = new Set(['createMenuFolder', 'moveMenuTreeItem']);
    if (operations.some(op => menuTreeOps.has(op.action) && (batchCommand.dryRun === false || op.dryRun === false))) {
      throw new Error('Live menuTree writes are not supported in batchOperation; use setProjectTree/setTagTree with expectedCurrentHash.');
    }
    const results = [];
    for (const op of operations) {
      try {
        const operation = menuTreeOps.has(op.action)
          ? {
              ...op,
              dryRun: true,
              expectedCurrentHash: op.expectedCurrentHash || batchCommand.expectedCurrentHash,
            }
          : op;
        let result;
        switch (operation.action) {
          case 'addTask':    result = await PluginAPI.addTask(operation.data); break;
          case 'updateTask': result = await PluginAPI.updateTask(operation.taskId, operation.data); break;
          case 'addProject': result = await PluginAPI.addProject(operation.data); break;
          case 'createMenuFolder': result = await this.createMenuFolder(operation); break;
          case 'moveMenuTreeItem': result = await this.moveMenuTreeItem(operation); break;
          default: throw new Error(`Unsupported batch op: ${operation.action}`);
        }
        results.push({ success: true, result });
      } catch (e) {
        results.push({ success: false, error: e.message });
      }
    }
    return results;
  }

  // ── Hooks & UI ───────────────────────────────────────────────────────────

  registerHooks() {
    PluginAPI.registerHook('taskUpdate',        async (d) => this.sendEventToMCP('taskUpdate', d));
    PluginAPI.registerHook('taskComplete',      async (d) => this.sendEventToMCP('taskComplete', d));
    PluginAPI.registerHook('taskDelete',        async (d) => this.sendEventToMCP('taskDelete', d));
    PluginAPI.registerHook('currentTaskChange', async (d) => this.sendEventToMCP('currentTaskChange', d));
  }

  registerUI() {
    // SP auto-registers a sidebar entry for iFrame plugins via the manifest.
    // No explicit registerMenuEntry needed — that would create a duplicate.
  }

  async sendEventToMCP(eventType, eventData) {
    if (!this.isInitialized) return;
    try {
      await this._post('/events', { eventType, eventData, timestamp: Date.now(), source: 'super-productivity' });
    } catch (e) {
      await this.log(`Event send failed: ${e.message}`, 'warn');
    }
  }

  updateUI(data) {
    if (typeof window !== 'undefined' && window.postMessage) {
      try {
        window.postMessage({ type: 'mcp-bridge-update', data: { ...data, stats: this.stats, timestamp: Date.now() } }, '*');
      } catch (_) {}
    }
  }

  getStatus() {
    return {
      isInitialized: this.isInitialized,
      connectionState: this.connectionState,
      bridgeUrl: this.bridgeUrl,
      stats: this.stats,
      logBuffer: this.logBuffer,
      config: { pollingFrequency: Math.floor(this.config.commandCheckIntervalMs / 1000), logLevel: this.config.logLevel }
    };
  }

  async updatePollingFrequency(frequencySeconds) {
    const ms = frequencySeconds * 1000;
    if (ms >= 1000 && ms <= 60000) {
      this.config.commandCheckIntervalMs = ms;
      await this.saveConfig();
      this.startCommandProcessing();
      await this.log(`Polling updated to ${frequencySeconds}s`, 'info');
      return true;
    }
    return false;
  }

  async updateLogLevel(level) {
    if (!['debug', 'info', 'warn', 'error'].includes(level)) return false;
    this.config.logLevel = level;
    await this.saveConfig();
    await this.log(`Log level set to ${level}`, 'info');
    return true;
  }

  async log(message, level = 'info') {
    const threshold = LOG_LEVELS[this.config.logLevel] ?? 1;
    const msgLevel  = LOG_LEVELS[level] ?? 1;
    if (msgLevel < threshold) return;

    const entry = { id: ++this.logSeq, level, message, timestamp: Date.now() };
    this.logBuffer.push(entry);
    if (this.logBuffer.length > 200) this.logBuffer.shift();
    console.log(`[${new Date().toISOString()}] [${level.toUpperCase()}] MCP Bridge: ${message}`);
  }
}

// ── Bootstrap ──────────────────────────────────────────────────────────────

const mcpBridge = new MCPBridgePlugin();

const _start = () => mcpBridge.init().catch(console.error);
if (typeof plugin !== 'undefined' && typeof plugin.onReady === 'function') {
  plugin.onReady(_start);
} else {
  _start();
}

if (typeof plugin !== 'undefined' && typeof plugin.onUnload === 'function') {
  plugin.onUnload(() => {
    if (mcpBridge.commandWatchInterval) clearInterval(mcpBridge.commandWatchInterval);
  });
}

if (typeof window !== 'undefined') window.mcpBridge = mcpBridge;
