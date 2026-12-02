import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { BoardConfig } from '../../../shared/boardConfig';
import { defaultBoardConfig, defaultKanbanView } from '../../../shared/boardConfig';

export function useBoardConfig(projectId: string | null) {
  return useQuery<BoardConfig>({
    queryKey: ['board-config', projectId],
    queryFn: async () => {
      if (!projectId) return defaultBoardConfig('');
      const config = await window.vermilian.getBoardConfig(projectId);
      // Migrate: silently add kanban view to configs that predate it
      if (!config.views.find((v) => v.type === 'kanban')) {
        const migrated = { ...config, views: [...config.views, defaultKanbanView()] };
        // Unsaved is harmless: the board shows the added view either way.
        const saved = await window.vermilian.saveBoardConfig(migrated, config);
        return saved.ok ? migrated : config;
      }
      return config;
    },
    enabled: Boolean(projectId),
    staleTime: 30_000,
  });
}

export function useSaveBoardConfig() {
  const qc = useQueryClient();
  return useMutation({
    // `base` is the settings `config` was made from, so only the change is saved
    // (VERM-151). Offline it fails now rather than being sent, stale, later.
    networkMode: 'always',
    mutationFn: async ({ config, base }: { config: BoardConfig; base: BoardConfig }) => {
      const r = await window.vermilian.saveBoardConfig(config, base);
      if (!r.ok) throw new Error(r.error ?? 'The board settings could not be saved.');
    },
    onMutate: async ({ config }) => {
      // Optimistic update
      await qc.cancelQueries({ queryKey: ['board-config', config.boardId] });
      qc.setQueryData(['board-config', config.boardId], config);
    },
    // The main process has already said why; show what is really stored.
    onError: (_e, { config }) => {
      void qc.invalidateQueries({ queryKey: ['board-config', config.boardId] });
    },
  });
}

export function useResetBoardConfig() {
  const qc = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: (projectId: string) => window.vermilian.resetBoardConfig(projectId),
    onSuccess: (_r, projectId) => {
      void qc.invalidateQueries({ queryKey: ['board-config', projectId] });
    },
  });
}
