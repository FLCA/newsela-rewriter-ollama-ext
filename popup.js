const $ = (id) => document.getElementById(id);

const PRESETS = {
  fast: { maxCharsPerChunk: 12000, overlapChars: 400 },
  balanced: { maxCharsPerChunk: 9000, overlapChars: 600 },
  safe: { maxCharsPerChunk: 6500, overlapChars: 900 }
};

// Auto 阈值（按“正文字符数”）
const AUTO_THRESHOLDS = {
  fastMax: 8000,       // <= 8k chars -> fast
  balancedMax: 25000   // 8k~25k -> balanced, >25k -> safe
};

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function sendToTab(message) {
  const tab = await getActiveTab();
  if (!tab?.id) return null;
  return await chrome.tabs.sendMessage(tab.id, message);
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function applyPreset(name) {
  if (!PRESETS[name]) return;
  const { maxCharsPerChunk, overlapChars } = PRESETS[name];
  $("maxCharsPerChunk").value = maxCharsPerChunk;
  $("overlapChars").value = overlapChars;
}

function pickAutoPresetByLength(charCount) {
  if (charCount <= AUTO_THRESHOLDS.fastMax) return "fast";
  if (charCount <= AUTO_THRESHOLDS.balancedMax) return "balanced";
  return "safe";
}

async function getPageMainTextLength() {
  // 让 contentScript 用同一套抽取逻辑来计算长度
  const resp = await sendToTab({ type: "NEWSela_GET_MAIN_TEXT_LENGTH" });
  const n = resp?.ok ? resp.length : null;
  return Number.isFinite(n) ? n : null;
}

async function loadSettings() {
  const defaults = {
    ollamaUrl: "http://127.0.0.1:11434",
    model: "qwen2.5:14b-instruct-q4_K_M",
    extra: "",
    maxCharsPerChunk: 9000,
    overlapChars: 600,
    preset: "auto" // 默认改成 auto（你也可改回 balanced）
  };

  const s = await chrome.storage.sync.get(defaults);

  $("ollamaUrl").value = s.ollamaUrl;
  $("model").value = s.model;
  $("extra").value = s.extra;
  $("preset").value = s.preset;

  $("maxCharsPerChunk").value = s.maxCharsPerChunk;
  $("overlapChars").value = s.overlapChars;

  // 如果是固定预设，直接套用
  if (PRESETS[s.preset]) {
    applyPreset(s.preset);
  }

  // 如果是 auto：先不立刻覆盖，让用户打开 popup 时不闪；
  // 只有在点击 run 或 preset 改成 auto 时才会考虑正文长度并覆盖。
}

async function saveSettings({ autoRecompute = false } = {}) {
  let preset = $("preset").value;

  // 如果选择了固定预设：直接覆盖数值
  if (PRESETS[preset]) {
    applyPreset(preset);
  }

  // Auto：在需要时才计算正文长度 -> 选子预设 -> 覆盖数值
  let autoPicked = null;
  if (preset === "auto" && autoRecompute) {
    const len = await getPageMainTextLength();
    if (Number.isFinite(len)) {
      autoPicked = pickAutoPresetByLength(len);
      applyPreset(autoPicked);
    } else {
      // 获取失败就退回 balanced
      autoPicked = "balanced";
      applyPreset(autoPicked);
    }
  }

  let maxCharsPerChunk = parseInt($("maxCharsPerChunk").value, 10);
  let overlapChars = parseInt($("overlapChars").value, 10);

  maxCharsPerChunk = clamp(maxCharsPerChunk || 9000, 2000, 50000);
  overlapChars = clamp(overlapChars || 600, 0, 5000);

  const payload = {
    ollamaUrl: $("ollamaUrl").value.trim() || "http://127.0.0.1:11434",
    model: $("model").value.trim() || "qwen2.5:14b-instruct-q4_K_M",
    extra: $("extra").value.trim(),
    maxCharsPerChunk,
    overlapChars,
    preset,
    autoPicked // 记录这次 auto 实际选了哪个（可选，但方便调试）
  };

  await chrome.storage.sync.set(payload);

  // 同步到当前页面 content script
  await sendToTab({
    type: "NEWSela_SETTINGS_UPDATED",
    settings: { maxCharsPerChunk, overlapChars }
  });

  return payload;
}

// preset 切换：
// - 选 fixed preset：立刻套用并保存
// - 选 auto：立刻按正文长度算一次并保存
$("preset").addEventListener("change", async () => {
  const p = $("preset").value;
  if (p === "auto") {
    await saveSettings({ autoRecompute: true });
  } else {
    await saveSettings({ autoRecompute: false });
  }
});

// 手动改数值：自动切到 custom 并保存（避免用户手调还显示 auto）
["maxCharsPerChunk", "overlapChars"].forEach((id) => {
  $(id).addEventListener("change", async () => {
    if ($("preset").value !== "custom") {
      $("preset").value = "custom";
    }
    await saveSettings({ autoRecompute: false });
  });
});

// 其它字段改动：直接保存
["ollamaUrl", "model", "extra"].forEach((id) => {
  $(id).addEventListener("change", () => saveSettings({ autoRecompute: false }));
});

$("run").addEventListener("click", async () => {
  // 点 run 时，如果 preset=auto，务必按当前网页长度重新算一次
  await saveSettings({ autoRecompute: $("preset").value === "auto" });
  await sendToTab({ type: "NEWSela_REWRITE_RUN" });
  window.close();
});

$("toggle").addEventListener("click", async () => {
  await saveSettings({ autoRecompute: $("preset").value === "auto" });
  await sendToTab({ type: "NEWSela_PANEL_TOGGLE" });
  window.close();
});

loadSettings();
