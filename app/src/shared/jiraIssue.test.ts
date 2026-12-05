import { describe, it, expect } from 'vitest';
import { jiraIssueUrl, toJiraIssueRow, youtrackIssueUrl, type JiraSearchIssue } from './jiraIssue';

const SITE = 'https://example.atlassian.net';

function issue(overrides: Partial<JiraSearchIssue> = {}): JiraSearchIssue {
  return {
    id: '10001',
    key: 'DEMO-1',
    fields: {
      summary: 'Do the thing',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      priority: { name: 'High' },
      updated: '2026-11-09T14:00:00.000+0000',
    },
    ...overrides,
  };
}

describe('jiraIssueUrl', () => {
  it('links to the issue on the site', () => {
    expect(jiraIssueUrl(SITE, 'SRE-4446')).toBe(`${SITE}/browse/SRE-4446`);
  });

  it('tolerates trailing slashes on the site URL', () => {
    expect(jiraIssueUrl(`${SITE}//`, 'SRE-4446')).toBe(`${SITE}/browse/SRE-4446`);
  });

  it('encodes the key', () => {
    expect(jiraIssueUrl(SITE, 'A B-1')).toBe(`${SITE}/browse/A%20B-1`);
  });
});

describe('toJiraIssueRow', () => {
  it('maps key, summary, status, category, priority, updated and the browse URL', () => {
    expect(toJiraIssueRow(issue(), SITE)).toEqual({
      key: 'DEMO-1',
      summary: 'Do the thing',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      priority: 'High',
      updated: '2026-11-09T14:00:00.000+0000',
      url: 'https://example.atlassian.net/browse/DEMO-1',
    });
  });

  it('tolerates a trailing slash on the site URL', () => {
    expect(toJiraIssueRow(issue(), `${SITE}/`).url).toBe(`${SITE}/browse/DEMO-1`);
  });

  it('defaults a missing priority (no priority field on the project) to empty', () => {
    const r = toJiraIssueRow(issue({ fields: { summary: 'x', priority: null } }), SITE);
    expect(r.priority).toBe('');
  });

  it('defaults every field when fields is absent', () => {
    expect(toJiraIssueRow({ id: '1', key: 'X-1' }, SITE)).toEqual({
      key: 'X-1',
      summary: '',
      status: '',
      statusCategory: '',
      priority: '',
      updated: '',
      url: `${SITE}/browse/X-1`,
    });
  });
});

describe('youtrackIssueUrl (VERM-204)', () => {
  it('builds the issue page on the server, by readable or entity ID', () => {
    expect(youtrackIssueUrl('https://yt.example.com/', 'TEST-2')).toBe('https://yt.example.com/issue/TEST-2');
    expect(youtrackIssueUrl('https://yt.example.com/youtrack', '2-17')).toBe('https://yt.example.com/youtrack/issue/2-17');
    expect(youtrackIssueUrl('https://yt.example.com', 'a/../b')).toBe('https://yt.example.com/issue/a%2F..%2Fb');
  });
});
