// Selects the real YouTrack REST client or the in-memory e2e fake based on the
// VERMILIAN_E2E flag. All main-process code that makes YouTrack calls should
// import `youtrack` from here rather than from './youtrack' directly, so the
// e2e harness can run against deterministic fixtures with no network access.

import * as real from './youtrack';
import * as fake from './fakeYouTrack';
import { IS_E2E } from '../e2e';
import { guardConfigArticles } from './configArticleGuard';

// Annotating as `typeof real` gives callers the real client's signatures and
// makes tsc reject the fake if its surface ever drifts from the real one.
// Configuration-article calls are refused on a machine-local computer (VERM-254).
export const youtrack: typeof real = guardConfigArticles(IS_E2E ? (fake as typeof real) : real);
