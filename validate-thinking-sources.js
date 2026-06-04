const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const CDP_URL = 'http://127.0.0.1:9222';
const QUESTION = '请开启深度思考和联网搜索，回答：Playwright connectOverCDP 是什么？请引用官方来源，并列出来源链接。';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(step, data = '') {
  const suffix = data ? ` ${typeof data === 'string' ? data : JSON.stringify(data)}` : '';
  console.log(`[${new Date().toISOString()}] ${step}${suffix}`);
}

async function firstUsableLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).last();
    try {
      if ((await locator.count()) > 0 && await locator.isVisible({ timeout: 1000 })) {
        return { selector, locator };
      }
    } catch (_) {}
  }
  return null;
}

async function bodyText(page) {
  return await page.locator('body').innerText({ timeout: 8000 });
}

async function clickToggleIfPresent(page, labels) {
  for (const label of labels) {
    const candidate = page.locator('button, [role="button"]').filter({ hasText: label }).first();
    try {
      if ((await candidate.count()) === 0 || !(await candidate.isVisible({ timeout: 700 }))) continue;
      const state = await candidate.evaluate(el => ({
        text: (el.innerText || el.textContent || '').trim(),
        ariaPressed: el.getAttribute('aria-pressed'),
        ariaChecked: el.getAttribute('aria-checked'),
        dataState: el.getAttribute('data-state'),
        className: el.className || '',
      }));
      const serialized = JSON.stringify(state).toLowerCase();
      const alreadyOn = /true|checked|active|selected|enabled|on/.test(serialized);
      if (!alreadyOn) {
        await candidate.click({ timeout: 2000 });
        await sleep(500);
      }
      return { found: true, clicked: !alreadyOn, state };
    } catch (error) {
      return { found: true, clicked: false, error: error.message };
    }
  }
  return { found: false, clicked: false };
}

async function expandThinkingAreas(page) {
  const labels = /深度思考|思考过程|已深度思考|查看思考|展开|Thinking|Reasoning|Thought/i;
  const buttons = page.locator('button, [role="button"]').filter({ hasText: labels });
  const notes = [];
  const count = Math.min(await buttons.count().catch(() => 0), 10);
  for (let i = 0; i < count; i += 1) {
    const button = buttons.nth(i);
    try {
      if (!(await button.isVisible({ timeout: 500 }))) continue;
      const text = (await button.innerText({ timeout: 500 })).trim();
      const before = await bodyText(page).catch(() => '');
      await button.click({ timeout: 1500 });
      await sleep(700);
      const after = await bodyText(page).catch(() => '');
      notes.push({ text, clicked: true, bodyLengthDelta: after.length - before.length });
    } catch (error) {
      notes.push({ index: i, clicked: false, error: error.message });
    }
  }
  return notes;
}

async function waitForAnswerComplete(page, question) {
  log('wait:start');
  let last = '';
  let stableCount = 0;
  const samples = [];
  const startedAt = Date.now();
  while (Date.now() - startedAt < 180000) {
    const text = await bodyText(page).catch(() => '');
    const tail = text.slice(Math.max(0, text.lastIndexOf(question)));
    const hasAnswerSignal = /connectOverCDP|Playwright|CDP|官方|来源|引用/.test(tail);
    const hasStop = /停止生成|Stop generating|停止回答|Generating/i.test(text);
    if (tail === last && hasAnswerSignal) {
      stableCount += 1;
    } else {
      stableCount = 0;
      last = tail;
    }
    samples.push({ t: Date.now() - startedAt, tailLength: tail.length, stableCount, hasStop, hasAnswerSignal });
    if (stableCount >= 5 && !hasStop) break;
    await sleep(1000);
  }
  return samples.slice(-20);
}

async function extractLatestTurn(page, question) {
  return await page.evaluate(q => {
    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }

    function clean(text) {
      return (text || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    }

    const body = clean(document.body.innerText || '');
    const qIndex = body.lastIndexOf(q);
    const latestText = qIndex >= 0 ? body.slice(qIndex) : body;
    const thinkingMarkers = /(深度思考|思考过程|已深度思考|思考完成|Thinking|Reasoning|Thought)/i;
    const sourceMarkers = /(来源|引用|参考|References|Sources|Citations)/i;

    const visibleElements = Array.from(document.querySelectorAll('body *')).filter(visible);
    const qElements = visibleElements
      .map(el => ({ el, text: clean(el.innerText || el.textContent || ''), rect: el.getBoundingClientRect() }))
      .filter(item => item.text.includes(q))
      .sort((a, b) => b.rect.y - a.rect.y || a.text.length - b.text.length);
    const questionY = qElements[0] ? qElements[0].rect.y : 0;

    const postQuestionElements = visibleElements
      .map((el, index) => ({
        index,
        el,
        tag: el.tagName,
        className: String(el.className || ''),
        role: el.getAttribute('role') || '',
        text: clean(el.innerText || el.textContent || ''),
        rect: el.getBoundingClientRect(),
      }))
      .filter(item => item.text && item.rect.y >= questionY - 5);

    const thinkingCandidates = postQuestionElements
      .filter(item => thinkingMarkers.test(item.text))
      .filter(item => item.text.length > 4 && item.text.length < 8000)
      .sort((a, b) => {
        const aScore = (a.text.length > 80 ? 0 : 10000) + a.text.length;
        const bScore = (b.text.length > 80 ? 0 : 10000) + b.text.length;
        return bScore - aScore;
      })
      .slice(0, 8)
      .map(item => ({ tag: item.tag, className: item.className, text: item.text }));

    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .filter(visible)
      .map((a, index) => {
        const rect = a.getBoundingClientRect();
        let parent = a;
        for (let i = 0; i < 3 && parent.parentElement; i += 1) parent = parent.parentElement;
        return {
          index,
          title: clean(a.innerText || a.textContent || a.getAttribute('title') || ''),
          url: a.href,
          snippet: clean(parent.innerText || ''),
          y: rect.y,
        };
      })
      .filter(link => link.url && !link.url.startsWith('javascript:'))
      .filter(link => link.y >= questionY - 5)
      .filter((link, index, arr) => arr.findIndex(other => other.url === link.url && other.title === link.title) === index);

    const sourceContainers = postQuestionElements
      .filter(item => sourceMarkers.test(item.text) || item.el.querySelector('a[href]'))
      .filter(item => item.text.length > 10 && item.text.length < 5000)
      .slice(-12)
      .map(item => ({ tag: item.tag, className: item.className, text: item.text.slice(0, 1200) }));

    let thinking = '';
    const richThinking = thinkingCandidates.find(item => item.text.length > 80);
    if (richThinking) thinking = richThinking.text;

    let answer = latestText;
    if (thinking) answer = clean(answer.replace(thinking, ''));
    answer = clean(answer
      .replace(q, '')
      .replace(/^(深度思考|智能搜索|联网搜索|内容由 AI 生成，请仔细甄别)\s*/gm, '')
    );

    return {
      bodyLength: body.length,
      latestText,
      questionFound: qIndex >= 0,
      questionY,
      thinking,
      answer,
      sources: anchors.map(link => ({
        title: link.title || link.url,
        url: link.url,
        snippet: link.snippet,
      })),
      thinkingCandidates,
      sourceContainers,
      candidateSummary: postQuestionElements
        .filter(item => item.text.length > 30)
        .slice(-20)
        .map(item => ({ tag: item.tag, className: item.className, role: item.role, text: item.text.slice(0, 300) })),
    };
  }, question);
}

async function main() {
  log('connect', CDP_URL);
  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0];
  let page = context.pages().find(p => p.url().includes('chat.deepseek.com'));
  if (!page) {
    log('page:new', 'https://chat.deepseek.com/');
    page = await context.newPage();
    await page.goto('https://chat.deepseek.com/', { waitUntil: 'domcontentloaded' });
  }

  await page.bringToFront();
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(1500);
  log('page:ready', { url: page.url(), title: await page.title() });

  const notes = [];
  const deepThink = await clickToggleIfPresent(page, [/深度思考|DeepThink|Deep Think|Reason/i]);
  notes.push({ deepThinkToggle: deepThink });
  log('toggle:deepThink', deepThink);
  const search = await clickToggleIfPresent(page, [/联网搜索|智能搜索|搜索|Search|Web/i]);
  notes.push({ searchToggle: search });
  log('toggle:search', search);

  const input = await firstUsableLocator(page, [
    'textarea',
    '[contenteditable="true"]',
    '[role="textbox"]',
    'div[contenteditable="true"]',
  ]);

  if (!input) {
    const text = await bodyText(page).catch(() => '');
    const out = {
      status: 'blocked',
      question: QUESTION,
      thinking: '',
      answer: '',
      sources: [],
      debug: {
        deepThinkEnabled: deepThink.found && !deepThink.error,
        searchEnabled: search.found && !search.error,
        thinkingFound: false,
        sourcesFound: false,
        inputSelector: null,
        answerSelector: null,
        notes: [...notes, { reason: 'No visible textbox found', bodyPreview: text.slice(0, 1500) }],
      },
      timestamp: new Date().toISOString(),
      conversation_id: page.url(),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  log('input:found', input.selector);
  await input.locator.click();
  const tagName = await input.locator.evaluate(el => el.tagName.toLowerCase());
  if (tagName === 'textarea' || tagName === 'input') {
    await input.locator.fill(QUESTION);
  } else {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type(QUESTION);
  }
  await page.keyboard.press('Enter');
  log('question:submitted');

  const waitSamples = await waitForAnswerComplete(page, QUESTION);
  notes.push({ waitSamples });

  const expandNotes = await expandThinkingAreas(page);
  notes.push({ expandThinkingAreas: expandNotes });
  log('thinking:expand', expandNotes);

  const extracted = await extractLatestTurn(page, QUESTION);
  const outDir = path.join(process.cwd(), 'results');
  const snapshotDir = path.join(process.cwd(), 'snapshots');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(snapshotDir, { recursive: true });

  const stamp = Date.now();
  const htmlFile = path.join(snapshotDir, `thinking-sources-${stamp}.html`);
  const pngFile = path.join(snapshotDir, `thinking-sources-${stamp}.png`);
  const jsonFile = path.join(outDir, `thinking-sources-${stamp}.json`);
  fs.writeFileSync(htmlFile, await page.content(), 'utf8');
  await page.screenshot({ path: pngFile, fullPage: true }).catch(error => notes.push({ screenshotError: error.message }));

  const thinkingFound = Boolean(extracted.thinking && extracted.thinking.length > 20);
  const sourcesFound = extracted.sources.length > 0;
  const result = {
    status: thinkingFound && sourcesFound ? 'success' : (extracted.answer || thinkingFound || sourcesFound ? 'partial' : 'blocked'),
    question: QUESTION,
    thinking: extracted.thinking,
    answer: extracted.answer,
    sources: extracted.sources,
    debug: {
      deepThinkEnabled: deepThink.found && !deepThink.error,
      searchEnabled: search.found && !search.error,
      thinkingFound,
      sourcesFound,
      inputSelector: input.selector,
      answerSelector: 'DOM heuristic: latest visible text after submitted question',
      notes,
      url: page.url(),
      title: await page.title(),
      htmlSnapshot: htmlFile,
      screenshot: pngFile,
      bodyLength: extracted.bodyLength,
      questionFound: extracted.questionFound,
      thinkingCandidates: extracted.thinkingCandidates,
      sourceContainers: extracted.sourceContainers,
      candidateSummary: extracted.candidateSummary,
    },
    timestamp: new Date().toISOString(),
    conversation_id: page.url(),
  };

  fs.writeFileSync(jsonFile, JSON.stringify(result, null, 2), 'utf8');
  console.log(JSON.stringify({ ...result, savedTo: jsonFile }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
