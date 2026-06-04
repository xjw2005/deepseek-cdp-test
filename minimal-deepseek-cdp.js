const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const CDP_URL = 'http://127.0.0.1:9222';
const QUESTION = '请用一句话回复：CDP自动化测试成功。';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function firstUsableLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).last();
    try {
      if (await locator.count() > 0 && await locator.isVisible({ timeout: 1000 })) {
        return { selector, locator };
      }
    } catch (_) {}
  }
  return null;
}

async function visibleText(page) {
  return await page.locator('body').innerText({ timeout: 5000 });
}

async function getLatestAssistantCandidate(page) {
  const candidates = await page.locator('body *').evaluateAll(nodes => {
    return nodes
      .map((node, index) => {
        const el = node;
        const text = (el.innerText || '').trim();
        if (!text || text.length < 20) return null;
        const rect = el.getBoundingClientRect();
        return {
          index,
          tag: el.tagName,
          cls: el.className || '',
          text,
          length: text.length,
          y: rect.y,
          height: rect.height,
          links: Array.from(el.querySelectorAll('a[href]')).map(a => ({
            title: (a.innerText || a.textContent || '').trim(),
            url: a.href,
          })),
        };
      })
      .filter(Boolean)
      .filter(item => !/请输入手机号|验证码|登录|注册/.test(item.text))
      .sort((a, b) => (b.y - a.y) || (b.length - a.length))
      .slice(0, 20);
  });

  const withAnswer = candidates.find(item => item.text.includes('CDP自动化测试成功'));
  return withAnswer || candidates[0] || null;
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0];
  let page = context.pages().find(p => p.url().includes('chat.deepseek.com'));
  if (!page) {
    page = await context.newPage();
    await page.goto('https://chat.deepseek.com/', { waitUntil: 'domcontentloaded' });
  }

  await page.bringToFront();
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(1500);

  const beforeText = await visibleText(page);
  const loggedInLike = !/登录|注册|手机号|验证码/.test(beforeText) || /给 DeepSeek 发送消息|发送消息|Message DeepSeek|Ask/.test(beforeText);

  const input = await firstUsableLocator(page, [
    'textarea',
    '[contenteditable="true"]',
    '[role="textbox"]',
    'div[contenteditable="true"]',
  ]);

  if (!input) {
    const out = {
      status: 'blocked',
      reason: 'No visible input textbox found. Login may not be completed or selector changed.',
      url: page.url(),
      title: await page.title(),
      loggedInLike,
      bodyPreview: beforeText.slice(0, 1000),
      timestamp: new Date().toISOString(),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  await input.locator.click();
  const tagName = await input.locator.evaluate(el => el.tagName.toLowerCase());
  if (tagName === 'textarea' || tagName === 'input') {
    await input.locator.fill(QUESTION);
  } else {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type(QUESTION);
  }

  await page.keyboard.press('Enter');
  await sleep(1000);

  let last = '';
  let stableCount = 0;
  const startedAt = Date.now();
  while (Date.now() - startedAt < 90000) {
    const text = await visibleText(page).catch(() => '');
    if (text === last && text.includes('CDP自动化测试成功')) {
      stableCount += 1;
    } else {
      stableCount = 0;
      last = text;
    }
    const hasStop = /停止生成|Stop generating|停止/.test(text);
    if (stableCount >= 3 && !hasStop) break;
    await sleep(1000);
  }

  const latest = await getLatestAssistantCandidate(page);
  const result = {
    status: latest && latest.text.includes('CDP自动化测试成功') ? 'success' : 'partial',
    question: QUESTION,
    thinking: '',
    answer: latest ? latest.text : '',
    sources: latest ? latest.links : [],
    timestamp: new Date().toISOString(),
    conversation_id: page.url(),
    debug: {
      url: page.url(),
      title: await page.title(),
      inputSelector: input.selector,
      candidateTag: latest && latest.tag,
      candidateClass: latest && latest.cls,
    },
  };

  const outDir = path.join(process.cwd(), 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `deepseek-cdp-${Date.now()}.json`);
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2), 'utf8');
  console.log(JSON.stringify({ ...result, savedTo: outFile }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
