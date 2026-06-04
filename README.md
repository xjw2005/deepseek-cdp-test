# DeepSeek CDP Runner

Use an already logged-in Chrome instance to ask DeepSeek questions, capture the latest answer, deep-thinking text, and source links, then write one aggregate JSON file.

## Prerequisites

Start Chrome with CDP enabled and log in to DeepSeek manually:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 `
  --user-data-dir="D:\chrome-profiles\deepseek-cdp" `
  "https://chat.deepseek.com/"
```

The script does not bypass login, captcha, or blocking dialogs. If those appear, it saves a screenshot/HTML snapshot and marks the item as blocked or failed.

## Run

```bat
cd /d D:\CursorProjects\deepseek-cdp-test
npm install
node deepseek-cdp-runner.js --task deepseek-task.example.json
```

Default CDP endpoint is `http://127.0.0.1:9222`. Override it with `--cdp`.

From OpenCode / WSL, run the Windows Node command through `cmd.exe`:

```bash
cmd.exe /c "cd /d D:\CursorProjects\deepseek-cdp-test && node deepseek-cdp-runner.js --task deepseek-task.example.json"
```

## Task JSON

Default behavior is one new DeepSeek conversation per session. For separate questions, create one session per question with `newChat: true`. For follow-up questions in the same conversation, put multiple questions in the same session.

If `output` is omitted, the script writes `results/deepseek-run-{timestamp}.json`.

Example:

```json
{
  "taskName": "deepseek-research-example",
  "mode": "separate",
  "sessions": [
    {
      "sessionName": "playwright-cdp",
      "newChat": true,
      "questions": [
        "Playwright connectOverCDP 是什么？请给出引用来源。"
      ]
    }
  ],
  "options": {
    "deepThink": true,
    "search": true,
    "waitStableSeconds": 5,
    "intervalMs": 3000
  },
  "output": "results/deepseek-research-example.json"
}
```

## Output

The aggregate JSON contains `taskName`, `mode`, timestamps, sessions, per-question `thinking`, `answer`, `sources`, `status`, and debug fields. Per-question debug artifacts are saved under `snapshots/` next to the output file.

Output shape:

```json
{
  "taskName": "deepseek-research-example",
  "mode": "separate",
  "startedAt": "ISO time",
  "finishedAt": "ISO time",
  "totalSessions": 1,
  "totalQuestions": 1,
  "sessions": [
    {
      "sessionName": "playwright-cdp",
      "conversationUrl": "https://chat.deepseek.com/...",
      "results": [
        {
          "question": "...",
          "thinking": "...",
          "answer": "...",
          "sources": [
            {
              "title": "source title",
              "url": "https://example.com",
              "snippet": "source context",
              "type": "expanded_source | citation | search_preview"
            }
          ],
          "status": "success | partial | blocked | failed",
          "expectedSourceCount": 46,
          "actualSourceCount": 46,
          "debug": {
            "searchResultsExpanded": {
              "clicked": true,
              "searchResultCountText": "搜索到 46 个网页"
            },
            "screenshot": "...png",
            "htmlSnapshot": "...html"
          }
        }
      ]
    }
  ]
}
```

## Troubleshooting

- CDP unavailable: verify `http://127.0.0.1:9222/json/version` returns JSON on Windows.
- DeepSeek not logged in / captcha / dialog: handle it manually in Chrome, then rerun.
- Input not found or answer timeout: inspect the saved screenshot and HTML snapshot from the result debug field.
- Source list is empty or too small: check whether `deepThink` and `search` were enabled, whether `searchResultsExpanded.clicked` is true, and compare `expectedSourceCount` with `actualSourceCount`. The runner should scroll to and click “搜索到 X 个网页” before collecting `a.c64652fe[href]` links.
- Skill not visible in current OpenCode session: start a new OpenCode session so the new skill index refreshes.

## Validation

Run these before using the runner for a real task:

```bat
cd /d D:\CursorProjects\deepseek-cdp-test
node --check deepseek-cdp-runner.js
npm test
node deepseek-cdp-runner.js --help
node deepseek-cdp-runner.js --task deepseek-task.example.json --dry-run
```

If Chrome and DeepSeek are ready, run the same command without `--dry-run` for a real capture.
