(() => {
  'use strict';

  const GRID_SIZE = 4;
  const MAX_UNDO = 25;
  const STORAGE_KEY = 'clean_4096_state_v1';
  const PREFS_KEY = 'clean_4096_prefs_v1';

  const THEME_META_COLORS = {
    ceramic: '#f6f2eb',
    midnight: '#0d121d',
    botanical: '#edf3ec',
  };

  /* ------------------------------------------------------------------------
     DOM References
     ------------------------------------------------------------------------ */
  const boardEl = document.getElementById('board');
  const gridBgEl = boardEl.querySelector('.grid-bg');
  const gridCells = Array.from(gridBgEl.children);
  const tileLayerEl = document.getElementById('tile-layer');
  const scoreEl = document.getElementById('score');
  const bestScoreEl = document.getElementById('best-score');
  const scoreDeltasEl = document.getElementById('score-deltas');
  const undoBtn = document.getElementById('undo-btn');
  const newGameBtn = document.getElementById('new-game-btn');
  const soundBtn = document.getElementById('sound-btn');
  const overlayEl = document.getElementById('overlay');
  const overlayBadgeEl = document.getElementById('overlay-badge');
  const overlayTitleEl = document.getElementById('overlay-title');
  const overlayMessageEl = document.getElementById('overlay-message');
  const overlayActionsEl = document.getElementById('overlay-actions');
  const toastEl = document.getElementById('toast');
  const metaThemeColorEl = document.getElementById('meta-theme-color');
  const themeDots = Array.from(document.querySelectorAll('.theme-dot'));
  const confettiCanvas = document.getElementById('confetti-canvas');

  /* ------------------------------------------------------------------------
     Game State
     ------------------------------------------------------------------------ */
  let nextTileId = 1;
  let tiles = []; // Array of { id, row, col, value }
  let score = 0;
  let bestScore = 0;
  let won = false;
  let keepPlaying = false;
  let reached4096 = false;
  let gameOver = false;
  let undoStack = [];
  let prefs = { theme: 'ceramic', sound: true };

  let ghostCleanupTimer = null;
  let toastTimer = null;
  let nudgeTimer = null;
  let saveTimer = null;
  let stateDirty = false;
  let activeOverlayMode = null; // 'win' | 'gameover' | 'confirm-reset' | null

  const tileElements = new Map(); // tile.id -> HTMLElement
  let ghostElements = [];
  const cellCoords = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(null));
  let boardMeasured = false;

  /* ------------------------------------------------------------------------
     Subtle Web Audio Synthesizer (zero external assets)
     ------------------------------------------------------------------------ */
  let audioCtx = null;

  function warmUpAudio() {
    if (!prefs.sound) return;
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  }

  function getAudioContext() {
    if (!prefs.sound) return null;
    if (!audioCtx) {
      warmUpAudio();
    } else if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone({ freq, endFreq = freq, duration = 0.08, gain = 0.05, type = 'sine', delay = 0 }) {
    const ctx = getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
    }

    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.linearRampToValueAtTime(gain, now + 0.01);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function playSlideSound() {
    playTone({ freq: 210, endFreq: 165, duration: 0.055, gain: 0.024, type: 'triangle' });
  }

  function playMergeSound(maxMergedValue) {
    const step = Math.min(12, Math.max(1, Math.round(Math.log2(maxMergedValue))));
    const baseFreq = 260 * Math.pow(1.075, step);
    playTone({ freq: baseFreq, endFreq: baseFreq * 1.12, duration: 0.11, gain: 0.055, type: 'sine' });
  }

  function playWinFanfare() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, idx) => {
      playTone({ freq: n, duration: 0.22, gain: 0.06, type: 'triangle', delay: idx * 0.085 });
    });
  }

  /* ------------------------------------------------------------------------
     Lightweight Confetti Burst for Milestones (2048 & 4096)
     ------------------------------------------------------------------------ */
  let confettiAnimId = null;

  function launchConfetti() {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!confettiCanvas) return;

    const ctx = confettiCanvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = window.innerWidth;
    const height = window.innerHeight;
    confettiCanvas.width = width * dpr;
    confettiCanvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = ['#f3c64f', '#e86b4a', '#6366f1', '#10b981', '#ec4899', '#38bdf8'];
    const particles = Array.from({ length: 72 }, () => {
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * 1.4;
      const speed = 5 + Math.random() * 8;
      return {
        x: width / 2 + (Math.random() - 0.5) * 120,
        y: height * 0.42,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 2,
        size: 5 + Math.random() * 5,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 0.22,
        color: colors[Math.floor(Math.random() * colors.length)],
        alpha: 1,
      };
    });

    if (confettiAnimId) cancelAnimationFrame(confettiAnimId);

    function frame() {
      ctx.clearRect(0, 0, width, height);
      let alive = 0;

      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.24;
        p.vx *= 0.99;
        p.rot += p.vrot;
        p.alpha -= 0.011;

        if (p.alpha > 0 && p.y < height + 30) {
          alive++;
          ctx.save();
          ctx.globalAlpha = Math.max(0, p.alpha);
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.fillStyle = p.color;
          ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.62);
          ctx.restore();
        }
      }

      if (alive > 0) {
        confettiAnimId = requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, width, height);
        confettiAnimId = null;
      }
    }

    confettiAnimId = requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------------------
     Persistence (localStorage with safe fallback)
     ------------------------------------------------------------------------ */
  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && THEME_META_COLORS[parsed.theme]) {
          prefs.theme = parsed.theme;
        }
        if (typeof parsed?.sound === 'boolean') {
          prefs.sound = parsed.sound;
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage errors
    }
  }

  function saveStateNow() {
    stateDirty = false;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      const payload = {
        tiles,
        score,
        bestScore,
        won,
        keepPlaying,
        reached4096,
        gameOver,
        undoStack,
        nextTileId,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage errors
    }
  }

  function scheduleSaveState() {
    stateDirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveStateNow, 180);
  }

  function flushSaveState() {
    if (stateDirty) {
      saveStateNow();
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.tiles) || parsed.tiles.length === 0) {
        bestScore = Number(parsed?.bestScore) || 0;
        return false;
      }

      tiles = parsed.tiles
        .filter(
          (t) =>
            t &&
            Number.isInteger(t.row) &&
            Number.isInteger(t.col) &&
            t.row >= 0 &&
            t.row < GRID_SIZE &&
            t.col >= 0 &&
            t.col < GRID_SIZE &&
            Number.isFinite(t.value) &&
            t.value >= 2
        )
        .map((t) => ({
          id: Number(t.id) || nextTileId++,
          row: t.row,
          col: t.col,
          value: t.value,
        }));

      if (tiles.length === 0) return false;

      const maxId = tiles.reduce((m, t) => Math.max(m, t.id), 0);
      nextTileId = Math.max(Number(parsed.nextTileId) || 1, maxId + 1);
      score = Number(parsed.score) || 0;
      bestScore = Math.max(Number(parsed.bestScore) || 0, score);
      won = Boolean(parsed.won);
      keepPlaying = Boolean(parsed.keepPlaying);
      reached4096 = Boolean(parsed.reached4096);
      gameOver = Boolean(parsed.gameOver);
      undoStack = Array.isArray(parsed.undoStack) ? parsed.undoStack.slice(-MAX_UNDO) : [];
      return true;
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------------
     Theme & UI Helpers
     ------------------------------------------------------------------------ */
  function applyTheme(theme) {
    if (!THEME_META_COLORS[theme]) return;
    prefs.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    if (metaThemeColorEl) {
      metaThemeColorEl.setAttribute('content', THEME_META_COLORS[theme]);
    }
    themeDots.forEach((dot) => {
      dot.setAttribute('aria-checked', String(dot.dataset.themeChoice === theme));
    });
    savePrefs();
  }

  function applySoundUI() {
    soundBtn.setAttribute('aria-pressed', String(prefs.sound));
    soundBtn.title = prefs.sound ? 'Sound On' : 'Sound Off';
  }

  function updateHUD(scoreDelta = 0) {
    scoreEl.textContent = score.toLocaleString();
    bestScoreEl.textContent = bestScore.toLocaleString();
    undoBtn.disabled = undoStack.length === 0;

    if (scoreDelta > 0) {
      const badge = document.createElement('span');
      badge.className = 'score-delta';
      badge.textContent = `+${scoreDelta}`;
      scoreDeltasEl.appendChild(badge);
      setTimeout(() => badge.remove(), 700);
    }
  }

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 2600);
  }

  function nudgeBoard(direction) {
    const cls = `nudge-${direction}`;
    if (nudgeTimer) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
    boardEl.classList.remove('nudge-left', 'nudge-right', 'nudge-up', 'nudge-down');
    requestAnimationFrame(() => {
      boardEl.classList.add(cls);
      nudgeTimer = setTimeout(() => {
        boardEl.classList.remove(cls);
        nudgeTimer = null;
      }, 130);
    });
  }

  /* ------------------------------------------------------------------------
     Overlays (Win, Game Over, Reset Confirmation)
     ------------------------------------------------------------------------ */
  function hideOverlay() {
    activeOverlayMode = null;
    overlayEl.hidden = true;
    overlayActionsEl.innerHTML = '';
  }

  function showOverlay({ mode, badge, title, message, actions }) {
    activeOverlayMode = mode;
    overlayBadgeEl.textContent = badge;
    overlayTitleEl.textContent = title;
    overlayMessageEl.textContent = message;
    overlayActionsEl.innerHTML = '';

    actions.forEach(({ label, variant, onClick }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn ${variant === 'primary' ? 'btn-primary' : 'btn-secondary'}`;
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      overlayActionsEl.appendChild(btn);
    });

    overlayEl.hidden = false;
  }

  function showWinOverlay() {
    showOverlay({
      mode: 'win',
      badge: 'Victory',
      title: 'You reached 2048!',
      message: 'Keep going to chase 4096 and push your high score even further.',
      actions: [
        {
          label: 'Keep Playing',
          variant: 'primary',
          onClick: () => {
            keepPlaying = true;
            hideOverlay();
            saveStateNow();
            if (gameOver) {
              showGameOverOverlay();
            }
          },
        },
        {
          label: 'New Game',
          variant: 'secondary',
          onClick: () => startNewGame(),
        },
      ],
    });
  }

  function showGameOverOverlay() {
    const bestTile = tiles.reduce((m, t) => Math.max(m, t.value), 0);
    const actions = [];

    if (undoStack.length > 0) {
      actions.push({
        label: 'Undo Move',
        variant: 'secondary',
        onClick: () => undo(),
      });
    }

    actions.push({
      label: 'Play Again',
      variant: 'primary',
      onClick: () => startNewGame(),
    });

    showOverlay({
      mode: 'gameover',
      badge: 'No Moves Left',
      title: 'Game Over',
      message: `Final score: ${score.toLocaleString()} · Highest tile: ${bestTile.toLocaleString()}`,
      actions,
    });
  }

  function requestNewGame() {
    if (score >= 128 && !gameOver) {
      showOverlay({
        mode: 'confirm-reset',
        badge: 'Start Fresh?',
        title: 'Reset this board?',
        message: `You currently have ${score.toLocaleString()} points. Your best score is safely saved.`,
        actions: [
          {
            label: 'Cancel',
            variant: 'secondary',
            onClick: () => hideOverlay(),
          },
          {
            label: 'New Game',
            variant: 'primary',
            onClick: () => startNewGame(),
          },
        ],
      });
      return;
    }
    startNewGame();
  }

  /* ------------------------------------------------------------------------
     DOM Tile Rendering (GPU-composited pixel transforms & exact slot alignment)
     ------------------------------------------------------------------------ */
  function measureBoard(reposition = false) {
    const layerRect = tileLayerEl.getBoundingClientRect();
    if (!layerRect.width || !layerRect.height || gridCells.length < GRID_SIZE * GRID_SIZE) {
      return;
    }

    let cellW = 0;
    let cellH = 0;

    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        const rect = gridCells[r * GRID_SIZE + c].getBoundingClientRect();
        cellCoords[r][c] = {
          x: rect.left - layerRect.left,
          y: rect.top - layerRect.top,
        };
        if (r === 0 && c === 0) {
          cellW = rect.width;
          cellH = rect.height;
        }
      }
    }

    boardMeasured = true;
    tileLayerEl.style.setProperty('--tile-w', `${cellW.toFixed(2)}px`);
    tileLayerEl.style.setProperty('--tile-h', `${cellH.toFixed(2)}px`);

    if (reposition) {
      tileLayerEl.classList.add('resizing');
      for (const tile of tiles) {
        const el = tileElements.get(tile.id);
        if (el) setTilePosition(el, tile.row, tile.col);
      }
      requestAnimationFrame(() => {
        tileLayerEl.classList.remove('resizing');
      });
    }
  }

  function setTilePosition(el, row, col) {
    if (!boardMeasured) measureBoard(false);
    const pos = cellCoords[row] && cellCoords[row][col];
    if (!pos) return;
    el.style.transform = `translate3d(${pos.x.toFixed(2)}px, ${pos.y.toFixed(2)}px, 0)`;
  }

  function tileClassForValue(value) {
    return value <= 4096 ? `tile-${value}` : 'tile-super';
  }

  function createTileElement(tile, extraClass = '') {
    const el = document.createElement('div');
    el.className = `tile ${tileClassForValue(tile.value)} ${extraClass}`.trim();
    setTilePosition(el, tile.row, tile.col);

    const inner = document.createElement('div');
    inner.className = 'tile-inner';
    inner.textContent = String(tile.value);
    el.appendChild(inner);
    return el;
  }

  function clearGhosts() {
    if (ghostCleanupTimer) {
      clearTimeout(ghostCleanupTimer);
      ghostCleanupTimer = null;
    }
    if (ghostElements.length > 0) {
      for (let i = 0; i < ghostElements.length; i++) {
        ghostElements[i].remove();
      }
      ghostElements = [];
    }
  }

  function renderFullBoard({ animateSpawn = false } = {}) {
    clearGhosts();
    tileElements.clear();
    tileLayerEl.textContent = '';

    const frag = document.createDocumentFragment();
    for (const tile of tiles) {
      const el = createTileElement(tile, animateSpawn ? 'tile-new' : '');
      tileElements.set(tile.id, el);
      frag.appendChild(el);
    }
    tileLayerEl.appendChild(frag);
  }

  function renderMoveTransition(ghosts, mergedIds, spawnedTile) {
    clearGhosts();

    const keepIds = new Set();
    const frag = document.createDocumentFragment();

    // 1. Slide ghost source tiles into their merge destination
    for (let i = 0; i < ghosts.length; i++) {
      const g = ghosts[i];
      const el = tileElements.get(g.id);
      if (el) {
        tileElements.delete(g.id);
        el.classList.remove('tile-new', 'tile-merged', 'tile-merged-wrap');
        el.classList.add('tile-ghost');
        setTilePosition(el, g.row, g.col);
        ghostElements.push(el);
      }
    }

    // 2. Slide surviving tiles & create merged / newly spawned tiles
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      keepIds.add(tile.id);
      const existing = tileElements.get(tile.id);

      if (existing) {
        existing.classList.remove('tile-new', 'tile-merged', 'tile-merged-wrap', 'tile-ghost');
        setTilePosition(existing, tile.row, tile.col);
      } else {
        let extra = '';
        if (mergedIds.has(tile.id)) {
          extra = 'tile-merged tile-merged-wrap';
        } else if (spawnedTile && tile.id === spawnedTile.id) {
          extra = 'tile-new';
        }
        const el = createTileElement(tile, extra);
        tileElements.set(tile.id, el);
        frag.appendChild(el);
      }
    }

    if (frag.childNodes.length > 0) {
      tileLayerEl.appendChild(frag);
    }

    // 3. Remove any stale DOM tiles
    tileElements.forEach((el, id) => {
      if (!keepIds.has(id)) {
        el.remove();
        tileElements.delete(id);
      }
    });

    if (ghostElements.length > 0) {
      ghostCleanupTimer = setTimeout(clearGhosts, 120);
    }
  }

  /* ------------------------------------------------------------------------
     Core 2048 Mechanics
     ------------------------------------------------------------------------ */
  function buildGrid(tileList) {
    const grid = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(null));
    for (const tile of tileList) {
      grid[tile.row][tile.col] = tile;
    }
    return grid;
  }

  function getEmptyCells(tileList) {
    const occupied = new Set(tileList.map((t) => `${t.row},${t.col}`));
    const empty = [];
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        if (!occupied.has(`${r},${c}`)) {
          empty.push({ row: r, col: c });
        }
      }
    }
    return empty;
  }

  function spawnRandomTile() {
    const empty = getEmptyCells(tiles);
    if (empty.length === 0) return null;
    const cell = empty[Math.floor(Math.random() * empty.length)];
    const tile = {
      id: nextTileId++,
      row: cell.row,
      col: cell.col,
      value: Math.random() < 0.9 ? 2 : 4,
    };
    tiles.push(tile);
    return tile;
  }

  function hasAvailableMoves() {
    if (tiles.length < GRID_SIZE * GRID_SIZE) return true;
    const grid = buildGrid(tiles);
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        const val = grid[r][c]?.value;
        if (r + 1 < GRID_SIZE && grid[r + 1][c]?.value === val) return true;
        if (c + 1 < GRID_SIZE && grid[r][c + 1]?.value === val) return true;
      }
    }
    return false;
  }

  function snapshotState() {
    return {
      tiles: tiles.map((t) => ({ id: t.id, row: t.row, col: t.col, value: t.value })),
      score,
      won,
      keepPlaying,
      reached4096,
      gameOver,
    };
  }

  function startNewGame() {
    hideOverlay();
    tiles = [];
    score = 0;
    won = false;
    keepPlaying = false;
    reached4096 = false;
    gameOver = false;
    undoStack = [];

    spawnRandomTile();
    spawnRandomTile();

    renderFullBoard({ animateSpawn: true });
    updateHUD();
    saveStateNow();
  }

  function undo() {
    if (undoStack.length === 0) return;
    hideOverlay();

    const prev = undoStack.pop();
    tiles = prev.tiles.map((t) => ({ ...t }));
    score = prev.score;
    won = prev.won;
    keepPlaying = prev.keepPlaying;
    reached4096 = prev.reached4096;
    gameOver = prev.gameOver;

    renderFullBoard({ animateSpawn: false });
    updateHUD();
    saveStateNow();
  }

  function move(direction) {
    if (gameOver || activeOverlayMode) return;

    const grid = buildGrid(tiles);
    const nextTiles = [];
    const ghosts = [];
    const mergedIds = new Set();

    let moved = false;
    let gainedScore = 0;
    let maxMergedValue = 0;

    // Extract 4 lines in the direction of movement (index 0 = destination edge)
    for (let lineIdx = 0; lineIdx < GRID_SIZE; lineIdx++) {
      const coords = [];
      for (let step = 0; step < GRID_SIZE; step++) {
        if (direction === 'left')  coords.push({ row: lineIdx, col: step });
        if (direction === 'right') coords.push({ row: lineIdx, col: GRID_SIZE - 1 - step });
        if (direction === 'up')    coords.push({ row: step, col: lineIdx });
        if (direction === 'down')  coords.push({ row: GRID_SIZE - 1 - step, col: lineIdx });
      }

      const lineTiles = coords
        .map(({ row, col }) => grid[row][col])
        .filter(Boolean);

      let targetSlot = 0;
      let i = 0;

      while (i < lineTiles.length) {
        const dest = coords[targetSlot];
        const current = lineTiles[i];
        const next = lineTiles[i + 1];

        if (next && current.value === next.value) {
          // Merge current + next into a single new tile at dest
          const mergedValue = current.value * 2;
          const mergedTile = {
            id: nextTileId++,
            row: dest.row,
            col: dest.col,
            value: mergedValue,
          };

          ghosts.push({ id: current.id, row: dest.row, col: dest.col });
          ghosts.push({ id: next.id, row: dest.row, col: dest.col });
          nextTiles.push(mergedTile);
          mergedIds.add(mergedTile.id);

          gainedScore += mergedValue;
          maxMergedValue = Math.max(maxMergedValue, mergedValue);
          moved = true;
          i += 2;
        } else {
          if (current.row !== dest.row || current.col !== dest.col) {
            moved = true;
          }
          nextTiles.push({
            id: current.id,
            row: dest.row,
            col: dest.col,
            value: current.value,
          });
          i += 1;
        }

        targetSlot += 1;
      }
    }

    if (!moved) {
      nudgeBoard(direction);
      return;
    }

    // Save undo snapshot before mutating state
    undoStack.push(snapshotState());
    if (undoStack.length > MAX_UNDO) {
      undoStack.shift();
    }

    tiles = nextTiles;
    score += gainedScore;
    if (score > bestScore) {
      bestScore = score;
    }

    const spawned = spawnRandomTile();
    renderMoveTransition(ghosts, mergedIds, spawned);
    updateHUD(gainedScore);

    // Audio feedback
    if (maxMergedValue > 0) {
      playMergeSound(maxMergedValue);
    } else {
      playSlideSound();
    }

    // Check milestones
    const justHit2048 = !won && tiles.some((t) => t.value >= 2048);
    const justHit4096 = !reached4096 && tiles.some((t) => t.value >= 4096);

    if (justHit2048) {
      won = true;
      playWinFanfare();
      launchConfetti();
      if (!keepPlaying) {
        setTimeout(showWinOverlay, 240);
      }
    } else if (justHit4096) {
      reached4096 = true;
      playWinFanfare();
      launchConfetti();
      showToast('Incredible! You forged the 4096 tile!');
    }

    // Check Game Over
    if (!hasAvailableMoves()) {
      gameOver = true;
      setTimeout(() => {
        if (gameOver && activeOverlayMode !== 'win') {
          showGameOverOverlay();
        }
      }, 220);
    }

    scheduleSaveState();
  }

  /* ------------------------------------------------------------------------
     Input Handlers (Keyboard + Touch Swipes + Mouse Drag)
     ------------------------------------------------------------------------ */
  const KEY_TO_DIR = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
    w: 'up',
    W: 'up',
    s: 'down',
    S: 'down',
    a: 'left',
    A: 'left',
    d: 'right',
    D: 'right',
    k: 'up',
    j: 'down',
    h: 'left',
    l: 'right',
  };

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      }
      return;
    }

    if (e.altKey) return;

    if (e.key === 'Escape' && activeOverlayMode === 'confirm-reset') {
      hideOverlay();
      return;
    }

    const dir = KEY_TO_DIR[e.key];
    if (dir) {
      e.preventDefault();
      move(dir);
      return;
    }

    if (e.key === 'z' || e.key === 'Z' || e.key === 'u' || e.key === 'U') {
      e.preventDefault();
      undo();
    }
  });

  // Touch Swipes on the Board (instant trigger during touchmove + scroll lock)
  let touchStartX = 0;
  let touchStartY = 0;
  let touchTracking = false;
  let touchFired = false;

  boardEl.addEventListener(
    'touchstart',
    (e) => {
      if (activeOverlayMode || e.touches.length !== 1) return;
      warmUpAudio();
      const touch = e.touches[0];
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchTracking = true;
      touchFired = false;
    },
    { passive: true }
  );

  boardEl.addEventListener(
    'touchmove',
    (e) => {
      if (!touchTracking) return;
      e.preventDefault();
      if (touchFired || e.touches.length !== 1) return;

      const touch = e.touches[0];
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (Math.max(absX, absY) >= 22) {
        touchFired = true;
        move(absX > absY ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
      }
    },
    { passive: false }
  );

  boardEl.addEventListener(
    'touchend',
    (e) => {
      if (!touchTracking) return;
      const alreadyFired = touchFired;
      touchTracking = false;
      touchFired = false;

      // Fallback for ultra-fast flicks that end before a touchmove event fires
      if (alreadyFired || e.changedTouches.length === 0) return;

      const touch = e.changedTouches[0];
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (Math.max(absX, absY) < 22) return;

      move(absX > absY ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
    },
    { passive: true }
  );

  boardEl.addEventListener('touchcancel', () => {
    touchTracking = false;
    touchFired = false;
  });

  // Mouse Drag Support on Desktop
  let mouseStartX = 0;
  let mouseStartY = 0;
  let mouseDragging = false;

  boardEl.addEventListener('mousedown', (e) => {
    if (activeOverlayMode || e.button !== 0) return;
    mouseStartX = e.clientX;
    mouseStartY = e.clientY;
    mouseDragging = true;
  });

  window.addEventListener('mouseup', (e) => {
    if (!mouseDragging) return;
    mouseDragging = false;

    const dx = e.clientX - mouseStartX;
    const dy = e.clientY - mouseStartY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (Math.max(absX, absY) < 30) return;

    if (absX > absY) {
      move(dx > 0 ? 'right' : 'left');
    } else {
      move(dy > 0 ? 'down' : 'up');
    }
  });

  /* ------------------------------------------------------------------------
     Toolbar & Controls Listeners
     ------------------------------------------------------------------------ */
  themeDots.forEach((dot) => {
    dot.addEventListener('click', () => {
      applyTheme(dot.dataset.themeChoice);
    });
  });

  soundBtn.addEventListener('click', () => {
    prefs.sound = !prefs.sound;
    applySoundUI();
    savePrefs();
    if (prefs.sound) {
      playMergeSound(8);
    }
  });

  undoBtn.addEventListener('click', () => undo());
  newGameBtn.addEventListener('click', () => requestNewGame());

  window.addEventListener('pagehide', flushSaveState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSaveState();
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => measureBoard(true));
    ro.observe(boardEl);
  }
  window.addEventListener('resize', () => measureBoard(true), { passive: true });
  window.addEventListener('orientationchange', () => {
    setTimeout(() => measureBoard(true), 120);
  });

  /* ------------------------------------------------------------------------
     Bootstrap
     ------------------------------------------------------------------------ */
  loadPrefs();
  applyTheme(prefs.theme);
  applySoundUI();
  measureBoard(false);

  const restored = loadState();
  if (restored) {
    renderFullBoard({ animateSpawn: false });
    updateHUD();
    if (gameOver) {
      showGameOverOverlay();
    } else if (won && !keepPlaying) {
      showWinOverlay();
    }
  } else {
    startNewGame();
  }

  // Re-sync tile positions after initial paint/viewport settle (especially on iOS Safari)
  requestAnimationFrame(() => measureBoard(true));
})();
