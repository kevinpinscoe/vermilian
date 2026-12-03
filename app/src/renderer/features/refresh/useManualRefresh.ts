import { useRef, useState } from 'react';

/**
 * A Refresh button's state. `scope` names what is being refreshed (a workspace,
 * an issue): a refresh still running for another scope neither disables this
 * one's button nor reports its failure here.
 */
export function useManualRefresh(scope: string, read: () => Promise<string[]>) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<{ scope: string; errors: string[] } | null>(null);
  const running = useRef(new Set<string>());

  async function run() {
    if (running.current.has(scope)) return;
    running.current.add(scope);
    setBusy(new Set(running.current));
    setFailed(null);
    let errors: string[];
    try {
      errors = await read();
    } catch (e) {
      errors = [String((e as { message?: unknown })?.message ?? e)];
    }
    running.current.delete(scope);
    setBusy(new Set(running.current));
    if (errors.length > 0) setFailed({ scope, errors });
  }

  return {
    busy: busy.has(scope),
    errors: failed?.scope === scope ? failed.errors : [],
    run: () => void run(),
  };
}
