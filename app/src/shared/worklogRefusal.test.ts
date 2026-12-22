// VERM-290: why a worklog was refused, in plain English. Not every 403 means
// time tracking is off, so only a project setting read as off says so.
import { describe, expect, it } from 'vitest';
import { worklogRefusalText } from './worklogRefusal';

describe('worklogRefusalText', () => {
  it('time tracking off says so plainly, and that nothing was logged', () => {
    const text = worklogRefusalText({ reason: 'time-tracking-off', error: 'Forbidden' });
    expect(text).toMatch(/time tracking is turned off for this ticket's YouTrack project/i);
    expect(text).toMatch(/nothing was logged/i);
    expect(text).not.toMatch(/HTTP 403/);
  });

  it('a 403 that is not known to be time tracking names a permission problem first, and time tracking only as a possibility', () => {
    const text = worklogRefusalText({ reason: 'forbidden', error: 'Forbidden' });
    expect(text).toMatch(/403/);
    expect(text).toMatch(/permission|not be allowed/i);
    expect(text).toMatch(/may be off/i);
    expect(text).not.toMatch(/time tracking is turned off/i);
    expect(text).toMatch(/nothing was logged/i);
  });

  it("any other refusal quotes YouTrack's own message", () => {
    const text = worklogRefusalText({ error: 'Time tracking is disabled for this project' });
    expect(text).toContain('Time tracking is disabled for this project');
    expect(text).toMatch(/nothing was logged/i);
  });
});
