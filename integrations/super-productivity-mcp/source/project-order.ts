// getAppState хранит словарь без порядка NgRx. Порядок задаёт getAllProjects().
export const projectOrderIds = (
  appState: PluginAppState,
  projects: Project[],
): string[] => {
  const tree = appState?.menuTree?.projectTree;
  const entities = appState?.projects;
  if (
    !entities ||
    typeof entities !== 'object' ||
    Array.isArray(entities) ||
    !Array.isArray(projects)
  ) {
    throw new Error('Нет данных о порядке проектов Super Productivity');
  }

  const validateTree = (nodes: MenuTreeTreeNode[]): void => {
    if (!Array.isArray(nodes))
      throw new Error('Недоступно дерево проектов Super Productivity');
    for (const node of nodes) {
      if (
        !node ||
        typeof node.id !== 'string' ||
        !node.id ||
        (node.k !== MenuTreeKind.PROJECT && node.k !== MenuTreeKind.FOLDER)
      ) {
        throw new Error('Некорректный узел дерева проектов Super Productivity');
      }
      if (node.k === MenuTreeKind.FOLDER) validateTree(node.children);
    }
  };
  validateTree(tree);

  const active = new Set<string>();
  for (const [id, project] of Object.entries(entities)) {
    if (!id || !project || project.id !== id) {
      throw new Error('Некорректный снимок проектов Super Productivity');
    }
    if (!project.isArchived) active.add(id);
  }
  if (
    projects.length !== active.size ||
    projects.some(
      (project) => !project || project.isArchived || !active.delete(project.id),
    )
  ) {
    throw new Error('Список проектов Super Productivity изменился во время чтения');
  }
  return new ProjectMenuOrder(() => tree)
    .buildProjectListInTreeOrder(projects)
    .map((p) => p.id);
};
