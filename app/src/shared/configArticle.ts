// What makes an article _vermilian-config (VERM-167). Pure.

import { ARTICLE_CONFIG_VERSION } from './boardConfig';

export interface ConfigArticleIdentity {
  schema: 1;
  serverUrl: string; // normaliseServerUrl()
  articleId: string;
  project: string; // short name
  title: string;
}

/** One spelling per server; null when it is not a web address. */
export function normaliseServerUrl(url: string): string | null {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** A remembered identity, or null when the file holds anything else. */
export function parseConfigArticleIdentity(raw: string): ConfigArticleIdentity | null {
  try {
    const v = JSON.parse(raw) as Partial<ConfigArticleIdentity> | null;
    const ok = v && v.schema === 1 && [v.serverUrl, v.articleId, v.project, v.title].every((s) => typeof s === 'string' && s !== '');
    return ok ? (v as ConfigArticleIdentity) : null;
  } catch {
    return null;
  }
}

/** Whether `raw` has the configuration's format. Content of any other kind is never replaced. */
export function configFormat(raw: string): 'ok' | 'not-config' | { tooNew: number } {
  let v: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim());
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'not-config';
    v = parsed as Record<string, unknown>;
  } catch {
    return 'not-config';
  }
  const isMap = (x: unknown) => typeof x === 'object' && x !== null && !Array.isArray(x);
  if ('version' in v && typeof v.version !== 'number') return 'not-config';
  if ('workspaces' in v && !Array.isArray(v.workspaces)) return 'not-config';
  if ('boards' in v && !isMap(v.boards)) return 'not-config';
  if ('dismissals' in v && !isMap(v.dismissals)) return 'not-config';
  // An article from before one of the sections existed lacks it, but never all.
  if (!('workspaces' in v) && !('boards' in v)) return 'not-config';
  if (typeof v.version === 'number' && v.version > ARTICLE_CONFIG_VERSION) return { tooNew: v.version };
  return 'ok';
}
