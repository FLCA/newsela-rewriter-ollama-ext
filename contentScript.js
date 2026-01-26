let panelMounted = false;

const DEFAULTS = {
  maxCharsPerChunk: 9000,     // 每段送模型的字符上限（保守些更稳）
  overlapChars: 600,          // 段落间重叠，避免断句导致信息丢失
  maxTotalChars: 60000,       // 极长网页也要兜底截断（可再调）
};

function getTitle() {
  return document.querySelector("meta[property='og:title']")?.content
    || document.title
    || "";
}

function normalizeText(s) {
  return (s || "")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clampText(s, max = DEFAULTS.maxTotalChars) {
  const t = normalizeText(s);
  if (t.length <= max) return t;
  const head = t.slice(0, Math.floor(max * 0.75));
  const tail = t.slice(-Math.floor(max * 0.25));
  return `${head}\n\n...[TRUNCATED]...\n\n${tail}`;
}

/**
 * 强正文抽取：
 * 1) Readability（需要 vendor/Readability.js）
 * 2) fallback：article/main/密度启发式
 */
function extractMainTextStrong() {
  // 1) Readability
  try {
    // Readability 需要一个 clone 的 document
    const docClone = document.cloneNode(true);
    // eslint-disable-next-line no-undef
    const reader = new Readability(docClone, { charThreshold: 500 });
    const article = reader.parse();
    if (article?.textContent && article.textContent.trim().length > 800) {
      return normalizeText(article.textContent);
    }
  } catch (e) {
    // ignore
  }

  // 2) fallback
  const articleEl = document.querySelector("article");
  if (articleEl) return normalizeText(articleEl.innerText);

  const candidates = Array.from(document.querySelectorAll("main, [role='main'], section, div"))
    .filter(el => el.innerText && el.innerText.trim().length > 800);

  let best = null;
  let bestScore = 0;

  for (const el of candidates) {
    const text = el.innerText.trim();
    const pCount = el.querySelectorAll("p").length;
    const linkCount = el.querySelectorAll("a").length;
    const score = text.length + pCount * 200 - linkCount * 50;
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }

  return normalizeText(best ? best.innerText : document.body?.innerText || "");
}

/**
 * 按段落分段：尽量在双换行处分割，保留 overlap
 */
function chunkText(text, maxChars, overlap) {
  const t = normalizeText(text);
  if (t.length <= maxChars) return [t];

  const paras = t.split("\n\n").map(p => p.trim()).filter(Boolean);

  const chunks = [];
  let cur = "";

  for (const p of paras) {
    if (!cur) {
      cur = p;
      continue;
    }

    // 如果加上新段落会超，先结算当前块
    if ((cur.length + 2 + p.length) > maxChars) {
      chunks.push(cur);

      // overlap：取 cur 末尾 overlapChars，拼到下一块开头
      const tail = cur.slice(Math.max(0, cur.length - overlap));
      cur = `${tail}\n\n${p}`;
    } else {
      cur = `${cur}\n\n${p}`;
    }
  }

  if (cur) chunks.push(cur);

  return chunks;
}

function ensurePanel() {
  if (panelMounted) return;

  const root = document.createElement("div");
  root.id = "newsela-ollama-panel";
  root.innerHTML = `
    <div class="neo-header">
      <div class="neo-title">Newsela-style Levels (Ollama)</div>
      <div class="neo-actions">
        <button id="neo-refresh" title="Rewrite again">Rewrite</button>
        <button id="neo-mode" title="Toggle view">Compare</button>
        <button id="neo-inject" title="Replace page main content with current level">Replace</button>
        <button id="neo-close" title="Close">✕</button>
      </div>
    </div>

    <div class="neo-tabs" id="neo-tabs"></div>

    <div class="neo-body">
      <div class="neo-status" id="neo-status">Ready.</div>

      <div class="neo-view" id="neo-view-single">
        <div class="neo-section">
          <div class="neo-section-title">Text</div>
          <div class="neo-content" id="neo-content"></div>
        </div>

        <div class="neo-grid">
          <div class="neo-section">
            <div class="neo-section-title">One-sentence summary</div>
            <div class="neo-box" id="neo-summary"></div>
          </div>

          <div class="neo-section">
            <div class="neo-section-title">Vocabulary (term → simple meaning)</div>
            <div class="neo-box" id="neo-vocab"></div>
          </div>
        </div>

        <div class="neo-section">
          <div class="neo-section-title">Comprehension questions</div>
          <div class="neo-box" id="neo-questions"></div>
        </div>
      </div>

      <div class="neo-view" id="neo-view-compare" style="display:none;">
        <div class="neo-compare" id="neo-compare"></div>
      </div>
    </div>
  `;
  document.documentElement.appendChild(root);

  root.querySelector("#neo-close").addEventListener("click", () => togglePanel(false));
  root.querySelector("#neo-refresh").addEventListener("click", () => runRewrite());
  root.querySelector("#neo-inject").addEventListener("click", () => replacePageWithCurrent());
  root.querySelector("#neo-mode").addEventListener("click", () => toggleCompareMode());

  panelMounted = true;
  togglePanel(false);
}

function togglePanel(force) {
  ensurePanel();
  const el = document.getElementById("newsela-ollama-panel");
  const isOpen = el.classList.contains("open");
  const next = typeof force === "boolean" ? force : !isOpen;
  el.classList.toggle("open", next);
}

let currentResult = null;
let currentLevel = 1;
let compareMode = false;

function toggleCompareMode() {
  compareMode = !compareMode;
  const single = document.getElementById("neo-view-single");
  const compare = document.getElementById("neo-view-compare");
  single.style.display = compareMode ? "none" : "block";
  compare.style.display = compareMode ? "block" : "none";

  // 重新渲染 compare
  if (compareMode && currentResult) renderCompare(currentResult);
}

function renderCompare(result) {
  const box = document.getElementById("neo-compare");
  box.innerHTML = "";

  const levels = result?.levels || [];
  for (const lv of levels) {
    const col = document.createElement("div");
    col.className = "neo-col";
    col.innerHTML = `
      <div class="neo-col-title">L${lv.level}</div>
      <div class="neo-col-body">${escapeHtml(lv.text || "")}</div>
    `.trim();
    box.appendChild(col);
  }
}

function escapeHtml(str) {
  return (str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;")
    .replaceAll("\n", "<br/>");
}

function renderLevel(lv) {
  document.getElementById("neo-content").innerText = lv?.text || "";
  document.getElementById("neo-summary").innerText = lv?.summary || "";
  document.getElementById("neo-vocab").innerText =
    (lv?.vocabulary || []).map(v => `• ${v.term} — ${v.meaning}`).join("\n") || "";
  document.getElementById("neo-questions").innerText =
    (lv?.questions || []).map((q, i) => `${i + 1}. ${q}`).join("\n") || "";
}

function renderResult(result) {
  currentResult = result;
  currentLevel = 1;

  const tabs = document.getElementById("neo-tabs");
  const status = document.getElementById("neo-status");

  tabs.innerHTML = "";
  status.innerText = "Done.";

  const levels = result?.levels || [];

  for (const lv of levels) {
    const btn = document.createElement("button");
    btn.className = "neo-tab";
    btn.textContent = `L${lv.level}`;
    btn.addEventListener("click", () => {
      currentLevel = lv.level;
      document.querySelectorAll(".neo-tab").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      renderLevel(lv);
      if (compareMode) renderCompare(result);
    });
    tabs.appendChild(btn);
  }

  const firstBtn = tabs.querySelector("button");
  if (firstBtn) firstBtn.click();

  if (compareMode) renderCompare(result);
}

function findMainContainerForReplace() {
  return document.querySelector("article")
    || document.querySelector("main")
    || document.querySelector("[role='main']")
    || null;
}

function replacePageWithCurrent() {
  if (!currentResult) return;
  const lv = (currentResult.levels || []).find(x => x.level === currentLevel);
  if (!lv?.text) return;

  const container = findMainContainerForReplace();
  if (!container) {
    alert("Could not find a main container (<article>/<main>). I will show text in the panel only.");
    return;
  }

  container.innerHTML = "";
  const pre = document.createElement("pre");
  pre.style.whiteSpace = "pre-wrap";
  pre.style.fontFamily = "inherit";
  pre.style.fontSize = "1rem";
  pre.textContent = lv.text;
  container.appendChild(pre);
}

async function runRewrite() {
  ensurePanel();
  togglePanel(true);

  const status = document.getElementById("neo-status");
  status.innerText = "Extracting main content (Readability)...";

  const raw = extractMainTextStrong();
  const text = clampText(raw);
  const title = getTitle();
  const url = location.href;

  const chunks = chunkText(text, DEFAULTS.maxCharsPerChunk, DEFAULTS.overlapChars);

  status.innerText = `Chunking: ${chunks.length} chunk(s). Sending to Ollama...`;

  const resp = await chrome.runtime.sendMessage({
    type: "NEWSela_REWRITE_REQUEST",
    title,
    url,
    chunks,
    chunking: {
      maxCharsPerChunk: DEFAULTS.maxCharsPerChunk,
      overlapChars: DEFAULTS.overlapChars
    }
  });

  if (!resp?.ok) {
    status.innerText = `Error: ${resp?.error || "unknown error"}`;
    return;
  }

  status.innerText = "Rendering...";
  renderResult(resp.data);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "NEWSela_PANEL_TOGGLE") togglePanel();
  if (msg?.type === "NEWSela_REWRITE_RUN") runRewrite();

  if (msg?.type === "NEWSela_SETTINGS_UPDATED" && msg.settings) {
    const { maxCharsPerChunk, overlapChars } = msg.settings;
    if (Number.isFinite(maxCharsPerChunk)) DEFAULTS.maxCharsPerChunk = maxCharsPerChunk;
    if (Number.isFinite(overlapChars)) DEFAULTS.overlapChars = overlapChars;
  }

  if (msg?.type === "NEWSela_GET_MAIN_TEXT_LENGTH") {
    try {
      const text = extractMainTextStrong();     // 用同一套 Readability 抽取
      const len = (text || "").trim().length;
      sendResponse({ ok: true, length: len });
    } catch (e) {
      sendResponse({ ok: false, length: null });
    }
    return true;
  }
});

ensurePanel();

chrome.storage?.sync?.get({ maxCharsPerChunk: 9000, overlapChars: 600 }).then(s => {
  if (Number.isFinite(s.maxCharsPerChunk)) DEFAULTS.maxCharsPerChunk = s.maxCharsPerChunk;
  if (Number.isFinite(s.overlapChars)) DEFAULTS.overlapChars = s.overlapChars;
}).catch(() => {});

