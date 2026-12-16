(function () {
  "use strict";

  const STORAGE_KEY = "higashikawa_interview_trainer_v1";

  function todayStr() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  }

  function loadState() {
    const fallback = {
      rate: 0.9,
      streak: 1,
      lastDate: todayStr(),
      todayCount: 0,
      mistakes: {} // key -> { type: "flash"|"listen", deck?: string, itemId: string, count: number }
    };
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      const t = todayStr();
      let streak = Number(parsed.streak) || 1;
      let todayCount = Number(parsed.todayCount) || 0;
      if (parsed.lastDate && parsed.lastDate !== t) {
        const prev = new Date(parsed.lastDate + "T00:00:00");
        const cur = new Date(t + "T00:00:00");
        const diffDays = Math.round((cur - prev) / 86400000);
        streak = diffDays === 1 ? streak + 1 : 1;
        todayCount = 0;
      }
      return {
        rate: Number(parsed.rate) || 0.9,
        streak,
        lastDate: t,
        todayCount,
        mistakes: parsed.mistakes && typeof parsed.mistakes === "object" ? parsed.mistakes : {}
      };
    } catch (_) {
      return fallback;
    }
  }

  const state = loadState();

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
  }

  function bumpPracticeCount() {
    const t = todayStr();
    if (state.lastDate !== t) {
      state.lastDate = t;
      state.todayCount = 0;
    }
    state.todayCount += 1;
    saveState();
    renderStatsHeader();
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Convert "漢字(ひらがな)" into Hiragana-first <ruby>ひらがな<rt>漢字</rt></ruby>
  function renderRuby(rawText) {
    const text = String(rawText || "");
    const re = /([0-9]+か月|[0-9]+(?:,[0-9]{3})+[\u4e00-\u9fff々ヶ]*|[\u4e00-\u9fff0-9A-Za-z々ヶ]+)[\(（]([ぁ-んァ-ヶー\s]+)[\)）]/g;
    let out = "";
    let lastIdx = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > lastIdx) {
        out += escapeHtml(text.slice(lastIdx, m.index));
      }
      const kanji = m[1];
      const kana = m[2].replace(/\s+/g, "");
      out += `<ruby>${escapeHtml(kana)}<rt>${escapeHtml(kanji)}</rt></ruby>`;
      lastIdx = re.lastIndex;
    }
    if (lastIdx < text.length) {
      out += escapeHtml(text.slice(lastIdx));
    }
    return out;
  }

  // --- Studio MP3 Audio Pack Engine (with Range fetch + local cache + fallback) ---
  const AUDIO_MAP = window.INTERVIEW_AUDIO_MAP || {};
  const PACK_URL = "./audio-pack.bin?v=2";
  const blobUrlCache = new Map();
  const pendingSliceLoads = new Map();
  let fullPackPromise = null;
  const mainAudio = new Audio();
  mainAudio.preload = "auto";
  mainAudio.playsInline = true;
  let activePlayToken = 0;

  let jaVoice = null;
  let bannerDismissed = false;

  function pickJaVoice() {
    if (!("speechSynthesis" in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    const preferred = [
      (v) => /ja[-_]?jp/i.test(v.lang) && /kyoko|o-ren|haruka|ayumi|sayaka|nanami|keita|google/i.test(v.name),
      (v) => /ja[-_]?jp/i.test(v.lang),
      (v) => /^ja/i.test(v.lang)
    ];
    for (const fn of preferred) {
      const hit = voices.find(fn);
      if (hit) {
        jaVoice = hit;
        return hit;
      }
    }
    return null;
  }

  if ("speechSynthesis" in window) {
    pickJaVoice();
    if (typeof window.speechSynthesis.onvoiceschanged !== "undefined") {
      window.speechSynthesis.onvoiceschanged = pickJaVoice;
    }
  }

  function loadFullPack() {
    if (fullPackPromise) return fullPackPromise;
    fullPackPromise = fetch(PACK_URL).then((res) => {
      if (!res.ok) throw new Error("pack fetch failed");
      return res.arrayBuffer();
    });
    return fullPackPromise;
  }

  function loadAudioSliceUrl(key) {
    const entry = AUDIO_MAP[key];
    if (!entry || !window.location.protocol.startsWith("http")) return Promise.resolve(null);
    if (blobUrlCache.has(key)) return Promise.resolve(blobUrlCache.get(key));
    if (pendingSliceLoads.has(key)) return pendingSliceLoads.get(key);

    const [offset, length] = entry;
    const end = offset + length - 1;
    const p = (fullPackPromise
      ? fullPackPromise.then((buf) => buf.slice(offset, offset + length))
      : fetch(PACK_URL, { headers: { Range: `bytes=${offset}-${end}` } }).then(async (res) => {
          if (res.status === 206) {
            return await res.arrayBuffer();
          }
          if (res.ok) {
            const fullBuf = await res.arrayBuffer();
            fullPackPromise = Promise.resolve(fullBuf);
            return fullBuf.slice(offset, offset + length);
          }
          return null;
        })
    )
      .then((sliceBuf) => {
        if (!sliceBuf || !sliceBuf.byteLength) return null;
        const url = URL.createObjectURL(new Blob([sliceBuf], { type: "audio/mpeg" }));
        blobUrlCache.set(key, url);
        return url;
      })
      .catch(() => null)
      .finally(() => {
        pendingSliceLoads.delete(key);
      });

    pendingSliceLoads.set(key, p);
    return p;
  }

  function prefetchAudioKey(key) {
    if (key && AUDIO_MAP[key] && !blobUrlCache.has(key)) {
      loadAudioSliceUrl(key);
    }
  }

  function speakFallbackTTS(text, rateOverride) {
    const clean = String(text || "").replace(/[()（）]/g, "").trim();
    if (!clean) return;
    if (!("speechSynthesis" in window)) {
      if (!bannerDismissed) document.getElementById("ttsBanner").classList.remove("hidden");
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = "ja-JP";
      const v = jaVoice || pickJaVoice();
      if (v) utter.voice = v;
      utter.rate = rateOverride || state.rate || 0.9;
      utter.pitch = 1.0;
      utter.onerror = () => {
        if (!bannerDismissed && (!window.speechSynthesis.getVoices() || !window.speechSynthesis.getVoices().length)) {
          document.getElementById("ttsBanner").classList.remove("hidden");
        }
      };
      window.speechSynthesis.speak(utter);
    } catch (_) {
      if (!bannerDismissed) document.getElementById("ttsBanner").classList.remove("hidden");
    }
  }

  function stopPlayback() {
    activePlayToken += 1;
    try {
      mainAudio.pause();
      mainAudio.currentTime = 0;
    } catch (_) {}
    if ("speechSynthesis" in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
  }

  function playAudioKey(audioKey, fallbackText, rateOverride) {
    stopPlayback();
    const myToken = activePlayToken;
    const rate = rateOverride || state.rate || 0.9;

    if (!audioKey || !AUDIO_MAP[audioKey] || !window.location.protocol.startsWith("http")) {
      speakFallbackTTS(fallbackText, rate);
      return;
    }

    const playBlobUrl = (blobUrl) => {
      if (activePlayToken !== myToken) return;
      mainAudio.src = blobUrl;
      mainAudio.playbackRate = rate;
      const pr = mainAudio.play();
      if (pr && typeof pr.catch === "function") {
        pr.catch(() => {
          if (activePlayToken === myToken) speakFallbackTTS(fallbackText, rate);
        });
      }
    };

    const cached = blobUrlCache.get(audioKey);
    if (cached) {
      playBlobUrl(cached);
      return;
    }

    loadAudioSliceUrl(audioKey).then((blobUrl) => {
      if (activePlayToken !== myToken) return;
      if (blobUrl) playBlobUrl(blobUrl);
      else speakFallbackTTS(fallbackText, rate);
    });
  }

  function shuffleArr(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // --- Global UI Wiring ---
  function renderStatsHeader() {
    document.getElementById("streakSub").textContent =
      `马颖轩定制 · 连续第 ${state.streak} 天 · 今日已练 ${state.todayCount} 题`;
    const mCount = Object.keys(state.mistakes).length;
    document.getElementById("statStreak").textContent = state.streak;
    document.getElementById("statToday").textContent = state.todayCount;
    document.getElementById("statMistakeCount").textContent = mCount;
    const badge = document.getElementById("navMistakeBadge");
    badge.textContent = mCount;
    badge.classList.toggle("hidden", mCount === 0);
  }

  document.querySelectorAll(".speed-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.rate) === state.rate);
    btn.addEventListener("click", () => {
      state.rate = Number(btn.dataset.rate) || 0.9;
      saveState();
      document.querySelectorAll(".speed-btn").forEach((b) =>
        b.classList.toggle("active", b === btn)
      );
    });
  });

  document.getElementById("dismissBannerBtn").addEventListener("click", () => {
    bannerDismissed = true;
    document.getElementById("ttsBanner").classList.add("hidden");
  });

  // Tab Switching
  function switchTab(tabName) {
    stopFlashTimer();
    document.querySelectorAll(".tab-panel").forEach((p) =>
      p.classList.toggle("hidden", p.id !== `tab-${tabName}`)
    );
    document.querySelectorAll(".nav-item").forEach((n) =>
      n.classList.toggle("active", n.dataset.tab === tabName)
    );
    if (tabName === "flash") startFlashTimer();
    if (tabName === "mistakes") renderMistakesTab();
  }

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // =========================================================
  // TAB 1: FLASHCARDS
  // =========================================================
  const deckKeys = Object.keys(window.FLASH_DECKS);
  let curDeckKey = deckKeys[0];
  let flashQueue = shuffleArr(window.FLASH_DECKS[curDeckKey].cards);
  let flashIdx = 0;
  let flashFlipped = false;
  let timerSecLimit = 3;
  let flashTimerId = null;
  let flashDeadline = 0;

  function renderDeckChips() {
    const wrap = document.getElementById("flashDeckChips");
    wrap.innerHTML = deckKeys
      .map((k) => {
        const d = window.FLASH_DECKS[k];
        return `<button class="chip ${k === curDeckKey ? "active" : ""}" data-deck="${k}" type="button">${escapeHtml(d.label)} (${d.cards.length})</button>`;
      })
      .join("");
    wrap.querySelectorAll(".chip").forEach((ch) => {
      ch.addEventListener("click", () => {
        curDeckKey = ch.dataset.deck;
        flashQueue = shuffleArr(window.FLASH_DECKS[curDeckKey].cards);
        flashIdx = 0;
        renderDeckChips();
        renderFlashCard();
      });
    });
  }

  function stopFlashTimer() {
    if (flashTimerId) {
      clearInterval(flashTimerId);
      flashTimerId = null;
    }
  }

  function startFlashTimer() {
    stopFlashTimer();
    const wrap = document.getElementById("flashCountdownWrap");
    const bar = document.getElementById("flashCountdownBar");
    const badge = document.getElementById("flashTimerBadge");
    if (!timerSecLimit || flashFlipped) {
      wrap.classList.toggle("hidden", !timerSecLimit);
      bar.style.width = flashFlipped ? "0%" : "100%";
      badge.textContent = timerSecLimit ? (flashFlipped ? "已翻面" : `${timerSecLimit}.0s`) : "不限时";
      return;
    }
    wrap.classList.remove("hidden");
    bar.classList.remove("urgent");
    flashDeadline = Date.now() + timerSecLimit * 1000;
    flashTimerId = setInterval(() => {
      const remMs = Math.max(0, flashDeadline - Date.now());
      const pct = (remMs / (timerSecLimit * 1000)) * 100;
      bar.style.width = `${pct}%`;
      bar.classList.toggle("urgent", pct < 40);
      badge.textContent = `${(remMs / 1000).toFixed(1)}s`;
      if (remMs <= 0) {
        stopFlashTimer();
        revealFlashCard(true);
      }
    }, 60);
  }

  function revealFlashCard(autoTimeout) {
    if (flashFlipped) return;
    flashFlipped = true;
    stopFlashTimer();
    document.getElementById("flashBack").classList.remove("hidden");
    document.getElementById("flashTapHint").textContent = autoTimeout
      ? "⏰ 时间到！对照读一遍，点下方诚实评分"
      : "对照读音后再听一遍巩固";
    document.getElementById("flashTimerBadge").textContent = autoTimeout ? "超时!" : "已翻面";
  }

  function renderFlashCard() {
    if (flashIdx >= flashQueue.length) {
      flashQueue = shuffleArr(window.FLASH_DECKS[curDeckKey].cards);
      flashIdx = 0;
    }
    const card = flashQueue[flashIdx];
    flashFlipped = false;
    document.getElementById("flashDeckTag").textContent = window.FLASH_DECKS[curDeckKey].label;
    document.getElementById("flashCounter").textContent = `${flashIdx + 1} / ${flashQueue.length}`;
    const frontEl = document.getElementById("flashFront");
    frontEl.textContent = card.front;
    frontEl.classList.toggle("small-text", card.front.length >= 8);
    document.getElementById("flashReading").textContent = card.reading;
    document.getElementById("flashMeaning").textContent = card.meaning;
    document.getElementById("flashNote").textContent = card.note || "";
    document.getElementById("flashBack").classList.add("hidden");
    document.getElementById("flashTapHint").textContent = "看词立刻读出声 · 点卡片翻转揭晓";
    prefetchAudioKey(`fc:${card.id}`);
    if (flashIdx + 1 < flashQueue.length) prefetchAudioKey(`fc:${flashQueue[flashIdx + 1].id}`);
    startFlashTimer();
  }

  document.querySelectorAll("#timerModePills .mini-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      timerSecLimit = Number(pill.dataset.sec) || 0;
      document.querySelectorAll("#timerModePills .mini-pill").forEach((p) =>
        p.classList.toggle("active", p === pill)
      );
      renderFlashCard();
    });
  });

  document.getElementById("flashCard").addEventListener("click", () => {
    const card = flashQueue[flashIdx];
    if (!flashFlipped) revealFlashCard(false);
    else playAudioKey(`fc:${card.id}`, card.tts);
  });

  document.getElementById("flashFlipBtn").addEventListener("click", () => revealFlashCard(false));
  document.getElementById("flashSpeakBtn").addEventListener("click", () => {
    const card = flashQueue[flashIdx];
    playAudioKey(`fc:${card.id}`, card.tts);
  });

  document.getElementById("flashPassBtn").addEventListener("click", () => {
    const card = flashQueue[flashIdx];
    const mk = `flash:${curDeckKey}:${card.id}`;
    if (state.mistakes[mk]) {
      delete state.mistakes[mk];
      saveState();
    }
    bumpPracticeCount();
    flashIdx += 1;
    renderFlashCard();
  });

  document.getElementById("flashMissBtn").addEventListener("click", () => {
    const card = flashQueue[flashIdx];
    const mk = `flash:${curDeckKey}:${card.id}`;
    state.mistakes[mk] = {
      type: "flash",
      deck: curDeckKey,
      itemId: card.id,
      count: ((state.mistakes[mk] && state.mistakes[mk].count) || 0) + 1
    };
    bumpPracticeCount();
    flashIdx += 1;
    renderFlashCard();
  });

  // =========================================================
  // TAB 2: BLIND LISTENING VARIANT DRILLS
  // =========================================================
  let curListenCat = "all";
  let listenQueue = shuffleArr(window.LISTEN_DRILLS);
  let listenIdx = 0;

  function buildListenQueue(cat) {
    const pool = cat === "all"
      ? window.LISTEN_DRILLS
      : window.LISTEN_DRILLS.filter((d) => d.cat === cat);
    listenQueue = shuffleArr(pool);
    listenIdx = 0;
  }

  function renderListenCard() {
    if (listenIdx >= listenQueue.length) {
      buildListenQueue(curListenCat);
    }
    const item = listenQueue[listenIdx];
    document.getElementById("listenCounter").textContent = `${listenIdx + 1} / ${listenQueue.length}`;
    document.getElementById("listenStatus").textContent = "🎧 盲听模式：先点下方播放，抓关键词直接张口答";
    document.getElementById("listenHintBox").classList.add("hidden");
    document.getElementById("listenHintBox").textContent = `💡 提示：${item.hint}`;
    document.getElementById("listenQBox").classList.add("hidden");
    document.getElementById("listenQRuby").innerHTML = renderRuby(item.jp_ruby);
    document.getElementById("listenQZh").textContent = item.zh;
    document.getElementById("listenAnsBox").classList.add("hidden");
    document.getElementById("listenAnsRuby").innerHTML = renderRuby(item.ans_jp);
    document.getElementById("listenAnsZh").textContent = item.ans_zh;
    prefetchAudioKey(`lq:${item.id}`);
    prefetchAudioKey(`la:${item.id}`);
  }

  document.querySelectorAll("#listenCatChips .chip").forEach((ch) => {
    ch.addEventListener("click", () => {
      curListenCat = ch.dataset.cat;
      document.querySelectorAll("#listenCatChips .chip").forEach((c) =>
        c.classList.toggle("active", c === ch)
      );
      buildListenQueue(curListenCat);
      renderListenCard();
    });
  });

  document.getElementById("listenPlayBtn").addEventListener("click", () => {
    const item = listenQueue[listenIdx];
    document.getElementById("listenStatus").textContent = "🔊 正在播放考官提问… 听完直接开口用日语回答！";
    playAudioKey(`lq:${item.id}`, item.jp);
  });

  document.getElementById("listenSlowBtn").addEventListener("click", () => {
    const item = listenQueue[listenIdx];
    document.getElementById("listenStatus").textContent = "🐢 正在慢速重播…";
    playAudioKey(`lq:${item.id}`, item.jp, 0.72);
  });

  document.getElementById("listenShowQBtn").addEventListener("click", () => {
    document.getElementById("listenQBox").classList.remove("hidden");
  });

  document.getElementById("listenShowHintBtn").addEventListener("click", () => {
    document.getElementById("listenHintBox").classList.remove("hidden");
  });

  document.getElementById("listenShowAnsBtn").addEventListener("click", () => {
    const item = listenQueue[listenIdx];
    document.getElementById("listenQBox").classList.remove("hidden");
    document.getElementById("listenAnsBox").classList.remove("hidden");
    playAudioKey(`la:${item.id}`, item.ans_tts || item.ans_jp);
  });

  document.getElementById("listenSpeakAnsBtn").addEventListener("click", () => {
    const item = listenQueue[listenIdx];
    playAudioKey(`la:${item.id}`, item.ans_tts || item.ans_jp, 0.85);
  });

  document.getElementById("listenShuffleBtn").addEventListener("click", () => {
    listenIdx += 1;
    renderListenCard();
  });

  document.getElementById("listenPassBtn").addEventListener("click", () => {
    const item = listenQueue[listenIdx];
    const mk = `listen:${item.id}`;
    if (state.mistakes[mk]) {
      delete state.mistakes[mk];
      saveState();
    }
    bumpPracticeCount();
    listenIdx += 1;
    renderListenCard();
  });

  document.getElementById("listenMissBtn").addEventListener("click", () => {
    const item = listenQueue[listenIdx];
    const mk = `listen:${item.id}`;
    state.mistakes[mk] = {
      type: "listen",
      itemId: item.id,
      count: ((state.mistakes[mk] && state.mistakes[mk].count) || 0) + 1
    };
    bumpPracticeCount();
    listenIdx += 1;
    renderListenCard();
  });

  // =========================================================
  // TAB 3: FULL 10-STEP MOCK INTERVIEW
  // =========================================================
  let mockSteps = [];
  let mockIdx = 0;
  let mockStartTs = 0;
  let mockTimerId = null;
  let mockResults = []; // { step, passed }

  function buildMockSteps() {
    const intro = {
      kind: "jp",
      label: "开场 & 自我介绍",
      qAudioKey: "mock:intro_q",
      aAudioKey: "mock:intro_a",
      jp: "はじめまして。自己紹介をお願いします。",
      jp_ruby: "はじめまして。自己紹介(じこしょうかい)を お願(ねが)いします。",
      zh: "初次见面，请做一下自我介绍。",
      ans_jp: "はじめまして。馬(ば) 穎軒(えいけん)と もうします。21歳(にじゅういっさい)です。趣味(しゅみ)は 音楽(おんがく)と ゲームと 自転車(じてんしゃ)です。どうぞ よろしく おねがいします。",
      ans_tts: "はじめまして。ばえいけんと、もうします。にじゅういっさいです。しゅみは、おんがくと、げーむと、じてんしゃです。どうぞ、よろしく、おねがいします。",
      ans_zh: "初次见面，我叫马颖轩。今年21岁，爱好是音乐、游戏和骑车，请多关照。"
    };

    const jpPool = [
      ...shuffleArr(window.LISTEN_DRILLS.filter((d) => d.cat === "tense")).slice(0, 1),
      ...shuffleArr(window.LISTEN_DRILLS.filter((d) => d.cat === "people")).slice(0, 1),
      ...shuffleArr(window.LISTEN_DRILLS.filter((d) => d.cat === "plan")).slice(0, 1),
      ...shuffleArr(window.LISTEN_DRILLS.filter((d) => d.cat === "life" || d.cat === "random")).slice(0, 1)
    ].map((d) => ({
      kind: "jp",
      label: "盲听变式提问",
      srcId: d.id,
      qAudioKey: `lq:${d.id}`,
      aAudioKey: `la:${d.id}`,
      jp: d.jp,
      jp_ruby: d.jp_ruby,
      zh: d.zh,
      ans_jp: d.ans_jp,
      ans_tts: d.ans_tts,
      ans_zh: d.ans_zh
    }));

    const wordPool = [
      ...shuffleArr(window.FLASH_DECKS.katakana.cards).slice(0, 1).map((c) => ({ ...c, deck: "katakana" })),
      ...shuffleArr(window.FLASH_DECKS.numbers.cards).slice(0, 1).map((c) => ({ ...c, deck: "numbers" }))
    ].map((c) => ({
      kind: "word",
      label: "现场认读词汇",
      srcId: c.id,
      audioKey: `fc:${c.id}`,
      deck: c.deck,
      front: c.front,
      reading: c.reading,
      tts: c.tts,
      meaning: c.meaning,
      note: c.note
    }));

    const cnPool = shuffleArr(window.CN_PRINCIPAL_QS).slice(0, 3).map((q) => ({
      kind: "cn",
      label: "校长中文深挖",
      q: q.q,
      keywords: q.keywords,
      ans: q.ans
    }));

    return [intro, ...jpPool, ...wordPool, ...cnPool];
  }

  function stopMockClock() {
    if (mockTimerId) {
      clearInterval(mockTimerId);
      mockTimerId = null;
    }
  }

  function startMockClock() {
    stopMockClock();
    mockStartTs = Date.now();
    mockTimerId = setInterval(() => {
      const sec = Math.floor((Date.now() - mockStartTs) / 1000);
      const m = String(Math.floor(sec / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      document.getElementById("mockClockPill").textContent = `⏱ ${m}:${s}`;
    }, 500);
  }

  function renderMockStep() {
    const step = mockSteps[mockIdx];
    document.getElementById("mockStepPill").textContent = `第 ${mockIdx + 1} / ${mockSteps.length} 题 · ${step.label}`;
    const body = document.getElementById("mockBody");

    if (step.kind === "jp") {
      body.innerHTML = `
        <div class="blind-box">
          <div class="blind-status">🎧 点击播放考官提问（先盲听直接用日语口答）</div>
          <div class="blind-tip">答完后再点“看原文与参考”对照纠错</div>
        </div>
        <div class="btn-row" style="margin-top:0;">
          <button class="btn btn-primary" id="mkPlayQ" type="button">🔊 播放考官提问</button>
          <button class="btn btn-amber" id="mkRevealQ" type="button">👀 看原文与参考</button>
        </div>
        <div id="mkRevealWrap" class="reveal-box hidden">
          <div class="reveal-label">考官原文</div>
          <div class="jp-ruby-line">${renderRuby(step.jp_ruby)}</div>
          <div class="zh-sub">${escapeHtml(step.zh)}</div>
          <div class="reveal-label" style="margin-top:10px;">参考回答（点下面可范读）</div>
          <div class="jp-ruby-line">${renderRuby(step.ans_jp)}</div>
          <div class="zh-sub">${escapeHtml(step.ans_zh)}</div>
          <div class="btn-row" style="margin-top:8px;">
            <button class="btn btn-cyan btn-sm" id="mkPlayAns" type="button">🔊 播放参考回答</button>
          </div>
        </div>
        <div class="btn-row">
          <button class="btn btn-red" id="mkMiss" type="button">🔁 卡壳了</button>
          <button class="btn btn-green" id="mkPass" type="button">✅ 顺畅答出</button>
        </div>
      `;
      document.getElementById("mkPlayQ").addEventListener("click", () => playAudioKey(step.qAudioKey, step.jp));
      document.getElementById("mkRevealQ").addEventListener("click", () => {
        document.getElementById("mkRevealWrap").classList.remove("hidden");
      });
      document.getElementById("mkPlayAns").addEventListener("click", () => playAudioKey(step.aAudioKey, step.ans_tts || step.ans_jp));
      playAudioKey(step.qAudioKey, step.jp);
    } else if (step.kind === "word") {
      body.innerHTML = `
        <div class="card flash-card" style="box-shadow:none;min-height:175px;cursor:default;">
          <div class="flash-front small-text">${escapeHtml(step.front)}</div>
          <div class="flash-hint">考官亮出单词：2 秒内大声读出来！</div>
          <div id="mkWordBack" class="flash-back hidden">
            <div class="flash-reading">${escapeHtml(step.reading)}</div>
            <div class="flash-meaning">${escapeHtml(step.meaning)}</div>
            <div class="flash-note">${escapeHtml(step.note || "")}</div>
          </div>
        </div>
        <div class="btn-row">
          <button class="btn btn-amber" id="mkRevealWord" type="button">👀 核对读音</button>
          <button class="btn btn-cyan" id="mkPlayWord" type="button">🔊 听示范读音</button>
        </div>
        <div class="btn-row">
          <button class="btn btn-red" id="mkMiss" type="button">🔁 读错/卡壳</button>
          <button class="btn btn-green" id="mkPass" type="button">✅ 秒读正确</button>
        </div>
      `;
      document.getElementById("mkRevealWord").addEventListener("click", () => {
        document.getElementById("mkWordBack").classList.remove("hidden");
      });
      document.getElementById("mkPlayWord").addEventListener("click", () => playAudioKey(step.audioKey, step.tts));
    } else {
      body.innerHTML = `
        <div class="cn-q-box">🇨🇳 ${escapeHtml(step.q)}</div>
        <div class="flash-hint" style="margin-bottom:10px;">先用自己的大白话对着手机讲 30 秒，再对照关键得分点！</div>
        <button class="btn btn-amber" id="mkRevealCn" type="button" style="width:100%;">👀 查看得分关键词与满分参考</button>
        <div id="mkCnBack" class="reveal-box hidden">
          <div class="kw-pills">
            ${step.keywords.map((k) => `<span class="kw-pill">⚡ ${escapeHtml(k)}</span>`).join("")}
          </div>
          <div class="cn-ans-text">${escapeHtml(step.ans)}</div>
        </div>
        <div class="btn-row">
          <button class="btn btn-red" id="mkMiss" type="button">🔁 说结巴/漏点</button>
          <button class="btn btn-green" id="mkPass" type="button">✅ 条理清晰过关</button>
        </div>
      `;
      document.getElementById("mkRevealCn").addEventListener("click", () => {
        document.getElementById("mkCnBack").classList.remove("hidden");
      });
    }

    document.getElementById("mkPass").addEventListener("click", () => advanceMock(true));
    document.getElementById("mkMiss").addEventListener("click", () => advanceMock(false));
  }

  function advanceMock(passed) {
    const step = mockSteps[mockIdx];
    mockResults.push({ step, passed });
    if (!passed && step.srcId) {
      if (step.kind === "jp") {
        const mk = `listen:${step.srcId}`;
        state.mistakes[mk] = {
          type: "listen",
          itemId: step.srcId,
          count: ((state.mistakes[mk] && state.mistakes[mk].count) || 0) + 1
        };
      } else if (step.kind === "word" && step.deck) {
        const mk = `flash:${step.deck}:${step.srcId}`;
        state.mistakes[mk] = {
          type: "flash",
          deck: step.deck,
          itemId: step.srcId,
          count: ((state.mistakes[mk] && state.mistakes[mk].count) || 0) + 1
        };
      }
    }
    bumpPracticeCount();
    mockIdx += 1;
    if (mockIdx < mockSteps.length) {
      renderMockStep();
    } else {
      finishMockExam();
    }
  }

  function finishMockExam() {
    stopMockClock();
    const totalSec = Math.floor((Date.now() - mockStartTs) / 1000);
    const passCount = mockResults.filter((r) => r.passed).length;
    const missed = mockResults.filter((r) => !r.passed);
    document.getElementById("mockRunView").classList.add("hidden");
    const resEl = document.getElementById("mockResultView");
    resEl.classList.remove("hidden");

    const comment = passCount >= 9
      ? "🎉 状态非常稳！保持每天过一遍盲听变式即可自信上场。"
      : passCount >= 7
        ? "👍 整体不错！把下面几道卡壳题点进错题本再过两遍就稳了。"
        : "💪 暴露短板是好事！错题已自动收进底部「🔥 错题」，重点再刷两遍。";

    resEl.innerHTML = `
      <div class="exam-intro" style="padding:8px 4px;">
        <h2>🏁 本轮模拟成绩：${passCount} / ${mockResults.length}</h2>
        <div class="zh-sub" style="margin-bottom:10px;">总耗时 ${Math.floor(totalSec / 60)} 分 ${totalSec % 60} 秒 · ${comment}</div>
      </div>
      ${missed.length ? `
        <div class="reveal-label" style="color:#fca5a5;">本轮卡壳题清单（日语题与认读词已自动记入「🔥 错题」）</div>
        ${missed.map((m) => `
          <div class="mistake-item" style="margin-top:8px;">
            <div style="font-weight:700;">${escapeHtml(m.step.jp || m.step.front || m.step.q)}</div>
            <div class="zh-sub">${escapeHtml(m.step.ans_zh || m.step.reading || (m.step.keywords || []).join(" · "))}</div>
          </div>
        `).join("")}
      ` : `<div class="empty-state" style="padding:18px;">零卡壳全过关！太稳了！</div>`}
      <div class="btn-row" style="margin-top:14px;">
        <button class="btn btn-primary" id="mockRetryBtn" type="button">🔄 再抽一套新题模考</button>
        ${missed.length ? `<button class="btn btn-amber" id="mockGoMistakesBtn" type="button">🔥 去刷错题</button>` : ""}
      </div>
    `;
    document.getElementById("mockRetryBtn").addEventListener("click", startMockExam);
    const goM = document.getElementById("mockGoMistakesBtn");
    if (goM) goM.addEventListener("click", () => switchTab("mistakes"));
  }

  function startMockExam() {
    mockSteps = buildMockSteps();
    mockIdx = 0;
    mockResults = [];
    document.getElementById("mockIntroView").classList.add("hidden");
    document.getElementById("mockResultView").classList.add("hidden");
    document.getElementById("mockRunView").classList.remove("hidden");
    startMockClock();
    renderMockStep();
  }

  document.getElementById("mockStartBtn").addEventListener("click", startMockExam);

  // =========================================================
  // TAB 4: MISTAKES REVIEW
  // =========================================================
  function findMistakePayload(entry) {
    if (entry.type === "flash") {
      const deck = window.FLASH_DECKS[entry.deck];
      const card = deck && deck.cards.find((c) => c.id === entry.itemId);
      if (!card) return null;
      return {
        audioKey: `fc:${card.id}`,
        title: `${card.front}  →  ${card.reading}`,
        sub: `${card.meaning}${card.note ? " ｜ " + card.note : ""}`,
        tts: card.tts
      };
    }
    const item = window.LISTEN_DRILLS.find((d) => d.id === entry.itemId);
    if (!item) return null;
    return {
      qAudioKey: `lq:${item.id}`,
      aAudioKey: `la:${item.id}`,
      titleHtml: renderRuby(item.jp_ruby),
      sub: `考官问：${item.zh}`,
      ansHtml: renderRuby(item.ans_jp),
      ansSub: item.ans_zh,
      ttsQ: item.jp,
      ttsAns: item.ans_tts || item.ans_jp
    };
  }

  function renderMistakesTab() {
    renderStatsHeader();
    const list = document.getElementById("mistakesList");
    const keys = Object.keys(state.mistakes);
    if (!keys.length) {
      list.innerHTML = `<div class="empty-state">🎉 目前没有未消灭的错题！<br>去「⚡ 闪卡」或「🎯 盲听」点卡壳的题目会自动收录到这里。</div>`;
      return;
    }

    list.innerHTML = keys
      .map((mk) => {
        const entry = state.mistakes[mk];
        const info = findMistakePayload(entry);
        if (!info) return "";
        if (entry.type === "flash") {
          return `
            <div class="mistake-item" data-mk="${escapeHtml(mk)}">
              <div class="mistake-top">
                <strong style="font-size:17px;color:#fff;">${escapeHtml(info.title)}</strong>
                <span class="hint-badge" style="margin-top:0;">卡壳 ${entry.count} 次</span>
              </div>
              <div class="zh-sub" style="margin-top:4px;">${escapeHtml(info.sub)}</div>
              <div class="btn-row" style="margin-top:8px;">
                <button class="btn btn-cyan btn-sm mk-speak" data-akey="${escapeHtml(info.audioKey)}" data-tts="${escapeHtml(info.tts)}" type="button">🔊 听发音</button>
                <button class="btn btn-green btn-sm mk-clear" data-mk="${escapeHtml(mk)}" type="button">✅ 已掌握移出</button>
              </div>
            </div>
          `;
        }
        return `
          <div class="mistake-item" data-mk="${escapeHtml(mk)}">
            <div class="mistake-top">
              <span class="reveal-label" style="margin:0;">盲听卡壳题（${entry.count} 次）</span>
            </div>
            <div class="jp-ruby-line" style="font-size:17px;">${info.titleHtml}</div>
            <div class="zh-sub">${escapeHtml(info.sub)}</div>
            <div class="reveal-box" style="margin-top:8px;padding:8px 10px;">
              <div class="jp-ruby-line" style="font-size:17px;">${info.ansHtml}</div>
              <div class="zh-sub">${escapeHtml(info.ansSub)}</div>
            </div>
            <div class="btn-row" style="margin-top:8px;">
              <button class="btn btn-primary btn-sm mk-speak" data-akey="${escapeHtml(info.qAudioKey)}" data-tts="${escapeHtml(info.ttsQ)}" type="button">🔊 听问句</button>
              <button class="btn btn-cyan btn-sm mk-speak" data-akey="${escapeHtml(info.aAudioKey)}" data-tts="${escapeHtml(info.ttsAns)}" type="button">🔊 听回答</button>
              <button class="btn btn-green btn-sm mk-clear" data-mk="${escapeHtml(mk)}" type="button">✅ 移出</button>
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll(".mk-speak").forEach((btn) => {
      btn.addEventListener("click", () => playAudioKey(btn.dataset.akey, btn.dataset.tts));
    });
    list.querySelectorAll(".mk-clear").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.mistakes[btn.dataset.mk];
        saveState();
        renderMistakesTab();
      });
    });
  }

  document.getElementById("clearMistakesBtn").addEventListener("click", () => {
    state.mistakes = {};
    saveState();
    renderMistakesTab();
  });

  // Boot
  renderStatsHeader();
  renderDeckChips();
  renderFlashCard();
  renderListenCard();
})();
