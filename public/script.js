(() => {
  let sessionToken = '';
  try { sessionToken = sessionStorage.getItem('cc-session') || ''; } catch {}
  const socket = io({ transports: ['websocket', 'polling'], tryAllTransports: true, auth: done => done({ sessionToken }) });
  let sessionConflictRetries = 0;
  window.addEventListener('pagehide', () => socket.disconnect());
  window.addEventListener('pageshow', event => { if (event.persisted) socket.connect(); });
  let inRoom = false;
  let roomPlayers = [];
  function playerLabel(number) {
    return roomPlayers.find(player => player.number === number)?.nickname || 'Người chơi';
  }


  // ===== STATE =====
  let selectedSubMode = 'wordle';       // 'wordle' | 'highlow' | 'perm5' (Menu 1P)
  let selectedLobbySubMode = 'wordle';  // 'wordle' | 'highlow' | 'perm5' (Lobby 2P)
  let activeSubMode = 'wordle';         // Current active game subMode
  let maxAttempts = 4;

  let mode = null;              // '1p' | '2p'
  let playerNumber = null;
  let playerGuesses = {};
  let sharedGuesses = 0;
  let historyLimit = Infinity;
  let isMyTurn = true;
  let currentRound = 1;
  let gameActive = false;
  let timerInterval = null;

  // ===== DOM =====
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);
  const show = (el) => el.classList.remove('hidden');
  const hide = (el) => el.classList.add('hidden');
  const phoneLayout = window.matchMedia('(max-width: 600px), (max-width: 900px) and (max-height: 480px) and (pointer: coarse)');

  function syncMatchViewport() {
    const viewport = window.visualViewport;
    const height = viewport?.scale === 1 ? viewport.height : window.innerHeight;
    const shortMatchViewport = phoneLayout.matches && height < 480;
    document.documentElement.classList.toggle('short-match-viewport', shortMatchViewport);
    if (shortMatchViewport && document.activeElement?.id === 'guess-code') revealGuessForm();
  }
  phoneLayout.addEventListener('change', syncMatchViewport);
  window.visualViewport?.addEventListener('resize', syncMatchViewport);
  window.addEventListener('resize', syncMatchViewport);
  syncMatchViewport();

  function showScreen(id) {
    $$('.screen').forEach(screen => screen.classList.toggle('active', screen.id === id));
    document.body.classList.toggle('game-open', id === 'game-screen');
    $('#help-link').classList.toggle('hidden', id !== 'menu-screen');
    window.scrollTo(0, 0);
    document.getElementById(id).querySelector('h1, h2').focus({ preventScroll: true });
  }

  // ===== TURN TIMER HELPERS =====
  function stopTurnTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    hide($('#timer-label'));
  }

  function startTurnTimer(duration) {
    stopTurnTimer();
    if (!gameActive || mode === '1p') return;

    const deadline = performance.now() + duration * 1000;
    show($('#timer-label'));
    updateTimerDisplay(Math.ceil(duration));

    timerInterval = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
      updateTimerDisplay(seconds);
      if (seconds === 0) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
    }, 200);
  }

  function updateTimerDisplay(sec) {
    const labelSec = $('#timer-sec');
    if (labelSec.textContent !== String(sec)) labelSec.textContent = sec;
    $('#timer-label').classList.toggle('warning', sec <= 5);
  }

  // ===== SUBMODE TABS (MENU) =====
  const demoSummaries = {
    wordle: 'Ví dụ Decoder 4D, mật mã 7024 được giải ở lượt thứ ba.',
    highlow: 'Ví dụ HighLow Clash, mật mã lớn hơn 5000, nhỏ hơn 7500 và bằng 7024.',
    perm5: 'Ví dụ PermuRush, hai lượt đầu đúng 0 và 2 vị trí. Mật mã là 31524.'
  };
  const modeButtons = $$('.submode-btn[data-mode]');
  function selectMode(key) {
    selectedSubMode = key;
    modeButtons.forEach(button => {
      const modeKey = button.dataset.mode;
      const selected = modeKey === key;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
      $('#rules-' + modeKey).classList.toggle('hidden', !selected);
      $('#preview-' + modeKey).classList.toggle('hidden', !selected);
    });
    $('#preview-summary').textContent = demoSummaries[key];
  }
  const initialMode = new URL(window.location.href).searchParams.get('mode');
  if (Object.hasOwn(demoSummaries, initialMode)) selectMode(initialMode);
  modeButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      selectMode(btn.dataset.mode);
      const url = new URL(window.location.href);
      if (selectedSubMode === 'wordle') url.searchParams.delete('mode');
      else url.searchParams.set('mode', selectedSubMode);
      window.history.replaceState(null, '', url);
    });
  });

  // ===== SINGLE HIDDEN DIGIT INPUT CONTROLLER =====
  function setupDigitInputs(container, isPerm5 = false) {
    const hiddenInput = container.querySelector('.hidden-real-input');
    const tiles = container.querySelectorAll('.digit-display-tile');
    const tile5 = container.querySelector('[data-index="4"]');

    if (!hiddenInput || !tiles.length) return;

    const targetLength = isPerm5 ? 5 : 4;
    hiddenInput.maxLength = targetLength;
    container.classList.toggle('five-digits', isPerm5);

    if (tile5) {
      if (isPerm5) show(tile5); else hide(tile5);
    }

    function updateTiles() {
      let val = hiddenInput.value;
      if (isPerm5) {
        val = val.replace(/[^1-5]/g, '').slice(0, 5);
      } else {
        val = val.replace(/\D/g, '').slice(0, 4);
      }
      hiddenInput.value = val;

      tiles.forEach((tile, i) => {
        if (i >= targetLength) return;
        tile.textContent = val[i] || '';
        tile.classList.toggle('filled', !!val[i]);
        tile.classList.toggle('active', i === val.length || (i === targetLength - 1 && val.length === targetLength));
      });
    }

    hiddenInput.oninput = updateTiles;
    updateTiles();
  }

  function getDigitValue(container) {
    const hiddenInput = container.querySelector('.hidden-real-input');
    return hiddenInput ? hiddenInput.value : '';
  }

  function clearDigitInputs(container) {
    const hiddenInput = container.querySelector('.hidden-real-input');
    if (hiddenInput) {
      hiddenInput.value = '';
      hiddenInput.dispatchEvent(new Event('input'));
    }
  }

  // ===== RENDER ROWS & GRID =====
  function createGuessRow(guess, result, rowNum, subMode, pNum, nickname) {
    const row = document.createElement('div');

    if (subMode === 'highlow') {
      row.className = 'guess-row guess-row-highlow';

      const num = document.createElement('div');
      num.className = 'guess-row-num';
      num.textContent = rowNum;
      row.appendChild(num);

      for (let i = 0; i < 4; i++) {
        const cell = document.createElement('div');
        cell.className = 'guess-cell';
        cell.textContent = guess[i];
        row.appendChild(cell);
      }

      const badge = document.createElement('div');
      if (result === 'higher') {
        badge.className = 'guess-badge higher';
        badge.textContent = '▲ Lớn hơn';
      } else if (result === 'lower') {
        badge.className = 'guess-badge lower';
        badge.textContent = '▼ Nhỏ hơn';
      } else {
        badge.className = 'guess-badge equal';
        badge.textContent = '✓ Chính xác';
      }
      row.appendChild(badge);
    } else if (subMode === 'perm5') {
      row.className = 'guess-row guess-row-perm';

      const num = document.createElement('div');
      num.className = 'guess-row-num';
      num.textContent = rowNum;
      row.appendChild(num);

      if (pNum) {
        const pBadge = document.createElement('div');
        pBadge.className = `player-tag-badge p${pNum}`;
        const label = nickname || playerLabel(pNum);
        pBadge.textContent = label;
        pBadge.title = label;
        row.appendChild(pBadge);
      }

      for (let i = 0; i < 5; i++) {
        const cell = document.createElement('div');
        cell.className = 'guess-cell';
        cell.textContent = guess[i];
        row.appendChild(cell);
      }

      const badge = document.createElement('div');
      if (result === 5) {
        badge.className = 'guess-badge equal';
        badge.textContent = '✓ Đúng cả 5';
      } else {
        badge.className = 'guess-badge perm-correct';
        badge.textContent = `${result} vị trí đúng`;
      }
      row.appendChild(badge);
    } else {
      row.className = 'guess-row';

      const num = document.createElement('div');
      num.className = 'guess-row-num';
      num.textContent = rowNum;
      row.appendChild(num);

      const clues = {
        2: { style: 'correct', symbol: '✓', label: 'đúng vị trí' },
        1: { style: 'partial', symbol: '↔', label: 'sai vị trí' },
        0: { style: 'wrong', symbol: '×', label: 'không khớp' }
      };
      for (let i = 0; i < 4; i++) {
        const clue = clues[result[i]];
        const cell = document.createElement('div');
        cell.className = 'guess-cell ' + clue.style;
        const digit = document.createElement('span');
        digit.textContent = guess[i];
        const symbol = document.createElement('span');
        symbol.className = 'guess-clue';
        symbol.textContent = clue.symbol;
        symbol.setAttribute('aria-hidden', 'true');
        const description = document.createElement('span');
        description.className = 'visually-hidden';
        description.textContent = ' ' + clue.label;
        cell.append(digit, symbol, description);
        row.appendChild(cell);
      }
    }

    return row;
  }


  const modeTitles = { wordle: 'Decoder 4D', highlow: 'HighLow Clash', perm5: 'PermuRush' };
  const boardHints = {
    wordle: '✓ Đúng vị trí · ↔ Sai vị trí · × Không khớp',
    highlow: 'Gợi ý so sánh mật mã với số bạn vừa đoán.',
    perm5: 'Mỗi hàng cho biết số chữ số nằm đúng vị trí.'
  };
  const roomRules = {
    wordle: 'Decoder 4D (phòng 2 người)',
    highlow: 'HighLow Clash (phòng 2 người)',
    perm5: 'PermuRush · Ghép ngẫu nhiên hoặc tạo phòng 2–4 người'
  };
  let turnId = null;
  let pendingGuess = null;
  let pendingHostStart = false;
  let resultTimer = null;
  const errorTimers = new Map();
  const errorFields = {
    '#nickname-error': '#nickname',
    '#lobby-error': '#input-room-code',
    '#secret-error': '#secret-code',
    '#guess-error': '#guess-code'
  };

  function setEmptyBoard(grid, message) {
    const empty = document.createElement('p');
    empty.className = 'board-empty';
    empty.textContent = message;
    grid.replaceChildren(empty);
    grid.removeAttribute('data-scrollable');
  }

  function appendGuess(grid, guess, result, count, player, nickname, limit = Infinity) {
    const nearEnd = grid.scrollHeight - grid.clientHeight - grid.scrollTop <= 12;
    if (grid.firstElementChild?.classList.contains('board-empty')) grid.replaceChildren();
    if (grid.childElementCount >= limit) grid.firstElementChild.remove();
    grid.appendChild(createGuessRow(guess, result, count, activeSubMode, player, nickname));
    grid.toggleAttribute('data-scrollable', grid.childElementCount > 4);
    if (nearEnd) requestAnimationFrame(() => { grid.scrollTop = grid.scrollHeight; });
  }

  function setButtonPending(button, pending) {
    button.disabled = pending || Boolean(button.closest('form').querySelector('input').readOnly);
    if (pending) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    button.querySelector('.button-label').textContent = pending ? button.dataset.pendingLabel : button.dataset.readyLabel;
  }

  function focusCode(input) {
    if (document.activeElement !== input) input.focus();
    if (input.id === 'guess-code') revealGuessForm();
  }

  function revealGuessForm() {
    if (!document.documentElement.classList.contains('short-match-viewport')) return;
    const form = $('#guess-form');
    if (!form.getClientRects().length) return;
    const { top, bottom } = form.getBoundingClientRect();
    const viewport = window.visualViewport;
    const visibleTop = viewport?.offsetTop ?? 0;
    const visibleBottom = visibleTop + (viewport?.height ?? window.innerHeight);
    if (bottom > visibleBottom) window.scrollBy(0, bottom - visibleBottom + 8);
    else if (top < visibleTop) window.scrollBy(0, top - visibleTop - 8);
  }

  function buildMultiPlayerBoards(players) {
    const container = $('#multi-grid-container');
    container.replaceChildren();
    players.forEach(({ number }) => {
      const section = document.createElement('div');
      section.className = 'board-section';
      const label = document.createElement('h4');
      label.className = 'board-label';
      label.id = 'board-label-p' + number;
      label.textContent = playerLabel(number) + (number === playerNumber ? ' (Bạn)' : '');
      const grid = document.createElement('div');
      grid.className = 'guess-grid';
      grid.id = 'grid-p' + number;
      grid.tabIndex = 0;
      grid.setAttribute('role', 'log');
      grid.setAttribute('aria-labelledby', label.id);
      setEmptyBoard(grid, 'Chưa có dự đoán.');
      section.append(label, grid);
      container.appendChild(section);
      playerGuesses[number] = 0;
    });
  }

  function canSend() {
    if (socket.connected) {
      hideError('#session-notice');
      return true;
    }
    showError('#session-notice', 'Đang kết nối máy chủ. Vui lòng thử lại sau.');
    return false;
  }

  function send(event, data) {
    if (canSend()) socket.emit(event, data);
  }

  function returnToMenu() {
    resetGame();
    showScreen('menu-screen');
  }

  function leaveGame() {
    if (socket.connected) socket.emit('leave-room');
    returnToMenu();
  }

  function prepareGuessEntry(subMode, label) {
    startGame({ subMode, max: null }, label, true);
    $('#round-label').textContent = 'Đang mở ván…';
    hide($('#turn-indicator'));
    show($('#guess-form'));
    // Focusing during the tap lets mobile browsers open their software keyboard.
    focusCode($('#guess-code'));
  }

  function getValidNickname() {
    const nickname = $('#nickname').value.trim();
    if (!nickname || Array.from(nickname).length > 20 || /[\u0000-\u001f\u007f]/.test(nickname)) return '';
    return nickname;
  }

  function saveNickname() {
    const nickname = getValidNickname();
    if (!nickname) {
      try {
        sessionStorage.removeItem('cc-nickname');
        localStorage.removeItem('cc-nickname');
      } catch {}
      return false;
    }
    try { sessionStorage.setItem('cc-nickname', nickname); } catch {}
    try { localStorage.setItem('cc-nickname', nickname); } catch {}
    if (socket.connected) socket.emit('set-nickname', { nickname });
    return true;
  }

  function requireNickname(message = 'Vui lòng nhập tên hiển thị trước khi chơi đối kháng.') {
    if (saveNickname()) {
      hideError('#nickname-error');
      return true;
    }
    if (!$('#menu-screen').classList.contains('active')) returnToMenu();
    showFieldError('#nickname', '#nickname-error', message);
    return false;
  }

  try { $('#nickname').value = sessionStorage.getItem('cc-nickname') ?? localStorage.getItem('cc-nickname') ?? ''; } catch {}
  $('#nickname').addEventListener('change', saveNickname);

  $('#btn-1p').addEventListener('click', () => {
    if (!canSend()) return;
    hideError('#nickname-error');
    saveNickname();
    mode = '1p';
    if (phoneLayout.matches) prepareGuessEntry(selectedSubMode, 'Chơi đơn');
    socket.emit('start-1p', { subMode: selectedSubMode });
  });
  function getInviteCodeFromUrl() {
    const code = new URL(window.location.href).searchParams.get('room')?.toUpperCase() || '';
    return /^[A-HJ-NP-Z2-9]{5}$/.test(code) ? code : '';
  }
  function openLobby() {
    mode = '2p';
    selectedLobbySubMode = selectedSubMode;
    $('#lobby-selected-mode-tag').textContent = roomRules[selectedLobbySubMode];
    const invite = getInviteCodeFromUrl();
    if (invite && !$('#input-room-code').value.trim()) $('#input-room-code').value = invite;
    showScreen('lobby-screen');
  }
  $('#btn-2p').addEventListener('click', () => {
    if (!requireNickname()) return;
    openLobby();
  });
  const inviteCode = getInviteCodeFromUrl();
  if (inviteCode) {
    $('#input-room-code').value = inviteCode;
    if (getValidNickname()) openLobby();
    else showFieldError('#nickname', '#nickname-error', 'Nhập tên hiển thị trước khi vào phòng.');
  }

  async function copyInvite(asLink) {
    const code = $('#room-code-display').textContent;
    const url = new URL(window.location.pathname, window.location.origin);
    url.searchParams.set('room', code);
    url.searchParams.set('mode', selectedLobbySubMode);
    const value = asLink ? url.href : code;

    hide($('#invite-fallback'));
    try {
      await navigator.clipboard.writeText(value);
      $('#invite-status').textContent = asLink ? 'Đã sao chép link mời.' : 'Đã sao chép mã phòng.';
    } catch {
      const input = $('#invite-value');
      input.value = value;
      show($('#invite-fallback'));
      input.focus();
      input.select();
      $('#invite-status').textContent = 'Sao chép nội dung đã chọn để gửi cho bạn.';
    }
  }
  $('#btn-copy-code').addEventListener('click', () => copyInvite(false));
  $('#btn-copy-invite').addEventListener('click', () => copyInvite(true));
  $('#btn-back-lobby').addEventListener('click', leaveGame);
  $('#btn-random-match').addEventListener('click', () => {
    if (requireNickname()) send('find-random-match', { subMode: selectedLobbySubMode });
  });
  $('#btn-create-room').addEventListener('click', () => {
    if (requireNickname()) send('create-room', { subMode: selectedLobbySubMode });
  });
  $('#btn-start-host').addEventListener('click', () => {
    if (!canSend()) return;
    if (phoneLayout.matches) {
      pendingHostStart = true;
      if (selectedLobbySubMode === 'perm5') {
        prepareGuessEntry('perm5', playerLabel(playerNumber));
      } else {
        showSecretEntry(true);
      }
    }
    socket.timeout(5000).emit('start-game-host', (error, response) => {
      if (!error && response?.ok) return;
      if (mode !== '2p' || (!pendingHostStart && !$('#lobby-screen').classList.contains('active'))) return;
      if (pendingHostStart) {
        pendingHostStart = false;
        showScreen('lobby-screen');
      }
      showError('#lobby-error', response?.message || 'Chưa nhận được xác nhận bắt đầu. Hãy thử lại.');
    });
  });
  $('#join-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!requireNickname()) return;
    const roomId = $('#input-room-code').value.trim();
    if (!roomId) return showFieldError('#input-room-code', '#lobby-error', 'Nhập mã phòng gồm 5 ký tự.');
    send('join-room', { roomId });
  });

  setupDigitInputs($('#secret-inputs'));
  $('#secret-form').addEventListener('submit', event => {
    event.preventDefault();
    const button = $('#btn-set-secret');
    if (button.disabled || $('#secret-code').readOnly) return;
    const secret = getDigitValue($('#secret-inputs'));
    if (!/^\d{4}$/.test(secret)) return showFieldError('#secret-code', '#secret-error', 'Nhập đủ 4 chữ số.');
    if (!canSend()) return;
    hideError('#secret-error');
    setButtonPending(button, true);
    socket.timeout(5000).emit('set-secret', { secret }, (error, response) => {
      if (!$('#secret-screen').classList.contains('active')) return;
      if (error || !response?.ok) {
        setButtonPending(button, false);
        showError('#secret-error', response?.message || 'Chưa nhận được xác nhận từ máy chủ.');
      }
    });
  });
  $('#btn-back-secret').addEventListener('click', () => {
    if (confirm('Thoát trò chơi?')) leaveGame();
  });
  $('#btn-back-game').addEventListener('click', () => {
    if (confirm('Thoát trò chơi?')) leaveGame();
  });
  $('#btn-play-again').addEventListener('click', leaveGame);
  $('#btn-rematch').addEventListener('click', () => {
    if (!canSend()) return;
    socket.timeout(5000).emit('return-to-room', (error, response) => {
      if ((error || !response?.ok) && $('#result-screen').classList.contains('active')) {
        showError('#result-error', response?.message || 'Chưa thể về sảnh. Hãy thử lại.');
      }
    });
  });
  $('#room-mode').addEventListener('change', event => send('change-room-submode', { subMode: event.target.value }));


  $('#guess-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!gameActive || pendingGuess || (mode === '2p' && !isMyTurn)) return;

    const guess = getDigitValue($('#guess-inputs'));
    if (activeSubMode === 'perm5') {
      if (!/^[1-5]{5}$/.test(guess) || new Set(guess).size !== 5) {
        return showFieldError('#guess-code', '#guess-error', 'Nhập đủ 5 chữ số khác nhau từ 1 đến 5.');
      }
    } else if (!/^\d{4}$/.test(guess)) {
      return showFieldError('#guess-code', '#guess-error', 'Nhập đủ 4 chữ số (0–9).');
    }
    if (!canSend()) return;

    hideError('#guess-error');
    const submission = { guess, turnId };
    pendingGuess = submission;
    setButtonPending($('#btn-guess'), true);
    socket.timeout(5000).emit(mode === '1p' ? 'guess-1p' : 'guess-2p', submission, (error, response) => {
      if (pendingGuess !== submission) return;
      pendingGuess = null;
      setButtonPending($('#btn-guess'), false);
      if (!gameActive) $('#btn-guess').disabled = true;
      if (error || !response?.ok) {
        showError('#guess-error', response?.message || 'Chưa nhận được xác nhận từ máy chủ.');
        return;
      }
      const input = $('#guess-inputs .hidden-real-input');
      if (input.value === guess) clearDigitInputs($('#guess-inputs'));
    });
    if (mode === '1p') focusCode($('#guess-code'));
  });

  function startGame(data, label, preparing = false, showGameScreen = true) {
    clearTimeout(resultTimer);
    const sameScreen = $('#game-screen').classList.contains('active');
    gameActive = !preparing;
    pendingGuess = null;
    currentRound = data.round ?? 1;
    activeSubMode = data.subMode;
    maxAttempts = data.max;
    playerGuesses = {};
    sharedGuesses = 0;
    historyLimit = data.historyLimit ?? Infinity;

    setupDigitInputs($('#guess-inputs'), activeSubMode === 'perm5');
    if (!sameScreen || preparing) clearDigitInputs($('#guess-inputs'));
    hideError('#guess-error');
    setButtonPending($('#btn-guess'), false);
    if (preparing) $('#btn-guess').disabled = true;
    $('#guess-instruction').textContent = activeSubMode === 'perm5' ? 'Nhập các số từ 1 đến 5, mỗi số một lần' : 'Nhập 4 chữ số';
    setEmptyBoard($('#grid-1p'), 'Dự đoán đầu tiên sẽ xuất hiện ở đây.');
    const roster = $('#turn-roster');
    roster.replaceChildren();
    roster.classList.toggle('hidden', mode !== '2p' || activeSubMode !== 'perm5' || preparing);
    $('#submode-label').textContent = modeTitles[activeSubMode];
    $('#game-clue-help').textContent = boardHints[activeSubMode];
    $('#mode-label').textContent = label;
    hide($('#turn-status'));

    const singleBoard = mode === '1p' || activeSubMode === 'perm5';
    $('#board-1p').classList.toggle('hidden', !singleBoard);
    $('#board-multi').classList.toggle('hidden', singleBoard);
    if (!singleBoard) buildMultiPlayerBoards(data.players);
    if (!sameScreen && showGameScreen) showScreen('game-screen');
  }

  socket.on('game-started-1p', data => {
    if (mode !== '1p') return;
    startGame(data, 'Chơi đơn');
    hide($('#turn-indicator'));
    show($('#guess-form'));
    updateRoundLabel();
    focusCode($('#guess-code'));
  });

  socket.on('guess-result-1p', data => {
    if (mode !== '1p' || !gameActive) return;
    appendGuess($('#grid-1p'), data.guess, data.result, data.attemptsUsed);
    currentRound = data.attemptsUsed + (data.gameOver ? 0 : 1);
    updateRoundLabel();
    if (data.gameOver) {
      queueResult(
        data.won ? 'win' : 'lose',
        data.won ? 'Giải mã thành công sau ' + data.attemptsUsed + ' lượt!' : 'Hết lượt! Bạn chưa giải được mật mã.',
        [{ label: 'Mật mã bí mật', number: data.secret }]
      );
    }
  });

  function kickButton(player, roomId, errorSelector) {
    const name = playerLabel(player.number);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-outline kick-player';
    let confirmTimer = null;
    function resetConfirm() {
      clearTimeout(confirmTimer);
      delete button.dataset.confirm;
      button.textContent = 'Mời rời';
      button.setAttribute('aria-label', 'Mời rời phòng, người chơi ' + name);
    }
    resetConfirm();
    button.addEventListener('click', () => {
      if (!canSend()) return;
      if (button.dataset.confirm !== 'true') {
        button.dataset.confirm = 'true';
        button.textContent = 'Xác nhận?';
        button.setAttribute('aria-label', 'Xác nhận? Mời ' + name + ' rời phòng');
        confirmTimer = setTimeout(resetConfirm, 3000);
        return;
      }
      clearTimeout(confirmTimer);
      button.disabled = true;
      socket.timeout(5000).emit('kick-player', { roomId, playerId: player.id }, (error, response) => {
        if (!error && response?.ok) return;
        button.disabled = false;
        resetConfirm();
        if (button.isConnected) showError(errorSelector, response?.message || 'Chưa thể mời người chơi rời phòng. Hãy thử lại.');
      });
    });
    return button;
  }

  function renderLobby(data) {
    if (mode !== '2p') return;
    clearTimeout(resultTimer);
    inRoom = true;
    gameActive = false;
    stopTurnTimer();
    roomPlayers = data.players;
    selectedLobbySubMode = data.subMode;
    if (!$('#lobby-screen').classList.contains('active')) showScreen('lobby-screen');
    hideError('#lobby-error');
    playerNumber = data.playerNumber;
    hide($('#lobby-options'));
    show($('#room-info'));
    const code = $('#room-code-display');
    if (code.textContent !== data.roomId) {
      hide($('#invite-fallback'));
      $('#invite-status').textContent = '';
    }
    code.textContent = data.roomId;
    const url = new URL(window.location.href);
    if (url.searchParams.has('room')) {
      url.searchParams.delete('room');
      window.history.replaceState(null, '', url);
    }
    $('#room-submode-display').textContent = modeTitles[data.subMode] + ' · ' +
      (data.isPublic ? 'Phòng ghép ngẫu nhiên' : 'Phòng riêng') +
      ' (' + data.players.length + '/' + data.capacity + ' người)';

    const list = $('#players-list-box');
    list.replaceChildren();
    data.players.forEach(player => {
      const item = document.createElement('li');
      item.className = 'player-badge-item';
      const self = player.number === playerNumber;
      item.classList.toggle('is-me', self);
      const name = document.createElement('span');
      name.textContent = playerLabel(player.number) + (self ? ' (Bạn)' : '') + ' · ' + player.wins + ' thắng' + (!player.connected ? ' · Đang kết nối lại…' : data.phase === 'finished' && !player.returned ? ' · Đang xem kết quả' : '');
      item.appendChild(name);
      if (player.isHost) {
        const tag = document.createElement('span');
        tag.className = 'player-host-tag';
        tag.textContent = 'Chủ phòng';
        item.appendChild(tag);
      } else if (data.isHost && !self) {
        item.appendChild(kickButton(player, data.roomId, '#lobby-error'));
      }
      list.appendChild(item);
    });

    $('#room-mode-field').classList.toggle('hidden', !data.isHost || Boolean(data.isPublic));
    $('#room-mode').value = data.subMode;
    $('#room-mode').disabled = data.phase !== 'waiting';
    $('#host-controls').classList.toggle('hidden', !data.isHost);
    $('#waiting-host-start').classList.toggle('hidden', data.isHost);
    const start = $('#btn-start-host');
    start.disabled = !data.canStart;
    start.textContent = data.canStart ? 'Bắt đầu (' + data.players.length + ' người)' : 'Bắt đầu';
    const notice = data.phase === 'finished' ? 'Đang chờ mọi người xem xong kết quả.' :
      data.players.some(player => !player.connected) ? 'Đang chờ người chơi kết nối lại…' :
      data.notice ||
      (data.players.length < 2
        ? (data.isPublic ? 'Đang chờ người chơi khác ghép vào (' + data.players.length + '/' + data.capacity + '). Cần ít nhất 2 người để bắt đầu.' : 'Cần ít nhất 2 người để bắt đầu.')
        : (data.isPublic && data.players.length < data.capacity
          ? 'Phòng ghép ngẫu nhiên (' + data.players.length + '/' + data.capacity + '). ' + (data.isHost ? 'Bạn có thể bắt đầu ngay hoặc chờ thêm người.' : 'Đang chờ chủ phòng bắt đầu hoặc thêm người chơi…')
          : ''));
    $('#lobby-notice').textContent = notice;
    $('#lobby-notice').classList.toggle('hidden', !notice);
  }
  socket.on('room-updated', renderLobby);

  socket.on('your-info', data => {
    if (mode === '2p') { playerNumber = data.playerNumber; inRoom = true; }
  });
  function showSecretEntry(preparing = false) {
    if (!$('#secret-screen').classList.contains('active')) {
      clearDigitInputs($('#secret-inputs'));
      showScreen('secret-screen');
    }
    hideError('#secret-error');
    hide($('#waiting-secret'));
    const input = $('#secret-inputs .hidden-real-input');
    input.readOnly = false;
    const button = $('#btn-set-secret');
    setButtonPending(button, false);
    button.disabled = preparing;
    show(button);
    focusCode(input);
  }
  socket.on('room-ready', () => {
    if (mode !== '2p') return;
    pendingHostStart = false;
    showSecretEntry();
  });
  socket.on('secret-set', () => {
    if (!$('#secret-screen').classList.contains('active')) return;
    $('#secret-inputs .hidden-real-input').readOnly = true;
    setButtonPending($('#btn-set-secret'), false);
    hide($('#btn-set-secret'));
    show($('#waiting-secret'));
    $('#waiting-secret').focus();
  });

  socket.on('game-started-2p', data => {
    if (mode !== '2p') return;
    inRoom = true;
    roomPlayers = data.players;
    const keepDraft = pendingHostStart && $('#game-screen').classList.contains('active');
    pendingHostStart = false;
    startGame(data, playerLabel(playerNumber));
    updateTurn(data, keepDraft);
  });

  function renderRoomGuess(data) {
    if (mode !== '2p' || !gameActive) return;
    const player = data.playerNumber;
    if (activeSubMode === 'perm5') {
      sharedGuesses = data.guessNumber ?? sharedGuesses + 1;
      appendGuess($('#grid-1p'), data.guess, data.result, sharedGuesses, player, data.nickname, historyLimit);
      if (sharedGuesses > historyLimit) {
        $('#game-clue-help').textContent = boardHints.perm5 + ' Bảng hiển thị ' + historyLimit + ' dự đoán gần nhất.';
      }
      updateRoundLabel();
    } else {
      playerGuesses[player]++;
      appendGuess($('#grid-p' + player), data.guess, data.result, playerGuesses[player]);
    }
  }
  socket.on('guess-broadcast-2p', renderRoomGuess);

  function renderTurnRoster(currentTurn) {
    const roster = $('#turn-roster');
    if (roster.classList.contains('hidden')) return;
    roster.replaceChildren(...roomPlayers.map(player => {
      const entry = document.createElement('li');
      entry.className = 'roster-player p' + player.number;
      if (player.number === currentTurn) entry.setAttribute('aria-current', 'step');
      const name = document.createElement('span');
      name.className = 'roster-name';
      name.textContent = playerLabel(player.number);
      const status = document.createElement('span');
      status.textContent = [
        player.number === playerNumber ? 'Bạn' : '',
        player.isHost ? 'Chủ phòng' : '',
        player.number === currentTurn ? 'Đến lượt' : '',
        !player.connected ? 'Mất kết nối' : ''
      ].filter(Boolean).join(' · ');
      entry.append(name);
      if (status.textContent) entry.append(status);
      return entry;
    }));
  }

  function updateTurn(data, keepDraft = false) {
    if (data.players) roomPlayers = data.players;
    currentRound = data.round;
    isMyTurn = playerNumber === data.currentTurn;
    turnId = data.turnId;
    renderTurnRoster(data.currentTurn);
    updateRoundLabel();
    $$('.board-label').forEach(label => label.classList.toggle('active-turn', label.id === 'board-label-p' + data.currentTurn));
    const turnIndicator = $('#turn-indicator');
    const guessForm = $('#guess-form');
    const hadGuessFocus = guessForm.contains(document.activeElement);
    const canGuess = isMyTurn && !data.paused;
    if (data.paused) {
      const missing = roomPlayers.filter(player => !player.connected).map(player => playerLabel(player.number));
      $('#turn-indicator-text').textContent = 'Tạm dừng. Đang chờ ' + missing.join(', ') + ' kết nối lại…';
      stopTurnTimer();
    } else {
      $('#turn-indicator-text').textContent = isMyTurn ? 'Đến lượt bạn' : 'Lượt của ' + playerLabel(data.currentTurn);
      startTurnTimer(data.turnDuration);
    }
    $('#turn-status').classList.toggle('hidden', !canGuess);
    turnIndicator.classList.toggle('hidden', canGuess);
    guessForm.classList.toggle('hidden', !canGuess);
    if (canGuess) {
      if (!keepDraft) clearDigitInputs($('#guess-inputs'));
      focusCode($('#guess-code'));
    } else if (hadGuessFocus) {
      turnIndicator.focus();
    }
  }

  socket.on('turn-update', data => {
    if (mode === '2p' && gameActive) updateTurn(data);
  });
  socket.on('turn-timeout-notice', ({ playerNumber: previousPlayer }) => {
    if (mode === '2p' && gameActive) {
      showError('#guess-error', previousPlayer === playerNumber
        ? 'Bạn đã hết thời gian đoán.'
        : playerLabel(previousPlayer) + ' đã hết thời gian đoán.', 3500);
    }
  });
  function showRoomResult(data, immediate = false) {
    if (mode !== '2p' || !gameActive) return;
    renderScores(data.players || roomPlayers);
    const secrets = data.subMode === 'perm5'
      ? [{ label: 'Mật mã bí mật', number: data.secrets.secret }]
      : [
          { label: 'Mật mã của ' + playerLabel(1), number: data.secrets.player1 },
          { label: 'Mật mã của ' + playerLabel(2), number: data.secrets.player2 }
        ];
    const messages = {
      win: 'Bạn đã chiến thắng!',
      lose: playerLabel(data.winnerNumber) + ' giành chiến thắng.',
      draw: 'Cả hai người chơi đoán đúng trong cùng một vòng.',
      'both-lose': 'Hết lượt! Cả hai người chơi đều chưa tìm ra mật mã.'
    };
    queueResult(data.result, messages[data.result], secrets, immediate);
  }
  socket.on('game-over-2p', showRoomResult);

  function endSession(message) {
    if (!mode) return;
    returnToMenu();
    showError('#session-notice', message, 8000);
  }
  socket.on('opponent-disconnected', () => endSession('Một người chơi đã rời phòng. Trận đấu đã đóng.'));
  socket.on('host-left-room', data => endSession(data.message));
  socket.on('room-closed', data => endSession(data.message));
  socket.on('room-kicked', data => endSession(data.message));
  socket.on('error-msg', data => {
    if (mode !== '2p') {
      showError('#session-notice', data.message, 5000);
      return;
    }
    if (pendingHostStart) {
      pendingHostStart = false;
      showScreen('lobby-screen');
    }
    $('#room-mode').value = selectedLobbySubMode;
    showError('#lobby-error', data.message);
  });
  function setConnection(state, label) {
    const connection = $('#connection-state');
    connection.dataset.state = state;
    connection.textContent = label;
  }
  socket.on('disconnect', () => {
    setConnection('offline', 'Mất kết nối');
    pendingGuess = null;
    if (mode === '2p' && inRoom) {
      stopTurnTimer();
      hide($('#guess-form'));
      show($('#turn-indicator'));
      $('#turn-indicator-text').textContent = 'Mất mạng. Đang thử kết nối lại, phòng được giữ tối đa 30 giây…';
      showError('#session-notice', 'Đang kết nối lại. Phòng được giữ tối đa 30 giây.');
    } else if (mode) endSession('Mất kết nối. Hãy bắt đầu ván mới khi kết nối trở lại.');
  });
  socket.on('connect_error', error => {
    setConnection('offline', 'Mất kết nối');
    if (error.data?.code !== 'SESSION_IN_USE') return;
    // A reload can reconnect before the previous transport has finished closing.
    if (sessionConflictRetries < 5) {
      sessionConflictRetries++;
      setTimeout(() => { if (!socket.connected) socket.connect(); }, 500);
    } else {
      showError('#session-notice', error.message);
    }
  });
  socket.on('connect', () => {
    sessionConflictRetries = 0;
    setConnection('online', 'Đã kết nối');
    saveNickname();
  });
  socket.on('session-token', data => {
    sessionToken = data.token;
    try { sessionStorage.setItem('cc-session', sessionToken); } catch {}
  });
  socket.on('session-ended', () => {
    if (inRoom) endSession('Phiên cũ đã kết thúc. Hãy tạo hoặc vào phòng mới.');
  });
  socket.on('room-presence', data => {
    roomPlayers = data.players;
    if (mode !== '2p' || !inRoom) return;
    if (gameActive) {
      updateTurn(data, isMyTurn && playerNumber === data.currentTurn);
      if (data.departed) {
        const name = data.departed.nickname || playerLabel(data.departed.playerNumber);
        showError('#guess-error', name + ' đã rời phòng.' + (data.paused ? '' : ' Ván tiếp tục.'), 3500);
      }
    }
    else if ($('#secret-screen').classList.contains('active')) {
      const waiting = data.players.some(player => !player.connected);
      $('#btn-set-secret').disabled = waiting;
      showError('#secret-error', waiting ? 'Đang chờ người chơi kết nối lại…' : '');
    }
  });
  socket.on('session-restored', data => {
    hideError('#session-notice');
    mode = '2p';
    inRoom = true;
    playerNumber = data.playerNumber;
    roomPlayers = data.players;
    selectedLobbySubMode = data.subMode;
    if (data.inLobby) {
      renderLobby(data);
    } else if (data.phase === 'setting') {
      showSecretEntry();
      if (data.secretSet) {
        $('#secret-code').readOnly = true;
        hide($('#btn-set-secret'));
        show($('#waiting-secret'));
      }
    } else if (data.phase === 'finished') {
      startGame(data, playerLabel(playerNumber), false, false);
      for (const guess of data.history) renderRoomGuess(guess);
      showRoomResult(data.result, true);
    } else {
      startGame(data, playerLabel(playerNumber));
      for (const guess of data.history) renderRoomGuess(guess);
      updateTurn(data, true);
    }
  });

  function renderScores(players) {
    roomPlayers = players;
    const list = $('#session-scores');
    list.replaceChildren();
    for (const player of players) {
      const item = document.createElement('li');
      item.textContent = playerLabel(player.number) + ' · ' + player.wins + ' thắng';
      list.appendChild(item);
    }
  }

  function updateRoundLabel() {
    $('#round-label').textContent = maxAttempts === null
      ? 'Đã đoán ' + sharedGuesses + ' lần'
      : 'Lượt ' + currentRound + ' / ' + maxAttempts;
  }

  function queueResult(type, message, secrets, immediate = false) {
    gameActive = false;
    $('#btn-guess').disabled = true;
    stopTurnTimer();
    if (immediate) showResult(type, message, secrets);
    else resultTimer = setTimeout(() => showResult(type, message, secrets), 700);
  }

  function showResult(type, message, secrets) {
    const titles = { win: 'Chiến thắng', lose: 'Thua cuộc', draw: 'Hòa trận', 'both-lose': 'Hết lượt' };
    const iconBox = $('#result-icon');
    iconBox.className = 'result-emoji result-' + type;
    iconBox.querySelectorAll('[data-result-icon]').forEach(icon => {
      icon.classList.toggle('hidden', icon.dataset.resultIcon !== type);
    });
    $('#result-title').textContent = titles[type];
    $('#result-message').textContent = message;
    const box = $('#result-secrets');
    box.replaceChildren();
    secrets.forEach(secret => {
      const item = document.createElement('div');
      item.className = 'secret-reveal';
      const label = document.createElement('div');
      label.className = 'secret-label';
      label.textContent = secret.label;
      const number = document.createElement('div');
      number.className = 'secret-number';
      number.textContent = secret.number;
      item.append(label, number);
      box.appendChild(item);
    });
    hideError('#result-error');
    $('#btn-rematch').classList.toggle('hidden', mode !== '2p' || !inRoom);
    $('#session-scores').classList.toggle('hidden', mode !== '2p');
    showScreen('result-screen');
  }

  function showError(selector, message, duration = 0) {
    hideError(selector);
    const element = $(selector);
    element.textContent = message;
    if (duration) errorTimers.set(selector, setTimeout(() => hideError(selector), duration));
  }

  Object.entries(errorFields).forEach(([selector, field]) => {
    $(field).addEventListener('input', () => {
      if ($(field).hasAttribute('aria-invalid') || field === '#input-room-code') hideError(selector);
    });
  });

  function showFieldError(field, selector, message) {
    showError(selector, message);
    const input = $(field);
    input.setAttribute('aria-invalid', 'true');
    focusCode(input);
  }

  function hideError(selector) {
    clearTimeout(errorTimers.get(selector));
    errorTimers.delete(selector);
    $(selector).textContent = '';
    if (errorFields[selector]) $(errorFields[selector]).removeAttribute('aria-invalid');
  }

  function resetGame() {
    clearTimeout(resultTimer);
    stopTurnTimer();
    inRoom = false;
    mode = null;
    playerNumber = null;
    gameActive = false;
    pendingGuess = null;
    pendingHostStart = false;
    turnId = null;
    show($('#lobby-options'));
    hide($('#room-info'));
    $('#input-room-code').value = '';
    hide($('#invite-fallback'));
    $('#invite-status').textContent = '';
    hideError('#lobby-error');
    hideError('#secret-error');
    hideError('#guess-error');
  }

})();
