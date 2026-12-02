/**
 * Client half of the livegrep bundle: two independent sidebar-foot actions.
 *
 * - Title search: fuzzy match (an fzf FuzzyMatchV2 port) over
 *   "workspace title + session title" for every non-archived Session.
 * - Session grep: literal search of user-message text inside the Session logs,
 *   executed by the Host half over the ids this half names.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-livegrep',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const useSyncExternalStore = React.useSyncExternalStore;

    /** Dictionary namespace owned by this plugin. */
    const NS = 'dsh-livegrep';

    const en = {
      'action.label': 'Livegrep sessions',
      'dialog.title': 'Livegrep sessions',
      'dialog.placeholder': 'title:keyword1 keyword2 ...',
      'dialog.empty': 'No session matches',
      'time.now': 'now',
      'time.minutes': '{n}min',
      'time.hours': '{n}h',
      'time.days': '{n}d',
      'time.months': '{n}mo',
      'time.years': '{n}y',
      'shortcut.title': 'Livegrep sessions',
    };

    const zh = {
      'action.label': 'livegrep 会话',
      'dialog.title': 'livegrep 会话',
      'dialog.placeholder': 'title:keyword1 keyword2 ...',
      'dialog.empty': '没有匹配的会话',
      'time.now': '刚刚',
      'time.minutes': '{n}分钟',
      'time.hours': '{n}小时',
      'time.days': '{n}天',
      'time.months': '{n}个月',
      'time.years': '{n}年',
      'shortcut.title': 'livegrep 会话',
    };

    /** One open/closed store per modal; both seats are root-scoped slots. */
    function createOpenStore() {
      const listeners = new Set();
      let opened = false;
      return {
        set(next) {
          if (opened === next) return;
          opened = next;
          for (const listener of [...listeners]) listener();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        get() {
          return opened;
        },
      };
    }

    const titleStore = createOpenStore();

    function useOpen(store) {
      return useSyncExternalStore(
        listener => store.subscribe(listener),
        () => store.get(),
      );
    }

    /** Same buckets as the sidebar rows' compact relative time. */
    function relativeTime(at, now) {
      const MIN = 60000;
      const HOUR = 3600000;
      const DAY = 86400000;
      const diff = Math.max(0, now - at);
      if (diff < MIN) return { unit: 'now', n: 0 };
      if (diff < HOUR) return { unit: 'minutes', n: Math.floor(diff / MIN) };
      if (diff < DAY) return { unit: 'hours', n: Math.floor(diff / HOUR) };
      if (diff < 30 * DAY) return { unit: 'days', n: Math.floor(diff / DAY) };
      if (diff < 365 * DAY) return { unit: 'months', n: Math.floor(diff / (30 * DAY)) };
      return { unit: 'years', n: Math.floor(diff / (365 * DAY)) };
    }

    function timeLabel(updatedAt, now, t) {
      const { unit, n } = relativeTime(updatedAt, now);
      return unit === 'now' ? t('time.now') : t('time.' + unit, { n });
    }

    // ---------------------------------------------------------------------
    // fzf FuzzyMatchV2 port (junegunn/fzf src/algo/algo.go, default scheme).
    // ---------------------------------------------------------------------

    const SCORE_MATCH = 16;
    const SCORE_GAP_START = -3;
    const SCORE_GAP_EXTENSION = -1;
    const BONUS_BOUNDARY = SCORE_MATCH / 2;
    const BONUS_NON_WORD = SCORE_MATCH / 2;
    const BONUS_CAMEL_123 = BONUS_BOUNDARY + SCORE_GAP_EXTENSION;
    const BONUS_CONSECUTIVE = -(SCORE_GAP_START + SCORE_GAP_EXTENSION);
    const BONUS_FIRST_CHAR_MULTIPLIER = 2;
    const BONUS_BOUNDARY_WHITE = BONUS_BOUNDARY + 2;
    const BONUS_BOUNDARY_DELIMITER = BONUS_BOUNDARY + 1;

    const CLASS_WHITE = 0;
    const CLASS_NON_WORD = 1;
    const CLASS_DELIMITER = 2;
    const CLASS_LOWER = 3;
    const CLASS_UPPER = 4;
    const CLASS_LETTER = 5;
    const CLASS_NUMBER = 6;

    const DELIMITER_CHARS = '/,:;|';
    const WHITE_CHARS = ' \t\n\v\f\r';
    const CLASS_COUNT = 7;

    const LOWER_RE = /\p{Ll}/u;
    const UPPER_RE = /\p{Lu}/u;
    const NUMBER_RE = /\p{N}/u;
    const LETTER_RE = /\p{L}/u;
    const SPACE_RE = /[\s\u0085]/u;
    const UPPER_TEST_RE = /\p{Lu}/u;

    const classCache = new Map();
    const lowerCache = new Map();

    function asciiClass(code) {
      if (code >= 97 && code <= 122) return CLASS_LOWER;
      if (code >= 65 && code <= 90) return CLASS_UPPER;
      if (code >= 48 && code <= 57) return CLASS_NUMBER;
      const ch = String.fromCharCode(code);
      if (WHITE_CHARS.includes(ch)) return CLASS_WHITE;
      if (DELIMITER_CHARS.includes(ch)) return CLASS_DELIMITER;
      return CLASS_NON_WORD;
    }

    function charClassOf(code) {
      let cls = classCache.get(code);
      if (cls !== undefined) return cls;
      if (code <= 127) {
        cls = asciiClass(code);
      } else {
        const ch = String.fromCodePoint(code);
        if (LOWER_RE.test(ch)) cls = CLASS_LOWER;
        else if (UPPER_RE.test(ch)) cls = CLASS_UPPER;
        else if (NUMBER_RE.test(ch)) cls = CLASS_NUMBER;
        else if (LETTER_RE.test(ch)) cls = CLASS_LETTER;
        else if (SPACE_RE.test(ch)) cls = CLASS_WHITE;
        else if (DELIMITER_CHARS.includes(ch)) cls = CLASS_DELIMITER;
        else cls = CLASS_NON_WORD;
      }
      classCache.set(code, cls);
      return cls;
    }

    function lowerCode(code) {
      let lowered = lowerCache.get(code);
      if (lowered !== undefined) return lowered;
      const text = String.fromCodePoint(code).toLowerCase();
      lowered = Array.from(text).length === 1 ? text.codePointAt(0) : code;
      lowerCache.set(code, lowered);
      return lowered;
    }

    function bonusFor(prevClass, cls) {
      if (cls >= CLASS_NON_WORD) {
        if (prevClass === CLASS_WHITE) return BONUS_BOUNDARY_WHITE;
        if (prevClass === CLASS_DELIMITER) return BONUS_BOUNDARY_DELIMITER;
        if (prevClass === CLASS_NON_WORD) return BONUS_BOUNDARY;
      }
      if ((prevClass === CLASS_LOWER && cls === CLASS_UPPER)
        || (prevClass !== CLASS_NUMBER && cls === CLASS_NUMBER)) {
        return BONUS_CAMEL_123;
      }
      if (cls === CLASS_NON_WORD || cls === CLASS_DELIMITER) return BONUS_NON_WORD;
      if (cls === CLASS_WHITE) return BONUS_BOUNDARY_WHITE;
      return 0;
    }

    /** bonusMatrix[prevClass][class], as fzf precomputes it. */
    const BONUS_MATRIX = (() => {
      const matrix = [];
      for (let prev = 0; prev < CLASS_COUNT; prev++) {
        const row = new Array(CLASS_COUNT);
        for (let cls = 0; cls < CLASS_COUNT; cls++) row[cls] = bonusFor(prev, cls);
        matrix.push(row);
      }
      return matrix;
    })();

    /**
     * fzf FuzzyMatchV2 over one term.
     * @returns {{ score: number, positions: number[] } | null}
     */
    function fuzzyMatchV2(chars, pattern, caseSensitive) {
      const M = pattern.length;
      const N = chars.length;
      if (M === 0) return { score: 0, positions: [] };
      if (M > N) return null;

      const lowered = new Array(N);
      for (let i = 0; i < N; i++) {
        lowered[i] = caseSensitive ? chars[i] : lowerCode(chars[i]);
      }
      const patternCodes = new Array(M);
      for (let i = 0; i < M; i++) {
        patternCodes[i] = caseSensitive ? pattern[i] : lowerCode(pattern[i]);
      }
      const pchar0 = patternCodes[0];

      // Phase 2. Per-position bonus, first pattern row, and first occurrences.
      const bonusAt = new Array(N);
      const row0 = new Array(N);
      const consec0 = new Array(N);
      const firstPos = new Array(M).fill(0);
      let pidx = 0;
      let pchar = patternCodes[0];
      let lastIdx = 0;
      let prevH0 = 0;
      let prevClass = CLASS_WHITE;
      let inGap = false;
      let maxScore = 0;
      let maxScorePos = 0;

      for (let off = 0; off < N; off++) {
        const cls = charClassOf(chars[off]);
        const bonus = BONUS_MATRIX[prevClass][cls];
        bonusAt[off] = bonus;
        prevClass = cls;

        if (lowered[off] === pchar) {
          if (pidx < M) {
            firstPos[pidx] = off;
            pidx++;
            pchar = patternCodes[pidx < M ? pidx : M - 1];
          }
          lastIdx = off;
        }

        if (lowered[off] === pchar0) {
          const score = SCORE_MATCH + bonus * BONUS_FIRST_CHAR_MULTIPLIER;
          row0[off] = score;
          consec0[off] = 1;
          if (M === 1) {
            if (score > maxScore) {
              maxScore = score;
              maxScorePos = off;
            }
            // fzf stops at the first boundary hit for a one-char pattern.
            if (bonus >= BONUS_BOUNDARY) {
              inGap = false;
              break;
            }
          }
          inGap = false;
        } else {
          row0[off] = Math.max(prevH0 + (inGap ? SCORE_GAP_EXTENSION : SCORE_GAP_START), 0);
          consec0[off] = 0;
          inGap = true;
        }
        prevH0 = row0[off];
      }

      if (pidx !== M) return null;

      if (M === 1) {
        return { score: maxScore, positions: [maxScorePos] };
      }

      // Phase 3. Score matrix rows 1..M-1, restricted like fzf does.
      const f0 = firstPos[0];
      const width = lastIdx - f0 + 1;
      const total = width * M;
      const H = new Array(total).fill(0);
      const C = new Array(total).fill(0);
      for (let col = f0; col <= lastIdx; col++) {
        H[col - f0] = row0[col];
        C[col - f0] = consec0[col];
      }

      for (let row = 1; row < M; row++) {
        const f = firstPos[row];
        const rowChar = patternCodes[row];
        const base = row * width;
        const prevBase = (row - 1) * width;
        let rowGap = false;
        for (let col = f; col <= lastIdx; col++) {
          const slot = base + (col - f0);
          const left = col === f ? 0 : H[base + (col - 1 - f0)];
          const gapScore = rowGap ? left + SCORE_GAP_EXTENSION : left + SCORE_GAP_START;
          let matchScore = 0;
          let consecutive = 0;
          if (lowered[col] === rowChar) {
            matchScore = H[prevBase + (col - 1 - f0)] + SCORE_MATCH;
            let bonus = bonusAt[col];
            consecutive = C[prevBase + (col - 1 - f0)] + 1;
            if (consecutive > 1) {
              const firstBonus = bonusAt[col - consecutive + 1];
              if (bonus >= BONUS_BOUNDARY && bonus > firstBonus) {
                consecutive = 1;
              } else {
                bonus = Math.max(bonus, BONUS_CONSECUTIVE, firstBonus);
              }
            }
            if (matchScore + bonus < gapScore) {
              matchScore += bonusAt[col];
              consecutive = 0;
            } else {
              matchScore += bonus;
            }
          }
          C[slot] = consecutive;
          rowGap = matchScore < gapScore;
          const score = Math.max(matchScore, gapScore, 0);
          if (row === M - 1 && score > maxScore) {
            maxScore = score;
            maxScorePos = col;
          }
          H[slot] = score;
        }
      }

      // Phase 4. Backtrace to the matched code points.
      const positions = [];
      let i = M - 1;
      let j = maxScorePos;
      let preferMatch = true;
      while (j >= f0 && i >= 0) {
        const rowBase = i * width;
        const j0 = j - f0;
        const here = H[rowBase + j0];
        let diag = 0;
        let left = 0;
        if (i > 0 && j >= firstPos[i]) diag = H[rowBase - width + j0 - 1];
        if (j > firstPos[i]) left = H[rowBase + j0 - 1];
        const row = i;
        if (here > diag && (here > left || (here === left && preferMatch))) {
          positions.push(j);
          if (i === 0) break;
          i--;
        }
        preferMatch = C[row * width + j0] > 1
          || (row + 1 < M && j < lastIdx && (j + 1) >= firstPos[row + 1]
            && C[(row + 1) * width + j0 + 1] > 0);
        j--;
      }
      positions.sort((a, b) => a - b);
      return { score: maxScore, positions };
    }

    // ---------------------------------------------------------------------
    // Shared query parsing and row derivation.
    // ---------------------------------------------------------------------

    /** Whitespace-split terms with fzf's per-term smart case. */
    function parseQuery(query) {
      return query.trim().split(/\s+/).filter(term => term !== '')
        .map(term => ({
          chars: Array.from(term, ch => ch.codePointAt(0)),
          caseSensitive: UPPER_TEST_RE.test(term),
        }));
    }

    const DAY = 86400000;

    /** Hard recency ladder: 4h, 8h, 3d, 7d, then everything older. */
    const RECENCY_BUCKETS = [
      4 * 3600000,
      8 * 3600000,
      3 * DAY,
      7 * DAY,
    ];

    function recencyBucket(updatedAt, now) {
      const age = Math.max(0, now - updatedAt);
      for (let index = 0; index < RECENCY_BUCKETS.length; index += 1) {
        if (age <= RECENCY_BUCKETS[index]) return index;
      }
      return RECENCY_BUCKETS.length;
    }

    /** The fzf target: "workspace/title", the same text the row displays. */
    function splitTarget(workspace, title) {
      const workspaceChars = Array.from(workspace, ch => ch.codePointAt(0));
      const titleChars = Array.from(title, ch => ch.codePointAt(0));
      const chars = workspaceChars.length === 0
        ? titleChars
        : workspaceChars.concat([47], titleChars);
      return { workspaceChars, titleChars, chars };
    }

    /** Workspace title per Session, first Workspace wins (as the sidebar does). */
    function workspaceLabels(workspaces) {
      const labels = new Map();
      for (const workspace of workspaces) {
        for (const sessionId of workspace.sessionIds) {
          if (!labels.has(sessionId)) labels.set(sessionId, workspace.title);
        }
      }
      return labels;
    }

    /** Non-archived, non-blank, non-subagent Sessions: the searchable set. */
    function candidateIds(list, archivedSessionIds) {
      const archived = new Set(archivedSessionIds);
      const ids = [];
      for (const id of list.ids) {
        const summary = list.byId[id];
        if (summary === undefined) continue;
        if (summary.blank || summary.origin === 'subagent' || archived.has(summary.id)) continue;
        ids.push(id);
      }
      return ids;
    }

    const CSS = `
.dsh-livegrep-action { display: flex; align-items: center; gap: 8px; width: calc(100% + 4px); height: 42px; margin: 8px -2px 0; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.dsh-livegrep-action:hover { background: var(--dsw-alias-bg-layer-2); }
.dsh-livegrep-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.dsh-livegrep-backdrop { position: fixed; inset: 0; display: flex; align-items: flex-start; justify-content: center; padding: 12vh 16px 16px; background: rgba(0, 0, 0, 0.32); pointer-events: auto; }
.dsh-livegrep-panel { display: flex; flex-direction: column; width: min(640px, 92vw); max-height: 64vh; overflow: hidden; background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28); }
.dsh-livegrep-input { width: 100%; box-sizing: border-box; padding: 14px 16px; border: 0; border-bottom: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; outline: none; }
.dsh-livegrep-input::placeholder { color: var(--dsw-alias-label-secondary); }
.dsh-livegrep-hit { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dsh-livegrep-note { padding: 20px 16px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dsh-livegrep-backdrop-fill { padding: 12px 16px; }
.dsh-livegrep-panel-wide { width: min(550px, 92vw); height: calc(50vh - 12px); max-height: none; }
.dsh-livegrep-rail { justify-content: center; width: 100%; margin: 8px 0 0; padding: 0; }
.dsh-livegrep-title-list { flex: 1 1 auto; min-width: 0; overflow: auto; margin: 0; padding: 2px 0; list-style: none; }
.dsh-livegrep-title-row { position: relative; display: flex; flex-direction: column; justify-content: center; gap: 1px; width: 100%; padding: 5px 14px; border: 0; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; }
.dsh-livegrep-title-row:hover, .dsh-livegrep-title-row:focus-visible, .dsh-livegrep-title-row-active { background: var(--dsw-alias-bg-layer-2); outline: none; }
.dsh-livegrep-age-strip { position: absolute; left: 0; top: 6px; bottom: 6px; width: 3px; border-radius: 2px; }
.dsh-livegrep-title-line { display: flex; align-items: baseline; gap: 10px; width: 100%; min-width: 0; }
.dsh-livegrep-title-main { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; line-height: 20px; }
.dsh-livegrep-title-meta { flex: 0 1 auto; min-width: 0; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 16px; }
.dsh-livegrep-title-gap { flex: 1 1 auto; min-width: 0; }
.dsh-livegrep-title-time { flex: none; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 16px; }
.dsh-livegrep-activity-stack { display: flex; flex-direction: column; gap: 2px; width: 100%; margin-top: 4px; }
.dsh-livegrep-activity { display: flex; align-items: center; gap: 4px; width: 100%; }
.dsh-livegrep-activity-zone { flex: 1 1 0; min-width: 0; }
.dsh-livegrep-activity-rail { position: relative; display: block; height: 6px; border-radius: 2px; background: var(--dsw-alias-bg-layer-2); box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2); overflow: hidden; }
.dsh-livegrep-activity-label { flex: none; color: var(--dsw-alias-label-secondary); font-size: 9px; line-height: 1; }
.dsh-livegrep-activity-label-spacer { visibility: hidden; }
.dsh-livegrep-refine-older { position: absolute; top: 0; bottom: 0; right: 0; width: 3px; background: var(--dsw-alias-state-error-primary); }
.dsh-livegrep-activity-bar { position: absolute; top: 0; bottom: 0; min-width: 5px; background: var(--dsw-alias-state-success-primary); box-shadow: inset 0 -1px 0 rgba(0, 0, 0, 0.18); }

`;

    /** Plain magnifier, used by the title search. */
    function MagnifierIcon({ size }) {
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': true,
      },
      h('circle', { cx: 6.5, cy: 6.5, r: 4.5 }),
      h('path', { d: 'M9.8 9.8 L14 14' }));
    }

    function FooterAction({ wide, t, labelKey, onOpen }) {
      const label = t(labelKey);
      return h(React.Fragment, null,
        h('style', null, CSS),
        h('button', {
          type: 'button',
          className: wide ? 'dsh-livegrep-action' : 'dsh-livegrep-action dsh-livegrep-rail',
          'aria-label': label,
          title: label,
          onClick: onOpen,
        },
        h(MagnifierIcon, { size: 16 }),
        wide ? h('span', null, label) : null));
    }

    /** Renders one char run per highlight state, splitting at flag changes. */
    function highlighted(chars, hits) {
      const out = [];
      let index = 0;
      while (index < chars.length) {
        const on = hits[index] === true;
        let end = index;
        while (end < chars.length && (hits[end] === true) === on) end++;
        const text = chars.slice(index, end).map(code => String.fromCodePoint(code)).join('');
        out.push(on ? h('span', { key: index, className: 'dsh-livegrep-hit' }, text) : text);
        index = end;
      }
      return out;
    }

    /** Shared event wiring for a modal: Escape and outside-click close it. */
    function useModalChrome(store, isOpen) {
      React.useEffect(() => {
        if (!isOpen) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape') store.set(false);
        };
        document.addEventListener('keydown', onKeyDown);
        return () => { document.removeEventListener('keydown', onKeyDown); };
      }, [store, isOpen]);
    }

    function Backdrop({ onClose, fill, children }) {
      return h('div', {
        className: fill === true ? 'dsh-livegrep-backdrop dsh-livegrep-backdrop-fill' : 'dsh-livegrep-backdrop',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
      }, children);
    }

    // ---------------------------------------------------------------------
    // Title search modal.
    // ---------------------------------------------------------------------

    /** Activity rail spans this window, ending now. */
    const ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
    /** Messages closer than this merge into one stripe. */
    const ACTIVITY_GAP_MS = 30 * 60 * 1000
    /** A lone message still gets this much width so it stays visible. */
    const ACTIVITY_MIN_SPAN_MS = 60 * 1000
    /** One accent per keyword, reused cyclically after the fifth. */
    const REFINE_COLORS = ['#e5534b', '#e8890c', '#c9a227', '#3b82f6', '#8b5cf6']
    /** Left edge marker: how recently the Session changed. */
    const AGE_STRIP = [
      { within: 12 * 3600000, color: '#e5534b' },
      { within: 1.5 * 86400000, color: '#3b82f6' },
    ]
    const AGE_STRIP_OLDER = 'transparent'

    /** Feature toggle: the green activity heat-bar (and its fetch). */
    const ACTIVITY_RAIL_ENABLED = false

    /** Activity green, kept as a literal var so the rail row can share one style prop. */
    const ACTIVITY_GREEN = 'var(--dsw-alias-state-success-primary)'

    /** Boundary labels drawn after each bar, in the order the zones end. */
    const ACTIVITY_ZONE_LABELS = ['8h', '1d', '3d', '7d']

    /** Four equal rail quarters: up to 8h, 24h, 3 days, and 7 days. */
    const ACTIVITY_ZONES = [
      8 * 60 * 60 * 1000,
      24 * 60 * 60 * 1000,
      3 * 24 * 60 * 60 * 1000,
      7 * 24 * 60 * 60 * 1000,
    ]

    function TitleSearchDialog({ t, useSessions, useWorkspaces, onOpenSession }) {
      const isOpen = useOpen(titleStore);
      const list = useSessions(state => state);
      const workspaces = useWorkspaces(state => state.items);
      const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds);
      const [query, setQuery] = React.useState('');
      const [selected, setSelected] = React.useState(0);
      const [activity, setActivity] = React.useState(() => new Map());
      const [refine, setRefine] = React.useState({ phase: 'idle', byId: new Map() });
      const inputRef = React.useRef(null);
      const listRef = React.useRef(null);
      const latest = React.useRef({ list, archivedSessionIds });
      latest.current = { list, archivedSessionIds };

      React.useEffect(() => {
        if (!isOpen) return;
        setQuery('');
        setSelected(0);
      }, [isOpen]);

      React.useEffect(() => {
        const input = inputRef.current;
        if (isOpen && input !== null) input.focus();
      }, [isOpen]);

      useModalChrome(titleStore, isOpen);

      React.useEffect(() => {
        if (!ACTIVITY_RAIL_ENABLED || !isOpen) return undefined;
        setActivity(new Map());
        const snapshot = latest.current;
        const cutoff = Date.now() - ACTIVITY_WINDOW_MS;
        // `updatedAt` is the last session event, so a Session untouched since the
        // cutoff cannot hold a message inside the window: skipping it is exact.
        const sessions = candidateIds(snapshot.list, snapshot.archivedSessionIds)
          .filter((id) => {
            const summary = snapshot.list.byId[id];
            return summary !== undefined && summary.updatedAt >= cutoff;
          });
        // Nothing changed in a week: no rail to draw and no process to spawn.
        if (sessions.length === 0) return undefined;
        const controller = new AbortController();
        fetch(new URL('livegrep/activity', document.baseURI).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessions }),
          signal: controller.signal,
        })
          .then(response => (response.ok ? response.json() : { activity: {} }))
          .then((payload) => {
            if (controller.signal.aborted) return;
            setActivity(new Map(Object.entries(payload?.activity ?? {})));
          })
          .catch(() => {});
        return () => { controller.abort(); };
      }, [isOpen]);

      const labels = workspaceLabels(workspaces);
      // Only the first colon splits: the left half stays the fzf title query,
      // the right half refines the surviving Sessions by message content.
      const colonIndex = query.indexOf(':');
      const titleQuery = colonIndex < 0 ? query : query.slice(0, colonIndex);
      const refineKeywords = (colonIndex < 0 ? '' : query.slice(colonIndex + 1)).trim();
      const terms = parseQuery(titleQuery);
      const now = Date.now();
      const rows = [];
      for (const id of candidateIds(list, archivedSessionIds)) {
        const summary = list.byId[id];
        const title = summary.title === undefined ? '' : summary.title.trim();
        const workspace = labels.get(id) ?? '';
        const target = splitTarget(workspace, title);
        let score = 0;
        const hits = new Array(target.chars.length).fill(false);
        let matched = true;
        for (const term of terms) {
          const result = fuzzyMatchV2(target.chars, term.chars, term.caseSensitive);
          if (result === null) {
            matched = false;
            break;
          }
          score += result.score;
          for (const position of result.positions) hits[position] = true;
        }
        if (!matched) continue;
        // The row shows the title only; the Workspace moves to the meta line,
        // while the fzf target stays "workspace/title".
        const titleStart = target.workspaceChars.length === 0 ? 0 : target.workspaceChars.length + 1;
        rows.push({
          id,
          bucket: recencyBucket(summary.updatedAt, now),
          score,
          length: target.chars.length,
          time: summary.updatedAt,
          workspace,
          workspaceChars: target.workspaceChars,
          workspaceHits: hits.slice(0, target.workspaceChars.length),
          titleChars: target.titleChars,
          titleHits: hits.slice(titleStart),
          fallbackTitle: title === '',
          display: title === '' ? summary.displayTitle : null,
        });
      }

      if (terms.length === 0) rows.sort((a, b) => b.time - a.time);
      else rows.sort((a, b) => (a.bucket - b.bucket) || (b.score - a.score) || (a.length - b.length));

      const refineActive = refineKeywords !== '';
      const refineMatches = refineActive && refine.phase === 'done' ? refine.byId : null;
      const visibleRows = refineMatches === null ? rows : rows.filter(row => refineMatches.has(row.id));
      const active = visibleRows.length === 0 ? -1 : Math.min(selected, visibleRows.length - 1);
      const activeId = active >= 0 ? visibleRows[active].id : undefined;
      const refineIdsKey = rows.map(row => row.id).join('|');

      React.useEffect(() => {
        if (!isOpen || refineKeywords === '') {
          setRefine({ phase: 'idle', byId: new Map() });
          return undefined;
        }
        const ids = refineIdsKey === '' ? [] : refineIdsKey.split('|');
        if (ids.length === 0) {
          setRefine({ phase: 'done', byId: new Map() });
          return undefined;
        }
        const controller = new AbortController();
        setRefine({ phase: 'searching', byId: new Map() });
        const timer = setTimeout(async () => {
          try {
            const response = await fetch(new URL('livegrep/refine', document.baseURI).toString(), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessions: ids, query: refineKeywords }),
              signal: controller.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const payload = await response.json();
            const byId = new Map();
            for (const result of Array.isArray(payload?.results) ? payload.results : []) {
              if (typeof result?.id !== 'string' || !Array.isArray(result.times)) continue;
              const perKeyword = Array.isArray(result.perKeyword)
                ? result.perKeyword.filter(list => Array.isArray(list))
                : [];
              byId.set(result.id, { times: result.times, perKeyword });
            }
            setRefine({ phase: 'done', byId });
          } catch {
            if (controller.signal.aborted) return;
            setRefine({ phase: 'error', byId: new Map() });
          }
        }, 300);
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [isOpen, refineKeywords, refineIdsKey]);

      React.useEffect(() => {
        const node = listRef.current;
        if (node === null || active < 0) return;
        const child = node.children[active];
        if (child !== undefined) child.scrollIntoView({ block: 'nearest' });
      }, [active]);

      if (!isOpen) return null;

      const open = (id) => {
        titleStore.set(false);
        onOpenSession(id);
      };

      /** Project merged message times onto the four rail zones. */
      const projectZones = (times) => {
        const zones = ACTIVITY_ZONES.map(() => []);
        if (times === undefined || times.length === 0) return { zones, older: false };
        const windowStart = now - ACTIVITY_WINDOW_MS;
        let older = false;
        const merged = [];
        let current = null;
        for (const time of times) {
          if (time < windowStart) {
            older = true;
            continue;
          }
          if (time > now) continue;
          if (current !== null && time - current.end < ACTIVITY_GAP_MS) {
            current.end = time;
            continue;
          }
          current = { start: time, end: time };
          merged.push(current);
        }
        // Every bar reads left = that zone's near edge, right = its far edge.
        for (const segment of merged) {
          const nearAge = now - segment.end;
          const farAge = now - segment.start;
          const index = ACTIVITY_ZONES.findIndex(upper => nearAge <= upper);
          if (index < 0) continue;
          const lower = index === 0 ? 0 : ACTIVITY_ZONES[index - 1];
          const span = ACTIVITY_ZONES[index] - lower;
          const near = Math.max(0, Math.min((nearAge - lower) / span, 1));
          const far = Math.max(0, Math.min((farAge - lower) / span, 1));
          zones[index].push({ left: near * 100, width: Math.max((far - near) * 100, 0.35) });
        }
        return { zones, older };
      };

      const activityZones = (sessionId) => projectZones(activity.get(sessionId)).zones;
      const refineMarks = (sessionId) => projectZones(refine.byId.get(sessionId)?.times);

      const keywordColor = (index) => REFINE_COLORS[index % REFINE_COLORS.length];

      /** One coloured number per keyword, separated by spaces. */
      const keywordNumbers = (values) => {
        const nodes = [];
        values.forEach((value, index) => {
          if (index > 0) nodes.push(' ');
          nodes.push(h('span', { key: index, style: { color: keywordColor(index) } }, String(value)));
        });
        return nodes;
      };

      /** One rail row: the same four boxes, optional shared labels, one colour. */
      const railRow = (bars, older, color, showLabels, trailing) => h('span', { className: 'dsh-livegrep-activity' },
        ACTIVITY_ZONES.map((_, zoneIndex) => h(React.Fragment, { key: `zone-${zoneIndex}` },
          h('span', { className: 'dsh-livegrep-activity-zone' },
            h('span', { className: 'dsh-livegrep-activity-rail' },
              bars[zoneIndex].map((segment, segmentIndex) => h('span', {
                key: segmentIndex,
                className: 'dsh-livegrep-activity-bar',
                style: { left: `${segment.left}%`, width: `${segment.width}%`, background: color },
              })),
              older && zoneIndex === ACTIVITY_ZONES.length - 1
                ? h('span', { className: 'dsh-livegrep-refine-older', style: { background: color } })
                : null)),
          h('span', {
            className: showLabels
              ? 'dsh-livegrep-activity-label'
              : 'dsh-livegrep-activity-label dsh-livegrep-activity-label-spacer',
          }, ACTIVITY_ZONE_LABELS[zoneIndex]))),
        trailing === undefined ? null : trailing);

      const body = visibleRows.length === 0
        ? h('div', { className: 'dsh-livegrep-note' }, t('dialog.empty'))
        : h('ul', { className: 'dsh-livegrep-title-list', ref: listRef }, visibleRows.map((row, index) => {
          const marks = refineActive && refine.phase === 'done' ? refineMarks(row.id) : null;
          const age = Math.max(0, now - row.time);
          const stripColor = AGE_STRIP.find(step => age <= step.within)?.color ?? AGE_STRIP_OLDER;
          const value = marks === null ? undefined : refine.byId.get(row.id);
          const totals = value === undefined
            ? null
            : keywordNumbers(value.perKeyword.map(list => list.length));
          const keywordRows = [];
          if (value !== undefined) {
            value.perKeyword.forEach((times, keywordIndex) => {
              if (times.length === 0) return;
              const projection = projectZones(times);
              // Without the green rail, the first keyword row carries the labels.
              const showLabels = !ACTIVITY_RAIL_ENABLED && keywordRows.length === 0;
              keywordRows.push(h(React.Fragment, { key: `kw-${keywordIndex}` },
                railRow(projection.zones, projection.older, keywordColor(keywordIndex), showLabels)));
            });
          }
          const railCount = (ACTIVITY_RAIL_ENABLED ? 1 : 0) + keywordRows.length;
          return h('li', { key: row.id },
          h('button', {
            type: 'button',
            className: index === active
              ? 'dsh-livegrep-title-row dsh-livegrep-title-row-active'
              : 'dsh-livegrep-title-row',
            onClick: () => {
              if (index === active) open(row.id);
              else setSelected(index);
            },
          },
          h('span', { className: 'dsh-livegrep-age-strip', style: { background: stripColor } }),
          h('span', { className: 'dsh-livegrep-title-line' },
            h('span', { className: 'dsh-livegrep-title-main' },
              row.fallbackTitle
                ? row.display
                : highlighted(row.titleChars, row.titleHits)),
            row.workspaceChars.length === 0 && totals === null
              ? null
              : h('span', { className: 'dsh-livegrep-title-meta' },
                row.workspaceChars.length === 0 ? null : highlighted(row.workspaceChars, row.workspaceHits),
                totals === null ? null : (row.workspaceChars.length === 0 ? null : ' '),
                totals),
            h('span', { className: 'dsh-livegrep-title-gap' }),
            h('span', { className: 'dsh-livegrep-title-time' }, timeLabel(row.time, now, t))),
          railCount === 0
            ? null
            : h('span', { className: 'dsh-livegrep-activity-stack' },
              ACTIVITY_RAIL_ENABLED
                ? railRow(activityZones(row.id), false, ACTIVITY_GREEN, keywordRows.length === 0)
                : null,
              keywordRows)));
        }));

      return h(React.Fragment, null,
        h('style', null, CSS),
        h(Backdrop, { fill: true, onClose: () => titleStore.set(false) },
          h('div', {
            className: 'dsh-livegrep-panel dsh-livegrep-panel-wide',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('dialog.title'),
          },
          h('input', {
            ref: inputRef,
            className: 'dsh-livegrep-input',
            type: 'text',
            value: query,
            placeholder: t('dialog.placeholder'),
            'aria-label': t('dialog.title'),
            // A new query invalidates the old ranking, so the preview restarts
            // at the first row instead of hovering over a stale offset.
            onChange: (event) => {
              setQuery(event.target.value);
              setSelected(0);
            },
            onKeyDown: (event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setSelected(current => Math.min(current + 1, Math.max(rows.length - 1, 0)));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setSelected(current => Math.max(current - 1, 0));
              } else if (event.key === 'Enter' && activeId !== undefined) {
                event.preventDefault();
                open(activeId);
              }
            },
          }),
          body)));
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'shortcuts'],
      apply(ctx) {
        const locale = ctx.get('locale');
        if (locale === undefined) return;
        ctx.effect(() => locale.register(NS, { en, zh }), 'dsh-livegrep: dictionaries');

        const workspaceNavigation = ctx.get('uiWorkspace');
        const openSession = (sessionId) => {
          if (workspaceNavigation === undefined) return;
          workspaceNavigation.openSession(sessionId);
        };

        const translate = locale.bind(NS);

        // Cmd/Ctrl+P opens the title search. `regions` omits the terminal so the
        // shell keeps Ctrl+P, and the binding stays user-editable in Settings.
        const shortcuts = ctx.get('shortcuts');
        if (shortcuts !== undefined) {
          ctx.effect(() => shortcuts.register({
            id: 'livegrep.title',
            label: () => translate('shortcut.title'),
            aliases: ['livegrep', 'session titles', 'titles'],
            // No default binding: the command appears in Settings → Shortcuts as
            // "No shortcut" and each user records their own combination.
            defaults: {},
            regions: ['page', 'editable'],
            modals: [],
            resolve: () => ({ status: 'handled', run: () => titleStore.set(true) }),
          }), 'dsh-livegrep: title shortcut');
        }

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'livegrep',
          order: 10,
          locale: NS,
          inject: () => ({
            labelKey: 'action.label',
            onOpen: () => titleStore.set(true),
          }),
        }, FooterAction));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'livegrep',
          order: 10,
          locale: NS,
          inject: () => ({ onOpenSession: openSession }),
        }, TitleSearchDialog));

      },
    };
  },
});
