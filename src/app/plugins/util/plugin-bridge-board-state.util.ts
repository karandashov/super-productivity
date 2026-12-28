import { Injector } from '@angular/core';
import { DateAdapter } from '@angular/material/core';
import { PluginBoardCfg, PluginBoardsState } from '@super-productivity/plugin-api';
import { ViewCriteriaContextService } from '../../features/boards/view-criteria-context.service';
import { MenuTreeService } from '../../features/menu-tree/menu-tree.service';
import { TODAY_TAG } from '../../features/tag/tag.const';
import { Tag, TagState } from '../../features/tag/tag.model';
import { cloneBoardCfgs } from './plugin-bridge-state.util';

export const createPluginBoardsState = (
  injector: Injector,
  boardCfgs: readonly PluginBoardCfg[] | undefined,
  tagState: TagState | undefined,
  language: string | undefined,
  viewsEnabled: boolean,
): PluginBoardsState => {
  const context = injector.get(ViewCriteriaContextService).ctx();
  const tags = (tagState?.ids ?? [])
    .map((id) => tagState?.entities[id])
    .filter((tag): tag is Tag => !!tag && tag.id !== TODAY_TAG.id);
  return {
    boardCfgs: cloneBoardCfgs(boardCfgs),
    contractVersion: 20,
    capabilities: {
      updateBoardFields: ['panels', 'cols', 'boardCols'],
      createBoardVersion: 1,
      viewsEnabled,
    },
    semanticContext: {
      todayStr: context.todayStr,
      startOfNextDayDiffMs: context.startOfNextDayDiffMs,
      firstDayOfWeek: injector.get(DateAdapter).getFirstDayOfWeek(),
      language: new Intl.Collator(language || undefined, {
        sensitivity: 'base',
        numeric: true,
      }).resolvedOptions().locale,
      tagOrderIds: injector
        .get(MenuTreeService)
        .buildTagListInTreeOrder(tags)
        .map((tag) => tag.id),
    },
  };
};
