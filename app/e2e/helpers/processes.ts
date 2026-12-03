import { execFileSync } from 'child_process';
import fs from 'fs';

/** When a process started, or null if it is not running. A pid alone can be reused. */
export function processStart(pid: number | undefined): string | null {
  if (!pid) return null;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[0] === 'Z' ? null : fields[19];
    }
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf-8' }).trim() || null;
  } catch {
    return null;
  }
}

export function sameProcess(pid: number | undefined, start: string | undefined): boolean {
  return !!pid && !!start && processStart(pid) === start;
}
