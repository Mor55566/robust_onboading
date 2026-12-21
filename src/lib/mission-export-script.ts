export const MISSION_EXPORT_SCRIPT = `/*
 * Read-only assignment checklist exporter — unified-locations version.
 * Run from DevTools Console while the assignments table is visible.
 *
 * Opens only assignment links in column 2. It never clicks the row checkbox.
 * Also records whether each assignment is paused (never clicks "הפעל").
 * Reads the location order from ⋯ → "ערוך" → "סדר" and leaves the edit
 * wizard with history.back() — it never presses "שמור" or "ביטול".
 */
(async () => {
  'use strict';

  const CONFIG = Object.freeze({
    ROW_SELECTOR: '[role="row"][aria-rowindex] [role="gridcell"][aria-colindex="2"] > a.black-text[href^="/assignment/"]',
    MODAL_SELECTOR: '.Page.Page__is-modal',
    CLOSE_SELECTOR: '[data-test-id="modal-close"]',
    ITEM_SELECTOR: '.AssignmentItem',
    PAUSED_BANNER_SELECTOR: '.HintBanner',
    PAUSED_TEXT: 'משימה זו מושהית',
    PAUSED_ICON_SELECTOR: 'use[href="#Pause_Filled_20x20"]',
    OPEN_TIMEOUT_MS: 5000,
    CLOSE_NAVIGATION_TIMEOUT_MS: 4000,
    BEFORE_OPEN_MIN_MS: 900,
    BEFORE_OPEN_MAX_MS: 1700,
    BEFORE_OPTION_CLICK_MIN_MS: 150,
    BEFORE_OPTION_CLICK_MAX_MS: 300,
    BEFORE_CLOSE_MIN_MS: 500,
    BEFORE_CLOSE_MAX_MS: 1000,
    BETWEEN_ROWS_MIN_MS: 1200,
    BETWEEN_ROWS_MAX_MS: 2400,
    DEFAULT_TEST_ROWS: 1,
    MAX_REQUESTED_ROWS: 1000,
    GRID_SELECTOR: '[data-test-id="assignments-table"] [role="grid"]',
    SCAN_STEP_DELAY_MS: 250,
    SCAN_LOAD_WAIT_MS: 8000,
    SCAN_MAX_IDLE_ROUNDS: 2,
    // Visitt dropped the .dropdown-button class; the ⋯ is the wrapper's own button.
    ACTIONS_TOGGLE_SELECTOR: '[data-test-id="assignment-actions-dropdown"] > button',
    EDIT_LINK_SELECTOR: 'a[data-test-id="edit-assignment-dropdown-button"]',
    EDIT_FORM_SELECTOR: 'form.assignment-form',
    // Read the location order from ⋯ → "ערוך" → "סדר". false: locations keep
    // the order of the task window's cards.
    READ_SITE_ORDER: true,
    ORDER_STEP_TITLE: 'סדר',
    ORDER_ROW_SELECTOR: '.site-sort-wrapper[data-id]',
    ORDER_TIMEOUT_MS: 6000,
    // White edit page: go back and retry ⋯ → "ערוך" this many times.
    EDIT_MAX_ATTEMPTS: 4,
    // Visitt's "סדר" step crashes (white page) if it opens before the company
    // data has loaded, so wait for Visitt's own queries to finish first.
    EDIT_SETTLE_MIN_MS: 1500,
    EDIT_DATA_QUIET_MS: 600,
    EDIT_DATA_TIMEOUT_MS: 15000,
    EDIT_DATA_FALLBACK_MS: 4000,
    PROGRESS_KEY: 'visitt-export-progress-v1',
    EDIT_RETRY_WAIT_MIN_MS: 1500,
    EDIT_RETRY_WAIT_MAX_MS: 2500,
    TRIGGER_SELECTOR: '.trigger-indicator',
    TOOLTIP_SELECTOR: '#tooltip-root .Tooltip .Tooltip-after',
    TOOLTIP_TIMEOUT_MS: 2000,
    TOOLTIP_GONE_TIMEOUT_MS: 1000,
    // "ריצה הבאה" can render a moment after the modal opens.
    NEXT_RUN_TIMEOUT_MS: 4000,
  });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function randomDelay(minMs, maxMs) {
    const duration = Math.floor(minMs + Math.random() * (maxMs - minMs + 1));
    return sleep(duration);
  }

  function waitFor(getValue, timeoutMs, description) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const value = getValue();
        if (value) {
          clearInterval(timer);
          resolve(value);
        } else if (Date.now() - started >= timeoutMs) {
          clearInterval(timer);
          reject(new Error(\`Timeout while waiting for \${description}\`));
        }
      }, 100);
    });
  }

  const clean = (value) => (value || '').replace(/\\s+/g, ' ').trim();

  function isVisible(element) {
    if (!(element instanceof HTMLElement) || !document.contains(element)) return false;

    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();

    const intersectsViewport =
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < innerHeight &&
      rect.left < innerWidth;

    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.opacity !== '0' &&
      intersectsViewport &&
      element.getAttribute('aria-hidden') !== 'true'
    );
  }

  function visibleModal() {
    return [...document.querySelectorAll(CONFIG.MODAL_SELECTOR)].find(isVisible) || null;
  }

  function assignmentLinkByHref(href) {
    return (
      [...document.querySelectorAll(CONFIG.ROW_SELECTOR)].find(
        (link) => link.href === href && isVisible(link)
      ) || null
    );
  }

  async function scanGridForHrefs(requestedCount) {
    const grid = document.querySelector(CONFIG.GRID_SELECTOR);

    if (!(grid instanceof HTMLElement)) {
      throw new Error('לא נמצאה הטבלה הווירטואלית; לא בוצעו לחיצות.');
    }

    const originalScrollTop = grid.scrollTop;
    const hrefs = new Set();
    const step = Math.max(100, Math.floor(grid.clientHeight * 0.75));

    const collect = () =>
      document
        .querySelectorAll(CONFIG.ROW_SELECTOR)
        .forEach((link) => hrefs.add(link.href));
    const fireScroll = () => grid.dispatchEvent(new Event('scroll', { bubbles: true }));
    const atBottom = () => grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 2;

    grid.scrollTop = 0;
    fireScroll();
    await sleep(CONFIG.SCAN_STEP_DELAY_MS);

    // The table lazy-loads more rows when the bottom is reached, so at the
    // bottom we nudge it and wait; stop only after several idle rounds.
    let idleRounds = 0;
    let countAtLastBottom = -1;
    let heightAtLastBottom = -1;

    while (hrefs.size < requestedCount && idleRounds < CONFIG.SCAN_MAX_IDLE_ROUNDS) {
      collect();

      if (!atBottom()) {
        grid.scrollTop = Math.min(grid.scrollTop + step, grid.scrollHeight);
        fireScroll();
        await sleep(CONFIG.SCAN_STEP_DELAY_MS);
        continue;
      }

      // At the bottom the table loads the next batch, sometimes several
      // seconds later and without changing its scroll height (checked by hand:
      // 45 -> 68 rows appeared with the height unchanged). Only plain scrolling
      // of the grid; wait and keep collecting, and count a round as idle only
      // when neither the row count nor the height grew since the last bottom.
      grid.scrollTop = grid.scrollHeight;
      fireScroll();

      const waitStarted = Date.now();
      const countBefore = hrefs.size;
      const heightBefore = grid.scrollHeight;
      while (Date.now() - waitStarted < CONFIG.SCAN_LOAD_WAIT_MS) {
        await sleep(250);
        collect();
        if (hrefs.size > countBefore || grid.scrollHeight > heightBefore) break;
      }
      await sleep(500);
      collect();

      const grew =
        hrefs.size > countAtLastBottom || grid.scrollHeight > heightAtLastBottom;
      countAtLastBottom = hrefs.size;
      heightAtLastBottom = grid.scrollHeight;
      idleRounds = grew ? 0 : idleRounds + 1;
      console.log(\`[סריקה] נמצאו עד כה \${hrefs.size} משימות\`);
    }

    grid.scrollTop = originalScrollTop;
    grid.dispatchEvent(new Event('scroll', { bubbles: true }));
    await sleep(150);

    return [...hrefs].slice(0, requestedCount);
  }

  async function findAssignmentLinkByScrolling(href) {
    const immediate = assignmentLinkByHref(href);
    if (immediate) return immediate;

    const grid = await waitFor(
      () => document.querySelector(CONFIG.GRID_SELECTOR),
      CONFIG.OPEN_TIMEOUT_MS,
      'the assignments grid'
    );

    const step = Math.max(100, Math.floor(grid.clientHeight * 0.75));

    grid.scrollTop = 0;
    grid.dispatchEvent(new Event('scroll', { bubbles: true }));
    await sleep(150);

    while (true) {
      const link = assignmentLinkByHref(href);
      if (link) return link;

      if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 2) break;

      const previousTop = grid.scrollTop;
      grid.scrollTop = Math.min(grid.scrollTop + step, grid.scrollHeight);
      grid.dispatchEvent(new Event('scroll', { bubbles: true }));
      await sleep(150);

      if (grid.scrollTop === previousTop) break;
    }

    return null;
  }

  // Why the crash happens (read from Visitt's own code, confirmed by hand on
  // 2026-12-21): the "סדר" step reports an analytics event that reads
  // company._id, and company comes from a query that may still be loading
  // when "סדר" is clicked right after the wizard appears. Waiting about 8
  // seconds before clicking made the same task open without any crash. So:
  // wait until the Apollo client (window.__APOLLO_CLIENT__) has no loading
  // query. Without a client, fall back to a fixed wait.
  async function waitForVisittData() {
    await sleep(CONFIG.EDIT_SETTLE_MIN_MS);
    const client = window.__APOLLO_CLIENT__;
    if (!client || typeof client.getObservableQueries !== 'function') {
      await sleep(CONFIG.EDIT_DATA_FALLBACK_MS);
      return;
    }
    const started = Date.now();
    let quietSince = null;
    while (Date.now() - started < CONFIG.EDIT_DATA_TIMEOUT_MS) {
      let loading = false;
      try {
        loading = [...client.getObservableQueries('active').values()].some(
          (query) => query.getCurrentResult().loading
        );
      } catch (error) {
        loading = false;
      }
      if (loading) {
        quietSince = null;
      } else {
        quietSince = quietSince ?? Date.now();
        if (Date.now() - quietSince >= CONFIG.EDIT_DATA_QUIET_MS) return;
      }
      await sleep(100);
    }
    console.warn('[סדר] Visitt עדיין טוען נתונים; ממשיך בכל זאת.');
  }

  // Visitt's own edit wizard crashes (white page) on some tasks when the "סדר"
  // step opens: TypeError reading '_id' of undefined. The page cannot be
  // recovered without a reload, which kills this script, so progress is kept
  // in localStorage: run the script again and finished tasks are skipped, and
  // tasks that crashed are exported in card order without the "סדר" step.
  function loadProgress() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG.PROGRESS_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        return { done: saved.done || {}, noOrder: saved.noOrder || [] };
      }
    } catch (error) {
      console.warn('[התקדמות] לא ניתן לקרוא התקדמות שמורה.', error);
    }
    return { done: {}, noOrder: [] };
  }

  function saveProgress(progress) {
    localStorage.setItem(CONFIG.PROGRESS_KEY, JSON.stringify(progress));
  }

  // Reads the location order from the edit wizard's "סדר" step, the way it
  // was checked by hand step by step:
  //   1. open ⋯ only when "ערוך" is not already showing (clicking ⋯ while
  //      the menu is open closes it);
  //   2. click "ערוך" (the page moves to /assignment/<id>/edit);
  //   3. click the "סדר" step and read the rows;
  //   4. history.back(), which returns to the task window (the caller then
  //      closes it with X).
  // It never presses "שמור" or "ביטול", so nothing is saved. \`returned\` is
  // false only when the page did not leave the edit wizard.
  async function readSiteOrder(modal, assignmentHref) {
    const assignmentId = new URL(assignmentHref).pathname.split('/')[2];
    // Checked by hand (2026-12-09): the menu's <ul> with "ערוך" exists only
    // while ⋯ is open, and a plain click() on the ⋯ button opens it. The link
    // is matched by its href, not by on-screen visibility: the window may be
    // scrolled after reading the items, which hid it from the old check.
    const editLinkFor = (id) =>
      [...document.querySelectorAll(CONFIG.EDIT_LINK_SELECTOR)].find(
        (link) =>
          link instanceof HTMLAnchorElement &&
          (link.getAttribute('href') || '').startsWith(\`/assignment/\${id}/edit\`)
      ) || null;
    const pageMatch = location.pathname.match(/^\\/assignment\\/([^/]+)/);
    const findEditLink = () =>
      editLinkFor(assignmentId) || (pageMatch ? editLinkFor(pageMatch[1]) : null);
    // Re-read the window and its ⋯ each time: Visitt may have re-rendered it
    // since it opened, and a click on a detached button does nothing.
    const currentToggle = () =>
      (visibleModal() || modal).querySelector(CONFIG.ACTIONS_TOGGLE_SELECTOR);

    let editLink = findEditLink();
    console.log('[סדר] תפריט ⋯', editLink ? 'כבר פתוח' : 'סגור, פותח אותו');
    for (let attempt = 1; !editLink && attempt <= 3; attempt += 1) {
      const toggle = currentToggle();
      if (!(toggle instanceof HTMLElement)) {
        console.warn('[סדר] כפתור ⋯ לא נמצא; המשימה תיוצא לפי סדר הכרטיסים.');
        return { siteOrder: [], returned: true };
      }
      toggle.scrollIntoView({ block: 'center' });
      await randomDelay(CONFIG.BEFORE_OPTION_CLICK_MIN_MS, CONFIG.BEFORE_OPTION_CLICK_MAX_MS);
      // Never click while the menu is open: that would close it.
      editLink = findEditLink();
      if (editLink) break;
      toggle.click();
      editLink = await waitFor(findEditLink, 1500, 'the "ערוך" link').catch(() => null);
      console.log('[סדר] ניסיון', attempt, 'לפתוח ⋯:', editLink ? 'נפתח' : 'לא נפתח');
    }
    if (!editLink) {
      console.warn(
        '[סדר] "ערוך" לא הופיע אחרי 3 ניסיונות; המשימה תיוצא לפי סדר הכרטיסים.',
        { assignmentId, page: location.pathname,
          links: [...document.querySelectorAll(CONFIG.EDIT_LINK_SELECTOR)].map((link) => link.getAttribute('href')) }
      );
      return { siteOrder: [], returned: true };
    }

    // The edit page sometimes comes up as a white page (the wizard never
    // renders). A retry by hand fixes it, so do the same: if the "סדר" step
    // does not show up, go back to the task window and try ⋯ → "ערוך" again.
    const findStepButton = () => {
      const step = [...document.querySelectorAll('.stepper-wrapper .step-wrapper')].find(
        (element) =>
          clean(element.querySelector('.step-title')?.textContent) ===
          CONFIG.ORDER_STEP_TITLE
      );
      return step?.querySelector('button.step-number-button[type="button"]') || null;
    };

    let siteOrder = [];
    let stepButton = null;
    for (let attempt = 1; attempt <= CONFIG.EDIT_MAX_ATTEMPTS && !stepButton; attempt += 1) {
      if (attempt > 1) {
        // Back to the task window with the ⋯ menu available again.
        if (location.pathname.endsWith('/edit')) history.back();
        const back = await waitFor(
          () => (!location.pathname.endsWith('/edit') && (visibleModal() || document.querySelector(CONFIG.GRID_SELECTOR))) || null,
          CONFIG.CLOSE_NAVIGATION_TIMEOUT_MS,
          'the task window after a blank edit page'
        ).catch(() => null);
        if (!back || !visibleModal()) {
          console.warn('[סדר] לא חזר לחלון המשימה אחרי עמוד לבן; המשימה תיוצא לפי סדר הכרטיסים.');
          return { siteOrder: [], returned: !location.pathname.endsWith('/edit') };
        }
        await randomDelay(CONFIG.EDIT_RETRY_WAIT_MIN_MS, CONFIG.EDIT_RETRY_WAIT_MAX_MS);
        editLink = findEditLink();
        if (!editLink) {
          const toggle = currentToggle();
          if (toggle instanceof HTMLElement) toggle.click();
          editLink = await waitFor(findEditLink, 1500, 'the "ערוך" link').catch(() => null);
        }
        if (!editLink) {
          console.warn('[סדר] "ערוך" לא הופיע בניסיון חוזר; המשימה תיוצא לפי סדר הכרטיסים.');
          return { siteOrder: [], returned: true };
        }
      }

      await randomDelay(CONFIG.BEFORE_OPTION_CLICK_MIN_MS, CONFIG.BEFORE_OPTION_CLICK_MAX_MS);
      editLink.click();
      console.log('[סדר] נכנס ל"ערוך", ניסיון', attempt);

      stepButton = await waitFor(findStepButton, CONFIG.ORDER_TIMEOUT_MS, 'the "סדר" step').catch(() => null);
      if (!stepButton) {
        console.warn('[סדר] עמוד העריכה לא נטען (כנראה עמוד לבן), ניסיון', attempt, 'מתוך', CONFIG.EDIT_MAX_ATTEMPTS);
      }
    }

    try {
      if (!stepButton) throw new Error('The edit wizard never rendered');

      await waitForVisittData();
      await randomDelay(CONFIG.BEFORE_OPTION_CLICK_MIN_MS, CONFIG.BEFORE_OPTION_CLICK_MAX_MS);
      stepButton.click();

      const rows = await waitFor(() => {
        const found = [...document.querySelectorAll(CONFIG.ORDER_ROW_SELECTOR)];
        return found.length ? found : null;
      }, CONFIG.ORDER_TIMEOUT_MS, 'the sorted locations');

      siteOrder = rows.map((row) => {
        const name = clean(row.querySelector('.site-name > div:first-child')?.textContent);
        const parents = [...row.querySelectorAll('.site-name .grey-text')]
          .map((element) => clean(element.textContent))
          .filter(Boolean);
        // The first parent is the building, which card locations leave out.
        return {
          id: row.getAttribute('data-id'),
          name,
          path: [...parents.slice(1), name].join(' < '),
        };
      });
      console.log('[סדר] נקראו', siteOrder.length, 'מיקומים');
    } catch (error) {
      console.warn('[סדר] מסך הסדר לא נקרא; המשימה תיוצא לפי סדר הכרטיסים.', error);
      // The wizard is gone and nothing replaced it: Visitt's React tree crashed.
      if (!document.querySelector('.stepper-wrapper') && !document.querySelector(CONFIG.EDIT_FORM_SELECTOR)) {
        return { siteOrder: [], returned: false, crashed: true };
      }
    }

    if (location.pathname.endsWith('/edit')) {
      history.back();
      try {
        await waitFor(
          () =>
            !location.pathname.endsWith('/edit') &&
            !document.querySelector(CONFIG.EDIT_FORM_SELECTOR),
          CONFIG.CLOSE_NAVIGATION_TIMEOUT_MS,
          'leaving the edit wizard'
        );
      } catch (error) {
        console.warn('[סדר] לא ניתן היה לצאת ממסך העריכה בבטחה.', error);
        return { siteOrder, returned: false };
      }
      console.log('[סדר] יצא ממסך העריכה אל', location.href);
    }

    return { siteOrder, returned: true };
  }

  function directChildrenByClass(root, className) {
    return [...root.children].filter((element) =>
      element.classList.contains(className)
    );
  }

  function parseNumericValue(value) {
    const normalized = clean(value).replace(/,/g, '.');

    if (!/^-?\\d+(?:\\.\\d+)?$/.test(normalized)) return null;

    const number = Number(normalized);
    return Number.isFinite(number) ? number : null;
  }

  function extractNumberDefinition(wrapper) {
    if (!(wrapper instanceof HTMLElement)) {
      return {
        unit: '',
        number_constraint_type: JSON.stringify({ type: 'free' }),
        number_min: null,
        number_max: null,
      };
    }

    const fields = directChildrenByClass(wrapper, 'readonly-field');
    const unit = clean(fields[0]?.textContent);
    const constraintField = fields[1] || null;

    const spanValues = constraintField
      ? [...constraintField.querySelectorAll('span')]
          .map((span) => parseNumericValue(span.textContent))
          .filter((value) => value !== null)
      : [];

    if (spanValues.length >= 2) {
      const minimum = spanValues[0];
      const maximum = spanValues[1];

      return {
        unit,
        number_constraint_type: JSON.stringify({
          type: 'between',
          min: minimum,
          max: maximum,
        }),
        number_min: minimum,
        number_max: maximum,
      };
    }

    return {
      unit,
      number_constraint_type: JSON.stringify({ type: 'free' }),
      number_min: null,
      number_max: null,
    };
  }

  function labelledValue(modal, label) {
    const labels = [...modal.querySelectorAll('span')];

    const labelElement = labels.find(
      (element) => clean(element.textContent) === label
    );

    if (!labelElement) return '';

    // Walk all sibling nodes, not just elements: some values (e.g. "ריצה הבאה")
    // are a bare text node right after the label span.
    let sibling = labelElement.nextSibling;

    while (sibling) {
      const value = clean(sibling.textContent);
      if (value) return value;
      sibling = sibling.nextSibling;
    }

    return '';
  }

  // Visitt shows "ריצה הבאה" as D/M/YY (e.g. 15/11/26). Export it as
  // YYYY-MM-DD so the importer can't mistake it for a US M/D/YY date.
  // The date is searched anywhere in the value (it may carry a time or extra
  // text); "היום" / "מחר" are resolved against the local date.
  function toIsoDate(value) {
    const pad = (n) => String(n).padStart(2, '0');
    const iso = (date) =>
      date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
    const match = value.match(/(\\d{1,2})[\\/.](\\d{1,2})[\\/.](\\d{2,4})/);
    if (match) {
      const day = Number(match[1]);
      const month = Number(match[2]);
      let year = Number(match[3]);
      if (year < 100) year += 2000;
      if (month < 1 || month > 12 || day < 1 || day > 31) return value;
      return year + '-' + pad(month) + '-' + pad(day);
    }
    const today = new Date();
    if (/היום|today/i.test(value)) return iso(today);
    if (/מחר|tomorrow/i.test(value)) {
      today.setDate(today.getDate() + 1);
      return iso(today);
    }
    return value;
  }

  const NEXT_RUN_LABEL = 'ריצה הבאה';

  // The label row's whole text minus the label, so it works whether the date
  // is a bare text node, its own span, or inside the label span itself.
  function readNextRunText(modal) {
    const label = [...modal.querySelectorAll('span')].find((element) =>
      clean(element.textContent).startsWith(NEXT_RUN_LABEL)
    );
    if (!label) return '';
    const sibling = labelledValue(modal, clean(label.textContent));
    if (sibling) return sibling;
    const rowText = clean(label.parentElement?.textContent);
    return clean(rowText.slice(rowText.indexOf(NEXT_RUN_LABEL) + NEXT_RUN_LABEL.length))
      .replace(/^:\\s*/, '');
  }

  function readNextRun(modal) {
    const date = toIsoDate(readNextRunText(modal));
    return /^\\d{4}-\\d{2}-\\d{2}$/.test(date) ? date : '';
  }

  async function waitForNextRun(modal) {
    if (extractPausedState(modal)) return;
    try {
      await waitFor(() => readNextRun(modal), CONFIG.NEXT_RUN_TIMEOUT_MS, 'ריצה הבאה');
    } catch {
      console.warn(
        'לא נמצאה "ריצה הבאה" במשימה:',
        clean(modal.querySelector('h2')?.textContent),
        JSON.stringify(readNextRunText(modal))
      );
    }
  }

  // A paused assignment shows a HintBanner with the pause icon and the text
  // "משימה זו מושהית" (next to a "הפעל" button, which is never touched here).
  function extractPausedState(modal) {
    return [...modal.querySelectorAll(CONFIG.PAUSED_BANNER_SELECTOR)].some(
      (banner) =>
        clean(banner.querySelector('.hint-text')?.textContent) ===
          CONFIG.PAUSED_TEXT ||
        Boolean(banner.querySelector(CONFIG.PAUSED_ICON_SELECTOR))
    );
  }

  // Visitt section headings ("מיקומים", "בדיקות") used to carry .title-small;
  // newer markup uses Tailwind classes (text-sm font-semibold), so match by text.
  const SECTION_HEADING_TEXTS = ['מיקומים', 'בדיקות'];

  function isSectionHeading(element) {
    return (
      element.matches('.title-small, .font-semibold') &&
      SECTION_HEADING_TEXTS.includes(clean(element.textContent))
    );
  }

  function sectionHeadings(root) {
    return [...root.querySelectorAll('.title-small, .font-semibold')].filter(
      isSectionHeading
    );
  }

  function extractLocations(root) {
    const heading = sectionHeadings(root).find(
      (element) => clean(element.textContent) === 'מיקומים'
    );

    if (!heading) return [];

    const locations = [];
    let sibling = heading.nextElementSibling;

    while (sibling && !isSectionHeading(sibling)) {
      const locationElements = sibling.children.length
        ? [...sibling.children]
        : [sibling];

      locationElements.forEach((element) => {
        // The visual building badge is nested inside the location row, but it
        // is not part of the location path. Read from a detached clone so the
        // live page remains untouched.
        const clone = element.cloneNode(true);
        clone.querySelectorAll?.('.item-badge').forEach((badge) => badge.remove());
        const value = clean(clone.textContent);
        if (value) locations.push(value);
      });

      sibling = sibling.nextElementSibling;
    }

    return [...new Set(locations)];
  }

  async function expandMultiSelectOptions(modal) {
    const items = [...modal.querySelectorAll(CONFIG.ITEM_SELECTOR)];

    for (const item of items) {
      const nameContainer = item.querySelector('.item-name');

      const directFields = nameContainer
        ? directChildrenByClass(nameContainer, 'readonly-field')
        : [];

      const rawType = clean(directFields.at(-1)?.textContent);

      if (rawType !== 'בחירה מרובה') continue;

      if (item.querySelectorAll('.multiselect-readonly-option').length) continue;

      const button = item.querySelector(
        'button.collapse-button[id^="collapse-button-"]'
      );

      if (
        !(button instanceof HTMLButtonElement) ||
        !/^אפשרויות\\s*\\(\\d+\\)$/.test(clean(button.childNodes[0]?.textContent))
      ) {
        throw new Error(
          'Safety stop: a multi-select item was found without the exact options button.'
        );
      }

      if (
        button.closest(
          '[data-test-id="assignment-actions-dropdown"], [data-test-id="assignments-actions-menu"]'
        )
      ) {
        throw new Error(
          'Safety stop: the options button resolved inside an actions menu.'
        );
      }

      await randomDelay(
        CONFIG.BEFORE_OPTION_CLICK_MIN_MS,
        CONFIG.BEFORE_OPTION_CLICK_MAX_MS
      );

      button.click();

      await waitFor(
        () => item.querySelectorAll('.multiselect-readonly-option').length > 0,
        2000,
        'read-only multi-select options'
      );
    }
  }

  // A conditional item shows a routing icon; hovering it shows a tooltip like
  // "בדיקה זו תופיעה רק במידה ואפשרות כן נבחרה". Hovering is read-only.
  function visibleTooltipText() {
    const nodes = [...document.querySelectorAll(CONFIG.TOOLTIP_SELECTOR)].filter(
      (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden'
        );
      }
    );
    return clean(nodes.at(-1)?.textContent);
  }

  async function pollFor(getValue, timeoutMs) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = getValue();
      if (value) return value;
      await sleep(50);
    }
    return null;
  }

  function dispatchHover(target, entering) {
    const rect = target.getBoundingClientRect();
    const options = {
      cancelable: true,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    const names = entering
      ? ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']
      : ['pointerout', 'pointerleave', 'mouseout', 'mouseleave'];
    for (const name of names) {
      const EventType = name.startsWith('pointer') ? PointerEvent : MouseEvent;
      const bubbles = !name.endsWith('enter') && !name.endsWith('leave');
      target.dispatchEvent(new EventType(name, { ...options, bubbles }));
    }
  }

  async function readConditionTooltips(modal) {
    const tooltips = new Map();

    for (const item of modal.querySelectorAll(CONFIG.ITEM_SELECTOR)) {
      const indicator = item.querySelector(CONFIG.TRIGGER_SELECTOR);
      if (!(indicator instanceof HTMLElement)) continue;

      const targets = [
        indicator,
        indicator.closest('.Tooltip-wrapper'),
        indicator.querySelector('.Icon'),
      ].filter((target) => target instanceof HTMLElement);

      let text = '';

      for (const target of targets) {
        target.scrollIntoView({ block: 'center' });
        await sleep(100);
        dispatchHover(target, true);
        text = (await pollFor(visibleTooltipText, CONFIG.TOOLTIP_TIMEOUT_MS)) || '';
        dispatchHover(target, false);
        await pollFor(() => !visibleTooltipText(), CONFIG.TOOLTIP_GONE_TIMEOUT_MS);
        if (text) break;
      }

      if (!text) {
        console.warn(
          'לא ניתן היה לקרוא את התנאי של השדה:',
          clean(item.querySelector('.item-name-readonly')?.textContent)
        );
      }

      tooltips.set(item, text);
    }

    return tooltips;
  }

  function parseConditionOption(text) {
    const match = clean(text).match(/אפשרו(?:ת|יות)\\s+(.+?)\\s+נבחר/);
    return match ? clean(match[1]) : '';
  }

  // The tooltip names only the option, not the question. The parent is the
  // nearest earlier non-conditional multi-select that has that option; the
  // number next to the icon is checked against the parent's position.
  function resolveConditions(rows) {
    for (const [index, row] of rows.entries()) {
      if (!row.is_conditional) continue;

      const earlier = rows
        .slice(0, index)
        .reverse()
        .filter((candidate) => !candidate.is_conditional);

      const parent =
        earlier.find(
          (candidate) =>
            candidate.field_type === 'multi_select' &&
            row.condition_option &&
            JSON.parse(candidate.options).includes(row.condition_option)
        ) || null;

      if (!parent) {
        console.warn(
          'לא נמצאה שאלת אב לשדה המותנה:',
          row.checklist_name,
          row.condition_text
        );
        continue;
      }

      row.condition_parent_order = parent.checklist_order;
      row.condition_parent_name = parent.checklist_name;

      if (row.condition_trigger_number && Number(row.condition_trigger_number) !== parent.checklist_order) {
        console.warn(
          'המספר ליד אייקון התנאי לא תואם למיקום שאלת האב:',
          row.checklist_name,
          'מספר: ' + row.condition_trigger_number,
          'שאלת אב: ' + parent.checklist_order + ' (' + parent.checklist_name + ')'
        );
      }
    }

    return rows;
  }

  function extractChecklistItems(root, conditionTooltips) {
    const rows = [...root.querySelectorAll(CONFIG.ITEM_SELECTOR)].map(
      (item, checklistIndex) => {
        const nameContainer = item.querySelector('.item-name');
        const wrapper = item.querySelector('.item-type-data-wrapper');

        const directFields = nameContainer
          ? directChildrenByClass(nameContainer, 'readonly-field')
          : [];

        const rawType = clean(directFields.at(-1)?.textContent);

        const type =
          rawType === 'צ׳ק'
            ? 'checkbox'
            : rawType === 'מספר'
              ? 'number'
              : rawType === 'בחירה מרובה'
                ? 'multi_select'
                : rawType === 'טקסט'
                  ? 'text'
                  : 'unknown';

        const options =
          type === 'multi_select'
            ? [...item.querySelectorAll('.multiselect-readonly-option')]
                .map((element) => clean(element.textContent))
                .filter(Boolean)
            : [];

        const numberDefinition =
          type === 'number'
            ? extractNumberDefinition(wrapper)
            : {
                unit: '',
                number_constraint_type: '',
                number_min: null,
                number_max: null,
              };

        const indicator = item.querySelector(CONFIG.TRIGGER_SELECTOR);
        const isConditional = Boolean(
          indicator || item.querySelector('.item-info.conditional')
        );
        const conditionText = isConditional
          ? conditionTooltips?.get(item) || ''
          : '';

        return {
          checklist_order: checklistIndex + 1,
          checklist_name: clean(
            item.querySelector('.item-name-readonly')?.textContent
          ),
          // Visitt marks mandatory questions with a red asterisk; optional
          // ones keep the indicator element but hide it.
          is_required: Boolean(
            item.querySelector('.required-indicator:not(.hidden)')
          ),
          field_type: type,
          field_type_original: rawType,
          unit: numberDefinition.unit,
          number_constraint_type: numberDefinition.number_constraint_type,
          number_min: numberDefinition.number_min,
          number_max: numberDefinition.number_max,
          options_count: options.length,
          options: JSON.stringify(options),
          is_conditional: isConditional,
          condition_trigger_number: indicator ? clean(indicator.textContent) : '',
          condition_text: conditionText,
          condition_option: parseConditionOption(conditionText),
          condition_parent_order: '',
          condition_parent_name: '',
        };
      }
    );

    return resolveConditions(rows);
  }

  function extractAssignment(modal, sourceIndex, conditionTooltips) {
    const fullTitle = clean(modal.querySelector('h2')?.textContent);
    const assignmentName = fullTitle.replace(/^משימה\\s*\\/\\s*/, '');

    const common = {
      source_index: sourceIndex + 1,
      assignment_name: assignmentName,
      building: labelledValue(modal, 'בניין:'),
      category: labelledValue(modal, 'קטגוריה:'),
      frequency: labelledValue(modal, 'תדירות:'),
      skip_on_holidays: labelledValue(modal, 'התנהגות בחגים:') === 'מדולגת בחגים',
      is_paused: extractPausedState(modal),
      assigned_users: labelledValue(modal, 'משתמש משויך:'),
      next_run: readNextRun(modal) || readNextRunText(modal),
    };

    // Every Visitt card containing its own "מיקומים" and "בדיקות" headings is
    // a separate checklist. Read locations and items inside that card only.
    const sections = [...modal.querySelectorAll('.body-bg')].filter((section) => {
      const headings = sectionHeadings(section).map(
        (heading) => clean(heading.textContent)
      );
      return (
        headings.includes('מיקומים') &&
        headings.includes('בדיקות') &&
        section.querySelector('.Collection')
      );
    });

    const effectiveSections = sections.length ? sections : [modal];

    return {
      common,
      sections: effectiveSections.map((section) => ({
        locations: extractLocations(section),
        items: extractChecklistItems(section, conditionTooltips),
      })),
    };
  }

  // The card lists a location as "parent < … < name" while the "סדר" step
  // shows the name and its parents separately; both drop the building badge.
  function locationLeaf(location) {
    return clean(location.split(' < ').at(-1));
  }

  function findSiteOrder(location, siteOrder) {
    const byPath = siteOrder.findIndex((site) => site.path === clean(location));
    if (byPath >= 0) return byPath + 1;

    const leaf = locationLeaf(location);
    const byName = siteOrder.filter((site) => site.name === leaf);
    return byName.length === 1 ? siteOrder.indexOf(byName[0]) + 1 : null;
  }

  // Visitt's execution form shows one card per location, ordered by the edit
  // wizard's "סדר" step rather than by checklist card. With that order known,
  // emit every location as its own checklist in that order; without it, keep
  // one checklist per card as before.
  function buildAssignmentExport({ common, sections }, siteOrder) {
    const slots = sections.flatMap((section, sectionIndex) => {
      if (!section.locations.length || !siteOrder.length) {
        return [{
          section,
          title: section.locations.length
            ? section.locations.join(' | ')
            : \`בדיקות \${sectionIndex + 1}\`,
          locations: section.locations,
          order: null,
        }];
      }

      // Every location keeps its card's title (all of the card's locations),
      // so the upload can keep the card together while ordering each stop.
      return section.locations.map((location) => ({
        section,
        title: section.locations.join(' | '),
        locations: [location],
        order: findSiteOrder(location, siteOrder),
      }));
    });

    const unmatched = slots.filter((slot) => slot.order === null && slot.locations.length);
    if (siteOrder.length && unmatched.length) {
      console.warn(
        'חלק מהמיקומים לא נמצאו במסך הסדר ויופיעו בסוף:',
        unmatched.map((slot) => slot.title)
      );
    }

    // Stable sort: unmatched slots keep their card order after the ordered ones.
    const ordered = slots
      .map((slot, index) => ({ slot, index }))
      .sort((left, right) =>
        (left.slot.order ?? Infinity) - (right.slot.order ?? Infinity) ||
        left.index - right.index
      )
      .map(({ slot }) => slot);

    const checklist = ordered.flatMap((slot) =>
      slot.section.items.map((item) => ({
        ...common,
        location: slot.locations.join(';'),
        location_order: slot.order ?? '',
        checklist_title: slot.title,
        ...item,
      }))
    );

    return {
      common: {
        ...common,
        locations: [...new Set(ordered.flatMap((slot) => slot.locations))],
        checklist_count: ordered.length,
        site_order_found: siteOrder.length > 0,
      },
      checklist,
    };
  }

  function validateRow(row) {
    if (!(row instanceof HTMLElement)) {
      throw new Error('A selected row is not an HTML element.');
    }

    if (row.closest(CONFIG.MODAL_SELECTOR)) {
      throw new Error(
        'Safety stop: row selector matched content inside the modal.'
      );
    }

    if (!row.matches('a[href^="/assignment/"]')) {
      throw new Error(
        'Safety stop: selected target is not an assignment link.'
      );
    }

    if (
      row.matches('button, input, [type="checkbox"], [role="checkbox"]') ||
      row.closest('[data-test-id="assignments-actions-menu"]')
    ) {
      throw new Error(
        'Safety stop: row selector matched a forbidden control.'
      );
    }

    if (row.querySelector('input[type="checkbox"]') === row) {
      throw new Error('Safety stop: checkbox matched.');
    }
  }

  function csvCell(value) {
    const stringValue = String(value ?? '');
    return \`"\${stringValue.replace(/"/g, '""')}"\`;
  }

  function offerCsvDownload(rows) {
    const columns = [
      'source_index',
      'assignment_name',
      'building',
      'category',
      'frequency',
      'skip_on_holidays',
      'is_paused',
      'assigned_users',
      'next_run',
      'location',
      'location_order',
      'checklist_title',
      'checklist_order',
      'checklist_name',
      'is_required',
      'field_type',
      'field_type_original',
      'unit',
      'number_constraint_type',
      'number_min',
      'number_max',
      'options_count',
      'options',
      'is_conditional',
      'condition_parent_order',
      'condition_parent_name',
      'condition_option',
      'condition_text',
      'condition_trigger_number',
    ];

    const booleanColumns = new Set(['skip_on_holidays', 'is_paused', 'is_required', 'is_conditional']);

    const csv = [
      columns.map(csvCell).join(','),
      ...rows.map((row) =>
        columns.map((column) => csvCell(
          booleanColumns.has(column)
            ? (row[column] ? 'yes' : 'no')
            : row[column]
        )).join(',')
      ),
    ].join('\\r\\n');

    const blob = new Blob(['﻿', csv], {
      type: 'text/csv;charset=utf-8',
    });

    const url = URL.createObjectURL(blob);

    const previousButton = document.getElementById(
      'codex-checklist-csv-download'
    );

    if (previousButton) previousButton.remove();

    const link = document.createElement('a');

    link.id = 'codex-checklist-csv-download';
    link.href = url;
    link.download = \`assignment-checklists-\${rangeFrom}-\${rangeFrom + assignmentHrefs.length - 1}-\${new Date()
      .toISOString()
      .slice(0, 10)}.csv\`;

    link.textContent = \`הורד CSV — \${rows.length} פריטי צ׳קליסט\`;

    Object.assign(link.style, {
      position: 'fixed',
      left: '24px',
      bottom: '24px',
      zIndex: '2147483647',
      padding: '14px 20px',
      borderRadius: '8px',
      background: '#087f5b',
      color: '#fff',
      font: '600 16px Arial, sans-serif',
      textDecoration: 'none',
      boxShadow: '0 4px 18px rgba(0,0,0,.25)',
      cursor: 'pointer',
      direction: 'rtl',
    });

    link.addEventListener(
      'click',
      () => {
        link.textContent = 'ה־CSV הורד';

        setTimeout(() => {
          link.remove();
          URL.revokeObjectURL(url);
        }, 1500);
      },
      { once: true }
    );

    document.body.appendChild(link);

    console.info(
      'החילוץ הסתיים. לחץ על הכפתור הירוק בתחתית העמוד כדי להוריד את ה-CSV.'
    );
  }

  const allRows = [...document.querySelectorAll(CONFIG.ROW_SELECTOR)].filter(
    (row) => !row.closest(CONFIG.MODAL_SELECTOR)
  );

  if (!allRows.length) {
    throw new Error(
      'לא נמצאו קישורי משימות בעמודה 2. מבנה הטבלה כנראה השתנה; לא בוצעו לחיצות.'
    );
  }

  const rangeInput =
    prompt(
      \`אילו משימות לחלץ? מספר בודד (למשל 50 = מ-1 עד 50) או טווח (למשל 51-100). עד \${CONFIG.MAX_REQUESTED_ROWS} (ברירת מחדל 1-\${CONFIG.DEFAULT_TEST_ROWS})\`,
      \`1-\${CONFIG.DEFAULT_TEST_ROWS}\`
    ) || \`1-\${CONFIG.DEFAULT_TEST_ROWS}\`;
  const rangeMatch = rangeInput.trim().match(/^(\\d+)\\s*[-–:]\\s*(\\d+)$/);
  const requestedFrom = rangeMatch ? Number.parseInt(rangeMatch[1], 10) : 1;
  const requested = rangeMatch
    ? Number.parseInt(rangeMatch[2], 10)
    : Number.parseInt(rangeInput, 10);

  const limit = Number.isInteger(requested)
    ? Math.min(Math.max(requested, 1), CONFIG.MAX_REQUESTED_ROWS)
    : CONFIG.DEFAULT_TEST_ROWS;
  const rangeFrom = Math.min(Math.max(requestedFrom, 1), limit);

  const scannedHrefs = await scanGridForHrefs(limit);
  const assignmentHrefs = scannedHrefs.slice(rangeFrom - 1);

  if (scannedHrefs.length < limit) {
    console.info(
      \`נבחרו משימות \${rangeFrom}-\${limit}, אך בטבלה קיימות כרגע רק \${scannedHrefs.length}. כולן יחולצו.\`
    );
  }

  const exportedRows = [];
  const exportedAssignments = [];
  const progress = loadProgress();
  const skippedCount = assignmentHrefs.filter((href) => progress.done[href]).length;
  if (skippedCount || progress.noOrder.length) {
    console.info(
      \`[התקדמות] ממשיך מריצה קודמת: \${skippedCount} משימות כבר חולצו, \${progress.noOrder.length} יחולצו בלי סדר מיקומים.\`
    );
  }
  const tableUrlAtStart = location.href;

  for (let index = 0; index < assignmentHrefs.length; index += 1) {
    const assignmentHref = assignmentHrefs[index];

    if (progress.done[assignmentHref]) {
      // A resumed run may use another range: renumber to this run's position.
      progress.done[assignmentHref].checklist.forEach((checklistRow) => {
        checklistRow.source_index = rangeFrom + index;
      });
      exportedAssignments.push(progress.done[assignmentHref]);
      exportedRows.push(...progress.done[assignmentHref].checklist);
      continue;
    }

    const row = await findAssignmentLinkByScrolling(assignmentHref);

    if (!row) {
      console.warn(
        'קישור המשימה לא נמצא מחדש; החילוץ נעצר לפני לחיצה נוספת.',
        assignmentHref
      );
      break;
    }

    validateRow(row);

    const tableUrl = location.href;

    await randomDelay(
      CONFIG.BEFORE_OPEN_MIN_MS,
      CONFIG.BEFORE_OPEN_MAX_MS
    );

    row.click();

    const modal = await waitFor(
      () => visibleModal(),
      CONFIG.OPEN_TIMEOUT_MS,
      'the read-only assignment modal'
    );

    const findCloseButton = (currentModal) => {
      const button = currentModal.querySelector(CONFIG.CLOSE_SELECTOR);

      if (!(button instanceof HTMLButtonElement)) {
        throw new Error(
          'Safety stop: the exact modal close button was not found.'
        );
      }

      if (button.closest('[data-test-id="assignment-actions-dropdown"]')) {
        throw new Error(
          'Safety stop: close selector resolved inside an actions menu.'
        );
      }

      return button;
    };

    findCloseButton(modal);

    await waitForNextRun(modal);

    await expandMultiSelectOptions(modal);

    const conditionTooltips = await readConditionTooltips(modal);

    const cards = extractAssignment(modal, rangeFrom - 1 + index, conditionTooltips);
    const orderResult =
      CONFIG.READ_SITE_ORDER && !progress.noOrder.includes(assignmentHref)
        ? await readSiteOrder(modal, assignmentHref)
        : { siteOrder: [], returned: true };
    const { siteOrder, returned } = orderResult;

    if (orderResult.crashed) {
      // Remember it and reload the table; the next run skips "סדר" for this task.
      progress.noOrder.push(assignmentHref);
      saveProgress(progress);
      console.warn(
        '[קריסה] Visitt קרס במסך "סדר" של המשימה הזו. טוען מחדש את הטבלה. אחרי הטעינה הדבק והרץ שוב את הסקריפט (אותה כמות משימות): ההתקדמות נשמרה.',
        assignmentHref
      );
      setTimeout(() => location.assign(tableUrlAtStart), 1500);
      return exportedAssignments;
    }

    const extracted = buildAssignmentExport(cards, siteOrder);
    if (returned) {
      progress.done[assignmentHref] = extracted;
      saveProgress(progress);
    }

    exportedAssignments.push(extracted);
    exportedRows.push(...extracted.checklist);

    if (!returned) {
      console.warn(
        'החילוץ נעצר כדי לא לגעת במסך העריכה. הנתונים שכבר נקראו יורדו ולא תיפתח שורה נוספת.'
      );
      break;
    }

    // Checked by hand (2026-12-09): history.back() from the edit wizard lands
    // on the task window (/assignment/<id>), not the table. A plain click()
    // on its X then brings back the table. The old way (pointer events, 0.7s,
    // then rewriting the URL) left a blank page, so the URL is never rewritten.
    const atTable = () =>
      location.href === tableUrl &&
      !visibleModal() &&
      Boolean(document.querySelector(CONFIG.GRID_SELECTOR));

    let closeConfirmed = false;

    for (let attempt = 1; attempt <= 2 && !closeConfirmed; attempt += 1) {
      // Wait for the page to settle: either the table or the task window.
      const settled = await waitFor(
        () => atTable() || visibleModal(),
        CONFIG.OPEN_TIMEOUT_MS,
        'the table or the task window'
      ).catch(() => null);

      if (atTable()) {
        closeConfirmed = true;
        break;
      }
      if (!settled) {
        console.warn('[סגירה] לא נמצאו לא הטבלה ולא חלון המשימה.', location.href);
        break;
      }

      const closeButton = visibleModal()?.querySelector(CONFIG.CLOSE_SELECTOR);
      if (!(closeButton instanceof HTMLButtonElement)) {
        console.warn('[סגירה] כפתור X לא נמצא בחלון המשימה.');
        break;
      }

      await randomDelay(CONFIG.BEFORE_CLOSE_MIN_MS, CONFIG.BEFORE_CLOSE_MAX_MS);
      closeButton.click();
      closeConfirmed = Boolean(
        await waitFor(atTable, CONFIG.CLOSE_NAVIGATION_TIMEOUT_MS, 'the table after X').catch(() => false)
      );
      console.log('[סגירה] ניסיון', attempt, 'ללחוץ X:', closeConfirmed ? 'חזר לטבלה' : 'לא חזר', location.pathname);
    }

    if (!closeConfirmed) {
      console.warn(
        'לא ניתן היה לחזור בבטחה לטבלה. הנתונים שכבר נקראו יורדו ולא תיפתח שורה נוספת.',
        location.href
      );
    }

    if (closeConfirmed) {
      console.info(
        \`נוספו \${exportedAssignments.length} מתוך \${assignmentHrefs.length} טיקטים.\` +
          (extracted.common.is_paused ? ' (מושהית)' : '')
      );
    }

    await randomDelay(
      CONFIG.BETWEEN_ROWS_MIN_MS,
      CONFIG.BETWEEN_ROWS_MAX_MS
    );

    if (!closeConfirmed) break;
  }

  console.table(exportedRows);
  console.log('Structured extraction for DB use:', exportedAssignments);
  if (exportedAssignments.length === assignmentHrefs.length) {
    localStorage.removeItem(CONFIG.PROGRESS_KEY);
  }

  if (exportedRows.length) {
    offerCsvDownload(exportedRows);
  } else {
    throw new Error(
      'לא חולצו פריטי צ׳קליסט ולכן לא נוצר קובץ ריק.'
    );
  }

  return exportedAssignments;
})();
`;
