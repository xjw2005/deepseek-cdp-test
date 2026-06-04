const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const DEEPSEEK_URL = 'https://chat.deepseek.com/';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function nowIso() {
  return new Date().toISOString();
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function cleanText(text) {
  return (text || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function slug(value) {
  return String(value || 'item').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item';
}

function usage() {
  console.log(`Usage: node deepseek-cdp-runner.js --task <task.json> [--cdp http://127.0.0.1:9222] [--dry-run]\n\nRuns DeepSeek CDP automation from a task JSON file and writes aggregate JSON results.`);
}

function parseArgs(argv) {
  const args = { cdp: DEFAULT_CDP_URL };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--task') args.task = argv[++i];
    else if (arg === '--cdp') args.cdp = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function summarizeTask(task) {
  return {
    taskName: task.taskName || 'deepseek-run',
    mode: task.mode || 'separate',
    output: task.output || `results/deepseek-run-{timestamp}.json`,
    totalSessions: task.sessions.length,
    totalQuestions: task.sessions.reduce((sum, session) => sum + session.questions.length, 0),
    sessions: task.sessions.map((session, index) => ({
      sessionName: session.sessionName || `session-${index + 1}`,
      newChat: session.newChat !== false,
      questionCount: session.questions.length,
    })),
  };
}

function loadTask(taskPath) {
  const resolved = path.resolve(taskPath);
  const task = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!Array.isArray(task.sessions) || task.sessions.length === 0) {
    throw new Error('Task JSON must contain non-empty sessions[].');
  }
  for (const session of task.sessions) {
    if (!Array.isArray(session.questions) || session.questions.length === 0) {
      throw new Error(`Session ${session.sessionName || '<unnamed>'} must contain non-empty questions[].`);
    }
  }
  return { task, taskPath: resolved };
}

function mergeOptions(task) {
  return {
    deepThink: true,
    search: true,
    waitStableSeconds: 5,
    intervalMs: 3000,
    timeoutMs: 180000,
    ...(task.options || {}),
  };
}

function defaultOutputPath(task) {
  return path.resolve(task.output || path.join('results', `deepseek-run-${stamp()}.json`));
}

function ensureDir(fileOrDir, isFile = false) {
  fs.mkdirSync(isFile ? path.dirname(fileOrDir) : fileOrDir, { recursive: true });
}

async function visibleBodyText(page) {
  return page.locator('body').innerText({ timeout: 8000 });
}

async function firstUsableLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).last();
    try {
      if ((await locator.count()) > 0 && await locator.isVisible({ timeout: 1000 })) return { selector, locator };
    } catch (_) {}
  }
  return null;
}

async function getDeepSeekPage(context) {
  let page = context.pages().find(p => p.url().includes('chat.deepseek.com'));
  if (!page) {
    page = await context.newPage();
    await page.goto(DEEPSEEK_URL, { waitUntil: 'domcontentloaded' });
  }
  await page.bringToFront();
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(1000);
  return page;
}

async function clickFirstVisible(page, locators) {
  for (const locator of locators) {
    try {
      const count = Math.min(await locator.count(), 5);
      for (let i = 0; i < count; i += 1) {
        const item = locator.nth(i);
        if (await item.isVisible({ timeout: 700 })) {
          await item.click({ timeout: 2500 });
          return true;
        }
      }
    } catch (_) {}
  }
  return false;
}

async function createNewChat(page) {
  const before = page.url();
  const clicked = await clickFirstVisible(page, [
    page.getByRole('button', { name: /新建|新对话|新会话|New Chat|New chat/i }),
    page.locator('a, button, [role="button"]').filter({ hasText: /新建|新对话|新会话|New Chat|New chat/i }),
  ]);
  if (clicked) {
    await sleep(1500);
    return { created: true, method: 'click-new-chat', from: before, to: page.url() };
  }
  await page.goto(DEEPSEEK_URL, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  return { created: page.url() !== before || page.url() === DEEPSEEK_URL, method: 'goto-home', from: before, to: page.url() };
}

async function clickToggleIfNeeded(page, labels) {
  const result = await page.evaluate(labelSources => {
    const regexes = labelSources.map(source => new RegExp(source, 'i'));
    const clean = text => (text || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], .ds-toggle-button, .ds-atom-button'))
      .filter(visible)
      .map(el => {
        const rect = el.getBoundingClientRect();
        return {
          el,
          text: clean(el.innerText || el.textContent || ''),
          ariaPressed: el.getAttribute('aria-pressed'),
          ariaChecked: el.getAttribute('aria-checked'),
          className: String(el.className || ''),
          x: rect.x,
          y: rect.y,
        };
      })
      .filter(item => regexes.some(regex => regex.test(item.text)))
      .sort((a, b) => b.y - a.y);
    const item = candidates[0];
    if (!item) return { found: false, enabled: false, clicked: false };
    const serialized = `${item.ariaPressed || ''} ${item.ariaChecked || ''} ${item.className}`.toLowerCase();
    const selected = /true|selected|active|checked/.test(serialized);
    if (!selected) item.el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    return {
      found: true,
      enabled: true,
      clicked: !selected,
      state: {
        text: item.text,
        ariaPressed: item.ariaPressed,
        ariaChecked: item.ariaChecked,
        className: item.className,
        x: Math.round(item.x),
        y: Math.round(item.y),
      },
    };
  }, labels.map(label => label.source || String(label).replace(/^\/(.*)\/[a-z]*$/i, '$1'))).catch(error => ({ found: false, enabled: false, clicked: false, error: error.message }));
  if (result.clicked) await sleep(500);
  return result;
}

async function ensureQuestionOptions(page, options) {
  const debug = {};
  if (options.deepThink) debug.deepThink = await clickToggleIfNeeded(page, [/深度思考|DeepThink|Deep Think|Reason/i]);
  if (options.search) debug.search = await clickToggleIfNeeded(page, [/智能搜索|联网搜索|搜索|Search|Web/i]);
  return debug;
}

async function sendQuestion(page, question) {
  const input = await firstUsableLocator(page, ['textarea', '[contenteditable="true"]', '[role="textbox"]', 'div[contenteditable="true"]']);
  if (!input) throw new Error('No visible DeepSeek input textbox found.');
  await input.locator.click();
  const tagName = await input.locator.evaluate(el => el.tagName.toLowerCase());
  if (tagName === 'textarea' || tagName === 'input') await input.locator.fill(question);
  else {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type(question);
  }
  await page.keyboard.press('Enter');
  return input.selector;
}

async function waitForAnswerComplete(page, question, options) {
  let last = '';
  let stable = 0;
  const requiredStable = Math.max(1, Number(options.waitStableSeconds || 5));
  const samples = [];
  const start = Date.now();
  while (Date.now() - start < Number(options.timeoutMs || 180000)) {
    const state = await page.evaluate(q => {
      const clean = text => (text || '').replace(/\s+/g, ' ').trim();
      const body = clean(document.body.innerText || '');
      const items = Array.from(document.querySelectorAll('[data-virtual-list-item-key]'));
      const questionIndex = items.findLastIndex ? items.findLastIndex(el => clean(el.innerText || '').includes(q)) : (() => {
        for (let i = items.length - 1; i >= 0; i -= 1) if (clean(items[i].innerText || '').includes(q)) return i;
        return -1;
      })();
      const root = questionIndex >= 0 && items[questionIndex + 1] ? items[questionIndex + 1] : document.body;
      const answerNode = root.querySelector('.ds-assistant-message-main-content');
      const answer = clean(answerNode ? answerNode.innerText : '');
      return { body, answer, rootText: clean(root.innerText || '') };
    }, question).catch(() => ({ body: '', answer: '', rootText: '' }));
    const text = state.body;
    const tail = state.answer || state.rootText || text.slice(-6000);
    const hasStop = /停止生成|停止回答|Stop generating|Generating/i.test(text);
    const hasAnyAnswer = state.answer.length > 20;
    if (tail === last && hasAnyAnswer) stable += 1;
    else {
      stable = 0;
      last = tail;
    }
    samples.push({ elapsedMs: Date.now() - start, tailLength: tail.length, stable, hasStop, hasAnyAnswer });
    if (stable >= requiredStable && !hasStop) break;
    await sleep(1000);
  }
  return samples.slice(-20);
}

async function clickViewAllInLatestTurn(page, question) {
  const clicked = await page.evaluate(q => {
    const clean = text => (text || '').replace(/\s+/g, ' ').trim();
    const containers = Array.from(document.querySelectorAll('[data-virtual-list-item-key]'));
    const questionIndex = containers.findLastIndex ? containers.findLastIndex(el => clean(el.innerText || '').includes(q)) : (() => {
      for (let i = containers.length - 1; i >= 0; i -= 1) if (clean(containers[i].innerText || '').includes(q)) return i;
      return -1;
    })();
    const root = questionIndex >= 0 && containers[questionIndex + 1] ? containers[questionIndex + 1] : document.body;
    const candidates = Array.from(root.querySelectorAll('button, [role="button"], div, span')).filter(el => clean(el.innerText || el.textContent || '') === '查看全部');
    const target = candidates.find(el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    });
    if (!target) return false;
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    return true;
  }, question);
  if (clicked) await sleep(1200);
  return clicked;
}

async function expandSearchResultsInLatestTurn(page, question) {
  const result = await page.evaluate(q => {
    const clean = text => (text || '').replace(/\s+/g, ' ').trim();
    const externalAnchors = () => Array.from(document.querySelectorAll('a[href]')).filter(a => a.href && a.href.startsWith('http') && !a.href.includes('chat.deepseek.com/a/chat/s/') && !a.href.includes('fe-static.deepseek.com') && !a.href.includes('cdn.deepseek.com/site-icons') && !a.href.startsWith('javascript:')).length;
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const containers = Array.from(document.querySelectorAll('[data-virtual-list-item-key]'));
    const questionIndex = containers.findLastIndex ? containers.findLastIndex(el => clean(el.innerText || '').includes(q)) : (() => {
      for (let i = containers.length - 1; i >= 0; i -= 1) if (clean(containers[i].innerText || '').includes(q)) return i;
      return -1;
    })();
    const root = questionIndex >= 0 && containers[questionIndex + 1] ? containers[questionIndex + 1] : document.body;
    const candidates = Array.from(root.querySelectorAll('div, span, button, [role="button"]'))
      .filter(el => /^搜索到\s*\d+\s*个网页$/.test(clean(el.innerText || el.textContent || '')))
      .map(el => {
        const text = clean(el.innerText || el.textContent || '');
        let target = el;
        for (let i = 0; i < 4 && target.parentElement; i += 1) {
          if (visible(target) && target.onclick) break;
          target = target.parentElement;
        }
        const rect = target.getBoundingClientRect();
        return { target, text, expectedSourceCount: Number((text.match(/\d+/) || [0])[0]), y: rect.y };
      })
      .filter(item => visible(item.target))
      .sort((a, b) => Math.abs(a.y) - Math.abs(b.y));
    const item = candidates[0];
    if (!item) return { clicked: false, expectedSourceCount: 0, searchResultCountText: null, beforeExternalSourceCount: externalAnchors() };
    item.target.scrollIntoView({ block: 'center', inline: 'nearest' });
    item.target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    return {
      clicked: true,
      expectedSourceCount: item.expectedSourceCount,
      searchResultCountText: item.text,
      beforeExternalSourceCount: externalAnchors(),
      targetClass: String(item.target.className || ''),
    };
  }, question);
  if (result.clicked) await sleep(500);
  return result;
}

async function waitForExpandedSearchSources(page, expectedSourceCount) {
  const expected = Number(expectedSourceCount || 0);
  if (!expected) return { expectedSourceCount: 0, actualSourceCount: 0, reachedExpected: false, samples: [] };
  const samples = [];
  let stable = 0;
  let lastCount = -1;
  const start = Date.now();
  while (Date.now() - start < 10000) {
    const count = await page.evaluate(() => {
      const isExternal = href => href && href.startsWith('http') && !href.includes('chat.deepseek.com/a/chat/s/') && !href.includes('fe-static.deepseek.com') && !href.includes('cdn.deepseek.com/site-icons') && !href.startsWith('javascript:');
      const urls = new Set(Array.from(document.querySelectorAll('a.c64652fe[href], a[href]'))
        .map(a => a.href)
        .filter(isExternal));
      return urls.size;
    }).catch(() => 0);
    samples.push({ elapsedMs: Date.now() - start, count });
    if (count >= expected) return { expectedSourceCount: expected, actualSourceCount: count, reachedExpected: true, samples };
    if (count === lastCount && count > 0) stable += 1;
    else {
      stable = 0;
      lastCount = count;
    }
    if (stable >= 4) break;
    await sleep(500);
  }
  const actual = samples.length ? samples[samples.length - 1].count : 0;
  return { expectedSourceCount: expected, actualSourceCount: actual, reachedExpected: actual >= expected, samples };
}

async function saveDebugArtifacts(page, baseDir, name) {
  const snapshotDir = path.join(baseDir, 'snapshots');
  ensureDir(snapshotDir);
  const htmlSnapshot = path.join(snapshotDir, `${name}.html`);
  const screenshot = path.join(snapshotDir, `${name}.png`);
  fs.writeFileSync(htmlSnapshot, await page.content(), 'utf8');
  await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
  return { htmlSnapshot, screenshot };
}

async function extractLatestTurn(page, question) {
  return page.evaluate(q => {
    const clean = text => (text || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const isExternal = href => href && !href.includes('chat.deepseek.com/a/chat/s/') && !href.includes('fe-static.deepseek.com') && !href.includes('cdn.deepseek.com/site-icons') && !href.startsWith('javascript:');
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const roots = Array.from(document.querySelectorAll('[data-virtual-list-item-key]'));
    const questionIndex = roots.findLastIndex ? roots.findLastIndex(el => clean(el.innerText || '').includes(q)) : (() => {
      for (let i = roots.length - 1; i >= 0; i -= 1) if (clean(roots[i].innerText || '').includes(q)) return i;
      return -1;
    })();
    const questionRoot = questionIndex >= 0 ? roots[questionIndex] : null;
    const root = questionIndex >= 0 && roots[questionIndex + 1] ? roots[questionIndex + 1] : document.body;
    const rootText = clean(root.innerText || '');
    const thinking = Array.from(root.querySelectorAll('.ds-think-content'))
      .map(el => clean(el.innerText || ''))
      .filter(Boolean)
      .join('\n\n');
    const answerNode = root.querySelector('.ds-assistant-message-main-content');
    const answer = clean((answerNode ? answerNode.innerText : rootText).replace(q, ''));

    const sourceNodes = [];
    const collectSource = (a, typeHint) => {
      let type = 'citation';
      if (typeHint) type = typeHint;
      if (a.matches('a.c64652fe[href]')) type = 'expanded_source';
      else if (a.matches('a._04ab7b1[href]')) type = 'search_preview';
      else if (a.querySelector('.ds-markdown-cite')) type = 'citation';
      const href = a.href;
      if (!isExternal(href)) return;
      let parent = a;
      for (let i = 0; i < 3 && parent.parentElement; i += 1) parent = parent.parentElement;
      sourceNodes.push({
        title: clean(a.innerText || a.textContent || a.getAttribute('title') || href),
        url: href,
        snippet: clean(parent.innerText || '').slice(0, 1200),
        type,
      });
    };
    for (const a of Array.from(root.querySelectorAll('a[href]'))) {
      if (!visible(a)) continue;
      collectSource(a);
    }
    if (sourceNodes.length === 0) {
      const searchPanels = Array.from(root.querySelectorAll('div, section, aside'))
        .filter(el => /搜索到\s*\d+\s*个网页/.test(clean(el.innerText || el.textContent || '')) || el.querySelector('a.c64652fe[href], a._04ab7b1[href]'));
      for (const panel of searchPanels) {
        for (const a of Array.from(panel.querySelectorAll('a[href]'))) collectSource(a, 'search_result');
      }
    }
    for (const a of Array.from(document.querySelectorAll('a.c64652fe[href]'))) collectSource(a, 'expanded_source');
    const byUrl = new Map();
    for (const source of sourceNodes) {
      const existing = byUrl.get(source.url);
      if (!existing || (source.type === 'expanded_source' && existing.type !== 'expanded_source') || source.snippet.length > existing.snippet.length) {
        byUrl.set(source.url, source);
      }
    }
    return {
      question: q,
      thinking,
      answer,
      sources: Array.from(byUrl.values()),
      debug: {
        rootClass: String(root.className || ''),
        rootKey: root.getAttribute('data-virtual-list-item-key'),
        questionRootClass: questionRoot ? String(questionRoot.className || '') : '',
        questionRootKey: questionRoot ? questionRoot.getAttribute('data-virtual-list-item-key') : null,
        rootTextPreview: rootText.slice(0, 1200),
        searchResultCountText: (rootText.match(/搜索到\s*\d+\s*个网页/) || [null])[0],
      },
    };
  }, question);
}

async function runQuestion(page, question, options, outputBaseDir, sessionName, index) {
  const askedAt = nowIso();
  const debug = { notes: [] };
  try {
    Object.assign(debug, await ensureQuestionOptions(page, options));
    debug.inputSelector = await sendQuestion(page, question);
    debug.waitSamples = await waitForAnswerComplete(page, question, options);
    debug.viewAllClicked = await clickViewAllInLatestTurn(page, question);
    debug.searchResultsExpanded = await expandSearchResultsInLatestTurn(page, question);
    debug.sourceWait = await waitForExpandedSearchSources(page, debug.searchResultsExpanded.expectedSourceCount);
    const extracted = await extractLatestTurn(page, question);
    const artifacts = await saveDebugArtifacts(page, outputBaseDir, `${slug(sessionName)}-${index}-${stamp()}`);
    const expectedSourceCount = debug.searchResultsExpanded.expectedSourceCount || 0;
    const minimumAcceptableSourceCount = expectedSourceCount ? Math.min(expectedSourceCount, 40) : 0;
    const sourceCountBelowExpected = minimumAcceptableSourceCount > 0 && extracted.sources.length < minimumAcceptableSourceCount;
    const status = extracted.answer && extracted.thinking && extracted.sources.length > 0 && !sourceCountBelowExpected ? 'success' : 'partial';
    let partialReason = null;
    if (sourceCountBelowExpected) partialReason = 'source_count_below_expected';
    else if (status === 'partial' && extracted.debug.searchResultCountText && extracted.sources.length === 0) partialReason = 'search_results_expandable_but_no_external_source_links_found';
    const conversationUrl = page.url();
    return {
      index,
      question,
      askedAt,
      finishedAt: nowIso(),
      thinking: extracted.thinking,
      answer: extracted.answer,
      sources: extracted.sources,
      conversationUrl,
      status,
      error: null,
      partialReason,
      expectedSourceCount,
      actualSourceCount: extracted.sources.length,
      debug: {
        deepThinkEnabled: Boolean(debug.deepThink && debug.deepThink.enabled),
        searchEnabled: Boolean(debug.search && debug.search.enabled),
        newChatCreated: debug.newChatCreated,
        viewAllClicked: debug.viewAllClicked,
        searchResultsExpanded: debug.searchResultsExpanded,
        sourceWait: debug.sourceWait,
        expectedSourceCount,
        actualSourceCount: extracted.sources.length,
        sourceCount: extracted.sources.length,
        screenshot: artifacts.screenshot,
        htmlSnapshot: artifacts.htmlSnapshot,
        inputSelector: debug.inputSelector,
        extraction: extracted.debug,
      },
    };
  } catch (error) {
    const artifacts = await saveDebugArtifacts(page, outputBaseDir, `${slug(sessionName)}-${index}-error-${stamp()}`).catch(() => ({}));
    return {
      index,
      question,
      askedAt,
      finishedAt: nowIso(),
      thinking: '',
      answer: '',
      sources: [],
      conversationUrl: page.url(),
      status: /login|captcha|验证|登录|No visible/i.test(error.message) ? 'blocked' : 'failed',
      error: error.message,
      debug: {
        deepThinkEnabled: Boolean(debug.deepThink && debug.deepThink.enabled),
        searchEnabled: Boolean(debug.search && debug.search.enabled),
        newChatCreated: debug.newChatCreated,
        viewAllClicked: false,
        sourceCount: 0,
        screenshot: artifacts.screenshot,
        htmlSnapshot: artifacts.htmlSnapshot,
        notes: debug.notes,
      },
    };
  }
}

async function runTask(task, cdpUrl) {
  const options = mergeOptions(task);
  const output = defaultOutputPath(task);
  const outputBaseDir = path.dirname(output);
  ensureDir(output, true);
  ensureDir(path.join(outputBaseDir, 'snapshots'));

  const aggregate = {
    taskName: task.taskName || 'deepseek-run',
    mode: task.mode || 'separate',
    startedAt: nowIso(),
    finishedAt: null,
    totalSessions: task.sessions.length,
    totalQuestions: task.sessions.reduce((sum, session) => sum + session.questions.length, 0),
    sessions: [],
  };

  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] || await browser.newContext();
  const page = await getDeepSeekPage(context);

  for (let s = 0; s < task.sessions.length; s += 1) {
    const session = task.sessions[s];
    const sessionName = session.sessionName || `session-${s + 1}`;
    const sessionOut = { sessionName, conversationUrl: page.url(), results: [] };
    const shouldNewChat = session.newChat !== false;
    if (shouldNewChat) {
      const newChat = await createNewChat(page).catch(error => ({ created: false, error: error.message }));
      sessionOut.newChat = newChat;
    }
    for (let q = 0; q < session.questions.length; q += 1) {
      const result = await runQuestion(page, session.questions[q], options, outputBaseDir, sessionName, q + 1);
      result.debug.newChatCreated = Boolean(sessionOut.newChat && sessionOut.newChat.created);
      sessionOut.results.push(result);
      sessionOut.conversationUrl = page.url();
      fs.writeFileSync(output, JSON.stringify({ ...aggregate, sessions: [...aggregate.sessions, sessionOut], finishedAt: nowIso() }, null, 2), 'utf8');
      if (options.intervalMs) await sleep(Number(options.intervalMs));
    }
    aggregate.sessions.push(sessionOut);
  }
  aggregate.finishedAt = nowIso();
  fs.writeFileSync(output, JSON.stringify(aggregate, null, 2), 'utf8');
  return output;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.task) {
    usage();
    process.exit(args.help ? 0 : 1);
  }
  const { task, taskPath } = loadTask(args.task);
  console.log(`[deepseek-cdp] task=${taskPath}`);
  if (args.dryRun) {
    console.log(JSON.stringify(summarizeTask(task), null, 2));
    process.exit(0);
  }
  console.log(`[deepseek-cdp] cdp=${args.cdp}`);
  const output = await runTask(task, args.cdp);
  console.log(`[deepseek-cdp] output=${output}`);
  process.exit(0);
}

main().catch(error => {
  console.error(`[deepseek-cdp] failed: ${error.stack || error.message}`);
  process.exit(1);
});
