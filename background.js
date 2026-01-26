function buildChunkPrompt({ title, url, chunkText, chunkIndex, chunkCount, extra }) {
  // 让“分级差异”更可控：硬性写每级策略（句长、词汇、解释、结构）
  return `
You are an educational editor. Rewrite the provided ARTICLE CHUNK into 5 reading levels (L1 easiest → L5 hardest) in a Newsela-like style.

Hard constraints:
- Do NOT add new facts. Do NOT speculate. Keep all names/numbers/dates.
- Maintain the same meaning. If something is unclear in the chunk, keep it unclear (do not guess).
- Use short paragraphs. Avoid bullet overload in the main text (allowed in vocab/questions).
- Output MUST be valid JSON ONLY (no extra text).

Reading-level guidelines (make differences obvious):
L1:
- Target sentence length: 8–12 words avg. Prefer simple present/past.
- Use common words; replace rare words unless essential.
- Add brief background in 1–2 short sentences when needed.
- Define unavoidable hard terms in-line: “term (simple meaning)”.
L2:
- 10–15 words avg. Some compound sentences.
- Keep a few domain terms; define them once.
- Light background help.
L3:
- 15–20 words avg. Mix simple/compound, occasional complex.
- Keep most detail. Explain only key terms.
L4:
- 20–26 words avg. More complex clauses.
- Richer vocabulary; keep nuance and tone.
L5:
- Closest to original; minimal simplification; preserve structure and terminology.

For EACH level, also produce:
- summary: one sentence.
- vocabulary: 6–10 items max, format [{term, meaning}] (meaning in simple English).
- questions: 3 questions that check understanding (NOT multiple choice).

Schema:
{
  "chunk_meta": { "chunk_index": number, "chunk_count": number },
  "levels": [
    { "level": 1, "text": string, "summary": string, "vocabulary": [{"term": string, "meaning": string}], "questions": [string, string, string] },
    ...
    { "level": 5, ... }
  ]
}

Extra instructions: ${extra ? extra : "(none)"}

Article:
Title: ${title || "(unknown)"}
URL: ${url || "(unknown)"}
Chunk: ${chunkIndex + 1}/${chunkCount}

Chunk text:
"""${chunkText}"""
`.trim();
}

async function ollamaGenerate({ ollamaUrl, model, prompt }) {
  const endpoint = `${ollamaUrl.replace(/\/$/, "")}/api/generate`;

  // 用 schema 强约束 chunk 输出（5 个 levels，每个带 summary/vocab/questions）
  const schema = {
    type: "object",
    properties: {
      chunk_meta: {
        type: "object",
        properties: {
          chunk_index: { type: "integer" },
          chunk_count: { type: "integer" }
        },
        required: ["chunk_index", "chunk_count"]
      },
      levels: {
        type: "array",
        minItems: 5,
        maxItems: 5,
        items: {
          type: "object",
          properties: {
            level: { type: "integer", minimum: 1, maximum: 5 },
            text: { type: "string" },
            summary: { type: "string" },
            vocabulary: {
              type: "array",
              maxItems: 12,
              items: {
                type: "object",
                properties: {
                  term: { type: "string" },
                  meaning: { type: "string" }
                },
                required: ["term", "meaning"]
              }
            },
            questions: {
              type: "array",
              minItems: 3,
              maxItems: 3,
              items: { type: "string" }
            }
          },
          required: ["level", "text", "summary", "vocabulary", "questions"]
        }
      }
    },
    required: ["chunk_meta", "levels"]
  };

  // 小工具：发请求
  async function post(bodyObj) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyObj)
    });

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`Ollama error ${res.status}: ${t}`);
    }
    return await res.json();
  }

  // 小工具：严格 JSON parse
  function tryParseJson(text) {
    // 有些模型会包一层前后缀，这里尽量截取 {} 段
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    const candidate = (first >= 0 && last > first) ? text.slice(first, last + 1) : text;
    return JSON.parse(candidate);
  }

  // 1) schema 格式（最稳）
  try {
    const data = await post({
      model,
      prompt,
      stream: false,
      format: schema,
      options: { temperature: 0.1 }
    });
    // data.response 应该就是 JSON 字符串
    return data.response;
  } catch (e1) {
    // 2) fallback：json 模式（不校验字段，但强制 JSON）
    try {
      const data = await post({
        model,
        prompt,
        stream: false,
        format: "json",
        options: { temperature: 0.1 }
      });
      // 尝试 parse 一下，确保可用
      tryParseJson(data.response);
      return data.response;
    } catch (e2) {
      // 3) 最后兜底：要求它“只修 JSON”，重试一次
      const repairPrompt =
        `Return ONLY valid JSON that matches this schema:\n` +
        `${JSON.stringify(schema)}\n\n` +
        `Fix the following output into valid JSON. Do not add any extra keys.\n\n` +
        `OUTPUT TO FIX:\n"""${String(e2?.message || "")}"""\n\n` +
        `ORIGINAL PROMPT:\n"""${prompt}"""`;

      const data = await post({
        model,
        prompt: repairPrompt,
        stream: false,
        format: "json",
        options: { temperature: 0.0 }
      });

      // 最后再验证一次
      tryParseJson(data.response);
      return data.response;
    }
  }
}

function safeJsonParse(s) {
  return JSON.parse(s);
}

function mergeChunkLevel(level, chunkLevels) {
  // 把多个 chunk 同一 level 的 text/summary/vocab/questions 合并
  const texts = chunkLevels.map(c => c.text?.trim()).filter(Boolean);
  const summaries = chunkLevels.map(c => c.summary?.trim()).filter(Boolean);

  // vocab 去重（term 小写去重）
  const vocabMap = new Map();
  for (const c of chunkLevels) {
    for (const v of (c.vocabulary || [])) {
      const key = (v.term || "").trim().toLowerCase();
      if (!key) continue;
      if (!vocabMap.has(key)) vocabMap.set(key, { term: v.term.trim(), meaning: (v.meaning || "").trim() });
    }
  }

  // questions 合并（每 chunk 3 个，会很多；取前 5 个非重复）
  const qSet = new Set();
  const questions = [];
  for (const c of chunkLevels) {
    for (const q of (c.questions || [])) {
      const qq = (q || "").trim();
      if (!qq) continue;
      const key = qq.toLowerCase();
      if (qSet.has(key)) continue;
      qSet.add(key);
      questions.push(qq);
      if (questions.length >= 5) break;
    }
    if (questions.length >= 5) break;
  }

  // summary：简单合并为 1–2 句（不再调用模型，保持离线）
  const summary = summaries.slice(0, 2).join(" ").trim();

  return {
    level,
    label: level === 1 ? "Level 1 (easiest)" : level === 5 ? "Level 5 (hardest)" : `Level ${level}`,
    text: texts.join("\n\n"),
    summary,
    vocabulary: Array.from(vocabMap.values()).slice(0, 12),
    questions
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.type !== "NEWSela_REWRITE_REQUEST") return;

    const { ollamaUrl, model, extra } = await chrome.storage.sync.get({
      ollamaUrl: "http://127.0.0.1:11434",
      model: "qwen2.5:14b-instruct", // 这里默认更适合分级
      extra: ""
    });

    const title = msg.title || "";
    const url = msg.url || "";
    const chunks = Array.isArray(msg.chunks) ? msg.chunks : [];

    if (!chunks.length) throw new Error("No chunks provided.");

    // 逐 chunk 调用（串行最稳；你也可以改成并发但更容易爆显存/卡死）
    const chunkResults = [];
    for (let i = 0; i < chunks.length; i++) {
      const prompt = buildChunkPrompt({
        title, url,
        chunkText: chunks[i],
        chunkIndex: i,
        chunkCount: chunks.length,
        extra: extra || ""
      });

      const raw = await ollamaGenerate({ ollamaUrl, model, prompt });
      const parsed = safeJsonParse(raw);

      // 轻量校验
      if (!parsed?.levels || parsed.levels.length !== 5) {
        throw new Error(`Model returned invalid levels for chunk ${i + 1}.`);
      }

      chunkResults.push(parsed.levels);
    }

    // chunkResults: [ [L1..L5], [L1..L5], ... ]
    // 转成每个 level 的 chunks 列表
    const byLevel = { 1: [], 2: [], 3: [], 4: [], 5: [] };
    for (const chunkLevels of chunkResults) {
      for (const lv of chunkLevels) {
        byLevel[lv.level].push(lv);
      }
    }

    const mergedLevels = [1,2,3,4,5].map(level => mergeChunkLevel(level, byLevel[level]));

    sendResponse({
      ok: true,
      data: {
        meta: { title, url, chunks: chunks.length, model },
        levels: mergedLevels
      }
    });
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err?.message || err) });
  });

  return true;
});
