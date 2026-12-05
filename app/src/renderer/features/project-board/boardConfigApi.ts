import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { BoardConfig } from '../../../shared/boardConfig';
import { defaultBoardConfig, defaultKanbanView } from '../../../shared/boardConfig';

// Board settings belong to a workspace and a project (VERM-134): a project in
// two workspaces has a set in each, so the cache is keyed by both, and every
// read and write names the workspace. `workspaceId` null: not known (legacy
// storage with no workspace yet); the main process then uses the active one.
export const boardConfigKey = (workspaceId: string | null, projectId: string | null) =>
  ['board-config', workspaceId, projectId] as const;

export function useBoardConfig(projectId: string | null, workspaceId: string | null) {
  return useQuery<BoardConfig>({
    queryKey: boardConfigKey(workspaceId, projectId),
    queryFn: async () => {
      if (!projectId) return defaultBoardConfig('');
      const config = await window.vermilian.getBoardConfig(projectId, workspaceId ?? undefined);
      // Migrate: silently add kanban view to configs that predate it
      if (!config.views.find((v) => v.type === 'kanban')) {
        const migrated = { ...config, views: [...config.views, defaultKanbanView()] };
        // Unsaved is harmless: the board shows the added view either way.
        const saved = await window.vermilian.saveBoardConfig(migrated, config, workspaceId ?? undefined);
        return saved.ok ? migrated : config;
      }
      return config;
    },
    enabled: Boolean(projectId),
    staleTime: 30_000,
  });
}

export function useSaveBoardConfig(workspaceId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    // `base` is the settings `config` was made from, so only the change is saved
    // (VERM-151). Offline it fails now rather than being sent, stale, later.
    // The workspace is the one shown when the edit was made (VERM-134).
    networkMode: 'always',
    mutationFn: async ({ config, base }: { config: BoardConfig; base: BoardConfig }) => {
      const r = await window.vermilian.saveBoardConfig(config, base, workspaceId ?? undefined);
      if (!r.ok) throw new Error(r.error ?? 'The board settings could not be saved.');
    },
    onMutate: async ({ config }) => {
      // Optimistic update
      await qc.cancelQueries({ queryKey: boardConfigKey(workspaceId, config.boardId) });
      qc.setQueryData(boardConfigKey(workspaceId, config.boardId), config);
    },
    // The main process has already said why; show what is really stored.
    onError: (_e, { config }) => {
      void qc.invalidateQueries({ queryKey: boardConfigKey(workspaceId, config.boardId) });
    },
  });
}

export function useResetBoardConfig(workspaceId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: (projectId: string) => window.vermilian.resetBoardConfig(projectId, workspaceId ?? undefined),
    onSuccess: (_r, projectId) => {
      void qc.invalidateQueries({ queryKey: boardConfigKey(workspaceId, projectId) });
    },
  });
}
