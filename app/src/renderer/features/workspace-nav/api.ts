import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { VermilianConfig, YouTrackProject } from '../../../shared/workspace';
import type { ActiveWorkspaceContext } from '../../../shared/activeWorkspace';
import { useToastStore } from '../../stores/toast';
import { STORAGE_STATUS_QUERY_KEY } from '../settings/storageStatus';
import { connectionErrorMessage } from '../settings/errors';
import { trackerFailureOf } from '../../../shared/ticketAvailability';

export const WORKSPACE_CONFIG_QUERY_KEY = ['workspace', 'config'] as const;
// The per-machine active workspace and its backend context (VERM-46).
export const ACTIVE_WORKSPACE_QUERY_KEY = ['workspace', 'active'] as const;

// The YouTrack project list. Import this rather than writing the array inline,
// so every invalidation names the key the hook registers.
export const PROJECTS_QUERY_KEY = ['youtrack', 'projects'] as const;

/**
 * Why the project list could not be read (VERM-233), or null when it was. A
 * credential that does not resolve is a typed failure from the main process
 * (never an empty list); its message names the reference at most. Other
 * failures (a rejected token, an unreachable server) keep their summary.
 */
export function projectsUnavailable(error: unknown): { message: string; credential: boolean } | null {
  if (!error) return null;
  const failure = trackerFailureOf(error);
  if (failure?.scope === 'connection' && failure.cause === 'credential') return { message: failure.message, credential: true };
  return { message: connectionErrorMessage(error), credential: false };
}

export function useProjects() {
  return useQuery<YouTrackProject[]>({
    queryKey: PROJECTS_QUERY_KEY,
    queryFn: () => window.vermilian.getProjects(),
    // The rail that holds this query never unmounts, so before VERM-120 a
    // project renamed in YouTrack kept its old name until Force resync or a
    // restart. Coming back to the window now refetches once the list is a
    // minute old; the Add projects dialog also refetches whenever it opens.
    staleTime: 60 * 1000,
    refetchOnWindowFocus: true,
  });
}

// Layout saves in flight, per client (VERM-161). Not React Query's isMutating:
// a mutation still counts as running inside its own onSuccess and onError,
// where the layout is read again and that read must be believed.
const pendingSaves = new WeakMap<QueryClient, number>();
export function countSave(queryClient: QueryClient, change: 1 | -1): void {
  pendingSaves.set(queryClient, (pendingSaves.get(queryClient) ?? 0) + change);
}

// True while the first-launch layout is shown but could not be stored
// (VERM-161). Until it is stored, or a stored one is found, an empty answer
// says nothing new.
export const UNSAVED_DEFAULT_QUERY_KEY = ['workspace', 'unsaved-default'] as const;

/**
 * Reads the layout. A component that mounts during a save sends a read of its
 * own, and the main process answers it from before the save: on first launch
 * with null, which emptied the board and lost what was typed in it (VERM-161).
 * While a save is pending the layout shown stays; the save's end reads again.
 */
export async function readWorkspaceConfig(
  queryClient: QueryClient,
  read: () => Promise<VermilianConfig | null>,
): Promise<VermilianConfig | null> {
  const answer = await read();
  const shown = queryClient.getQueryData<VermilianConfig | null>(WORKSPACE_CONFIG_QUERY_KEY);
  if (shown && (pendingSaves.get(queryClient) ?? 0) > 0) return shown;
  if (shown && answer === null && queryClient.getQueryData<boolean>(UNSAVED_DEFAULT_QUERY_KEY)) return shown;
  if (answer !== null) queryClient.setQueryData(UNSAVED_DEFAULT_QUERY_KEY, false);
  return answer;
}

/**
 * Whether shared project membership is on (VERM-134): the storage marker's
 * schema, read by the main process. False until known, so the rail never
 * offers a shared add the main process would then refuse. The main process
 * checks again on every save, from a fresh marker read.
 */
export function useSharedMembership(): boolean {
  return useQuery({
    queryKey: STORAGE_STATUS_QUERY_KEY,
    queryFn: () => window.vermilian.getStorageStatus(),
    staleTime: 60 * 1000,
  }).data?.sharedMembership === true;
}

// Whether shared membership could be turned on here: the same condition under
// which Settings → Workspace storage offers the switch.
export function useSharedMembershipAvailable(): boolean {
  const v = useQuery({
    queryKey: STORAGE_STATUS_QUERY_KEY,
    queryFn: () => window.vermilian.getStorageStatus(),
    staleTime: 60 * 1000,
  }).data;
  return !!v && v.mode === 'per-workspace' && v.guard.allowed;
}

export function useWorkspaceConfig() {
  const queryClient = useQueryClient();
  return useQuery<VermilianConfig | null>({
    queryKey: WORKSPACE_CONFIG_QUERY_KEY,
    queryFn: () => readWorkspaceConfig(queryClient, () => window.vermilian.getWorkspaceConfig()),
  });
}

/** Whether the layout shown is a first-launch one that could not be stored. */
export function useUnsavedDefault(): boolean {
  return useQuery<boolean>({
    queryKey: UNSAVED_DEFAULT_QUERY_KEY,
    queryFn: () => false,
    enabled: false,
    initialData: false,
  }).data;
}

// How often, and how many times, a tentative answer is re-checked (VERM-123).
// A minute in all: long enough to outlast a slow first credential or network
// at start-up; after that only a window refocus re-checks.
export const ACTIVE_WORKSPACE_RECHECK_MS = 5_000;
export const ACTIVE_WORKSPACE_RECHECK_LIMIT = 12;

/** Whether to re-check a tentative active-workspace answer, and when. */
export function activeWorkspaceRecheckInterval(
  data: Pick<ActiveWorkspaceContext, 'tentative'> | undefined,
  updates: number,
): number | false {
  return data?.tentative && updates <= ACTIVE_WORKSPACE_RECHECK_LIMIT ? ACTIVE_WORKSPACE_RECHECK_MS : false;
}

export function useActiveWorkspace() {
  return useQuery<ActiveWorkspaceContext>({
    queryKey: ACTIVE_WORKSPACE_QUERY_KEY,
    queryFn: () => window.vermilian.getActiveWorkspace(),
    // A fallback is not an answer to settle on: the stored choice was missing
    // or the list could not be read, so ask again (VERM-123).
    refetchInterval: (query) => activeWorkspaceRecheckInterval(query.state.data, query.state.dataUpdateCount),
  });
}

export const SAVE_WORKSPACE_CONFIG_KEY = ['save-workspace-config'];

export function useSaveWorkspaceConfig() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: SAVE_WORKSPACE_CONFIG_KEY,
    // Shown at once, so a second quick edit starts from the first one instead
    // of conflicting with it (VERM-151).
    onMutate: async ({ config }) => {
      countSave(queryClient, 1);
      await queryClient.cancelQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
      const previous = queryClient.getQueryData<VermilianConfig | null>(WORKSPACE_CONFIG_QUERY_KEY);
      queryClient.setQueryData(WORKSPACE_CONFIG_QUERY_KEY, config);
      return { previous };
    },
    // A refusal resolves with ok: false, so it has to be raised here or the
    // user never learns the change was not saved (VERM-72).
    // `base` is the layout `config` was made from, so only the change is
    // saved and another computer's changes are kept (VERM-151).
    // networkMode: a save made offline fails now and says so; React Query would
    // otherwise hold it in memory and send it, stale, on reconnection.
    networkMode: 'always',
    mutationFn: async ({ config, base }: { config: VermilianConfig; base: VermilianConfig | null }) => {
      const result = await window.vermilian.saveWorkspaceConfig(config, base);
      if (!result.ok) throw new Error(result.error ?? 'The workspace change could not be saved.');
      return result;
    },
    onSuccess: () => {
      countSave(queryClient, -1);
      queryClient.setQueryData(UNSAVED_DEFAULT_QUERY_KEY, false);
      // Not while a later edit is still saving: the reload would not hold it yet.
      if (queryClient.isMutating({ mutationKey: SAVE_WORKSPACE_CONFIG_KEY }) > 1) return;
      void queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ACTIVE_WORKSPACE_QUERY_KEY });
    },
    onError: (error, { base }, context) => {
      countSave(queryClient, -1);
      useToastStore.getState().show('negative', error.message);
      // The first-launch layout has nothing stored to go back to. It stays,
      // with a Retry in the rail (VERM-161).
      if (base === null && !context?.previous) {
        queryClient.setQueryData(UNSAVED_DEFAULT_QUERY_KEY, true);
        return;
      }
      // Back to what was there, so trying again is still a change to save.
      if (context) queryClient.setQueryData(WORKSPACE_CONFIG_QUERY_KEY, context.previous);
      void queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
    },
  });
}
