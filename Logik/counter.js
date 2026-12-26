import { db, auth, ref, push, get, update, onValue } from "./config.js";
import { currentUser } from "./auth.js";

// ---Variablen für das Dart-Spiel---
let dartGame = {};
let dartGameHistory = null;
let selectedPlayers = [];
let editingPlayerIndex = null;
let currentUserData = null;
let matchEnded = false;

// --- SETUP-EINSTELLUNGEN ---
const LEGS_PER_SET = 3; // Darts-WM-Regel: 3 Legs = 1 Satz
let selectedLengthMode = "firstto"; // "firstto" oder "bestof"
let selectedLengthUnit = "legs"; // "legs" oder "sets"
let selectedLegsCount = 3;
let selectedOutMode = "double"; // "double" oder "single"

// --- DARTBOT KONFIGURATION (Stufe 1 bis 10) ---
const DARTBOT_LEVELS = {
  1: { avg: 25, spread: 14, label: "Einsteiger", checkoutChance: 0.14 },
  2: { avg: 32, spread: 15, label: "Anfänger", checkoutChance: 0.18 },
  3: { avg: 40, spread: 16, label: "Freizeitspieler", checkoutChance: 0.24 },
  4: { avg: 48, spread: 17, label: "Hobbyspieler", checkoutChance: 0.3 },
  5: { avg: 55, spread: 18, label: "Fortgeschritten", checkoutChance: 0.36 },
  6: { avg: 63, spread: 18, label: "Liga-Spieler", checkoutChance: 0.42 },
  7: { avg: 72, spread: 19, label: "Starker Spieler", checkoutChance: 0.48 },
  8: { avg: 82, spread: 20, label: "Halb-Profi", checkoutChance: 0.56 },
  9: { avg: 93, spread: 20, label: "Profi", checkoutChance: 0.64 },
  10: { avg: 105, spread: 22, label: "Weltklasse", checkoutChance: 0.72 },
};

let dartBotEnabled = false;
let dartBotLevel = 5;
let botTurnTimeout = null;

// --- PRO AUDIO-CALLER (Web Audio API + Keep-Alive + sicherer Fallback) ---
const SOUND_BASE_PATH = "sounds/";
let audioCtx = null;
const audioBufferCache = new Map();
let audioQueue = [];
let isPlayingQueue = false;
let currentSource = null;
let onQueueComplete = null;
let queueDelayTimeout = null;
let keepAliveInterval = null;
let fallbackAudioEl = new Audio();
fallbackAudioEl.preload = "auto";

function unlockAudioContext() {
  try {
    if (!audioCtx) {
      const AudioContextClass =
        window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        audioCtx = new AudioContextClass();
      }
    }
    if (!audioCtx) return;

    const buffer = audioCtx.createBuffer(1, 1, 22050);
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(audioCtx.destination);
    source.start(0);

    if (audioCtx.state === "suspended" || audioCtx.state === "interrupted") {
      audioCtx.resume().catch(() => {});
    }
  } catch (e) {
    console.warn("AudioContext Unlock Fehler:", e);
  }
}

function startAudioKeepAlive() {
  if (keepAliveInterval) return;
  keepAliveInterval = setInterval(() => {
    if (matchEnded || !audioCtx) return;
    try {
      if (audioCtx.state === "suspended" || audioCtx.state === "interrupted") {
        audioCtx.resume().catch(() => {});
      }
      const buffer = audioCtx.createBuffer(1, 1, 22050);
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(audioCtx.destination);
      source.start(0);
    } catch {}
  }, 4000);
}

function stopAudioKeepAlive() {
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
  }
}

async function loadSoundBuffer(filename) {
  if (audioBufferCache.has(filename)) {
    return audioBufferCache.get(filename);
  }
  const response = await fetch(`${SOUND_BASE_PATH}${filename}`);
  if (!response.ok) throw new Error(`HTTP ${response.status} für ${filename}`);
  const arrayBuffer = await response.arrayBuffer();
  const decoded = await audioCtx.decodeAudioData(arrayBuffer);
  audioBufferCache.set(filename, decoded);
  return decoded;
}

function stopCaller() {
  audioQueue = [];
  isPlayingQueue = false;
  onQueueComplete = null;
  if (queueDelayTimeout) {
    clearTimeout(queueDelayTimeout);
    queueDelayTimeout = null;
  }
  if (currentSource) {
    try {
      currentSource.onended = null;
      currentSource.stop();
    } catch {}
    currentSource = null;
  }
  fallbackAudioEl.onended = null;
  fallbackAudioEl.onerror = null;
  fallbackAudioEl.pause();
  fallbackAudioEl.currentTime = 0;
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

async function playNextInQueue() {
  if (audioQueue.length === 0) {
    isPlayingQueue = false;
    const cb = onQueueComplete;
    onQueueComplete = null;
    if (typeof cb === "function") {
      cb();
    }
    return;
  }

  isPlayingQueue = true;
  const item = audioQueue.shift();

  if (item.delayMs) {
    queueDelayTimeout = setTimeout(() => {
      queueDelayTimeout = null;
      playNextInQueue();
    }, item.delayMs);
    return;
  }

  try {
    if (!audioCtx) {
      const AudioContextClass =
        window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) audioCtx = new AudioContextClass();
    }
    if (
      audioCtx &&
      (audioCtx.state === "suspended" || audioCtx.state === "interrupted")
    ) {
      await audioCtx.resume();
    }
    if (!audioCtx || audioCtx.state !== "running") {
      throw new Error("AudioContext nicht running: " + audioCtx?.state);
    }

    const buffer = await loadSoundBuffer(item.file);
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(audioCtx.destination);
    currentSource = source;

    source.onended = () => {
      currentSource = null;
      playNextInQueue();
    };
    source.start(0);
  } catch (err) {
    console.warn("WebAudio fehlgeschlagen, nutze HTML5 Audio:", item.file, err);
    currentSource = null;
    fallbackAudioEl.onended = () => playNextInQueue();
    fallbackAudioEl.onerror = () => {
      if (item.fallbackText) {
        speakFallback(item.fallbackText, playNextInQueue);
      } else {
        playNextInQueue();
      }
    };
    fallbackAudioEl.src = `${SOUND_BASE_PATH}${item.file}`;
    fallbackAudioEl.play().catch(() => {
      if (item.fallbackText) {
        speakFallback(item.fallbackText, playNextInQueue);
      } else {
        playNextInQueue();
      }
    });
  }
}

function enqueueCaller(items, interrupt = true, afterDone = null) {
  if (interrupt) {
    stopCaller();
  }
  if (typeof afterDone === "function") {
    const prevCb = onQueueComplete;
    onQueueComplete = prevCb
      ? () => {
          prevCb();
          afterDone();
        }
      : afterDone;
  }
  audioQueue.push(...items);
  if (!isPlayingQueue) {
    playNextInQueue();
  }
}

// Fallback über Browser-Sprachausgabe (nur falls eine MP3 fehlt oder blockiert wird)
function speakFallback(text, onDone) {
  if (!("speechSynthesis" in window) || !text) {
    if (onDone) onDone();
    return;
  }
  try {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "en-GB";
    utterance.rate = 0.88;
    utterance.pitch = 0.72;
    utterance.onend = () => onDone && onDone();
    utterance.onerror = () => onDone && onDone();
    window.speechSynthesis.speak(utterance);
  } catch {
    if (onDone) onDone();
  }
}

function isCheckableFinish(score) {
  if (dartGame.outMode === "single") {
    return score >= 1 && score <= 180;
  }
  return score >= 2 && score <= 170 && !bogeys.includes(score);
}

function announceScoreAndNext(
  scoredPoints,
  isBust,
  nextPlayer,
  afterDone = null,
) {
  const queue = [];

  if (isBust) {
    queue.push({ file: "no_score.mp3", fallbackText: "No score." });
  } else {
    queue.push({
      file: `${scoredPoints}.mp3`,
      fallbackText:
        scoredPoints === 180 ? "One hundred and eighty!" : `${scoredPoints}.`,
    });
  }

  if (nextPlayer && isCheckableFinish(nextPlayer.score)) {
    queue.push({ delayMs: 250 });
    queue.push({
      file: "you_require.mp3",
      fallbackText: "You require",
    });
    queue.push({
      file: `${nextPlayer.score}.mp3`,
      fallbackText: `${nextPlayer.score}.`,
    });
  }

  enqueueCaller(queue, true, afterDone);
}

window.toggleDartBot = (forcedState) => {
  const checkbox = document.getElementById("dartbot-toggle");
  const nextState =
    typeof forcedState === "boolean" ? forcedState : !dartBotEnabled;

  if (nextState && !dartBotEnabled && selectedPlayers.length >= 4) {
    if (checkbox) checkbox.checked = false;
    alert("Maximal 4 Spieler inklusive DartBot möglich.");
    return;
  }

  dartBotEnabled = nextState;
  if (checkbox) checkbox.checked = dartBotEnabled;

  const menu = document.getElementById("dartbot-menu");
  const panel = document.getElementById("dartbot-panel");
  if (menu) menu.style.display = dartBotEnabled ? "block" : "none";
  if (panel) panel.classList.toggle("is-active", dartBotEnabled);

  updateDartBotUI();
  renderPlayerChips();
};

window.updateDartBotLevel = (val) => {
  dartBotLevel = Math.max(1, Math.min(10, parseInt(val, 10) || 5));
  updateDartBotUI();
  renderPlayerChips();
};

function updateDartBotUI() {
  const cfg = DARTBOT_LEVELS[dartBotLevel];
  const badge = document.getElementById("dartbot-level-badge");
  const avgEl = document.getElementById("dartbot-avg-display");
  const tierEl = document.getElementById("dartbot-tier-label");
  const statusEl = document.getElementById("dartbot-status-text");

  if (badge) badge.innerText = `Stufe ${dartBotLevel}`;
  if (avgEl) avgEl.innerText = `Ø ~${cfg.avg} Avg`;
  if (tierEl) tierEl.innerText = cfg.label;
  if (statusEl) {
    statusEl.innerText = dartBotEnabled
      ? `Aktiv • Stufe ${dartBotLevel} (~${cfg.avg} Avg)`
      : "Deaktiviert • Tippen zum Aktivieren";
  }
}

window.setLengthMode = (mode) => {
  selectedLengthMode = mode;
  document
    .getElementById("btn-mode-bestof")
    ?.classList.toggle("active", mode === "bestof");
  document
    .getElementById("btn-mode-firstto")
    ?.classList.toggle("active", mode === "firstto");

  if (mode === "bestof" && selectedLegsCount % 2 === 0) {
    selectedLegsCount += 1;
    updateLegsDisplay();
  }
};

window.setLengthUnit = (unit) => {
  selectedLengthUnit = unit;
  document
    .getElementById("btn-unit-legs")
    ?.classList.toggle("active", unit === "legs");
  document
    .getElementById("btn-unit-sets")
    ?.classList.toggle("active", unit === "sets");
};

window.changeLegsCount = (delta) => {
  const step = selectedLengthMode === "bestof" ? delta * 2 : delta;
  let next = selectedLegsCount + step;
  if (next < 1) next = 1;
  if (next > 35) next = 35;
  if (selectedLengthMode === "bestof" && next % 2 === 0) {
    next = delta > 0 ? next + 1 : Math.max(1, next - 1);
  }
  selectedLegsCount = next;
  updateLegsDisplay();
};

function updateLegsDisplay() {
  const el = document.getElementById("legs-count-display");
  if (el) el.innerText = selectedLegsCount;
}

window.setStartScore = (score) => {
  const select = document.getElementById("start-score");
  if (select) select.value = String(score);
  document
    .getElementById("btn-score-301")
    ?.classList.toggle("active", score === 301);
  document
    .getElementById("btn-score-501")
    ?.classList.toggle("active", score === 501);
};

window.setOutMode = (mode) => {
  selectedOutMode = mode;
  document
    .getElementById("btn-out-single")
    ?.classList.toggle("active", mode === "single");
  document
    .getElementById("btn-out-double")
    ?.classList.toggle("active", mode === "double");
};

// --- INITIALISIERUNG ---
window.addEventListener("DOMContentLoaded", () => {
  updateDartBotUI();
  renderPlayerChips();
});

// Einmaliger globaler Unlock beim allerersten Tippen auf dem Handy
window.addEventListener("touchstart", () => unlockAudioContext(), {
  once: true,
  passive: true,
});

// Profil im Match-Setup laden
auth.onAuthStateChanged((user) => {
  if (user) {
    currentUserData = {
      name: user.displayName || "Mein Profil",
      photoURL: null,
    };

    onValue(ref(db, `users/${user.uid}/photo`), (snapshot) => {
      const photoData = snapshot.val();
      if (photoData) {
        currentUserData.photoURL = photoData;
      } else {
        currentUserData.photoURL = `https://ui-avatars.com/api/?name=${encodeURIComponent(currentUserData.name)}&background=d4af37&color=fff`;
      }
      updateHostData();
    });

    onValue(ref(db, `users/${user.uid}/username`), (snap) => {
      if (snap.exists()) {
        currentUserData.name = snap.val();
        updateHostData();
      }
    });
  } else {
    currentUserData = null;
    selectedPlayers = [];
    renderPlayerChips();
  }
});

function updateHostData() {
  if (currentUserData) {
    if (selectedPlayers.length === 0) {
      selectedPlayers.push(currentUserData.name);
    } else {
      selectedPlayers[0] = currentUserData.name;
    }
  }
  renderPlayerChips();
}

function getMaxHumanPlayers() {
  return dartBotEnabled ? 3 : 4;
}

window.triggerAddPlayer = () => {
  if (selectedPlayers.length >= getMaxHumanPlayers()) return;
  editingPlayerIndex = null;
  openNamePrompt("Spieler hinzufügen", "");
};

function openNamePrompt(title, nameValue) {
  const overlay = document.getElementById("player-name-prompt");
  document.getElementById("prompt-title").innerText = title;
  const input = document.getElementById("prompt-name-input");
  input.value = nameValue;
  overlay.style.display = "flex";
  setTimeout(() => input.focus(), 100);
}

window.closeNamePrompt = () => {
  document.getElementById("player-name-prompt").style.display = "none";
};

window.handlePromptConfirm = () => {
  const nameInput = document.getElementById("prompt-name-input");
  const name = nameInput.value.trim();

  if (name === "") return;

  if (editingPlayerIndex === null) {
    selectedPlayers.push(name);
  } else {
    selectedPlayers[editingPlayerIndex] = name;
  }

  closeNamePrompt();
  renderPlayerChips();
};

function renderPlayerChips() {
  const container = document.getElementById("player-chips-container");
  if (!container) return;

  const existingChips = container.querySelectorAll(
    ".player-chip:not(.add-starter)",
  );
  existingChips.forEach((c) => c.remove());

  const plusStarter = document.getElementById("add-player-starter");

  selectedPlayers.forEach((name, index) => {
    const chip = document.createElement("div");
    chip.className = "player-chip";

    if (index === 0 && currentUserData) {
      chip.classList.add("host-user");
      chip.innerHTML = `
        <div class="chip-avatar host-avatar" onclick="triggerEditPlayer(${index})">
          ${
            currentUserData.photoURL
              ? `<img src="${currentUserData.photoURL}" class="avatar-img" style="width:100%; height:100%; border-radius:50%; object-fit:cover;">`
              : `<span class="avatar-initial">${name.charAt(0).toUpperCase()}</span>`
          }
          <div class="profile-settings-icon" style="position:absolute; top:-2px; right:-2px; background:var(--bright-gold); border-radius:50%; width:18px; height:18px; display:flex; align-items:center; justify-content:center; font-size:10px; border:1px solid #000;">⚙</div>
        </div>
        <div class="chip-name" onclick="triggerEditPlayer(${index})">${name}</div>
      `;
    } else {
      chip.innerHTML = `
        <div class="remove-chip" onclick="event.stopPropagation(); removePlayerChip(${index})">✕</div>
        <div class="chip-avatar" onclick="triggerEditPlayer(${index})">${name.charAt(0).toUpperCase()}</div>
        <div class="chip-name" onclick="triggerEditPlayer(${index})">${name}</div>
      `;
    }

    container.insertBefore(chip, plusStarter);
  });

  if (dartBotEnabled) {
    const botChip = document.createElement("div");
    botChip.className = "player-chip bot-chip";
    botChip.innerHTML = `
      <div class="remove-chip" onclick="event.stopPropagation(); toggleDartBot(false)">✕</div>
      <div class="chip-avatar bot-avatar">🤖</div>
      <div class="chip-name">Bot Lvl ${dartBotLevel}</div>
    `;
    container.insertBefore(botChip, plusStarter);
  }

  if (plusStarter) {
    plusStarter.style.display =
      selectedPlayers.length >= getMaxHumanPlayers() ? "none" : "flex";
  }
}

window.removePlayerChip = (index) => {
  if (index === 0) return;
  selectedPlayers.splice(index, 1);
  renderPlayerChips();
};

document.addEventListener("DOMContentLoaded", () => {
  const nameInput = document.getElementById("prompt-name-input");
  if (nameInput) {
    nameInput.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        window.handlePromptConfirm();
      }
    });
  }
});

// --- CHECKOUT TABELLE ---
const checkouts = {
  170: "T20 T20 Bull",
  167: "T20 T19 Bull",
  164: "T20 T18 Bull",
  161: "T20 T17 Bull",
  160: "T20 T20 D20",
  158: "T20 T20 D19",
  157: "T20 T19 D20",
  156: "T20 T20 D18",
  155: "T20 T19 D19",
  154: "T20 T18 D20",
  153: "T20 T19 D18",
  152: "T20 T20 D16",
  151: "T20 T17 D20",
  150: "T20 T18 D18",
  149: "T20 T19 D16",
  148: "T20 T16 D20",
  147: "T20 T17 D18",
  146: "T20 T18 D16",
  145: "T20 T15 D20",
  144: "T20 T20 D12",
  143: "T20 T17 D16",
  142: "T20 T14 D20",
  141: "T20 T19 D12",
  140: "T20 T20 D10",
  139: "T20 T13 D20",
  138: "T20 T18 D12",
  137: "T20 T19 D10",
  136: "T20 T20 D8",
  135: "T20 T17 D12",
  134: "T20 T14 D16",
  133: "T20 T19 D8",
  132: "Bull Bull D16",
  131: "T20 T13 D16",
  130: "T20 T20 D5",
  129: "T19 T16 D12",
  128: "T18 T14 D16",
  127: "T20 T17 D8",
  126: "T19 T19 D6",
  125: "SB T20 D20",
  124: "T20 T16 D8",
  123: "T19 T16 D9",
  122: "T18 T20 D4",
  121: "T20 T11 D14",
  120: "T20 S20 D20",
  119: "T19 T10 D16",
  118: "T20 18 D20",
  117: "T20 17 D20",
  116: "T20 16 D20",
  115: "T20 15 D20",
  114: "T20 14 D20",
  113: "T20 13 D20",
  112: "T20 12 D20",
  111: "T20 11 D20",
  110: "T20 10 D20",
  109: "T20 9 D20",
  108: "T19 19 D16",
  107: "T20 7 D20",
  106: "T20 14 D16",
  105: "SB T20 D10",
  104: "T20 12 D16",
  103: "T19 14 D16",
  102: "T20 10 D16",
  101: "T17 10 D20",
};
const bogeys = [169, 168, 166, 165, 163, 162, 159];

function getCheckout(score) {
  if (dartGame.outMode === "single") {
    if (score > 180 || score < 1) return "";
    if (score <= 20) return "S" + score;
    if (score === 25) return "SB";
    if (score === 50) return "BULLSEYE";
    if (score <= 40 && score % 2 === 0) return "D" + score / 2;
    if (score <= 60 && score % 3 === 0) return "T" + score / 3;
    return "SINGLE OUT";
  }

  if (score > 170 || score < 2) return "";
  if (bogeys.includes(score)) {
    return "KEIN FINISH MÖGLICH";
  }
  if (checkouts[score]) return checkouts[score];

  if (score <= 40 && score % 2 === 0) return "D" + score / 2;
  if (score === 50) return "BULLSEYE";

  if (score < 60) {
    if (score % 2 !== 0) {
      if (score > 41) return "S" + (score - 40) + " D20";
      if (score > 33) return "S" + (score - 32) + " D16";
      return "S" + (score - (score - 1)) + " D" + (score - 1) / 2;
    } else {
      return "S" + (score - 40) + " D20";
    }
  }

  if (score <= 100) {
    const targets = [20, 19, 18, 17, 16, 15];
    for (let t of targets) {
      let rest = score - t * 3;
      if (rest > 0 && rest <= 40 && rest % 2 === 0) {
        return "T" + t + " D" + rest / 2;
      }
    }
    if (score <= 70) {
      let sRest = score - 20;
      if (sRest > 0 && sRest <= 40 && sRest % 2 === 0)
        return "S20 D" + sRest / 2;
    }
  }

  return "FINISH MÖGLICH";
}

function clearBotTimeout() {
  if (botTurnTimeout) {
    clearTimeout(botTurnTimeout);
    botTurnTimeout = null;
  }
}

// --- UI LOGIK ---
function updateActiveUI(autoScheduleBot = true) {
  const isSetMode = dartGame.lengthUnit === "sets";

  dartGame.players.forEach((player, index) => {
    const pNum = index + 1;
    const card = document.getElementById(`side-p${pNum}`);
    if (card) {
      const matchPoints = player.matchTotalPoints || 0;
      const matchThrows = player.matchThrows || 0;
      const avg =
        matchThrows > 0 ? (matchPoints / matchThrows).toFixed(2) : "0.00";
      document.getElementById(`avg-p${pNum}`).innerText = `3-Dart Avg. ${avg}`;
      document.getElementById(`score-p${pNum}`).innerText = player.score;
      document.getElementById(`leg-count-p${pNum}`).innerText = player.legs;

      const setWrap = document.getElementById(`set-wrap-p${pNum}`);
      const setCount = document.getElementById(`set-count-p${pNum}`);
      if (setWrap) setWrap.style.display = isSetMode ? "inline" : "none";
      if (setCount) setCount.innerText = player.sets || 0;

      const nameTag = document.getElementById(`disp-p${pNum}-name`);
      if (nameTag) {
        if (player.isBot) {
          nameTag.innerHTML = `DartBot<div class="p-bot-lvl">Lvl ${player.botLevel}</div>`;
        } else {
          nameTag.innerText = player.name;
        }
      }

      const path = getCheckout(player.score);
      const coDisplay = document.getElementById(`co-p${pNum}`);
      if (coDisplay) {
        coDisplay.innerText = path;
        coDisplay.style.display = path ? "inline-block" : "none";
      }

      if (index === dartGame.activePlayerIndex) {
        card.classList.add("active-turn");
        document.getElementById("current-player-status").innerText =
          player.isBot
            ? `🤖 ${player.name.toUpperCase()} WIRFT...`
            : player.name.toUpperCase();
      } else {
        card.classList.remove("active-turn");
      }
    }
  });
  const statusText = document.querySelector(".turn-status-bar");
  if (statusText) statusText.style.color = "var(--gold)";

  if (autoScheduleBot) {
    scheduleBotTurnIfNeeded();
  }
}

// --- DARTBOT WURFLOGIK ---
function scheduleBotTurnIfNeeded() {
  clearBotTimeout();
  if (matchEnded || !dartGame || !dartGame.players) return;

  const currentPlayer = dartGame.players[dartGame.activePlayerIndex];
  const summaryModal = document.getElementById("match-summary-modal");
  const isSummaryOpen = summaryModal && summaryModal.style.display === "flex";

  if (currentPlayer && currentPlayer.isBot && !isSummaryOpen) {
    const onFinish = isCheckableFinish(currentPlayer.score);
    const minDelay = onFinish ? 4500 : 3500;
    const maxDelay = onFinish ? 7000 : 5500;
    const throwDelay =
      Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;

    botTurnTimeout = setTimeout(() => {
      executeBotTurn();
    }, throwDelay);
  }
}

function generateBotScore(remaining, level) {
  const cfg = DARTBOT_LEVELS[level] || DARTBOT_LEVELS[5];
  const isSingleOut = dartGame.outMode === "single";

  const canCheckout = isSingleOut
    ? remaining <= 180
    : remaining <= 170 && !bogeys.includes(remaining);

  if (canCheckout && remaining <= 100) {
    const bonus = remaining <= 40 ? 0.14 : remaining <= 60 ? 0.06 : 0;
    const chance = Math.min(0.9, cfg.checkoutChance + bonus);
    if (Math.random() < chance) {
      const dartOptions = remaining <= 20 ? [1, 2] : [1, 2, 3];
      const checkoutDarts =
        dartOptions[Math.floor(Math.random() * dartOptions.length)];
      return { score: remaining, checkoutDarts };
    }
  }

  const r = (Math.random() + Math.random() + Math.random()) / 3;
  let scored = Math.round(cfg.avg + (r - 0.5) * 2.4 * cfg.spread);
  scored = Math.max(0, Math.min(180, scored));

  const minLeft = isSingleOut ? 0 : 2;
  if (remaining - scored < minLeft) {
    scored = Math.max(0, Math.min(scored, Math.floor(remaining * 0.45)));
    if (remaining - scored < minLeft) {
      scored = 0;
    }
  }

  if (remaining - scored === 0) {
    return { score: remaining, checkoutDarts: 3 };
  }

  return { score: scored, checkoutDarts: null };
}

function executeBotTurn() {
  if (matchEnded || !dartGame || !dartGame.players) return;
  const bot = dartGame.players[dartGame.activePlayerIndex];
  if (!bot || !bot.isBot) return;

  const { score: val, checkoutDarts } = generateBotScore(
    bot.score,
    bot.botLevel,
  );

  if (bot.throws < 3) {
    bot.first9Total = (bot.first9Total || 0) + val;
    bot.first9Throws = (bot.first9Throws || 0) + 1;
    bot.matchFirst9Total = (bot.matchFirst9Total || 0) + val;
    bot.matchFirst9Throws = (bot.matchFirst9Throws || 0) + 1;
  }

  if (bot.score - val === 0) {
    const dartsUsed = checkoutDarts || 3;
    window.lastWinningVal = val;
    finalizeLegCheckout(dartsUsed, true);
    return;
  }

  bot.score -= val;
  bot.totalPoints += val;
  bot.throws++;
  bot.matchTotalPoints = (bot.matchTotalPoints || 0) + val;
  bot.matchThrows = (bot.matchThrows || 0) + 1;
  if (val > (bot.highScore || 0)) {
    bot.highScore = val;
  }

  dartGame.activePlayerIndex =
    (dartGame.activePlayerIndex + 1) % dartGame.players.length;
  const nextPlayer = dartGame.players[dartGame.activePlayerIndex];
  updateActiveUI(false);
  announceScoreAndNext(val, false, nextPlayer, () => {
    scheduleBotTurnIfNeeded();
  });
}

window.startDartGame = () => {
  unlockAudioContext();
  startAudioKeepAlive();
  clearBotTimeout();
  stopCaller();
  matchEnded = false;

  if (selectedPlayers.length === 0) {
    alert("Bitte füge mindestens einen Spieler hinzu!");
    return;
  }

  const summaryModal = document.getElementById("match-summary-modal");
  if (summaryModal) summaryModal.style.display = "none";

  showView("counter-arena");

  const menuBtn = document.getElementById("menu-toggle");
  const abortBtn = document.getElementById("abort-btn");
  if (menuBtn) menuBtn.style.display = "none";
  if (abortBtn) abortBtn.style.display = "flex";

  const s = parseInt(document.getElementById("start-score").value);
  const targetToWin =
    selectedLengthMode === "bestof"
      ? Math.ceil(selectedLegsCount / 2)
      : selectedLegsCount;

  const isSetMode = selectedLengthUnit === "sets";
  const legsToWin = isSetMode ? null : targetToWin;
  const setsToWin = isSetMode ? targetToWin : null;

  let players = selectedPlayers.map((name) => ({
    name: name,
    isBot: false,
    score: s,
    legs: 0,
    sets: 0,
    totalPoints: 0,
    throws: 0,
    first9Total: 0,
    first9Throws: 0,
    matchTotalPoints: 0,
    matchThrows: 0,
    matchFirst9Total: 0,
    matchFirst9Throws: 0,
    bestLegDarts: null,
    highScore: 0,
    lastCheckoutDart: null,
  }));

  if (dartBotEnabled) {
    const cfg = DARTBOT_LEVELS[dartBotLevel];
    players.push({
      name: `DartBot (Lvl ${dartBotLevel})`,
      isBot: true,
      botLevel: dartBotLevel,
      targetAvg: cfg.avg,
      score: s,
      legs: 0,
      sets: 0,
      totalPoints: 0,
      throws: 0,
      first9Total: 0,
      first9Throws: 0,
      matchTotalPoints: 0,
      matchThrows: 0,
      matchFirst9Total: 0,
      matchFirst9Throws: 0,
      bestLegDarts: null,
      highScore: 0,
      lastCheckoutDart: null,
    });
  }

  const grid = document.querySelector(".score-grid");
  if (grid) {
    grid.setAttribute("data-players", players.length);
  }

  dartGame = {
    players: players,
    activePlayerIndex: 0,
    startScore: s,
    outMode: selectedOutMode,
    lengthMode: selectedLengthMode,
    lengthUnit: selectedLengthUnit, // "legs" oder "sets"
    targetLegs: selectedLegsCount,
    legsToWin: legsToWin,
    setsToWin: setsToWin,
    legsPerSet: LEGS_PER_SET,
  };
  dartGameHistory = null;

  for (let i = 1; i <= 4; i++) {
    const card = document.getElementById(`side-p${i}`);
    if (card) {
      if (i <= players.length) {
        card.style.display = "flex";
        const nameTag = document.getElementById(`disp-p${i}-name`);
        if (nameTag) {
          if (players[i - 1].isBot) {
            nameTag.innerHTML = `DartBot<div class="p-bot-lvl">Lvl ${players[i - 1].botLevel}</div>`;
          } else {
            nameTag.innerText = players[i - 1].name;
          }
        }
        const scoreTag = document.getElementById(`score-p${i}`);
        if (scoreTag) scoreTag.innerText = s;
      } else {
        card.style.display = "none";
      }
    }
  }

  document.getElementById("counter-setup").style.display = "none";
  document.getElementById("counter-arena").style.display = "flex";

  setTimeout(() => {
    const input = document.getElementById("points-input");
    if (input) input.focus();
  }, 100);

  updateActiveUI(false);
  enqueueCaller(
    [{ file: "game_on.mp3", fallbackText: "Game on!" }],
    true,
    () => {
      scheduleBotTurnIfNeeded();
    },
  );
};

window.resetDartGame = () => {
  if (confirm("Match abbrechen?")) {
    stopAudioKeepAlive();
    clearBotTimeout();
    stopCaller();
    matchEnded = true;
    if (typeof showView === "function") {
      showView("view-counter");
    }

    const menuBtn = document.getElementById("menu-toggle");
    const abortBtn = document.getElementById("abort-btn");
    if (menuBtn) menuBtn.style.display = "flex";
    if (abortBtn) abortBtn.style.display = "none";

    document.getElementById("counter-setup").style.display = "block";
    document.getElementById("counter-arena").style.display = "none";
    dartGameHistory = null;
  }
};

// --- 1. HAUPTFUNKTION: PUNKTE EINGEBEN ---
window.submitPoints = () => {
  unlockAudioContext();
  if (matchEnded || !dartGame || !dartGame.players) return;
  const activePlayer = dartGame.players[dartGame.activePlayerIndex];
  if (activePlayer && activePlayer.isBot) return;

  const input = document.getElementById("points-input");
  let val = parseInt(input.value);
  if (isNaN(val)) val = 0;

  if (val < 0 || val > 180) {
    alert("Bitte einen gültigen Wurf (0-180) eingeben!");
    input.value = "";
    return;
  }

  dartGameHistory = JSON.parse(JSON.stringify(dartGame));
  const currentPlayer = dartGame.players[dartGame.activePlayerIndex];

  const oldScore = currentPlayer.score;
  const newScore = oldScore - val;
  const isSingleOut = dartGame.outMode === "single";

  if (currentPlayer.throws < 3) {
    currentPlayer.first9Total = (currentPlayer.first9Total || 0) + val;
    currentPlayer.first9Throws = (currentPlayer.first9Throws || 0) + 1;
    currentPlayer.matchFirst9Total =
      (currentPlayer.matchFirst9Total || 0) + val;
    currentPlayer.matchFirst9Throws =
      (currentPlayer.matchFirst9Throws || 0) + 1;
  }

  if (newScore === 0) {
    clearBotTimeout();
    document.getElementById("checkout-modal").style.display = "flex";
    window.lastWinningVal = val;
  } else if (newScore < (isSingleOut ? 0 : 2)) {
    alert("BUST! Zu viel geworfen.");
    dartGame.activePlayerIndex =
      (dartGame.activePlayerIndex + 1) % dartGame.players.length;
    const nextPlayer = dartGame.players[dartGame.activePlayerIndex];
    updateActiveUI(false);
    announceScoreAndNext(0, true, nextPlayer, () => {
      scheduleBotTurnIfNeeded();
    });
  } else {
    const isPotentiallyAtDouble = oldScore <= 170 && newScore <= 50;

    if (
      !isSingleOut &&
      dartGame.activePlayerIndex === 0 &&
      isPotentiallyAtDouble
    ) {
      window.pendingPoints = val;
      document.getElementById("double-attempt-modal").style.display = "flex";
    } else {
      currentPlayer.score = newScore;
      currentPlayer.totalPoints += val;
      currentPlayer.throws++;
      currentPlayer.matchTotalPoints =
        (currentPlayer.matchTotalPoints || 0) + val;
      currentPlayer.matchThrows = (currentPlayer.matchThrows || 0) + 1;
      if (val > (currentPlayer.highScore || 0)) {
        currentPlayer.highScore = val;
      }
      dartGame.activePlayerIndex =
        (dartGame.activePlayerIndex + 1) % dartGame.players.length;
      const nextPlayer = dartGame.players[dartGame.activePlayerIndex];
      updateActiveUI(false);
      announceScoreAndNext(val, false, nextPlayer, () => {
        scheduleBotTurnIfNeeded();
      });
    }
  }

  input.value = "";
  input.focus();
};

window.confirmDoubleAttempts = (attempts) => {
  unlockAudioContext();
  document.getElementById("double-attempt-modal").style.display = "none";

  const currentPlayer = dartGame.players[0];
  const val = window.pendingPoints;

  currentPlayer.missedDoubles = (currentPlayer.missedDoubles || 0) + attempts;
  currentPlayer.score -= val;
  currentPlayer.totalPoints += val;
  currentPlayer.throws++;
  currentPlayer.matchTotalPoints = (currentPlayer.matchTotalPoints || 0) + val;
  currentPlayer.matchThrows = (currentPlayer.matchThrows || 0) + 1;
  if (val > (currentPlayer.highScore || 0)) {
    currentPlayer.highScore = val;
  }

  dartGame.activePlayerIndex =
    (dartGame.activePlayerIndex + 1) % dartGame.players.length;

  const nextPlayer = dartGame.players[dartGame.activePlayerIndex];
  updateActiveUI(false);
  announceScoreAndNext(val, false, nextPlayer, () => {
    scheduleBotTurnIfNeeded();
  });
};

// --- 2. CHECKOUT BESTÄTIGEN ---
window.confirmCheckout = (checkoutDarts) => {
  unlockAudioContext();
  document.getElementById("checkout-modal").style.display = "none";
  finalizeLegCheckout(checkoutDarts, false);
};

function finalizeLegCheckout(checkoutDarts, isBotWin) {
  clearBotTimeout();
  const currentPlayer = dartGame.players[dartGame.activePlayerIndex];
  const val = window.lastWinningVal;

  currentPlayer.matchTotalPoints = (currentPlayer.matchTotalPoints || 0) + val;
  currentPlayer.matchThrows = (currentPlayer.matchThrows || 0) + 1;
  currentPlayer.lastCheckoutDart = checkoutDarts;
  if (val > (currentPlayer.highScore || 0)) {
    currentPlayer.highScore = val;
  }

  const totalDartsInLeg = currentPlayer.throws * 3 + checkoutDarts;
  if (
    currentPlayer.bestLegDarts === null ||
    totalDartsInLeg < currentPlayer.bestLegDarts
  ) {
    currentPlayer.bestLegDarts = totalDartsInLeg;
  }

  currentPlayer.legs++;

  const isSetMode = dartGame.lengthUnit === "sets";
  let setWon = false;
  let matchWon = false;

  if (isSetMode) {
    // 3 Legs = 1 Satz gewonnen (Darts-WM-Regel)
    if (currentPlayer.legs >= (dartGame.legsPerSet || LEGS_PER_SET)) {
      setWon = true;
      currentPlayer.sets = (currentPlayer.sets || 0) + 1;

      dartGame.players.forEach((p) => {
        p.legs = 0;
      });

      if (dartGame.setsToWin && currentPlayer.sets >= dartGame.setsToWin) {
        matchWon = true;
      }
    }
  } else {
    matchWon = dartGame.legsToWin && currentPlayer.legs >= dartGame.legsToWin;
  }

  // --- PROFIL-REKORDE ---
  if (!isBotWin && currentUser && dartGame.activePlayerIndex === 0) {
    const userRef = ref(db, "users/" + currentUser.uid);
    get(userRef).then((snapshot) => {
      const userData = snapshot.val();

      const currentHigh =
        userData && userData.highFinish ? userData.highFinish : 0;
      if (val > currentHigh) {
        update(userRef, { highFinish: val });
      }

      const currentBestLeg =
        userData && userData.bestLeg ? userData.bestLeg : 999;
      if (totalDartsInLeg < currentBestLeg) {
        update(userRef, { bestLeg: totalDartsInLeg });
      }
    });
  }

  if (matchWon) {
    matchEnded = true;
    stopAudioKeepAlive();
    clearBotTimeout();
    enqueueCaller(
      [
        {
          file: "game_shot_match.mp3",
          fallbackText: "Game shot, and the match!",
        },
      ],
      true,
    );

    if (currentUser && dartGame.players.length > 0) {
      const hostPlayer = dartGame.players[0];
      const hostWon = dartGame.activePlayerIndex === 0;
      const modeLabel = `${dartGame.lengthMode === "bestof" ? "Best of" : "First to"} ${dartGame.targetLegs} ${isSetMode ? "Sets" : "Legs"}`;
      const outShort = dartGame.outMode === "single" ? "SO" : "DO";

      const matchAvg =
        hostPlayer.matchThrows > 0
          ? parseFloat(
              (hostPlayer.matchTotalPoints / hostPlayer.matchThrows).toFixed(2),
            )
          : 0;

      const matchF9Avg =
        hostPlayer.matchFirst9Throws > 0
          ? parseFloat(
              (
                hostPlayer.matchFirst9Total / hostPlayer.matchFirst9Throws
              ).toFixed(2),
            )
          : 0;

      const scoreString = isSetMode
        ? dartGame.players.map((p) => p.sets || 0).join(":")
        : dartGame.players.map((p) => p.legs).join(":");
      const matchName =
        dartGame.players.length > 1
          ? `${modeLabel} • ${dartGame.startScore} (${outShort}) — ${scoreString}`
          : `${modeLabel} • ${dartGame.startScore} (${outShort}) — Training ${scoreString}`;

      const statsRef = ref(db, "user_stats");
      push(statsRef, {
        uid: currentUser.uid,
        name: matchName,
        mode: "x01",
        finalAvg: matchAvg,
        first9Avg: matchF9Avg,
        dartsUsed: hostPlayer.bestLegDarts || 0,
        bestLeg: hostPlayer.bestLegDarts || null,
        highScore: hostPlayer.highScore || 0,
        players: dartGame.players.map((p) => p.name),
        legsScore: scoreString,
        winner: currentPlayer.name,
        won: hostWon,
        result: hostWon ? "WIN" : "LOSS",
        createdAt: Date.now(),
        checkoutDart: hostPlayer.lastCheckoutDart || checkoutDarts,
      });
    }

    showMatchSummary(currentPlayer);
    return;
  }

  dartGame.players.forEach((p) => {
    p.score = dartGame.startScore;
    p.totalPoints = 0;
    p.throws = 0;
    p.first9Total = 0;
    p.first9Throws = 0;
  });

  dartGame.activePlayerIndex =
    (dartGame.activePlayerIndex + 1) % dartGame.players.length;

  updateActiveUI(false);
  enqueueCaller(
    [
      setWon
        ? {
            file: "game_shot_set.mp3",
            fallbackText: "Game shot, and the set!",
          }
        : {
            file: "game_shot_leg.mp3",
            fallbackText: "Game shot, and the leg!",
          },
    ],
    true,
    () => {
      scheduleBotTurnIfNeeded();
    },
  );
}

// --- MATCH-SUMMARY FUNKTIONEN ---
function showMatchSummary(winner) {
  const modal = document.getElementById("match-summary-modal");
  if (!modal) return;

  const isSetMode = dartGame.lengthUnit === "sets";
  const winnerEl = document.getElementById("summary-winner-name");
  const metaEl = document.getElementById("summary-match-meta");
  const listEl = document.getElementById("summary-players-list");

  const modeLabel = `${dartGame.lengthMode === "bestof" ? "Best of" : "First to"} ${dartGame.targetLegs} ${isSetMode ? "Sets" : "Legs"}`;
  const outLabel = dartGame.outMode === "single" ? "Single Out" : "Double Out";

  if (winnerEl) winnerEl.innerText = winner.name.toUpperCase();
  if (metaEl)
    metaEl.innerText = `${modeLabel} • ${dartGame.startScore} • ${outLabel}`;

  if (listEl) {
    listEl.innerHTML = dartGame.players
      .map((p) => {
        const matchAvg =
          p.matchThrows > 0
            ? (p.matchTotalPoints / p.matchThrows).toFixed(2)
            : "0.00";
        const f9Avg =
          p.matchFirst9Throws > 0
            ? (p.matchFirst9Total / p.matchFirst9Throws).toFixed(2)
            : "0.00";
        const bestLeg = p.bestLegDarts ? `${p.bestLegDarts} Darts` : "-";
        const isWinner = p.name === winner.name;
        const scoreLabel = isSetMode ? `${p.sets || 0} Sets` : `${p.legs} Legs`;

        return `
          <div class="summary-player-card ${isWinner ? "is-winner" : ""}">
            <div class="summary-player-header">
              <span class="summary-player-name">${p.isBot ? "🤖 " : ""}${p.name} ${isWinner ? "🏆" : ""}</span>
              <span class="summary-player-legs">${scoreLabel}</span>
            </div>
            <div class="summary-stats-grid">
              <div class="summary-stat-item">
                <span class="summary-stat-label">3-Dart Avg</span>
                <span class="summary-stat-value">${matchAvg}</span>
              </div>
              <div class="summary-stat-item">
                <span class="summary-stat-label">First 9 Avg</span>
                <span class="summary-stat-value">${f9Avg}</span>
              </div>
              <div class="summary-stat-item">
                <span class="summary-stat-label">Bestes Leg</span>
                <span class="summary-stat-value">${bestLeg}</span>
              </div>
              <div class="summary-stat-item">
                <span class="summary-stat-label">High Score</span>
                <span class="summary-stat-value">${p.highScore || 0}</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  modal.style.display = "flex";
}

window.rematchDartGame = () => {
  clearBotTimeout();
  stopCaller();
  matchEnded = false;
  const modal = document.getElementById("match-summary-modal");
  if (modal) modal.style.display = "none";
  window.startDartGame();
};

window.closeMatchSummary = () => {
  stopAudioKeepAlive();
  clearBotTimeout();
  stopCaller();
  matchEnded = true;
  const modal = document.getElementById("match-summary-modal");
  if (modal) modal.style.display = "none";

  if (typeof showView === "function") {
    showView("view-counter");
  }
  const menuBtn = document.getElementById("menu-toggle");
  const abortBtn = document.getElementById("abort-btn");
  if (menuBtn) menuBtn.style.display = "flex";
  if (abortBtn) abortBtn.style.display = "none";

  document.getElementById("counter-setup").style.display = "block";
  document.getElementById("counter-arena").style.display = "none";
  dartGameHistory = null;
};

document.addEventListener("DOMContentLoaded", () => {
  const pointsInput = document.getElementById("points-input");

  if (pointsInput) {
    pointsInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submitPoints();
      }
    });
  }
});

window.undoLastMove = () => {
  clearBotTimeout();
  stopCaller();
  if (!dartGameHistory) return;
  matchEnded = false;
  dartGame = JSON.parse(JSON.stringify(dartGameHistory));
  dartGameHistory = null;
  updateActiveUI(true);
};

/* --- NUMPAD LOGIK --- */
window.pressNum = (num) => {
  unlockAudioContext();
  const input = document.getElementById("points-input");

  if (num === "CLR") {
    input.value = "";
  } else if (num === "DEL") {
    input.value = input.value.slice(0, -1);
  } else {
    if (input.value.length < 3) {
      input.value += num;
    }
  }
};
