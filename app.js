(() => {
  "use strict";

  const STORAGE_KEY = "jlpt_n5_vocab_state_v1";

  // 1. Parse vocabulary dataset
  const VOCAB = (window.N5_VOCAB || []).map((row, idx) => ({
    id: `${idx}_${row[0]}_${row[1]}`,
    kanji: row[0],
    kana: row[1],
    romaji: row[2],
    pos: row[3],
    category: row[4],
    meaning: row[5],
    exJp: row[6] || "",
    exKana: row[7] || "",
    exCn: row[8] || "",
    origin: row[9] || ""
  }));

  const CATEGORIES = [...new Set(VOCAB.map((w) => w.category))];

  // 2. Persistent State
  const defaultState = () => ({
    theme: "light",
    autoSpeak: true,
    speechRate: 0.9,
    dailyGoal: 30,
    streak: 0,
    lastStudyDate: null,
    todayDate: todayStr(),
    todayCount: 0,
    quizCorrect: 0,
    quizTotal: 0,
    quickOrderMode: "unseen", // unseen | seq | random
    quickSeen: {},
    quickSeqPos: {},
    grammarMastered: {},
    grammarMistakes: {},
    bookDone: {},
    bookMistakes: {},
    numberMistakes: {},
    cards: {}, // id -> { reps, interval, ease, nextReview, mistake, starred }
  });

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const state = {
        ...defaultState(),
        ...parsed,
        cards: parsed.cards || {},
        quickSeen: parsed.quickSeen || {},
        quickSeqPos: parsed.quickSeqPos || {},
        grammarMastered: parsed.grammarMastered || {},
        grammarMistakes: parsed.grammarMistakes || {},
        bookDone: parsed.bookDone || {},
        bookMistakes: parsed.bookMistakes || {}
      };
      const today = todayStr();
      if (state.todayDate !== today) {
        state.todayDate = today;
        state.todayCount = 0;
      }
      return state;
    } catch {
      return defaultState();
    }
  }

  let state = loadState();

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function getCard(id) {
    if (!state.cards[id]) {
      state.cards[id] = {
        reps: 0,
        interval: 0,
        ease: 2.5,
        nextReview: 0,
        mistake: false,
        starred: false
      };
    }
    return state.cards[id];
  }

  function recordDailyProgress() {
    const today = todayStr();
    if (state.todayDate !== today) {
      state.todayDate = today;
      state.todayCount = 0;
    }
    state.todayCount += 1;

    if (state.lastStudyDate !== today) {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
      state.streak = state.lastStudyDate === yStr ? state.streak + 1 : 1;
      state.lastStudyDate = today;
    }
    saveState();
  }

  // 3. Speech Playback: Local JP + CN MP3 Packs (Web Audio API, iOS-resume safe) + speechSynthesis fallback
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const AUDIO_MAP = window.N5_AUDIO_MAP || {};
  const CN_AUDIO_MAP = window.N5_CN_AUDIO_MAP || {};
  const NUM_AUDIO_MAP = window.N5_NUM_AUDIO_MAP || {};
  let audioCtx = null;
  let currentSource = null;
  const fullPackBuffers = { ja: null, zh: null, num: null };
  const decodedAudioCache = new Map();
  const pendingAudioLoads = new Map();
  let speakTimer = null;
  let speakToken = 0;

  function unlockSilentAudio(ctx) {
    try {
      const b = ctx.createBuffer(1, 1, 22050);
      const s = ctx.createBufferSource();
      s.buffer = b;
      s.connect(ctx.destination);
      s.start(0);
    } catch {}
  }

  function ensureAudioCtx(forceRecreate = false) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (forceRecreate && audioCtx) {
      try { audioCtx.close(); } catch {}
      audioCtx = null;
    }
    if (!audioCtx || audioCtx.state === "closed") {
      audioCtx = new Ctx();
    }
    // Handles both "suspended" AND iOS Safari's "interrupted" state after returning from home screen
    if (audioCtx.state !== "running") {
      audioCtx.resume().then(() => {
        if (audioCtx && audioCtx.state === "running") unlockSilentAudio(audioCtx);
      }).catch(() => {});
      unlockSilentAudio(audioCtx);
    }
    return audioCtx;
  }

  // Automatically recover AudioContext when returning from home screen / app switcher on iOS
  function handleAppResume() {
    if (document.visibilityState === "hidden") return;
    if (!audioCtx) return;
    if (audioCtx.state !== "running") {
      audioCtx.resume().catch(() => {
        ensureAudioCtx(true);
      });
    }
  }
  document.addEventListener("visibilitychange", handleAppResume);
  window.addEventListener("pageshow", handleAppResume);
  window.addEventListener("focus", handleAppResume);
  // First touch after returning from background re-unlocks iOS audio hardware immediately
  const wakeOnGesture = () => {
    if (audioCtx && audioCtx.state !== "running") {
      audioCtx.resume().then(() => {
        if (audioCtx && audioCtx.state !== "running") ensureAudioCtx(true);
      }).catch(() => ensureAudioCtx(true));
      unlockSilentAudio(audioCtx);
    }
  };
  document.addEventListener("touchstart", wakeOnGesture, { passive: true, capture: true });
  document.addEventListener("pointerdown", wakeOnGesture, { passive: true, capture: true });

  function stopCurrentAudio() {
    if (currentSource) {
      try { currentSource.onended = null; currentSource.stop(); } catch {}
      currentSource = null;
    }
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  }

  function speakFallbackTTS(clean, lang, onDone, myToken) {
    if (!("speechSynthesis" in window) || !clean) {
      if (onDone && speakToken === myToken) onDone();
      return;
    }
    window.speechSynthesis.cancel();
    window.speechSynthesis.resume();
    const prefix = lang.slice(0, 2).toLowerCase();
    const doSpeak = () => {
      if (speakToken !== myToken) return;
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = lang;
      utter.rate = lang === "ja-JP" ? (state.speechRate || 0.9) : 1.05;
      const voices = window.speechSynthesis.getVoices();
      const langVoices = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(prefix));
      const highQualityRe = /(premium|enhanced|siri|natural|neural|优化|增强|高音质)/i;
      const voice =
        langVoices.find((v) => highQualityRe.test(`${v.name} ${v.voiceURI}`))
        || (IS_IOS ? null : (langVoices.find((v) => v.localService) || langVoices[0]));
      if (voice) utter.voice = voice;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        if (onDone && speakToken === myToken) onDone();
      };
      utter.onend = done;
      utter.onerror = done;
      window.speechSynthesis.speak(utter);
      if (onDone) {
        setTimeout(done, Math.max(2200, clean.length * 420));
      }
    };
    if (IS_IOS) {
      doSpeak();
    } else {
      speakTimer = setTimeout(doSpeak, 40);
    }
  }

  function loadAudioBuffer(clean, packKind = "ja") {
    const map = packKind === "zh" ? CN_AUDIO_MAP : (packKind === "num" ? NUM_AUDIO_MAP : AUDIO_MAP);
    const binUrl = packKind === "zh" ? "./audio-cn-pack.bin" : (packKind === "num" ? "./audio-num-pack.bin" : "./audio-pack.bin");
    const cacheKey = `${packKind}:${clean}`;
    if (!clean || !map[clean]) return Promise.resolve(null);
    if (decodedAudioCache.has(cacheKey)) return Promise.resolve(decodedAudioCache.get(cacheKey));
    if (pendingAudioLoads.has(cacheKey)) return pendingAudioLoads.get(cacheKey);

    const [offset, len] = map[clean];
    const p = (async () => {
      try {
        const ctx = ensureAudioCtx();
        if (!ctx) return null;
        let sliceBuf;
        if (fullPackBuffers[packKind]) {
          sliceBuf = fullPackBuffers[packKind].slice(offset, offset + len);
        } else {
          const res = await fetch(binUrl, {
            headers: { Range: `bytes=${offset}-${offset + len - 1}` }
          });
          if (!res.ok) return null;
          const raw = await res.arrayBuffer();
          if (res.status === 206 && raw.byteLength === len) {
            sliceBuf = raw;
          } else if (raw.byteLength >= offset + len) {
            fullPackBuffers[packKind] = raw;
            sliceBuf = raw.slice(offset, offset + len);
          } else {
            return null;
          }
        }
        const audioBuf = await new Promise((resolve, reject) => {
          ctx.decodeAudioData(sliceBuf.slice(0), resolve, reject);
        });
        decodedAudioCache.set(cacheKey, audioBuf);
        return audioBuf;
      } catch {
        return null;
      } finally {
        pendingAudioLoads.delete(cacheKey);
      }
    })();

    pendingAudioLoads.set(cacheKey, p);
    return p;
  }

  function prefetchAudioList(words) {
    if (!window.location.protocol.startsWith("http")) return;
    words.forEach((w) => {
      if (!w) return;
      if (w.kana) {
        const cleanJp = w.kana.split("/")[0].replace(/[（(].*?[）)]/g, "").trim();
        if (AUDIO_MAP[cleanJp] && !decodedAudioCache.has(`ja:${cleanJp}`) && !pendingAudioLoads.has(`ja:${cleanJp}`)) {
          loadAudioBuffer(cleanJp, "ja");
        }
      }
      if (w.meaning) {
        const cleanCn = w.meaning.split(/[；;，,]/)[0].replace(/[（(].*?[）)]/g, "").trim();
        if (CN_AUDIO_MAP[cleanCn] && !decodedAudioCache.has(`zh:${cleanCn}`) && !pendingAudioLoads.has(`zh:${cleanCn}`)) {
          loadAudioBuffer(cleanCn, "zh");
        }
      }
    });
  }

  async function playFromAudioPack(clean, packKind, onDone, myToken) {
    let ctx = ensureAudioCtx();
    const map = packKind === "zh" ? CN_AUDIO_MAP : (packKind === "num" ? NUM_AUDIO_MAP : AUDIO_MAP);
    if (!map[clean] || !ctx) return false;
    const audioBuf = await loadAudioBuffer(clean, packKind);
    if (!audioBuf) return false;

    if (speakToken !== myToken) return true;
    // Ensure context is running right before starting playback (recovers from iOS interrupted state)
    if (ctx.state !== "running") {
      try { await ctx.resume(); } catch {}
      if (ctx.state !== "running") {
        ctx = ensureAudioCtx(true);
        if (!ctx) return false;
        try { await ctx.resume(); } catch {}
      }
    }

    stopCurrentAudio();
    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.playbackRate.value = packKind === "zh" ? 1.0 : Math.max(0.75, Math.min(1.25, state.speechRate || 1.0));
    src.connect(ctx.destination);
    currentSource = src;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (currentSource === src) currentSource = null;
      if (onDone && speakToken === myToken) onDone();
    };
    src.onended = finish;
    src.start(0);
    if (onDone) {
      setTimeout(finish, Math.ceil((audioBuf.duration / src.playbackRate.value) * 1000) + 400);
    }
    return true;
  }

  function speak(text, lang = "ja-JP", onDone = null) {
    if (!text) {
      if (onDone) onDone();
      return;
    }
    if (speakTimer) clearTimeout(speakTimer);
    speakToken += 1;
    const myToken = speakToken;
    const clean = lang === "zh-CN"
      ? text.split(/[；;，,]/)[0].replace(/[（(].*?[）)]/g, "").trim()
      : text.split("/")[0].replace(/[（(].*?[）)]/g, "").trim();

    stopCurrentAudio();

    const packKind = lang === "zh-CN" ? "zh" : (lang === "num" ? "num" : "ja");
    const map = packKind === "zh" ? CN_AUDIO_MAP : (packKind === "num" ? NUM_AUDIO_MAP : AUDIO_MAP);
    const ttsLang = lang === "zh-CN" ? "zh-CN" : "ja-JP";

    // Must unlock AudioContext synchronously inside user gesture on iOS
    if (map[clean] && window.location.protocol.startsWith("http")) {
      ensureAudioCtx();
      playFromAudioPack(clean, packKind, onDone, myToken).then((ok) => {
        if (!ok && speakToken === myToken) {
          speakFallbackTTS(clean, ttsLang, onDone, myToken);
        }
      });
      return;
    }

    speakFallbackTTS(clean, ttsLang, onDone, myToken);
  }

  // 4. DOM Helpers & Navigation
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    $("#btn-theme-toggle").textContent = state.theme === "dark" ? "☀️" : "🌙";
    $("#btn-speech-toggle").textContent = state.autoSpeak ? "🔊" : "🔇";
  }

  function populateCategorySelects() {
    const selects = ["#qk-category", "#fc-category", "#qz-category", "#tp-category", "#wb-category"];
    selects.forEach((sel) => {
      const el = $(sel);
      if (!el) return;
      CATEGORIES.forEach((cat) => {
        const opt = document.createElement("option");
        opt.value = cat;
        opt.textContent = cat;
        el.appendChild(opt);
      });
    });
  }

  function switchView(viewName) {
    if (viewName !== "quick" && typeof stopQuickAuto === "function") stopQuickAuto();
    $$(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.view === viewName));
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewName}`));

    if (viewName === "dashboard") renderDashboard();
    if (viewName === "quick" && qkQueue.length === 0) initQuickBrush();
    if (viewName === "flashcard" && fcQueue.length === 0) initFlashcards();
    if (viewName === "quiz" && qzQuestions.length === 0) initQuiz();
    if (viewName === "typing" && !tpCurrent) nextTypingQuestion();
    if (viewName === "grammar") renderGrammarView();
    if (viewName === "book" && bkList.length === 0) initBookQuiz();
    if (viewName === "numbers" && !numCurrent) initNumberDrill();
    if (viewName === "wordbook") renderWordbook();
  }

  $$(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // 5. Dashboard
  function getWordStatus(word) {
    const c = state.cards[word.id];
    if (!c || c.reps === 0 && !c.mistake) return "unseen";
    if (c.interval >= 6) return "mastered";
    return "learning";
  }

  function renderDashboard() {
    const now = Date.now();
    let mastered = 0, learning = 0, unseen = 0, due = 0, mistakes = 0;

    VOCAB.forEach((w) => {
      const c = state.cards[w.id];
      const st = getWordStatus(w);
      if (st === "mastered") mastered++;
      else if (st === "learning") learning++;
      else unseen++;

      if (c && c.reps > 0 && c.nextReview <= now) due++;
      if (c && c.mistake) mistakes++;
    });

    $("#stat-total").textContent = VOCAB.length;
    $("#stat-mastered").textContent = mastered;
    $("#stat-due").textContent = due;
    $("#stat-mistakes").textContent = mistakes;
    $("#btn-due-count").textContent = due;
    $("#btn-mistake-count").textContent = mistakes;

    $("#box-mastered").textContent = mastered;
    $("#box-learning").textContent = learning;
    $("#box-unseen").textContent = unseen;
    $("#box-accuracy").textContent = state.quizTotal > 0
      ? `${Math.round((state.quizCorrect / state.quizTotal) * 100)}%`
      : "--%";

    $("#stat-today-count").textContent = state.todayCount;
    $("#stat-daily-goal").textContent = state.dailyGoal;
    $("#stat-streak").textContent = state.streak;

    const pct = Math.min(1, state.todayCount / Math.max(1, state.dailyGoal));
    const circumference = 326.7;
    $("#daily-ring-fill").style.strokeDashoffset = String(circumference * (1 - pct));

    if (state.todayCount >= state.dailyGoal) {
      $("#dash-greeting").textContent = "太棒了！今日目标已达成 🎉";
    } else if (state.todayCount > 0) {
      $("#dash-greeting").textContent = `继续加油，今日还差 ${state.dailyGoal - state.todayCount} 个单词！`;
    } else {
      $("#dash-greeting").textContent = "开始今天的 N5 刷词吧！";
    }

    // Category cards
    const grid = $("#category-grid");
    grid.innerHTML = "";
    CATEGORIES.forEach((cat) => {
      const words = VOCAB.filter((w) => w.category === cat);
      const doneCount = words.filter((w) => getWordStatus(w) === "mastered").length;
      const studiedCount = words.filter((w) => getWordStatus(w) !== "unseen").length;
      const ratio = words.length ? Math.round((doneCount / words.length) * 100) : 0;

      const card = document.createElement("div");
      card.className = "card cat-card";
      card.innerHTML = `
        <div class="cat-card-top">
          <span class="cat-name">${cat}</span>
          <span class="cat-count">${words.length} 词</span>
        </div>
        <div class="cat-bar"><div class="cat-bar-fill" style="width:${ratio}%"></div></div>
        <div class="cat-progress-text">已学 ${studiedCount} · 掌握 ${doneCount}</div>
      `;
      card.addEventListener("click", () => {
        $("#fc-scope").value = "all";
        $("#fc-category").value = cat;
        initFlashcards();
        switchView("flashcard");
      });
      grid.appendChild(card);
    });
  }

  $$("[data-start-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.startMode;
      const scope = btn.dataset.scope;
      if (mode === "flashcard") {
        $("#fc-scope").value = scope === "due" ? "smart" : scope;
        $("#fc-category").value = "all";
        initFlashcards();
        switchView("flashcard");
      } else if (mode === "quiz") {
        $("#qz-scope").value = scope;
        $("#qz-category").value = "all";
        initQuiz();
        switchView("quiz");
      }
    });
  });

  // 5.5 Quick Brush Mode (Mobile / iOS PWA First)
  let qkQueue = [];
  let qkIdx = 0;
  let qkRevealed = false;

  function updateQuickOrderBtn() {
    const m = state.quickOrderMode;
    $("#qk-order-btn").textContent = m === "seq" ? "📋 顺序" : m === "random" ? "🔀 随机" : "🆕 未学优先";
  }

  function initQuickBrush() {
    const cat = $("#qk-category").value;
    let pool = cat === "all" ? [...VOCAB] : VOCAB.filter((w) => w.category === cat);
    if (pool.length === 0) pool = [...VOCAB];

    const m = state.quickOrderMode;
    if (m === "seq") {
      qkQueue = pool;
      qkIdx = Math.min(state.quickSeqPos[cat] || 0, Math.max(0, qkQueue.length - 1));
    } else if (m === "random") {
      qkQueue = shuffle(pool);
      qkIdx = 0;
    } else {
      const unseen = shuffle(pool.filter((w) => !state.quickSeen[w.id]));
      const seen = shuffle(pool.filter((w) => state.quickSeen[w.id]));
      qkQueue = [...unseen, ...seen];
      qkIdx = 0;
    }
    updateQuickOrderBtn();
    renderQuickWord(false);
  }

  function renderQuickWord(shouldSpeak = true) {
    if (qkIdx >= qkQueue.length) {
      initQuickBrush();
      return;
    }
    const w = qkQueue[qkIdx];
    const c = getCard(w.id);
    qkRevealed = false;

    $("#qk-pos").textContent = w.pos;
    $("#qk-cat").textContent = w.category;
    $("#qk-star-btn").textContent = c.starred ? "★" : "☆";
    $("#qk-star-btn").classList.toggle("starred", c.starred);

    $("#qk-kanji").textContent = w.kana;
    $("#qk-kana").textContent = w.kanji;
    $("#qk-romaji").textContent = `[${w.romaji}]`;
    $("#qk-meaning").textContent = w.origin ? `${w.meaning} (${w.origin})` : w.meaning;
    $("#qk-example").textContent = w.exJp ? `${w.exJp}（${w.exCn}）` : "";
    $("#qk-answer").classList.add("hidden");
    $("#qk-hint").textContent = "轻触卡片或左滑：朗读并显示汉字与意思";
    $("#qk-next-btn").textContent = "看意思 →";
    $("#qk-progress-pill").textContent = `已刷 ${Object.keys(state.quickSeen).length} / ${VOCAB.length}`;

    if (shouldSpeak && state.autoSpeak) speak(w.kana);
    // Preload & decode the next 5 words in background for 0ms instant playback
    prefetchAudioList(qkQueue.slice(qkIdx, qkIdx + 6));
  }

  function quickStepForward() {
    const w = qkQueue[qkIdx];
    if (!w) return;
    if (!qkRevealed) {
      qkRevealed = true;
      $("#qk-answer").classList.remove("hidden");
      $("#qk-hint").textContent = "再点或左滑：下一个词 · 右滑：上一个";
      $("#qk-next-btn").textContent = "下一个 →";
      speak(w.kana);
    } else {
      state.quickSeen[w.id] = (state.quickSeen[w.id] || 0) + 1;
      qkIdx += 1;
      if (state.quickOrderMode === "seq") {
        state.quickSeqPos[$("#qk-category").value] = qkIdx;
      }
      recordDailyProgress();
      renderQuickWord(true);
    }
  }

  function quickStepBackward() {
    if (qkIdx > 0) {
      qkIdx -= 1;
      renderQuickWord(true);
    }
  }

  $("#qk-card").addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    quickStepForward();
  });
  $("#qk-next-btn").addEventListener("click", quickStepForward);
  $("#qk-prev-btn").addEventListener("click", quickStepBackward);
  $("#qk-speak-btn").addEventListener("click", () => {
    if (qkQueue[qkIdx]) speak(qkQueue[qkIdx].kana);
  });
  $("#qk-star-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const w = qkQueue[qkIdx];
    if (!w) return;
    const c = getCard(w.id);
    c.starred = !c.starred;
    saveState();
    $("#qk-star-btn").textContent = c.starred ? "★" : "☆";
    $("#qk-star-btn").classList.toggle("starred", c.starred);
  });
  $("#qk-category").addEventListener("change", initQuickBrush);
  $("#qk-order-btn").addEventListener("click", () => {
    const m = state.quickOrderMode;
    state.quickOrderMode = m === "unseen" ? "seq" : m === "seq" ? "random" : "unseen";
    saveState();
    initQuickBrush();
  });

  // Hands-free Listening Auto-Play (日文 -> 停顿思考 -> 中文释义 -> 再读日文 -> 下一个)
  let qkAutoPlaying = false;
  let qkAutoTimer = null;
  let qkWakeLock = null;

  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator) {
        qkWakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {}
  }

  function releaseWakeLock() {
    try {
      if (qkWakeLock) { qkWakeLock.release(); qkWakeLock = null; }
    } catch {}
  }

  function stopQuickAuto() {
    qkAutoPlaying = false;
    if (qkAutoTimer) { clearTimeout(qkAutoTimer); qkAutoTimer = null; }
    stopCurrentAudio();
    releaseWakeLock();
    const btn = $("#qk-auto-btn");
    if (btn) {
      btn.textContent = "🎧 磨耳朵";
      btn.classList.remove("btn-primary");
      btn.classList.add("btn-outline");
    }
  }

  function runQuickAutoStep() {
    if (!qkAutoPlaying) return;
    if (qkIdx >= qkQueue.length) {
      initQuickBrush();
    }
    const w = qkQueue[qkIdx];
    if (!w) { stopQuickAuto(); return; }

    // 1. Show word (hidden meaning) & speak Japanese once
    renderQuickWord(false);
    $("#qk-hint").textContent = "🎧 自动磨耳朵中：听日语 → 报中文 → 再听日语";
    speak(w.kana, "ja-JP", () => {
      if (!qkAutoPlaying) return;
      qkAutoTimer = setTimeout(() => {
        if (!qkAutoPlaying) return;
        // 2. Reveal meaning & speak Chinese
        qkRevealed = true;
        $("#qk-answer").classList.remove("hidden");
        $("#qk-next-btn").textContent = "下一个 →";
        const cnSpeak = w.meaning.split(/[；;，,]/)[0];
        speak(cnSpeak, "zh-CN", () => {
          if (!qkAutoPlaying) return;
          qkAutoTimer = setTimeout(() => {
            if (!qkAutoPlaying) return;
            // 3. Speak Japanese a second time to reinforce
            speak(w.kana, "ja-JP", () => {
              if (!qkAutoPlaying) return;
              qkAutoTimer = setTimeout(() => {
                if (!qkAutoPlaying) return;
                state.quickSeen[w.id] = (state.quickSeen[w.id] || 0) + 1;
                qkIdx += 1;
                if (state.quickOrderMode === "seq") {
                  state.quickSeqPos[$("#qk-category").value] = qkIdx;
                }
                recordDailyProgress();
                runQuickAutoStep();
              }, 1100);
            });
          }, 450);
        });
      }, 1100);
    });
  }

  $("#qk-auto-btn").addEventListener("click", () => {
    if (qkAutoPlaying) {
      stopQuickAuto();
    } else {
      if (qkQueue.length === 0) initQuickBrush();
      qkAutoPlaying = true;
      const btn = $("#qk-auto-btn");
      btn.textContent = "⏹ 停止播放";
      btn.classList.remove("btn-outline");
      btn.classList.add("btn-primary");
      requestWakeLock();
      runQuickAutoStep();
    }
  });

  // Touch swipe support for iOS
  let touchStartX = 0;
  let touchStartY = 0;
  $("#qk-card").addEventListener("touchstart", (e) => {
    touchStartX = e.changedTouches[0].clientX;
    touchStartY = e.changedTouches[0].clientY;
  }, { passive: true });
  $("#qk-card").addEventListener("touchend", (e) => {
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (dx < 0) quickStepForward();
      else quickStepBackward();
    }
  }, { passive: true });

  // 6. Flashcard Mode (SM-2 Spaced Repetition)
  let fcQueue = [];
  let fcIndex = 0;
  let fcFlipped = false;

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function filterWords(scope, category) {
    const now = Date.now();
    return VOCAB.filter((w) => {
      if (category !== "all" && w.category !== category) return false;
      const c = state.cards[w.id];
      if (scope === "due") return c && c.reps > 0 && c.nextReview <= now;
      if (scope === "new") return !c || c.reps === 0;
      if (scope === "mistakes") return c && c.mistake;
      if (scope === "starred") return c && c.starred;
      if (scope === "learning") return c && (c.reps > 0 || c.mistake);
      if (scope === "smart") {
        const isDue = c && c.reps > 0 && c.nextReview <= now;
        const isNew = !c || c.reps === 0;
        return isDue || isNew;
      }
      return true;
    });
  }

  function initFlashcards() {
    const scope = $("#fc-scope").value;
    const cat = $("#fc-category").value;
    let pool = filterWords(scope, cat);
    if (scope === "smart") {
      const now = Date.now();
      const due = shuffle(pool.filter((w) => state.cards[w.id] && state.cards[w.id].reps > 0 && state.cards[w.id].nextReview <= now));
      const fresh = shuffle(pool.filter((w) => !state.cards[w.id] || state.cards[w.id].reps === 0)).slice(0, 25);
      pool = [...due, ...fresh];
    } else {
      pool = shuffle(pool);
    }
    fcQueue = pool;
    fcIndex = 0;
    renderFlashcard();
  }

  function renderFlashcard() {
    const stage = $("#fc-stage");
    const ratingBar = $("#fc-rating-bar");
    const empty = $("#fc-empty");

    if (fcIndex >= fcQueue.length) {
      stage.classList.add("hidden");
      ratingBar.classList.add("hidden");
      empty.classList.remove("hidden");
      $("#fc-counter").textContent = `${fcQueue.length} / ${fcQueue.length}`;
      $("#fc-progress-fill").style.width = "100%";
      return;
    }

    stage.classList.remove("hidden");
    empty.classList.add("hidden");

    const w = fcQueue[fcIndex];
    const c = getCard(w.id);
    fcFlipped = false;
    $("#flashcard").classList.remove("flipped");
    ratingBar.classList.add("hidden");

    $("#fc-counter").textContent = `${fcIndex + 1} / ${fcQueue.length}`;
    $("#fc-progress-fill").style.width = `${(fcIndex / fcQueue.length) * 100}%`;

    const frontMode = $("#fc-front-mode").value;
    $("#fc-pos").textContent = w.pos;
    $("#fc-cat-badge").textContent = w.category;
    $("#fc-star-btn").textContent = c.starred ? "★" : "☆";
    $("#fc-star-btn").classList.toggle("starred", c.starred);

    if (frontMode === "kanji_kana") {
      $("#fc-front-main").textContent = w.kanji;
      $("#fc-front-sub").textContent = w.kanji === w.kana ? "" : w.kana;
    } else if (frontMode === "kanji_only") {
      $("#fc-front-main").textContent = w.kanji;
      $("#fc-front-sub").textContent = "";
    } else if (frontMode === "kana_only") {
      $("#fc-front-main").textContent = w.kana;
      $("#fc-front-sub").textContent = "";
    } else {
      $("#fc-front-main").textContent = w.meaning;
      $("#fc-front-sub").textContent = `[${w.pos}]`;
    }

    // Back face
    $("#fc-back-pos").textContent = w.pos;
    $("#fc-back-kanji").textContent = w.kanji;
    $("#fc-back-kana").textContent = w.kanji === w.kana ? "" : w.kana;
    $("#fc-back-romaji").textContent = `[${w.romaji}]`;
    $("#fc-meaning").textContent = w.origin ? `${w.meaning}（${w.origin}）` : w.meaning;
    $("#fc-ex-jp").textContent = w.exJp || "";
    $("#fc-ex-kana").textContent = w.exKana || "";
    $("#fc-ex-cn").textContent = w.exCn || "";
    $("#fc-example-box").classList.toggle("hidden", !w.exJp);

    // Interval hints
    $("#rate-sub-2").textContent = c.interval ? `${Math.max(1, Math.round(c.interval * 1.2))}天后` : "12小时后";
    $("#rate-sub-3").textContent = c.interval ? `${Math.max(1, Math.round(c.interval * c.ease))}天后` : "1天后";
    $("#rate-sub-4").textContent = c.interval ? `${Math.max(2, Math.round(c.interval * c.ease * 1.3))}天后` : "4天后";

    if (state.autoSpeak && frontMode !== "cn_only") {
      speak(w.kana);
    }
  }

  function flipFlashcard() {
    if (fcIndex >= fcQueue.length) return;
    fcFlipped = !fcFlipped;
    $("#flashcard").classList.toggle("flipped", fcFlipped);
    $("#fc-rating-bar").classList.toggle("hidden", !fcFlipped);
    if (fcFlipped && state.autoSpeak) {
      speak(fcQueue[fcIndex].kana);
    }
  }

  function rateFlashcard(quality) {
    if (fcIndex >= fcQueue.length) return;
    const w = fcQueue[fcIndex];
    const c = getCard(w.id);
    const now = Date.now();
    const DAY = 86400000;

    if (quality === 1) {
      c.reps = 0;
      c.interval = 0;
      c.mistake = true;
      c.nextReview = now;
      // Re-queue a few cards later in current session
      const insertAt = Math.min(fcQueue.length, fcIndex + 4);
      fcQueue.splice(insertAt, 0, w);
    } else {
      c.mistake = false;
      if (quality === 2) {
        c.interval = c.reps === 0 ? 0.5 : Math.max(1, Math.round(c.interval * 1.2));
        c.ease = Math.max(1.3, c.ease - 0.15);
      } else if (quality === 3) {
        c.interval = c.reps === 0 ? 1 : c.reps === 1 ? 3 : Math.round(c.interval * c.ease);
      } else if (quality === 4) {
        c.interval = c.reps === 0 ? 4 : Math.round(c.interval * c.ease * 1.3);
        c.ease = Math.min(3.0, c.ease + 0.1);
      }
      c.reps += 1;
      c.nextReview = now + c.interval * DAY;
    }

    recordDailyProgress();
    fcIndex += 1;
    renderFlashcard();
  }

  $("#flashcard").addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    flipFlashcard();
  });

  $("#fc-audio-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (fcQueue[fcIndex]) speak(fcQueue[fcIndex].kana);
  });

  $("#fc-back-audio").addEventListener("click", (e) => {
    e.stopPropagation();
    const w = fcQueue[fcIndex];
    if (w) speak(w.exJp || w.kana);
  });

  $("#fc-star-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const w = fcQueue[fcIndex];
    if (!w) return;
    const c = getCard(w.id);
    c.starred = !c.starred;
    saveState();
    $("#fc-star-btn").textContent = c.starred ? "★" : "☆";
    $("#fc-star-btn").classList.toggle("starred", c.starred);
  });

  $$(".rate-btn").forEach((btn) => {
    btn.addEventListener("click", () => rateFlashcard(Number(btn.dataset.rate)));
  });

  ["#fc-scope", "#fc-category"].forEach((sel) => {
    $(sel).addEventListener("change", initFlashcards);
  });
  $("#fc-front-mode").addEventListener("change", renderFlashcard);
  $("#fc-restart").addEventListener("click", initFlashcards);
  $("#fc-empty-all").addEventListener("click", () => {
    $("#fc-scope").value = "all";
    initFlashcards();
  });

  // 7. Quiz Mode (Multiple Choice)
  let qzQuestions = [];
  let qzIndex = 0;
  let qzScore = 0;
  let qzWrongList = [];
  let qzAnswered = false;

  function initQuiz(customList = null) {
    const scope = $("#qz-scope").value;
    const cat = $("#qz-category").value;
    let pool = customList || filterWords(scope, cat);
    if (pool.length === 0) pool = VOCAB;

    const selected = shuffle(pool).slice(0, 20);
    qzQuestions = selected.map((target) => {
      const distractors = shuffle(VOCAB.filter((w) => w.id !== target.id && w.meaning !== target.meaning)).slice(0, 3);
      const options = shuffle([target, ...distractors]);
      return { target, options };
    });

    qzIndex = 0;
    qzScore = 0;
    qzWrongList = [];
    $("#qz-card").classList.remove("hidden");
    $("#qz-summary").classList.add("hidden");
    renderQuizQuestion();
  }

  function renderQuizQuestion() {
    if (qzIndex >= qzQuestions.length) {
      $("#qz-card").classList.add("hidden");
      $("#qz-summary").classList.remove("hidden");
      const acc = qzQuestions.length ? Math.round((qzScore / qzQuestions.length) * 100) : 0;
      $("#qz-summary-title").textContent = acc >= 80 ? "表现出色！🏆" : "本轮测验完成！";
      $("#qz-summary-desc").textContent = `答对 ${qzScore} / ${qzQuestions.length} 题（正确率 ${acc}%）`;
      $("#qz-retry-wrong").classList.toggle("hidden", qzWrongList.length === 0);
      return;
    }

    qzAnswered = false;
    const { target, options } = qzQuestions[qzIndex];
    const mode = $("#qz-mode").value;

    $("#qz-score").textContent = qzScore;
    $("#qz-total").textContent = qzQuestions.length;
    $("#qz-progress").textContent = `第 ${qzIndex + 1} / ${qzQuestions.length} 题`;
    $("#qz-feedback").classList.add("hidden");

    if (mode === "jp2cn") {
      $("#qz-prompt-main").textContent = target.kanji;
      $("#qz-prompt-sub").textContent = target.kanji === target.kana ? `[${target.pos}]` : `${target.kana}  [${target.pos}]`;
      if (state.autoSpeak) speak(target.kana);
    } else if (mode === "cn2jp") {
      $("#qz-prompt-main").textContent = target.meaning;
      $("#qz-prompt-sub").textContent = `[${target.pos}] 请选择对应的日语单词`;
    } else {
      $("#qz-prompt-main").textContent = "🔊 听音辨义";
      $("#qz-prompt-sub").textContent = "点击右上角按钮可重听发音";
      speak(target.kana);
    }

    const optWrap = $("#qz-options");
    optWrap.innerHTML = "";
    options.forEach((opt, i) => {
      const btn = document.createElement("button");
      btn.className = "quiz-opt-btn";
      const label = mode === "cn2jp"
        ? (opt.kanji === opt.kana ? opt.kana : `${opt.kanji}（${opt.kana}）`)
        : opt.meaning;
      btn.innerHTML = `<span class="quiz-opt-key">${i + 1}</span><span class="quiz-opt-body"><span>${label}</span></span>`;
      btn.addEventListener("click", () => handleQuizAnswer(btn, opt));
      optWrap.appendChild(btn);
    });
  }

  function handleQuizAnswer(btn, chosen) {
    if (qzAnswered) return;
    qzAnswered = true;

    const { target, options } = qzQuestions[qzIndex];
    const mode = $("#qz-mode").value;
    const isCorrect = chosen.id === target.id;
    const c = getCard(target.id);

    state.quizTotal += 1;
    const buttons = $$("#qz-options .quiz-opt-btn");
    if (isCorrect) {
      qzScore += 1;
      state.quizCorrect += 1;
      btn.classList.add("correct");
      if (c.mistake) c.mistake = false;
    } else {
      btn.classList.add("wrong");
      c.mistake = true;
      qzWrongList.push(target);
      options.forEach((opt, idx) => {
        if (opt.id === target.id && buttons[idx]) buttons[idx].classList.add("correct");
      });
    }

    // Reveal meaning / Japanese for ALL 4 options in place
    options.forEach((opt, idx) => {
      const body = buttons[idx]?.querySelector(".quiz-opt-body");
      if (!body) return;
      const sub = document.createElement("span");
      sub.className = "opt-meaning-sub";
      sub.textContent = mode === "cn2jp"
        ? (opt.origin ? `${opt.meaning} (${opt.origin})` : opt.meaning)
        : (opt.kanji === opt.kana ? `${opt.kana}` : `${opt.kanji}（${opt.kana}）`);
      body.appendChild(sub);
    });

    recordDailyProgress();
    $("#qz-score").textContent = qzScore;

    const fb = $("#qz-feedback");
    fb.classList.remove("hidden");
    fb.innerHTML = `
      <strong>${isCorrect ? "✅ 回答正确！" : "❌ 答错了"}</strong>
      &nbsp; ${target.kanji}（${target.kana} / ${target.romaji}）：${target.meaning}
      ${target.exJp ? `<div style="margin-top:4px;color:var(--text-muted);font-size:0.86rem;">例：${target.exJp} — ${target.exCn}</div>` : ""}
    `;

    setTimeout(() => {
      qzIndex += 1;
      renderQuizQuestion();
    }, isCorrect ? 850 : 1800);
  }

  $("#qz-audio-btn").addEventListener("click", () => {
    if (qzQuestions[qzIndex]) speak(qzQuestions[qzIndex].target.kana);
  });
  ["#qz-mode", "#qz-scope", "#qz-category", "#qz-restart", "#qz-next-round"].forEach((sel) => {
    $(sel).addEventListener("click", (e) => {
      if (e.target.tagName === "SELECT") return;
      initQuiz();
    });
    if ($(sel).tagName === "SELECT") {
      $(sel).addEventListener("change", () => initQuiz());
    }
  });
  $("#qz-retry-wrong").addEventListener("click", () => initQuiz(qzWrongList));

  // 8. Typing / Kana Dictation Mode (with Romaji -> Hiragana support)
  const ROMAJI_MAP = {
    kya:"きゃ",kyu:"きゅ",kyo:"きょ",sha:"しゃ",shu:"しゅ",sho:"しょ",
    cha:"ちゃ",chu:"ちゅ",cho:"ちょ",nya:"にゃ",nyu:"にゅ",nyo:"にょ",
    hya:"ひゃ",hyu:"ひゅ",hyo:"ひょ",mya:"みゃ",myu:"みゅ",myo:"みょ",
    rya:"りゃ",ryu:"りゅ",ryo:"りょ",gya:"ぎゃ",gyu:"ぎゅ",gyo:"ぎょ",
    ja:"じゃ",ju:"じゅ",jo:"じょ",jya:"じゃ",jyu:"じゅ",jyo:"じょ",
    bya:"びゃ",byu:"びゅ",byo:"びょ",pya:"ぴゃ",pyu:"ぴゅ",pyo:"ぴょ",
    tsu:"つ",shi:"し",chi:"ち",fu:"ふ",
    ka:"か",ki:"き",ku:"く",ke:"け",ko:"こ",
    sa:"さ",si:"し",su:"す",se:"せ",so:"そ",
    ta:"た",ti:"ち",tu:"つ",te:"て",to:"と",
    na:"な",ni:"に",nu:"ぬ",ne:"ね",no:"の",
    ha:"は",hi:"ひ",hu:"ふ",he:"へ",ho:"ほ",
    ma:"ま",mi:"み",mu:"む",me:"め",mo:"も",
    ya:"や",yu:"ゆ",yo:"よ",
    ra:"ら",ri:"り",ru:"る",re:"れ",ro:"ろ",
    wa:"わ",wo:"を",
    ga:"が",gi:"ぎ",gu:"ぐ",ge:"げ",go:"ご",
    za:"ざ",zi:"じ",ji:"じ",zu:"ず",ze:"ぜ",zo:"ぞ",
    da:"だ",di:"ぢ",du:"づ",de:"で",do:"ど",
    ba:"ば",bi:"び",bu:"ぶ",be:"べ",bo:"ぼ",
    pa:"ぱ",pi:"ぴ",pu:"ぷ",pe:"ぺ",po:"ぽ",
    a:"あ",i:"い",u:"う",e:"え",o:"お",
    nn:"ん"
  };

  function romajiToHiragana(str) {
    let s = str.toLowerCase().trim();
    let res = "";
    let i = 0;
    while (i < s.length) {
      // Double consonant -> っ
      if (i + 1 < s.length && s[i] === s[i + 1] && "bcdfghjklmpqrstvwxyz".includes(s[i]) && s[i] !== "n") {
        res += "っ";
        i += 1;
        continue;
      }
      const tri = s.slice(i, i + 3);
      if (ROMAJI_MAP[tri]) {
        res += ROMAJI_MAP[tri];
        i += 3;
        continue;
      }
      const bi = s.slice(i, i + 2);
      if (ROMAJI_MAP[bi]) {
        res += ROMAJI_MAP[bi];
        i += 2;
        continue;
      }
      if (s[i] === "n" && (i + 1 >= s.length || !"aiueoy".includes(s[i + 1]))) {
        res += "ん";
        i += 1;
        continue;
      }
      if (ROMAJI_MAP[s[i]]) {
        res += ROMAJI_MAP[s[i]];
        i += 1;
        continue;
      }
      res += s[i];
      i += 1;
    }
    return res;
  }

  function katakanaToHiragana(str) {
    return str.replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
  }

  let tpCurrent = null;
  let tpStreak = 0;

  function nextTypingQuestion() {
    const scope = $("#tp-scope").value;
    const cat = $("#tp-category").value;
    let pool = filterWords(scope, cat);
    if (pool.length === 0) pool = VOCAB;

    tpCurrent = pool[Math.floor(Math.random() * pool.length)];
    const mode = $("#tp-mode").value;

    $("#tp-pos").textContent = `${tpCurrent.pos} · ${tpCurrent.category}`;
    $("#tp-input").value = "";
    $("#tp-feedback").classList.add("hidden");
    $("#tp-input").focus();

    if (mode === "cn2kana") {
      $("#tp-prompt-main").textContent = tpCurrent.meaning;
      $("#tp-prompt-sub").textContent = "请输入对应的假名（支持输入罗马音）";
    } else if (mode === "kanji2kana") {
      $("#tp-prompt-main").textContent = tpCurrent.kanji;
      $("#tp-prompt-sub").textContent = `释义：${tpCurrent.meaning}`;
    } else {
      $("#tp-prompt-main").textContent = "🔊 听音写假名";
      $("#tp-prompt-sub").textContent = "点击听发音后输入假名或罗马音";
      speak(tpCurrent.kana);
    }
  }

  $("#tp-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!tpCurrent) return;
    const raw = $("#tp-input").value.trim();
    if (!raw) return;

    const normalizedInput = katakanaToHiragana(romajiToHiragana(raw.replace(/\s+/g, "")));
    const validAnswers = tpCurrent.kana
      .split("/")
      .map((k) => katakanaToHiragana(k.trim().replace(/\s+/g, "")));
    const validRomajis = tpCurrent.romaji
      .split("/")
      .map((r) => r.trim().toLowerCase().replace(/\s+/g, ""));

    const isCorrect =
      validAnswers.includes(normalizedInput) ||
      validRomajis.includes(raw.toLowerCase().replace(/\s+/g, ""));

    const c = getCard(tpCurrent.id);
    const fb = $("#tp-feedback");
    fb.classList.remove("hidden");

    if (isCorrect) {
      tpStreak += 1;
      c.mistake = false;
      recordDailyProgress();
      fb.innerHTML = `✅ <strong>正确！</strong> ${tpCurrent.kanji}（${tpCurrent.kana}）— ${tpCurrent.meaning}`;
      $("#tp-streak").textContent = tpStreak;
      setTimeout(nextTypingQuestion, 900);
    } else {
      tpStreak = 0;
      c.mistake = true;
      saveState();
      $("#tp-streak").textContent = tpStreak;
      fb.innerHTML = `❌ <strong>不对哦</strong> 正确答案：<strong>${tpCurrent.kana}</strong>（${tpCurrent.kanji} / ${tpCurrent.romaji}）`;
    }
  });

  $("#tp-hint-btn").addEventListener("click", () => {
    if (!tpCurrent) return;
    const firstKana = tpCurrent.kana.split("/")[0].trim().slice(0, 2);
    $("#tp-feedback").classList.remove("hidden");
    $("#tp-feedback").textContent = `💡 提示：假名以「${firstKana}...」开头（共 ${tpCurrent.kana.split("/")[0].trim().length} 个假名）`;
  });

  $("#tp-audio-btn").addEventListener("click", () => {
    if (tpCurrent) speak(tpCurrent.kana);
  });
  $("#tp-skip").addEventListener("click", nextTypingQuestion);
  ["#tp-mode", "#tp-scope", "#tp-category"].forEach((sel) => {
    $(sel).addEventListener("change", nextTypingQuestion);
  });

  // 8.5 Grammar Module (Study Cards + NAT-TEST 5Q Blank Quiz)
  const GRAMMAR = window.N5_GRAMMAR || [];
  const GRAMMAR_CATS = [...new Set(GRAMMAR.map((g) => g.category))];
  let grMode = "study"; // "study" | "quiz"
  let grQzList = [];
  let grQzIdx = 0;
  let grQzScore = 0;
  let grQzWrong = [];
  let grQzAnswered = false;

  function populateGrammarCategories() {
    const sel = $("#gr-category");
    if (!sel) return;
    GRAMMAR_CATS.forEach((cat) => {
      const opt = document.createElement("option");
      opt.value = cat;
      opt.textContent = cat;
      sel.appendChild(opt);
    });
  }

  function getFilteredGrammar() {
    const cat = $("#gr-category").value;
    const flt = $("#gr-filter").value;
    return GRAMMAR.filter((g) => {
      if (cat !== "all" && g.category !== cat) return false;
      const isM = !!state.grammarMastered[g.id];
      const isErr = !!state.grammarMistakes[g.id];
      if (flt === "mastered" && !isM) return false;
      if (flt === "unmastered" && isM) return false;
      if (flt === "mistakes" && !isErr) return false;
      return true;
    });
  }

  function updateGrammarStats() {
    const mCount = Object.values(state.grammarMastered).filter(Boolean).length;
    $("#gr-stats-pill").textContent = `已掌握 ${mCount} / ${GRAMMAR.length}`;
  }

  function renderGrammarView() {
    updateGrammarStats();
    $("#gr-tab-study").className = `btn btn-sm ${grMode === "study" ? "btn-primary" : "btn-outline"}`;
    $("#gr-tab-quiz").className = `btn btn-sm ${grMode === "quiz" ? "btn-primary" : "btn-outline"}`;
    $("#gr-study-pane").classList.toggle("hidden", grMode !== "study");
    $("#gr-quiz-pane").classList.toggle("hidden", grMode !== "quiz");

    if (grMode === "study") {
      const list = getFilteredGrammar();
      const pane = $("#gr-study-pane");
      pane.innerHTML = "";
      if (list.length === 0) {
        pane.innerHTML = `<div class="card empty-state"><div class="empty-icon">✨</div><h3>当前筛选下没有语法条目</h3><p>切换一下分类或筛选条件即可查看全部 N5/5Q 语法。</p></div>`;
        return;
      }
      list.forEach((g) => {
        const mastered = !!state.grammarMastered[g.id];
        const card = document.createElement("div");
        card.className = `card grammar-card ${mastered ? "is-mastered" : ""}`;
        card.innerHTML = `
          <div class="grammar-card-head">
            <span class="cat-badge">${g.category}</span>
            ${state.grammarMistakes[g.id] ? `<span class="status-pill status-mistake">错题</span>` : ""}
            <button class="grammar-master-btn ${mastered ? "active" : ""}">${mastered ? "✓ 已掌握" : "标为掌握"}</button>
          </div>
          <div class="grammar-pattern">${g.pattern}</div>
          <div class="grammar-meaning">${g.meaning}</div>
          <div class="grammar-form">接续：${g.form}</div>
          <div class="grammar-note">💡 考点：${g.note}</div>
          <div class="grammar-examples">
            ${g.examples.map((ex) => `
              <div class="grammar-ex-row">
                <div>
                  <div class="grammar-ex-jp">${ex.jp}</div>
                  <div class="grammar-ex-cn">${ex.cn}</div>
                </div>
                <button class="icon-btn-sm gr-ex-speak" data-jp="${ex.kana || ex.jp}" title="朗读例句">🔊</button>
              </div>
            `).join("")}
          </div>
        `;
        card.querySelector(".grammar-master-btn").addEventListener("click", () => {
          state.grammarMastered[g.id] = !state.grammarMastered[g.id];
          saveState();
          renderGrammarView();
        });
        card.querySelectorAll(".gr-ex-speak").forEach((b) => {
          b.addEventListener("click", () => speak(b.dataset.jp, "ja-JP"));
        });
        pane.appendChild(card);
      });
    } else if (grQzList.length === 0) {
      startGrammarQuiz();
    }
  }

  function startGrammarQuiz(customList = null) {
    let pool = customList || getFilteredGrammar();
    if (pool.length === 0) pool = GRAMMAR;
    grQzList = shuffle(pool).slice(0, Math.min(20, pool.length));
    grQzIdx = 0;
    grQzScore = 0;
    grQzWrong = [];
    $("#gr-quiz-card").classList.remove("hidden");
    $("#gr-quiz-summary").classList.add("hidden");
    renderGrammarQuestion();
  }

  function renderGrammarQuestion() {
    if (grQzIdx >= grQzList.length) {
      $("#gr-quiz-card").classList.add("hidden");
      $("#gr-quiz-summary").classList.remove("hidden");
      const acc = grQzList.length ? Math.round((grQzScore / grQzList.length) * 100) : 0;
      $("#gr-qz-sum-title").textContent = acc >= 80 ? "语法掌握很稳！🎓" : "本轮语法刷题完成！";
      $("#gr-qz-sum-desc").textContent = `答对 ${grQzScore} / ${grQzList.length} 题（正确率 ${acc}%）`;
      $("#gr-qz-retry-wrong").classList.toggle("hidden", grQzWrong.length === 0);
      return;
    }
    grQzAnswered = false;
    const g = grQzList[grQzIdx];
    $("#gr-qz-progress").textContent = `第 ${grQzIdx + 1} / ${grQzList.length} 题`;
    $("#gr-qz-cat").textContent = g.category;
    $("#gr-qz-score").textContent = grQzScore;
    $("#gr-qz-question").textContent = g.quiz.q;
    $("#gr-qz-feedback").classList.add("hidden");
    $("#gr-qz-next-wrap").classList.add("hidden");

    const opts = shuffle(g.quiz.opts);
    const wrap = $("#gr-qz-options");
    wrap.innerHTML = "";
    opts.forEach((opt, i) => {
      const btn = document.createElement("button");
      btn.className = "quiz-opt-btn";
      btn.innerHTML = `<span class="quiz-opt-key">${i + 1}</span><span>${opt}</span>`;
      btn.addEventListener("click", () => {
        if (grQzAnswered) return;
        grQzAnswered = true;
        const ok = opt === g.quiz.ans;
        if (ok) {
          grQzScore += 1;
          delete state.grammarMistakes[g.id];
          btn.classList.add("correct");
        } else {
          state.grammarMistakes[g.id] = true;
          grQzWrong.push(g);
          btn.classList.add("wrong");
          const btns = $$("#gr-qz-options .quiz-opt-btn");
          opts.forEach((o, idx) => {
            if (o === g.quiz.ans && btns[idx]) btns[idx].classList.add("correct");
          });
        }
        saveState();
        $("#gr-qz-score").textContent = grQzScore;
        const fb = $("#gr-qz-feedback");
        fb.classList.remove("hidden");
        fb.innerHTML = `
          <strong>${ok ? "✅ 正确！" : "❌ 答错了"}</strong>
          &nbsp; 考点：<strong>${g.pattern}</strong>（${g.meaning}）
          <div style="margin-top:4px;font-size:0.86rem;color:var(--text-muted);">${g.quiz.exp}</div>
        `;
        $("#gr-qz-next-wrap").classList.remove("hidden");
      });
      wrap.appendChild(btn);
    });
  }

  $("#gr-tab-study").addEventListener("click", () => {
    grMode = "study";
    renderGrammarView();
  });
  $("#gr-tab-quiz").addEventListener("click", () => {
    grMode = "quiz";
    startGrammarQuiz();
    renderGrammarView();
  });
  ["#gr-category", "#gr-filter"].forEach((sel) => {
    $(sel).addEventListener("change", () => {
      if (grMode === "quiz") startGrammarQuiz();
      renderGrammarView();
    });
  });
  $("#gr-qz-next-btn").addEventListener("click", () => {
    grQzIdx += 1;
    renderGrammarQuestion();
  });
  $("#gr-qz-restart").addEventListener("click", () => startGrammarQuiz());
  $("#gr-qz-retry-wrong").addEventListener("click", () => startGrammarQuiz(grQzWrong));

  // 8.8 Book Question Bank (200题纯假名语法狂刷 + 《NAT-TEST 5级对策问题集》204题)
  const BOOK_QS = [...(window.N5_GRAMMAR_DRILLS || []), ...(window.N5_BOOK_QUESTIONS || [])];
  const BOOK_SECS = [...new Set(BOOK_QS.map((q) => q.sec))];
  let bkList = [];
  let bkIdx = 0;
  let bkScore = 0;
  let bkWrong = [];
  let bkAnswered = false;

  function populateBookSections() {
    const sel = $("#bk-section");
    if (!sel) return;
    BOOK_SECS.forEach((sec) => {
      const cnt = BOOK_QS.filter((q) => q.sec === sec).length;
      const opt = document.createElement("option");
      opt.value = sec;
      opt.textContent = `${sec} (${cnt}题)`;
      sel.appendChild(opt);
    });
  }

  function updateBookStats() {
    const doneCnt = Object.keys(state.bookDone).length;
    const errCnt = Object.values(state.bookMistakes).filter(Boolean).length;
    $("#bk-stats-pill").textContent = `已做 ${doneCnt} / ${BOOK_QS.length} · 错题 ${errCnt}`;
  }

  function initBookQuiz(customList = null) {
    updateBookStats();
    let pool = customList;
    if (!pool) {
      const sec = $("#bk-section").value;
      const flt = $("#bk-filter").value;
      pool = BOOK_QS.filter((q) => {
        if (sec !== "all" && q.sec !== sec) return false;
        if (flt === "unseen" && state.bookDone[q.id]) return false;
        if (flt === "mistakes" && !state.bookMistakes[q.id]) return false;
        return true;
      });
      if (flt === "shuffle") pool = shuffle(pool);
    }
    bkList = pool;
    bkIdx = 0;
    bkScore = 0;
    bkWrong = [];
    if (bkList.length === 0) {
      $("#bk-card").classList.add("hidden");
      $("#bk-summary").classList.remove("hidden");
      $("#bk-sum-title").textContent = "当前筛选下没有题目 ✨";
      $("#bk-sum-desc").textContent = "你可以切换“顺序刷全部”或更换题型。";
      $("#bk-retry-wrong").classList.add("hidden");
      return;
    }
    $("#bk-card").classList.remove("hidden");
    $("#bk-summary").classList.add("hidden");
    renderBookQuestion();
  }

  function formatBookPrompt(text) {
    return text.replace(/【([^】]+)】/g, '<span style="text-decoration:underline;text-underline-offset:4px;color:var(--primary);">$1</span>');
  }

  // Build fast lookup map for revealing all 4 option meanings in Book Quiz
  const VOCAB_LOOKUP = new Map();
  VOCAB.forEach((w) => {
    const label = w.kanji === w.kana ? w.meaning : `${w.kanji}：${w.meaning}`;
    if (!VOCAB_LOOKUP.has(w.kanji)) VOCAB_LOOKUP.set(w.kanji, label);
    w.kana.split("/").forEach((k) => {
      const ck = k.trim();
      if (ck && !VOCAB_LOOKUP.has(ck)) VOCAB_LOOKUP.set(ck, label);
    });
  });

  const EXTRA_OPT_GLOSSARY = {
    "がい": "外（音读，如 外国）",
    "さっき": "刚才",
    "は": "提示主题（至于…）",
    "が": "提示主语 / 转折（但是）",
    "を": "宾语 / 经过或离开的场所",
    "に": "时间点 / 存在地点 / 对象 / 频率",
    "で": "动作场所 / 工具手段 / 原因 / 合计",
    "へ": "移动方向（往…）",
    "と": "和…一起 / 并列 / 引用",
    "の": "…的（所属）/ 替代名词",
    "も": "也… / 都…（接否定表全否定）",
    "か": "疑问 / 或者（二选一）",
    "や": "…啦…啦（不完全列举）",
    "から": "从… / 因为…",
    "まで": "到…为止",
    "より": "比…（比较基准）",
    "ほど": "像…一样程度",
    "だけ": "只、仅仅（接肯定）",
    "しか": "只、仅仅（必须接否定）",
    "くらい": "大约、左右",
    "こ": "個：个（小物品量词）",
    "さつ": "冊：本、册（书籍量词）",
    "まい": "枚：张、件（薄平物量词）",
    "ほん": "本：根、支、瓶（细长物量词）",
    "だい": "台：台、辆（机械/车辆量词）",
    "てん": "点：分、点（分数/件数）",
    "はい": "杯：杯（饮品量词）",
    "グラム": "克（重量单位）",
    "こっち": "这边、这个（口语）",
    "そっち": "那边、那个（口语）",
    "あっち": "那边、那个（远，口语）",
    "どっち": "哪边、哪个（口语）",
    "も・も": "…和…都…",
    "は・は": "提示对比主题",
    "に・に": "方向/对象",
    "が・が": "主语",
    "で・に": "场所/手段・时间/对象",
    "と・に": "和…一起（と一緒に）",
    "が・で": "主语・场所",
    "と・と": "和…和…",
    "に・が": "存在地点・存在物",
    "は・に": "主题物・存在地点",
    "に・は": "强调地点",
    "は・で": "主题・动作场所",
    "から・まで": "从…到…",
    "か・か": "是…还是…",
    "を・を": "宾语",
    "へ・へ": "方向",
    "かしました": "貸す：借出",
    "かえました": "変える/帰る：改变/回去",
    "かりました": "借りる：借入",
    "かえしました": "返す：归还",
    "のぼります": "登る：登、爬",
    "あげます": "上げる/あげる：举起/给",
    "わたります": "渡る：过（桥/马路）",
    "のります": "乗る：乘坐",
    "はいて": "履く：穿（鞋/裤/裙）",
    "かぶって": "被る：戴（帽子）",
    "きて": "着る：穿（上衣）/ 来る：来",
    "かけて": "掛ける：戴（眼镜）/ 打（电话）",
    "かかって": "掛かる：挂着 / 花费",
    "あびて": "浴びる：淋（浴）",
    "はいって": "入る：进入",
    "だして": "出す：拿出 / 寄出",
    "して": "する：做",
    "おわって": "終わる：结束",
    "きって": "切る：切 / 剪",
    "しまって": "閉まる：关上",
    "とまって": "止まる：停下",
    "すい": "吸う：吸（烟）",
    "のみ": "飲む：喝 / 吃（药）",
    "たべ": "食べる：吃",
    "かい": "買う：买",
    "とり": "撮る/取る：拍（照）/ 取",
    "たち": "立つ：站立",
    "はり": "貼る：贴",
    "みせ": "見せる：给…看",
    "しめて": "閉める：关闭（他动）",
    "すこし": "稍微、一点",
    "すくな": "少ない：少的",
    "もく": "木曜日：星期四",
    "きん": "金曜日：星期五",
    "か": "火曜日：星期二",
    "ど": "土曜日：星期六",
    "住": "住む(すむ)：居住",
    "往": "往く：前往",
    "行": "行く(いく)：去",
    "果": "果物(くだもの)：水果",
    "男": "男(おとこ)：男",
    "里": "里(さと)：乡里",
    "勇": "勇気：勇气",
    "耳": "耳(みみ)：耳朵",
    "目": "目(め)：眼睛",
    "見": "見る(みる)：看",
    "口": "口(くち)：嘴",
    "体": "体(からだ)：身体",
    "休": "休む(やすむ)：休息/请假",
    "飲": "飲む(のむ)：喝",
    "食": "食べる(たべる)：吃",
    "会": "会う(あう)：见面",
    "上": "上(うえ)：上面",
    "下": "下(した)：下面",
    "土": "土(つち)：土",
    "丁": "丁(ちょう)：页/份",
    "大": "大きい(おおきい)：大",
    "多": "多い(おおい)：多",
    "少": "少ない(すくない)：少",
    "小": "小さい(ちいさい)：小",
    "書": "書く(かく)：写",
    "買": "買う(かう)：买",
    "晝": "昼（旧字）：中午",
    "階": "階(かい)：楼层",
    "回": "回(かい)：次、回",
    "誰": "誰(だれ)：谁",
    "読": "読む(よむ)：读",
    "語": "語る/語：说/语言",
    "話": "話(はなし)：话、故事",
    "右": "右(みぎ)：右边",
    "左": "左(ひだり)：左边",
    "石": "石(いし)：石头",
    "在": "在る：存在",
    "妹": "妹(いもうと)：妹妹",
    "母": "母(はは)：母亲",
    "姉": "姉(あね)：姐姐",
    "父": "父(ちち)：父亲"
  };

  function getBookOptionHint(opt, item, optIdx) {
    if (item.optHints && item.optHints[optIdx]) return item.optHints[optIdx];
    const s = opt.trim();
    if (EXTRA_OPT_GLOSSARY[s]) return EXTRA_OPT_GLOSSARY[s];
    if (VOCAB_LOOKUP.has(s)) return VOCAB_LOOKUP.get(s);
    // Try i-adjective stem (e.g. なが -> 長い, たか -> 高い)
    if (VOCAB_LOOKUP.has(s + "い")) return VOCAB_LOOKUP.get(s + "い");
    if (VOCAB_LOOKUP.has(s + "き")) return VOCAB_LOOKUP.get(s + "き");
    if (VOCAB_LOOKUP.has(s + "しい")) return VOCAB_LOOKUP.get(s + "しい");
    // Try verb stems (e.g. あら -> 洗う, か -> 書く/買う)
    for (const tail of ["う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む", "る"]) {
      if (s.length >= 2 && VOCAB_LOOKUP.has(s + tail)) return VOCAB_LOOKUP.get(s + tail);
    }
    // For 問題4 同义词, try extracting "a ... b ... c ... d ..." from exp if present
    if (item.sec.includes("同义词") && item.exp) {
      const lt = ["a", "b", "c", "d"][optIdx];
      const re = new RegExp(`(?:^|[。\\s])${lt}[\\s:：]+([^。]+。?)`);
      const m = item.exp.match(re);
      if (m) return m[1].trim();
    }
    return "";
  }

  function renderBookQuestion() {
    if (bkIdx >= bkList.length) {
      $("#bk-card").classList.add("hidden");
      $("#bk-summary").classList.remove("hidden");
      const acc = bkList.length ? Math.round((bkScore / bkList.length) * 100) : 0;
      $("#bk-sum-title").textContent = acc >= 80 ? "对策题表现优秀！🏆" : "本轮对策题完成！";
      $("#bk-sum-desc").textContent = `答对 ${bkScore} / ${bkList.length} 题（正确率 ${acc}%）`;
      $("#bk-retry-wrong").classList.toggle("hidden", bkWrong.length === 0);
      return;
    }
    bkAnswered = false;
    const item = bkList[bkIdx];
    $("#bk-progress").textContent = `第 ${bkIdx + 1} / ${bkList.length} 题`;
    $("#bk-sec-badge").textContent = `${item.sec} · ${item.round}`;
    $("#bk-score").textContent = bkScore;
    $("#bk-question").innerHTML = formatBookPrompt(item.q);
    $("#bk-feedback").classList.add("hidden");
    $("#bk-next-wrap").classList.add("hidden");

    const letters = ["a", "b", "c", "d"];
    const wrap = $("#bk-options");
    wrap.innerHTML = "";
    item.opts.forEach((opt, i) => {
      const btn = document.createElement("button");
      btn.className = "quiz-opt-btn";
      btn.innerHTML = `<span class="quiz-opt-key">${letters[i]}</span><span class="quiz-opt-body"><span>${opt}</span></span>`;
      btn.addEventListener("click", () => {
        if (bkAnswered) return;
        bkAnswered = true;
        const ok = i === item.ans;
        state.bookDone[item.id] = true;
        const btns = $$("#bk-options .quiz-opt-btn");
        if (ok) {
          bkScore += 1;
          delete state.bookMistakes[item.id];
          btn.classList.add("correct");
        } else {
          state.bookMistakes[item.id] = true;
          bkWrong.push(item);
          btn.classList.add("wrong");
          if (btns[item.ans]) btns[item.ans].classList.add("correct");
        }

        // Show meaning/hint for ALL 4 options in place
        item.opts.forEach((oText, oIdx) => {
          const hint = getBookOptionHint(oText, item, oIdx);
          const body = btns[oIdx]?.querySelector(".quiz-opt-body");
          if (hint && body) {
            const sub = document.createElement("span");
            sub.className = "opt-meaning-sub";
            sub.textContent = hint;
            body.appendChild(sub);
          }
        });

        saveState();
        updateBookStats();
        $("#bk-score").textContent = bkScore;
        const fb = $("#bk-feedback");
        fb.classList.remove("hidden");
        fb.innerHTML = `
          <strong>${ok ? "✅ 回答正确！" : `❌ 答错了，正解是 ${letters[item.ans]}`}</strong>
          <div style="margin-top:4px;font-size:0.88rem;color:var(--text-muted);">${item.exp}</div>
        `;
        $("#bk-next-wrap").classList.remove("hidden");
      });
      wrap.appendChild(btn);
    });
  }

  ["#bk-section", "#bk-filter"].forEach((sel) => {
    $(sel).addEventListener("change", () => initBookQuiz());
  });
  $("#bk-restart").addEventListener("click", () => initBookQuiz());
  $("#bk-again").addEventListener("click", () => initBookQuiz());
  $("#bk-retry-wrong").addEventListener("click", () => initBookQuiz(bkWrong));
  $("#bk-next-btn").addEventListener("click", () => {
    bkIdx += 1;
    renderBookQuestion();
  });
  $("#bk-prev-btn").addEventListener("click", () => {
    if (bkIdx > 0) {
      bkIdx -= 1;
      renderBookQuestion();
    }
  });

  // 9. Wordbook View
  function renderWordbook() {
    const q = $("#wb-search").value.trim().toLowerCase();
    const cat = $("#wb-category").value;
    const st = $("#wb-status").value;

    const filtered = VOCAB.filter((w) => {
      if (cat !== "all" && w.category !== cat) return false;
      const c = state.cards[w.id];
      const wordSt = getWordStatus(w);
      if (st === "unseen" && wordSt !== "unseen") return false;
      if (st === "learning" && wordSt !== "learning") return false;
      if (st === "mastered" && wordSt !== "mastered") return false;
      if (st === "mistakes" && !(c && c.mistake)) return false;
      if (st === "starred" && !(c && c.starred)) return false;

      if (q) {
        const hay = `${w.kanji} ${w.kana} ${w.romaji} ${w.meaning}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    $("#wb-count").textContent = `共 ${filtered.length} 词`;
    const tbody = $("#wb-tbody");
    tbody.innerHTML = "";

    filtered.slice(0, 300).forEach((w) => {
      const c = state.cards[w.id];
      const wordSt = getWordStatus(w);
      let badgeClass = "status-unseen";
      let badgeText = "未学习";
      if (c && c.mistake) {
        badgeClass = "status-mistake";
        badgeText = "错题";
      } else if (wordSt === "mastered") {
        badgeClass = "status-mastered";
        badgeText = "已掌握";
      } else if (wordSt === "learning") {
        badgeClass = "status-learning";
        badgeText = "学习中";
      }

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><button class="star-btn ${c && c.starred ? "starred" : ""}" style="font-size:1.1rem">${c && c.starred ? "★" : "☆"}</button></td>
        <td>
          <div class="word-cell-kanji">${w.kanji}</div>
          ${w.kanji !== w.kana ? `<div class="word-cell-kana">${w.kana}</div>` : ""}
        </td>
        <td style="color:var(--text-muted)">${w.romaji}</td>
        <td><span class="pos-badge">${w.pos}</span></td>
        <td>${w.meaning}${w.origin ? ` <span style="color:var(--text-muted);font-size:0.82rem;">(${w.origin})</span>` : ""}</td>
        <td>${w.category}</td>
        <td><span class="status-pill ${badgeClass}">${badgeText}</span></td>
        <td><button class="icon-btn-sm" title="朗读">🔊</button></td>
      `;

      tr.querySelector(".star-btn").addEventListener("click", (e) => {
        const card = getCard(w.id);
        card.starred = !card.starred;
        saveState();
        e.target.textContent = card.starred ? "★" : "☆";
        e.target.classList.toggle("starred", card.starred);
      });
      tr.querySelector(".icon-btn-sm").addEventListener("click", () => speak(w.kana));
      tbody.appendChild(tr);
    });
  }

  ["#wb-search", "#wb-category", "#wb-status"].forEach((sel) => {
    $(sel).addEventListener("input", renderWordbook);
    $(sel).addEventListener("change", renderWordbook);
  });

  // 10. Topbar Actions & Settings Modal
  $("#btn-theme-toggle").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    saveState();
    applyTheme();
  });

  $("#btn-speech-toggle").addEventListener("click", () => {
    state.autoSpeak = !state.autoSpeak;
    saveState();
    applyTheme();
  });

  $("#btn-settings").addEventListener("click", () => {
    $("#set-daily-goal").value = state.dailyGoal;
    $("#set-speech-rate").value = state.speechRate;
    $("#set-speech-rate-val").textContent = `${state.speechRate}x`;
    $("#settings-modal").classList.remove("hidden");
  });

  $("#modal-close").addEventListener("click", () => $("#settings-modal").classList.add("hidden"));
  $(".modal-backdrop").addEventListener("click", () => $("#settings-modal").classList.add("hidden"));

  $("#set-daily-goal").addEventListener("change", (e) => {
    state.dailyGoal = Math.max(5, Math.min(200, Number(e.target.value) || 30));
    saveState();
    renderDashboard();
  });

  $("#set-speech-rate").addEventListener("input", (e) => {
    state.speechRate = Number(e.target.value);
    $("#set-speech-rate-val").textContent = `${state.speechRate}x`;
    saveState();
  });

  $("#btn-export-data").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `jlpt-n5-progress-${todayStr()}.json`;
    a.click();
  });

  $("#btn-import-data").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const imported = JSON.parse(reader.result);
        state = { ...defaultState(), ...imported, cards: imported.cards || {} };
        saveState();
        applyTheme();
        renderDashboard();
        alert("学习记录导入成功！");
      } catch {
        alert("文件格式有误，导入失败。");
      }
    };
    reader.readAsText(file);
  });

  $("#btn-reset-data").addEventListener("click", () => {
    if (confirm("确定要清空所有学习记录和进度吗？此操作不可恢复。")) {
      state = defaultState();
      saveState();
      applyTheme();
      renderDashboard();
      $("#settings-modal").classList.add("hidden");
    }
  });

  // 11. Keyboard Shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA") return;

    const activeView = $(".view.active")?.id;
    if (activeView === "view-flashcard") {
      if (e.code === "Space") {
        e.preventDefault();
        flipFlashcard();
      } else if (e.key === "r" || e.key === "R") {
        if (fcQueue[fcIndex]) speak(fcQueue[fcIndex].kana);
      } else if (e.key === "s" || e.key === "S") {
        $("#fc-star-btn").click();
      } else if (fcFlipped && ["1", "2", "3", "4"].includes(e.key)) {
        rateFlashcard(Number(e.key));
      }
    } else if (activeView === "view-quiz" && !qzAnswered) {
      if (["1", "2", "3", "4"].includes(e.key)) {
        const idx = Number(e.key) - 1;
        const btn = $$("#qz-options .quiz-opt-btn")[idx];
        if (btn) btn.click();
      } else if (e.key === "r" || e.key === "R") {
        $("#qz-audio-btn").click();
      }
    }
  });

  // 12. Mini Floating Mode (?mini=1) & TTS Relay Mode (?tts=1)
  const URL_PARAMS = new URLSearchParams(window.location.search);
  const IS_MINI = URL_PARAMS.get("mini") === "1";
  const IS_TTS = URL_PARAMS.get("tts") === "1";

  function initTtsWorker() {
    document.title = "JLPT N5 TTS Worker";
    let lastSeq = -1;
    setInterval(async () => {
      try {
        const res = await fetch("/api/poll", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (lastSeq === -1) {
          lastSeq = data.seq;
          return;
        }
        if (data.seq > lastSeq) {
          lastSeq = data.seq;
          if (data.cmd === "speak" && data.text) {
            speak(data.text);
          }
        }
      } catch {}
    }, 150);
  }

  function initMiniWidget() {
    document.title = "JLPT N5 小窗";
    document.body.classList.add("is-mini");
    $("#mini-widget").classList.remove("hidden");

    let miniQueue = [];
    let miniIdx = 0;
    let miniRevealed = false;

    function loadMiniQueue() {
      const scope = $("#mini-scope").value;
      let pool = filterWords(scope, "all");
      if (pool.length === 0) pool = VOCAB;
      miniQueue = shuffle(pool);
      miniIdx = 0;
      renderMini();
    }

    function renderMini() {
      if (miniIdx >= miniQueue.length) {
        loadMiniQueue();
        return;
      }
      const w = miniQueue[miniIdx];
      const c = getCard(w.id);

      miniRevealed = false;
      $("#mini-star-btn").textContent = c.starred ? "★" : "☆";
      $("#mini-star-btn").classList.toggle("starred", c.starred);
      $("#mini-theme-btn").textContent = state.theme === "dark" ? "☀️" : "🌙";

      $("#mini-kanji").textContent = w.kana;
      $("#mini-pos").textContent = w.pos;
      $("#mini-kana").textContent = `${w.kanji}  [${w.romaji}]`;
      $("#mini-meaning").textContent = w.origin ? `${w.meaning} (${w.origin})` : w.meaning;
      $("#mini-example").textContent = w.exJp ? `${w.exJp}（${w.exCn}）` : "";
      $("#mini-answer").classList.add("hidden");
      $("#mini-hint-text").textContent = "按 、 键朗读并显示汉字与释义";
      speak(w.kana);
    }

    function stepForward() {
      const w = miniQueue[miniIdx];
      if (!w) return;
      if (!miniRevealed) {
        miniRevealed = true;
        $("#mini-answer").classList.remove("hidden");
        $("#mini-hint-text").textContent = "再按 、 键下一个 · R 重读";
        speak(w.kana);
      } else {
        recordDailyProgress();
        miniIdx += 1;
        renderMini();
      }
    }

    function stepBackward() {
      if (miniIdx > 0) {
        miniIdx -= 1;
        renderMini();
      }
    }

    $("#mini-card-area").addEventListener("click", stepForward);
    $("#mini-scope").addEventListener("change", loadMiniQueue);
    $("#mini-audio-btn").addEventListener("click", () => {
      if (miniQueue[miniIdx]) speak(miniQueue[miniIdx].kana);
    });
    $("#mini-star-btn").addEventListener("click", () => {
      const w = miniQueue[miniIdx];
      if (!w) return;
      const c = getCard(w.id);
      c.starred = !c.starred;
      saveState();
      $("#mini-star-btn").textContent = c.starred ? "★" : "☆";
      $("#mini-star-btn").classList.toggle("starred", c.starred);
    });
    $("#mini-theme-btn").addEventListener("click", () => {
      state.theme = state.theme === "dark" ? "light" : "dark";
      saveState();
      applyTheme();
      $("#mini-theme-btn").textContent = state.theme === "dark" ? "☀️" : "🌙";
    });

    document.addEventListener("keydown", (e) => {
      if (e.target.tagName === "SELECT") return;
      if (e.code === "Backslash" || e.key === "\\" || e.key === "、" || e.key === "ArrowRight" || e.code === "Space") {
        e.preventDefault();
        stepForward();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepBackward();
      } else if (e.code === "BracketRight" || e.key === "]" || e.key === "】" || e.key === "r" || e.key === "R") {
        if (miniQueue[miniIdx]) speak(miniQueue[miniIdx].kana);
      } else if (e.key === "s" || e.key === "S") {
        $("#mini-star-btn").click();
      }
    });

    loadMiniQueue();

    // Auto-play toggle (hands-free mode)
    let autoTimer = null;
    $("#mini-auto-btn").addEventListener("click", () => {
      if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
        $("#mini-auto-btn").textContent = "▶ 自动";
      } else {
        $("#mini-auto-btn").textContent = "⏸ 暂停";
        autoTimer = setInterval(() => {
          stepForward();
        }, 2800);
      }
    });

    // Poll global hotkey commands from local server (without stealing focus)
    if (window.location.protocol.startsWith("http")) {
      let lastSeq = -1;
      setInterval(async () => {
        try {
          const res = await fetch("/api/poll", { cache: "no-store" });
          if (!res.ok) return;
          const data = await res.json();
          if (lastSeq === -1) {
            lastSeq = data.seq;
            return;
          }
          if (data.seq > lastSeq) {
            lastSeq = data.seq;
            if (data.cmd === "next") stepForward();
            else if (data.cmd === "prev") stepBackward();
            else if (data.cmd === "speak" && miniQueue[miniIdx]) speak(miniQueue[miniIdx].kana);
          }
        } catch {}
      }, 220);
    }
  }

  $("#btn-pip-mini").addEventListener("click", async () => {
    if ("documentPictureInPicture" in window) {
      try {
        const pipWin = await window.documentPictureInPicture.requestWindow({
          width: 340,
          height: 220
        });
        pipWin.document.body.style.margin = "0";
        pipWin.document.body.style.overflow = "hidden";
        const iframe = pipWin.document.createElement("iframe");
        iframe.src = `${window.location.pathname}?mini=1`;
        iframe.style.width = "100%";
        iframe.style.height = "100vh";
        iframe.style.border = "none";
        pipWin.document.body.appendChild(iframe);
        pipWin.addEventListener("pagehide", () => {
          state = loadState();
          renderDashboard();
        });
        return;
      } catch (err) {
        console.warn("PiP failed, falling back to popup:", err);
      }
    }
    const left = Math.max(0, window.screen.availWidth - 360);
    window.open(`${window.location.pathname}?mini=1`, "n5_mini_vocab", `width=340,height=220,left=${left},top=20,resizable=yes`);
  });

  // 11. Number Listening Drill
  const N5_NUMBERS = window.N5_NUMBERS || [];
  let numQueue = [];
  let numIdx = 0;
  let numCurrent = null;
  let numAnswered = false;
  let numRight = 0;
  let numTotal = 0;
  let numStreak = 0;
  let numSlowMode = false;

  function shuffleArr(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function updateNumStats() {
    const el = $("#num-stats");
    if (!el) return;
    const mistakeCnt = Object.keys(state.numberMistakes || {}).length;
    el.textContent = `正确 ${numRight} / ${numTotal} · 连对 ${numStreak}${mistakeCnt ? ` · 错题 ${mistakeCnt}` : ""}`;
  }

  function speakNumber(item) {
    if (!item) return;
    const savedRate = state.speechRate;
    state.speechRate = numSlowMode ? 0.75 : 1.0;
    speak(item.kana, "num", () => {
      state.speechRate = savedRate;
    });
    // Restore immediately after AudioContext starts or fallback queues
    setTimeout(() => { state.speechRate = savedRate; }, 80);
  }

  function prefetchNextNumbers() {
    if (!window.location.protocol.startsWith("http")) return;
    for (let k = 0; k < 5; k++) {
      const it = numQueue[(numIdx + k) % Math.max(numQueue.length, 1)];
      if (it && NUM_AUDIO_MAP[it.kana] && !decodedAudioCache.has(`num:${it.kana}`) && !pendingAudioLoads.has(`num:${it.kana}`)) {
        loadAudioBuffer(it.kana, "num");
      }
    }
  }

  function buildNumberQueue() {
    const cat = $("#num-cat")?.value || "all";
    let pool = N5_NUMBERS;
    if (cat === "mistakes") {
      const m = state.numberMistakes || {};
      pool = N5_NUMBERS.filter((x) => m[x.id]);
      if (pool.length === 0) {
        pool = N5_NUMBERS;
        if ($("#num-cat")) $("#num-cat").value = "all";
      }
    } else if (cat !== "all") {
      pool = N5_NUMBERS.filter((x) => x.cat === cat);
    }
    numQueue = shuffleArr(pool);
    numIdx = 0;
  }

  function initNumberDrill() {
    if (!N5_NUMBERS.length) return;
    buildNumberQueue();
    renderNumberQuestion(false);
  }

  function renderNumberQuestion(autoPlay = true) {
    if (!numQueue.length) buildNumberQueue();
    if (numIdx >= numQueue.length) {
      buildNumberQueue();
    }
    numCurrent = numQueue[numIdx];
    numAnswered = false;
    prefetchNextNumbers();

    const mode = $("#num-mode")?.value || "type";
    $("#num-cat-badge").textContent = numCurrent.catLabel;
    $("#num-hint-unit").textContent = numCurrent.unit
      ? `听音作答（单位：${numCurrent.unit}）`
      : "听音填写阿拉伯数字";

    const fb = $("#num-feedback");
    fb.classList.add("hidden");
    fb.classList.remove("is-ok", "is-wrong");
    $("#num-skip-row").classList.remove("hidden");

    const typeArea = $("#num-type-area");
    const choiceArea = $("#num-choice-area");
    if (mode === "type") {
      typeArea.classList.remove("hidden");
      choiceArea.classList.add("hidden");
      const inp = $("#num-input");
      inp.value = "";
      inp.disabled = false;
      inp.placeholder = numCurrent.cat === "time" ? "输入数字，如 730 或 7:30" : "输入阿拉伯数字";
      $("#num-input-unit").textContent = numCurrent.unit || "";
      $("#num-submit-btn").disabled = false;
      setTimeout(() => inp.focus(), 60);
    } else {
      typeArea.classList.add("hidden");
      choiceArea.classList.remove("hidden");
      const sameCat = N5_NUMBERS.filter((x) => x.cat === numCurrent.cat && x.id !== numCurrent.id);
      const distractors = shuffleArr(sameCat).slice(0, 3);
      const opts = shuffleArr([numCurrent, ...distractors]);
      choiceArea.innerHTML = "";
      opts.forEach((opt) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "quiz-opt";
        btn.textContent = opt.display;
        btn.addEventListener("click", () => {
          if (numAnswered) return;
          const isOk = opt.id === numCurrent.id;
          btn.classList.add(isOk ? "correct" : "wrong");
          if (!isOk) {
            [...choiceArea.children].forEach((b) => {
              if (b.textContent === numCurrent.display) b.classList.add("correct");
            });
          }
          finishNumberAnswer(isOk);
        });
        choiceArea.appendChild(btn);
      });
    }

    updateNumStats();
    if (autoPlay) {
      speakNumber(numCurrent);
    }
  }

  function normalizeNumInput(raw) {
    return (raw || "")
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[^\d]/g, "")
      .replace(/^0+(\d)/, "$1");
  }

  function finishNumberAnswer(isOk, revealed = false) {
    numAnswered = true;
    numTotal += 1;
    if (!state.numberMistakes) state.numberMistakes = {};

    if (isOk) {
      numRight += 1;
      numStreak += 1;
      delete state.numberMistakes[numCurrent.id];
    } else {
      numStreak = 0;
      state.numberMistakes[numCurrent.id] = true;
    }
    saveState();
    updateNumStats();

    const inp = $("#num-input");
    if (inp) inp.disabled = true;
    if ($("#num-submit-btn")) $("#num-submit-btn").disabled = true;
    $("#num-skip-row").classList.add("hidden");

    const fb = $("#num-feedback");
    fb.classList.remove("hidden", "is-ok", "is-wrong");
    fb.classList.add(isOk ? "is-ok" : "is-wrong");
    $("#num-fb-status").textContent = isOk ? "✅ 听对了！" : (revealed ? "👀 答案揭晓（已加入数字错题）" : "❌ 听错了（已加入数字错题）");
    $("#num-fb-display").textContent = numCurrent.display;
    $("#num-fb-kana").textContent = numCurrent.kana;
    $("#num-fb-breakdown").textContent = `💡 拆解：${numCurrent.breakdown}`;
  }

  if ($("#num-play-btn")) {
    $("#num-play-btn").addEventListener("click", () => speakNumber(numCurrent));
    $("#num-replay-btn").addEventListener("click", () => speakNumber(numCurrent));
    $("#num-next-btn").addEventListener("click", () => {
      numIdx += 1;
      renderNumberQuestion(true);
    });
    $("#num-reveal-btn").addEventListener("click", () => {
      if (!numAnswered && numCurrent) finishNumberAnswer(false, true);
    });
    $("#num-submit-btn").addEventListener("click", () => {
      if (numAnswered || !numCurrent) return;
      const val = normalizeNumInput($("#num-input").value);
      if (!val) {
        speakNumber(numCurrent);
        return;
      }
      const target = normalizeNumInput(numCurrent.answer);
      finishNumberAnswer(val === target);
    });
    $("#num-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (numAnswered) {
          $("#num-next-btn").click();
        } else {
          $("#num-submit-btn").click();
        }
      }
    });
    $("#num-cat").addEventListener("change", () => {
      buildNumberQueue();
      renderNumberQuestion(true);
    });
    $("#num-mode").addEventListener("change", () => {
      renderNumberQuestion(false);
    });
    $("#num-speed-btn").addEventListener("click", (e) => {
      numSlowMode = !numSlowMode;
      e.target.textContent = numSlowMode ? "🐢 语速: 慢速 0.75x" : "🐢 语速: 正常";
      e.target.classList.toggle("btn-primary", numSlowMode);
      speakNumber(numCurrent);
    });
    $("#num-cheat-btn").addEventListener("click", () => {
      $("#num-cheat-card").classList.toggle("hidden");
    });
  }

  // Register PWA Service Worker (for iOS offline support)
  if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  // Init
  applyTheme();
  if (IS_TTS) {
    initTtsWorker();
  } else if (IS_MINI) {
    initMiniWidget();
  } else {
    populateCategorySelects();
    populateGrammarCategories();
    populateBookSections();
    renderDashboard();
    if (window.innerWidth <= 768) {
      switchView("quick");
    }
  }
})();
