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
      mistakes: {}, // key -> { type: "flash"|"listen", deck?: string, itemId: string, count: number }
      ear: {
        cat: "all",
        idx: 0,
        qRepeats: 2,
        aRepeats: 2,
        speakZh: true,
        pauseMs: 1500,
        loopMode: "seq"
      }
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
      const parsedEar = parsed.ear && typeof parsed.ear === "object" ? parsed.ear : {};
      return {
        rate: Number(parsed.rate) || 0.9,
        streak,
        lastDate: t,
        todayCount,
        mistakes: parsed.mistakes && typeof parsed.mistakes === "object" ? parsed.mistakes : {},
        ear: {
          cat: parsedEar.cat || "all",
          idx: Number(parsedEar.idx) || 0,
          qRepeats: parsedEar.qRepeats !== undefined ? Number(parsedEar.qRepeats) : 2,
          aRepeats: Number(parsedEar.aRepeats) || 2,
          speakZh: parsedEar.speakZh !== undefined ? Boolean(parsedEar.speakZh) : true,
          pauseMs: Number(parsedEar.pauseMs) || 1500,
          loopMode: parsedEar.loopMode || "seq"
        }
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

  // --- Lock-Screen-Safe Studio MP3 Audio Engine ---
  if ("audioSession" in navigator) {
    try { navigator.audioSession.type = "playback"; } catch {}
  }

  function makeSilenceWavUrl(durationMs) {
    const sampleRate = 16000;
    const numSamples = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
    const dataSize = numSamples * 2;
    const buf = new ArrayBuffer(44 + dataSize);
    const v = new DataView(buf);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    v.setUint32(4, 36 + dataSize, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    writeStr(36, "data");
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    v.setUint32(40, dataSize, true);
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  }

  const SILENCE_URLS = {
    60: makeSilenceWavUrl(60),
    600: makeSilenceWavUrl(600),
    800: makeSilenceWavUrl(800),
    1500: makeSilenceWavUrl(1500),
    2500: makeSilenceWavUrl(2500)
  };

  function getSilenceUrl(ms) {
    return SILENCE_URLS[ms] || (SILENCE_URLS[ms] = makeSilenceWavUrl(ms));
  }

  // Persistent DOM <audio> keeps iOS/Android playback alive when screen locks or switching apps
  const mainAudio = document.createElement("audio");
  mainAudio.preload = "auto";
  mainAudio.setAttribute("playsinline", "");
  mainAudio.setAttribute("webkit-playsinline", "");
  mainAudio.style.display = "none";
  document.body.appendChild(mainAudio);

  const AUDIO_MAP = window.INTERVIEW_AUDIO_MAP || {};
  const EAR_AUDIO_MAP = window.EAR_AUDIO_MAP || {};
  const PACK_SPECS = {
    main: { map: AUDIO_MAP, url: "./audio-pack.bin?v=2", fullPromise: null },
    ear: { map: EAR_AUDIO_MAP, url: "./ear-pack.bin?v=3", fullPromise: null }
  };
  const blobUrlCache = new Map();
  const pendingSliceLoads = new Map();
  let activePlayToken = 0;
  let audioWatchdog = null;
  let earStopHook = null;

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

  function getPackSpecForKey(key) {
    if (key && /^(eq|ez|ea):/.test(key)) return PACK_SPECS.ear;
    return PACK_SPECS.main;
  }

  function loadAudioSliceUrl(key) {
    const spec = getPackSpecForKey(key);
    const entry = spec.map[key];
    if (!entry || !window.location.protocol.startsWith("http")) return Promise.resolve(null);
    if (blobUrlCache.has(key)) return Promise.resolve(blobUrlCache.get(key));
    if (pendingSliceLoads.has(key)) return pendingSliceLoads.get(key);

    const [offset, length] = entry;
    const end = offset + length - 1;
    const p = (spec.fullPromise
      ? spec.fullPromise.then((buf) => buf.slice(offset, offset + length))
      : fetch(spec.url, { headers: { Range: `bytes=${offset}-${end}` } }).then(async (res) => {
          if (res.status === 206) {
            return await res.arrayBuffer();
          }
          if (res.ok) {
            const fullBuf = await res.arrayBuffer();
            spec.fullPromise = Promise.resolve(fullBuf);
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
    const spec = getPackSpecForKey(key);
    if (key && spec.map[key] && !blobUrlCache.has(key)) {
      loadAudioSliceUrl(key);
    }
  }

  function clearWatchdog() {
    if (audioWatchdog) {
      clearTimeout(audioWatchdog);
      audioWatchdog = null;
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

  function stopPlayback(fromEar) {
    activePlayToken += 1;
    clearWatchdog();
    if (!fromEar && earStopHook) earStopHook();
    mainAudio.onended = null;
    mainAudio.onerror = null;
    try {
      mainAudio.pause();
      mainAudio.currentTime = 0;
    } catch (_) {}
    if ("speechSynthesis" in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
  }

  function playUrlOnce(url, rate, token, onComplete) {
    if (activePlayToken !== token) return;
    if ("audioSession" in navigator) {
      try { navigator.audioSession.type = "playback"; } catch {}
    }
    clearWatchdog();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      mainAudio.onended = null;
      mainAudio.onerror = null;
      if (activePlayToken === token && onComplete) onComplete(ok);
    };

    const applyRate = () => {
      try {
        mainAudio.defaultPlaybackRate = rate;
        mainAudio.playbackRate = rate;
      } catch {}
    };

    mainAudio.onended = () => finish(true);
    mainAudio.onerror = () => finish(false);
    audioWatchdog = setTimeout(() => finish(true), 18000);

    try {
      applyRate();
      mainAudio.src = url;
      applyRate();
      const pr = mainAudio.play();
      if (pr && typeof pr.then === "function") {
        pr.then(applyRate).catch(() => finish(false));
      }
    } catch (_) {
      finish(false);
    }
  }

  function playAudioKey(audioKey, fallbackText, rateOverride) {
    stopPlayback(false);
    const myToken = activePlayToken;
    const rate = rateOverride || state.rate || 0.9;
    const spec = getPackSpecForKey(audioKey);

    if (!audioKey || !spec.map[audioKey] || !window.location.protocol.startsWith("http")) {
      speakFallbackTTS(fallbackText, rate);
      return;
    }

    const run = (blobUrl) => {
      if (activePlayToken !== myToken) return;
      if (!blobUrl) {
        speakFallbackTTS(fallbackText, rate);
        return;
      }
      playUrlOnce(blobUrl, rate, myToken, (ok) => {
        if (!ok && activePlayToken === myToken) speakFallbackTTS(fallbackText, rate);
      });
    };

    const cached = blobUrlCache.get(audioKey);
    if (cached) run(cached);
    else loadAudioSliceUrl(audioKey).then(run);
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
  // TAB 0: LOCK-SCREEN CONTINUOUS Q&A EAR TRAINER
  // =========================================================
  let earList = [];
  let earPlaying = false;
  let earSteps = [];
  let earStepIdx = 0;

  earStopHook = () => {
    if (earPlaying) {
      earPlaying = false;
      updateEarControlsUI("⏸ 已暂停");
      if ("mediaSession" in navigator) {
        try { navigator.mediaSession.playbackState = "paused"; } catch {}
      }
    }
  };

  function getFilteredEarList(cat) {
    const items = window.EAR_ITEMS || [];
    if (!cat || cat === "all") return items;
    return items.filter((it) => it.cat === cat);
  }

  function renderEarCategoryChips() {
    const wrap = document.getElementById("earCatChips");
    const cats = window.EAR_CATEGORIES || [];
    wrap.innerHTML = cats
      .map((c) => `<button class="chip ${c.id === state.ear.cat ? "active" : ""}" data-ecat="${escapeHtml(c.id)}" type="button">${escapeHtml(c.label)}</button>`)
      .join("");
    wrap.querySelectorAll(".chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.ear.cat = btn.dataset.ecat;
        state.ear.idx = 0;
        saveState();
        earList = getFilteredEarList(state.ear.cat);
        renderEarCategoryChips();
        renderEarView();
        if (earPlaying) startEarPlaybackFromCurrent();
      });
    });
  }

  function prefetchEarUpcoming() {
    for (let k = 0; k < 3 && earList.length > 0; k++) {
      const it = earList[(state.ear.idx + k) % earList.length];
      if (!it) continue;
      prefetchAudioKey(`eq:${it.id}`);
      prefetchAudioKey(`ez:${it.id}`);
      prefetchAudioKey(`ea:${it.id}`);
    }
  }

  function updateEarMediaSession(item) {
    if (!("mediaSession" in navigator) || !item) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${item.q_jp}`,
        artist: `${item.q_zh} → ${item.a_zh}`,
        album: "东川 N5 面试磨耳朵"
      });
      navigator.mediaSession.playbackState = earPlaying ? "playing" : "paused";
    } catch {}
  }

  function updateEarControlsUI(phaseLabel) {
    const card = document.getElementById("earPlayerCard");
    card.classList.toggle("ear-playing", earPlaying);
    document.getElementById("earPhasePill").textContent = phaseLabel || (earPlaying ? "🔊 连播中" : "⏸ 待播放 · 真人双语磨耳朵");
    const tbtn = document.getElementById("earToggleBtn");
    tbtn.textContent = earPlaying ? "⏸ 暂停磨耳朵" : "▶ 开始连播磨耳朵";
    tbtn.classList.toggle("btn-amber", earPlaying);
    tbtn.classList.toggle("btn-primary", !earPlaying);
  }

  function renderEarView() {
    earList = getFilteredEarList(state.ear.cat);
    if (!earList.length) return;
    if (state.ear.idx >= earList.length || state.ear.idx < 0) state.ear.idx = 0;
    const item = earList[state.ear.idx];

    document.getElementById("earCounter").textContent = `${state.ear.idx + 1} / ${earList.length}`;
    document.getElementById("earListCount").textContent = `${earList.length} 题`;
    document.getElementById("earQRuby").innerHTML = renderRuby(item.q_ruby);
    document.getElementById("earQZh").textContent = item.q_zh;
    document.getElementById("earARuby").innerHTML = renderRuby(item.a_jp);
    document.getElementById("earAZh").textContent = item.a_zh;
    document.getElementById("earNote").textContent = item.note ? `💡 ${item.note}` : "";

    const trackListEl = document.getElementById("earTrackList");
    trackListEl.innerHTML = earList
      .map((it, idx) => `
        <div class="ear-track-item ${idx === state.ear.idx ? "active" : ""}" data-eidx="${idx}">
          <span class="ear-track-num">#${idx + 1}</span>
          <div class="ear-track-main">
            <div class="ear-track-q">${escapeHtml(it.q_jp)}</div>
            <div class="ear-track-zh">${escapeHtml(it.q_zh)} → ${escapeHtml(it.a_zh)}</div>
          </div>
        </div>
      `)
      .join("");
    trackListEl.querySelectorAll(".ear-track-item").forEach((row) => {
      row.addEventListener("click", () => {
        state.ear.idx = Number(row.dataset.eidx) || 0;
        saveState();
        renderEarView();
        startEarPlaybackFromCurrent();
      });
    });

    updateEarControlsUI();
    updateEarMediaSession(item);
    prefetchEarUpcoming();
  }

  function buildEarItemSteps(item) {
    const steps = [];
    const qRep = Math.max(0, Number(state.ear.qRepeats) || 0);
    const aRep = Math.max(1, Number(state.ear.aRepeats) || 2);
    const pauseMs = Number(state.ear.pauseMs) || 1500;

    for (let i = 1; i <= qRep; i++) {
      steps.push({ kind: "audio", key: `eq:${item.id}`, rate: state.rate, label: `🗣️ 问题日语 (${i}/${qRep})` });
      if (i < qRep || state.ear.speakZh) {
        steps.push({ kind: "silence", ms: 600, label: `🗣️ 问题日语 (${i}/${qRep})` });
      }
    }
    if (state.ear.speakZh) {
      steps.push({ kind: "audio", key: `ez:${item.id}`, rate: 1.0, label: "🇨🇳 中文提示（思考作答）" });
      steps.push({ kind: "silence", ms: pauseMs, label: "⏸️ 开口试答时间..." });
    } else if (qRep > 0) {
      steps.push({ kind: "silence", ms: pauseMs, label: "⏸️ 开口试答时间..." });
    }

    for (let j = 1; j <= aRep; j++) {
      steps.push({ kind: "audio", key: `ea:${item.id}`, rate: state.rate, label: `💬 标准回答 (${j}/${aRep})` });
      steps.push({
        kind: "silence",
        ms: j < aRep ? 600 : 1500,
        label: j < aRep ? `💬 标准回答 (${j}/${aRep})` : "⏭ 准备下一题..."
      });
    }
    return steps;
  }

  function advanceToNextEarItem(dir) {
    if (!earList.length) return;
    if (state.ear.loopMode === "single") {
      // keep same index
    } else if (state.ear.loopMode === "shuffle" && earList.length > 1) {
      let nextIdx = state.ear.idx;
      while (nextIdx === state.ear.idx) {
        nextIdx = Math.floor(Math.random() * earList.length);
      }
      state.ear.idx = nextIdx;
    } else {
      state.ear.idx = (state.ear.idx + (dir || 1) + earList.length) % earList.length;
    }
    saveState();
    renderEarView();
    if (earPlaying) {
      earSteps = buildEarItemSteps(earList[state.ear.idx]);
      earStepIdx = 0;
      runNextEarStep(activePlayToken);
    }
  }

  function runNextEarStep(myToken) {
    if (!earPlaying || activePlayToken !== myToken) return;
    if (earStepIdx >= earSteps.length) {
      bumpPracticeCount();
      advanceToNextEarItem(1);
      return;
    }

    const st = earSteps[earStepIdx];
    earStepIdx += 1;
    updateEarControlsUI(st.label);

    if (st.kind === "silence") {
      playUrlOnce(getSilenceUrl(st.ms), 1.0, myToken, () => {
        if (earPlaying && activePlayToken === myToken) runNextEarStep(myToken);
      });
      return;
    }

    const cached = blobUrlCache.get(st.key);
    if (cached) {
      playUrlOnce(cached, st.rate || 0.9, myToken, () => {
        if (earPlaying && activePlayToken === myToken) runNextEarStep(myToken);
      });
    } else {
      loadAudioSliceUrl(st.key).then((url) => {
        if (!earPlaying || activePlayToken !== myToken) return;
        if (url) {
          playUrlOnce(url, st.rate || 0.9, myToken, () => {
            if (earPlaying && activePlayToken === myToken) runNextEarStep(myToken);
          });
        } else {
          // Graceful step skip if single slice fails offline
          runNextEarStep(myToken);
        }
      });
    }
  }

  function startEarPlaybackFromCurrent() {
    earList = getFilteredEarList(state.ear.cat);
    if (!earList.length) return;
    stopPlayback(true);
    earPlaying = true;
    const item = earList[state.ear.idx];
    earSteps = buildEarItemSteps(item);
    earStepIdx = 0;
    const myToken = activePlayToken;
    updateEarControlsUI("🔊 正在准备连续播放...");
    updateEarMediaSession(item);
    prefetchEarUpcoming();

    // Synchronously unlock persistent <audio> inside the user gesture before async fetch
    playUrlOnce(getSilenceUrl(60), 1.0, myToken, () => {
      if (earPlaying && activePlayToken === myToken) runNextEarStep(myToken);
    });
  }

  function toggleEarPlayback() {
    if (earPlaying) {
      stopPlayback(false);
    } else {
      startEarPlaybackFromCurrent();
    }
  }

  document.getElementById("earToggleBtn").addEventListener("click", toggleEarPlayback);
  document.getElementById("earPrevBtn").addEventListener("click", () => {
    if (!earList.length) return;
    const wasPlaying = earPlaying;
    stopPlayback(true);
    state.ear.idx = (state.ear.idx - 1 + earList.length) % earList.length;
    saveState();
    earPlaying = wasPlaying;
    renderEarView();
    if (wasPlaying) startEarPlaybackFromCurrent();
  });
  document.getElementById("earNextBtn").addEventListener("click", () => {
    if (!earList.length) return;
    const wasPlaying = earPlaying;
    stopPlayback(true);
    state.ear.idx = (state.ear.idx + 1) % earList.length;
    saveState();
    earPlaying = wasPlaying;
    renderEarView();
    if (wasPlaying) startEarPlaybackFromCurrent();
  });

  function bindEarSettingPills(containerId, key, parseFn) {
    const wrap = document.getElementById(containerId);
    const syncActive = () => {
      const cur = String(parseFn ? (state.ear[key] ? 1 : 0) : state.ear[key]);
      wrap.querySelectorAll(".mini-pill").forEach((p) =>
        p.classList.toggle("active", p.dataset.val === cur)
      );
    };
    syncActive();
    wrap.querySelectorAll(".mini-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        state.ear[key] = parseFn ? parseFn(pill.dataset.val) : pill.dataset.val;
        saveState();
        syncActive();
      });
    });
  }

  bindEarSettingPills("earQRepPills", "qRepeats", null);
  bindEarSettingPills("earARepPills", "aRepeats", null);
  bindEarSettingPills("earZhPills", "speakZh", (v) => v === "1");
  bindEarSettingPills("earPausePills", "pauseMs", null);
  bindEarSettingPills("earLoopPills", "loopMode", null);
  // Normalize numeric settings cleanly
  state.ear.qRepeats = Number(state.ear.qRepeats);
  state.ear.aRepeats = Number(state.ear.aRepeats) || 2;
  state.ear.pauseMs = Number(state.ear.pauseMs) || 1500;

  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.setActionHandler("play", () => {
        if (!earPlaying) startEarPlaybackFromCurrent();
      });
      navigator.mediaSession.setActionHandler("pause", () => stopPlayback(false));
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        document.getElementById("earPrevBtn").click();
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        document.getElementById("earNextBtn").click();
      });
    } catch {}
  }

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
  renderEarCategoryChips();
  renderEarView();
  renderDeckChips();
  renderFlashCard();
  stopFlashTimer(); // flash tab starts hidden; timer runs only when user opens 闪卡
  renderListenCard();
})();
