const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { randomBytes, randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const proxyAddress = require('proxy-addr');

function genRoomId() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = '';
  for (let i = 0; i < 5; i++) r += c[Math.floor(Math.random() * c.length)];
  return r;
}

function genSecret() {
  return String(Math.floor(Math.random() * 10000)).padStart(4, '0');
}

// Generate secret permutation of [1, 2, 3, 4, 5]
function genPermutation5() {
  const arr = ['1', '2', '3', '4', '5'];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

// Wordle evaluation (3-state)
function evaluate(guess, secret) {
  const result = [0, 0, 0, 0];
  const used = [false, false, false, false];
  for (let i = 0; i < 4; i++) {
    if (guess[i] === secret[i]) { result[i] = 2; used[i] = true; }
  }
  for (let i = 0; i < 4; i++) {
    if (result[i] === 2) continue;
    for (let j = 0; j < 4; j++) {
      if (!used[j] && guess[i] === secret[j]) { result[i] = 1; used[j] = true; break; }
    }
  }
  return result;
}

// High/Low evaluation
function evaluateHighLow(guess, secret) {
  const g = parseInt(guess, 10);
  const s = parseInt(secret, 10);
  if (g < s) return 'higher';
  if (g > s) return 'lower';
  return 'equal';
}

function isPermutationValid(str) {
  return typeof str === 'string' && /^[1-5]{5}$/.test(str) && new Set(str).size === 5;
}

// Permutation 5 evaluation (count exact position matches)
function evaluatePermutation(guess, secret) {
  let correct = 0;
  for (let i = 0; i < 5; i++) {
    if (guess[i] === secret[i]) correct++;
  }
  return { correct, won: correct === 5 };
}

const DEFAULT_PLAYER_NAMES = ['Cáo', 'Gấu', 'Mèo', 'Cú'];

const MODES = {
  wordle: { soloMax: 4, roomMax: 4, capacity: 2, generate: genSecret },
  highlow: { soloMax: 15, roomMax: 15, capacity: 2, generate: genSecret },
  perm5: { soloMax: 99, roomMax: null, capacity: 4, generate: genPermutation5 }
};

function getMode(payload) {
  const subMode = payload?.subMode;
  return typeof subMode === 'string' && Object.hasOwn(MODES, subMode) ? subMode : 'wordle';
}

function isFourDigits(value) {
  return typeof value === 'string' && /^\d{4}$/.test(value);
}

function isGuessValid(guess, subMode) {
  return subMode === 'perm5' ? isPermutationValid(guess) : isFourDigits(guess);
}

function scoreGuess(guess, secret, subMode) {
  if (subMode === 'perm5') {
    const { correct, won } = evaluatePermutation(guess, secret);
    return { result: correct, won };
  }
  if (subMode === 'highlow') {
    const result = evaluateHighLow(guess, secret);
    return { result, won: result === 'equal' };
  }
  const result = evaluate(guess, secret);
  return { result, won: result.every(score => score === 2) };
}

function createGameServer({
  turnMs = 30000,
  roomIdleMs = 15 * 60 * 1000,
  reconnectMs = 30000,
  maxConnectionsPerIp = 50,
  maxRooms = 1000,
  maxSessions = 10000,
  maxRoomHistory = 480,
  rateLimitMax = 150,
  rateLimitWindowMs = 5000,
  trustProxy = process.env.TRUST_PROXY || false,
  allowedOrigins = (process.env.CORS_ORIGIN || process.env.RENDER_EXTERNAL_URL || '')
    .split(',').map(origin => origin.trim()).filter(Boolean)
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  const isTrustedProxy = app.get('trust proxy fn');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    );
    next();
  });

  const server = http.createServer(app);
  const browserOrigins = new Set(allowedOrigins.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error('CORS_ORIGIN must contain only HTTP(S) origins');
    }
    return url.origin;
  }));
  function allowsOrigin(request) {
    const { origin, host } = request.headers;
    // Same-origin polling and native clients can omit the browser Origin header.
    if (origin === undefined) return true;
    if (browserOrigins.size) return browserOrigins.has(origin);
    const forwardedHttps = isTrustedProxy(request.socket.remoteAddress, 0) && request.headers['x-forwarded-proto'] === 'https';
    const scheme = request.socket.encrypted || forwardedHttps ? 'https' : 'http';
    return Boolean(host) && origin === scheme + '://' + host;
  }
  const io = new Server(server, {
    maxHttpBufferSize: 16 * 1024,
    allowRequest: (request, callback) => callback(null, allowsOrigin(request)),
    ...(browserOrigins.size ? { cors: { origin: [...browserOrigins], credentials: true } } : {})
  });
  io.engine.use((request, response, next) => {
    // Engine.IO calls allowRequest on new sessions. Check existing-session upgrades too.
    if (request.headers.upgrade?.toLowerCase() === 'websocket' && !allowsOrigin(request)) {
      return next(new Error('Origin is not allowed'));
    }
    next();
  });
  const soloGames = new Map();
  const sessions = new Map();
  const playersById = new Map();
  const rooms = new Map();
  const playerRoom = new Map();
  const connectionsByIp = new Map();

  app.get('/health', (req, res) => {
    const revision = process.env.RENDER_GIT_COMMIT;
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      rooms: rooms.size,
      sessions: sessions.size,
      uptime: Math.floor(process.uptime()),
      ...(/^[a-f0-9]{40}$/i.test(revision ?? '') ? { revision } : {})
    });
  });
  app.use(express.static(path.join(__dirname, 'public')));

  function deleteRoom(room) {
    clearTimeout(room.turnTimer);
    clearTimeout(room.idleTimer);
    for (const player of room.players) {
      playerRoom.delete(player.id);
      player.leave(room.id);
    }
    rooms.delete(room.id);
  }

  function touchRoom(room) {
    clearTimeout(room.idleTimer);
    room.idleTimer = setTimeout(() => {
      io.to(room.id).emit('room-closed', { message: 'Phòng đã đóng do không có hoạt động.' });
      deleteRoom(room);
    }, roomIdleMs);
  }

  function createRoom(host, subMode, isPublic = false) {
    let id;
    do { id = genRoomId(); } while (rooms.has(id));
    const room = {
      id, host, subMode, isPublic, players: [], secrets: new Map(), winners: new Set(),
      history: [], scores: new Map(), returned: new Set(), seats: new Map(), kicked: new Set(),
      paused: false, turn: 0, round: 1, turnId: 0, phase: 'waiting'
    };
    rooms.set(id, room);
    addPlayer(room, host);
    return room;
  }

  function addPlayer(room, socket) {
    room.players.push(socket);
    playerRoom.set(socket.id, room);
    socket.join(room.id);
    touchRoom(room);
  }

  function playerNumber(room, player) {
    return room.seats.get(player?.id) ?? room.players.indexOf(player) + 1;
  }

  function displayName(room, player) {
    return player.nickname || DEFAULT_PLAYER_NAMES[playerNumber(room, player) - 1];
  }

  function playersInfo(room) {
    return room.players.map(player => ({
      id: player.id, number: playerNumber(room, player), isHost: player === room.host, nickname: displayName(room, player),
      wins: room.scores.get(player.id) ?? 0, connected: player.connected, returned: room.returned.has(player.id)
    }));
  }

  function canStart(room) {
    return room.phase === 'waiting' && room.players.length >= 2 &&
      room.players.length <= MODES[room.subMode].capacity && room.players.every(player => player.connected);
  }

  function lobbyInfo(room, player) {
    return {
      roomId: room.id, phase: room.phase, subMode: room.subMode, isPublic: room.isPublic,
      capacity: MODES[room.subMode].capacity, max: MODES[room.subMode].roomMax,
      playerNumber: playerNumber(room, player), isHost: player === room.host,
      players: playersInfo(room), canStart: canStart(room), notice: room.notice
    };
  }

  function broadcastRoomUpdate(room) {
    for (const player of room.players) {
      if (room.phase === 'waiting' || room.returned.has(player.id)) {
        player.emit('room-updated', lobbyInfo(room, player));
      }
    }
  }

  function reopenLobby(room) {
    room.phase = 'waiting';
    room.seats.clear();
    room.returned.clear();
  }

  function updateResultsLobby(room) {
    if (room.players.every(player => room.returned.has(player.id))) reopenLobby(room);
    broadcastRoomUpdate(room);
  }

  function leaveCurrentRoom(socket) {
    const room = playerRoom.get(socket.id);
    if (!room) return;

    const index = room.players.indexOf(socket);
    playerRoom.delete(socket.id);
    socket.leave(room.id);
    room.players.splice(index, 1);
    room.returned.delete(socket.id);
    const wasHost = socket === room.host;

    if (!room.players.length) return deleteRoom(room);
    if (wasHost) room.host = room.players.find(player => player.connected) ?? room.players[0];

    if (room.phase === 'waiting') {
      touchRoom(room);
      return broadcastRoomUpdate(room);
    }
    if (room.phase === 'finished') {
      touchRoom(room);
      return updateResultsLobby(room);
    }
    if (room.subMode !== 'perm5') {
      if (wasHost) io.to(room.id).emit('host-left-room', { message: 'Chủ phòng đã thoát. Phòng đã đóng.' });
      else io.to(room.id).emit('opponent-disconnected');
      return deleteRoom(room);
    }

    touchRoom(room);
    if (room.players.length < 2) {
      clearTimeout(room.turnTimer);
      reopenLobby(room);
      room.notice = 'Ván đã dừng vì chỉ còn một người. Mời thêm bạn để chơi tiếp.';
      return broadcastRoomUpdate(room);
    }

    if (index < room.turn) {
      room.turn--;
    } else if (index === room.turn) {
      if (room.turn === room.players.length) {
        room.turn = 0;
        room.round++;
      }
      room.paused = false;
      startTurn(room);
    }
    updatePresence(room, { playerNumber: playerNumber(room, socket), nickname: displayName(room, socket) });
  }

  function leaveActivity(socket) {
    soloGames.delete(socket.id);
    leaveCurrentRoom(socket);
  }

  function turnInfo(room) {
    return {
      roomId: room.id,
      currentTurn: playerNumber(room, room.players[room.turn]),
      round: room.round,
      turnId: room.turnId,
      turnDuration: Math.max(0, room.paused ? room.remainingMs : room.turnDeadline - performance.now()) / 1000, paused: room.paused, players: playersInfo(room)
    };
  }

  function startTurn(room, duration = turnMs) {
    clearTimeout(room.turnTimer);
    room.turnId++;
    room.turnDeadline = performance.now() + duration;
    room.turnTimer = setTimeout(() => timeOutTurn(room), duration);
  }

  function startPlaying(room) {
    room.phase = 'playing';
    if (room.subMode === 'perm5') room.secret = MODES.perm5.generate();
    touchRoom(room);
    startTurn(room);
    io.to(room.id).emit('game-started-2p', {
      ...turnInfo(room),
      subMode: room.subMode,
      max: MODES[room.subMode].roomMax,
      historyLimit: maxRoomHistory,
      playerCount: room.players.length,
      players: playersInfo(room)
    });
  }

  function startRoom(room) {
    room.notice = undefined;
    room.seats = new Map(room.players.map((player, index) => [player.id, index + 1]));
    room.history = [];
    room.guessCount = 0;
    room.secrets.clear();
    room.winners.clear();
    room.turn = 0;
    room.round = 1;
    room.paused = false;
    room.lastResults = new Map();
    const max = MODES[room.subMode].roomMax;
    room.players.forEach((player, index) => {
      player.emit('your-info', { playerNumber: index + 1, subMode: room.subMode, max });
    });
    if (room.subMode === 'perm5') {
      startPlaying(room);
    } else {
      room.phase = 'setting';
      touchRoom(room);
      io.to(room.id).emit('room-ready', { subMode: room.subMode, max });
    }
  }

  function finishRoom(room) {
    clearTimeout(room.turnTimer);
    room.phase = 'finished';
    room.lastResults = new Map();
    const winner = room.winners.size === 1 ? room.players.find(player => room.winners.has(player.id)) : null;
    if (winner) room.scores.set(winner.id, (room.scores.get(winner.id) ?? 0) + 1);
    const secrets = room.subMode === 'perm5'
      ? { secret: room.secret }
      : { player1: room.secrets.get(room.players[0].id), player2: room.secrets.get(room.players[1].id) };
    const winnerNumber = winner ? playerNumber(room, winner) : null;

    room.players.forEach(player => {
      let result = 'both-lose';
      if (winnerNumber) result = player === winner ? 'win' : 'lose';
      else if (room.winners.size > 1) result = 'draw';
      const data = { result, winnerNumber, secrets, subMode: room.subMode, players: playersInfo(room) };
      room.lastResults.set(player.id, data);
      player.emit('game-over-2p', data);
    });
    touchRoom(room);
  }

  function advanceTurn(room) {
    const lastPlayer = room.turn === room.players.length - 1;
    const max = MODES[room.subMode].roomMax;
    const finished = room.subMode === 'perm5'
      ? room.winners.size > 0
      : lastPlayer && (room.winners.size > 0 || room.round >= max);

    if (finished) {
      finishRoom(room);
      return;
    }
    room.turn = lastPlayer ? 0 : room.turn + 1;
    if (lastPlayer) room.round++;
    startTurn(room);
    io.to(room.id).emit('turn-update', turnInfo(room));
  }

  function timeOutTurn(room) {
    if (rooms.get(room.id) !== room || room.phase !== 'playing' || room.paused) return;
    io.to(room.id).emit('turn-timeout-notice', { playerNumber: playerNumber(room, room.players[room.turn]) });
    advanceTurn(room);
  }

  function reply(ack, error) {
    if (typeof ack === 'function') ack(error ? { ok: false, message: error } : { ok: true });
  }


  function snapshot(room, player) {
    return { ...turnInfo(room), ...lobbyInfo(room, player), playerCount: room.players.length,
      inLobby: room.phase === 'waiting' || room.returned.has(player.id),
      history: room.history, historyLimit: maxRoomHistory,
      secretSet: room.secrets.has(player.id), result: room.lastResults?.get(player.id) };
  }

  function updatePresence(room, departed) {
    if (room.phase === 'playing') {
      if (!room.players.every(player => player.connected)) {
        if (!room.paused) {
          room.remainingMs = Math.max(1, room.turnDeadline - performance.now());
          clearTimeout(room.turnTimer);
          room.paused = true;
        }
      } else if (room.paused) {
        room.paused = false;
        startTurn(room, room.remainingMs);
      }
      io.to(room.id).emit('room-presence', { ...turnInfo(room), phase: room.phase, reconnectSeconds: reconnectMs / 1000, departed });
    } else if (room.phase === 'setting') {
      io.to(room.id).emit('room-presence', { ...turnInfo(room), phase: room.phase, reconnectSeconds: reconnectMs / 1000 });
    } else {
      broadcastRoomUpdate(room);
    }
  }

  function getClientIp(transport) {
    const address = proxyAddress(transport.request, isTrustedProxy);
    return isIP(address) ? address : transport.conn.remoteAddress || 'unknown';
  }

  io.use((transport, next) => {
    const supplied = transport.handshake.auth?.sessionToken;
    const existing = typeof supplied === 'string' ? sessions.get(supplied) : null;
    if (existing?.connected) {
      const error = new Error('Phiên này đang mở ở một kết nối khác.');
      error.data = { code: 'SESSION_IN_USE' };
      return next(error);
    }
    const ip = getClientIp(transport);
    if ((connectionsByIp.get(ip) ?? 0) >= maxConnectionsPerIp) {
      return next(new Error('Quá nhiều kết nối từ địa chỉ này.'));
    }
    if (!existing && sessions.size >= maxSessions) {
      return next(new Error('Máy chủ đang quá tải, vui lòng thử lại sau.'));
    }
    next();
  });

  io.on('connection', transport => {
    const clientIp = getClientIp(transport);
    connectionsByIp.set(clientIp, (connectionsByIp.get(clientIp) ?? 0) + 1);
    let ipReleased = false;
    const releaseIp = () => {
      if (ipReleased) return;
      ipReleased = true;
      const nextCount = (connectionsByIp.get(clientIp) ?? 1) - 1;
      if (nextCount <= 0) connectionsByIp.delete(clientIp);
      else connectionsByIp.set(clientIp, nextCount);
    };

    const rateState = { count: 0, resetAt: performance.now() + rateLimitWindowMs };
    transport.use((packet, next) => {
      const now = performance.now();
      if (now >= rateState.resetAt) {
        rateState.count = 0;
        rateState.resetAt = now + rateLimitWindowMs;
      }
      rateState.count++;
      if (rateState.count > rateLimitMax) {
        const ack = typeof packet[packet.length - 1] === 'function' ? packet[packet.length - 1] : null;
        if (ack) ack({ ok: false, message: 'Bạn thao tác quá nhanh, vui lòng chậm lại.' });
        else transport.emit('error-msg', { message: 'Bạn thao tác quá nhanh, vui lòng chậm lại.' });
        return;
      }
      next();
    });

    const supplied = transport.handshake.auth?.sessionToken;
    let socket = typeof supplied === 'string' ? sessions.get(supplied) : null;
    const resumed = !!socket;
    if (!socket) {
      socket = {
        id: randomUUID(), token: randomBytes(32).toString('hex'), nickname: '',
        emit(event, data) { this.transport.emit(event, data); },
        on(event, handler) { this.transport.on(event, handler); },
        join(room) { return this.transport.join(room); },
        leave(room) { return this.transport.leave(room); },
        get connected() { return this.transport.connected; }
      };
      sessions.set(socket.token, socket);
      playersById.set(socket.id, socket);
    }
    clearTimeout(socket.expiry);
    socket.transport = transport;
    socket.emit('session-token', { token: socket.token });
    const existingRoom = playerRoom.get(socket.id);
    if (existingRoom) {
      socket.join(existingRoom.id);
      updatePresence(existingRoom);
      socket.emit('session-restored', snapshot(existingRoom, socket));
    } else if (resumed || supplied) socket.emit('session-ended');

    socket.on('set-nickname', (payload, ack) => {
      const nickname = payload?.nickname;
      if (typeof nickname !== 'string' || !nickname.trim() || Array.from(nickname.trim()).length > 20 || /[\u0000-\u001f\u007f]/.test(nickname)) return reply(ack, 'Tên cần từ 1 đến 20 ký tự.');
      socket.nickname = nickname.trim();
      const room = playerRoom.get(socket.id);
      if (room?.phase === 'waiting') broadcastRoomUpdate(room);
      reply(ack);
    });
    socket.on('return-to-room', ack => {
      const room = playerRoom.get(socket.id);
      if (!room || !['finished', 'waiting'].includes(room.phase)) return reply(ack, 'Chưa thể về sảnh.');
      if (room.phase === 'finished') room.returned.add(socket.id);
      touchRoom(room);
      updateResultsLobby(room);
      reply(ack);
    });

    socket.on('start-1p', payload => {
      leaveActivity(socket);
      const subMode = getMode(payload);
      const { generate, soloMax: max } = MODES[subMode];
      soloGames.set(socket.id, { secret: generate(), attempts: 0, max, subMode });
      socket.emit('game-started-1p', { subMode, max });
    });

    socket.on('guess-1p', (payload, ack) => {
      const game = soloGames.get(socket.id);
      const guess = payload?.guess;
      if (!game) return reply(ack, 'Ván chơi đã kết thúc.');
      if (!isGuessValid(guess, game.subMode)) return reply(ack, 'Dự đoán không hợp lệ.');

      const { result, won } = scoreGuess(guess, game.secret, game.subMode);
      game.attempts++;
      const gameOver = won || game.attempts >= game.max;
      socket.emit('guess-result-1p', {
        guess, result, won, gameOver,
        attemptsUsed: game.attempts, maxAttempts: game.max, subMode: game.subMode,
        secret: gameOver ? game.secret : null
      });
      if (gameOver) soloGames.delete(socket.id);
      reply(ack);
    });

    socket.on('find-random-match', payload => {
      if (!socket.nickname) return socket.emit('error-msg', { message: 'Vui lòng nhập tên hiển thị trước khi chơi.' });
      if (playerRoom.has(socket.id)) return;
      const subMode = getMode(payload);
      const capacity = MODES[subMode].capacity;
      let room = null;
      for (const candidate of rooms.values()) {
        if (
          candidate.isPublic &&
          candidate.subMode === subMode &&
          candidate.phase === 'waiting' &&
          candidate.players.length < capacity &&
          !candidate.kicked.has(socket.id)
        ) {
          room = candidate;
          break;
        }
      }
      leaveActivity(socket);
      if (!room) {
        if (rooms.size >= maxRooms) {
          return socket.emit('error-msg', { message: 'Máy chủ đã đạt giới hạn số phòng, vui lòng thử lại sau.' });
        }
        room = createRoom(socket, subMode, true);
      } else {
        addPlayer(room, socket);
        room.notice = undefined;
      }
      broadcastRoomUpdate(room);
    });

    socket.on('leave-room', () => leaveActivity(socket));

    socket.on('kick-player', (payload, ack) => {
      const room = playerRoom.get(socket.id);
      if (!room || room.id !== payload?.roomId || room.host !== socket) {
        return reply(ack, 'Chỉ chủ phòng hiện tại mới có thể mời người chơi rời phòng.');
      }
      if (room.phase !== 'waiting' && room.phase !== 'finished') {
        return reply(ack, 'Không thể mời người chơi rời phòng khi trận đấu đang diễn ra.');
      }
      const target = room.players.find(player => player.id === payload.playerId);
      if (!target || target === socket) return reply(ack, 'Không thể mời người chơi này rời phòng.');
      room.kicked.add(target.id);
      target.emit('room-kicked', { message: 'Chủ phòng đã mời bạn rời phòng.' });
      leaveCurrentRoom(target);
      reply(ack);
    });

    socket.on('create-room', payload => {
      if (!socket.nickname) return socket.emit('error-msg', { message: 'Vui lòng nhập tên hiển thị trước khi chơi.' });
      if (rooms.size >= maxRooms) {
        return socket.emit('error-msg', { message: 'Máy chủ đã đạt giới hạn số phòng, vui lòng thử lại sau.' });
      }
      leaveActivity(socket);
      broadcastRoomUpdate(createRoom(socket, getMode(payload)));
    });

    socket.on('change-room-submode', payload => {
      const room = playerRoom.get(socket.id);
      if (!room || room.host !== socket || room.phase !== 'waiting' || room.isPublic) return;
      const subMode = getMode(payload);
      if (room.players.length > MODES[subMode].capacity) {
        socket.emit('error-msg', { message: 'Phòng có quá nhiều người cho chế độ này.' });
        return;
      }
      room.subMode = subMode;
      touchRoom(room);
      broadcastRoomUpdate(room);
    });

    socket.on('join-room', payload => {
      if (!socket.nickname) return socket.emit('error-msg', { message: 'Vui lòng nhập tên hiển thị trước khi chơi.' });
      const roomId = typeof payload?.roomId === 'string' ? payload.roomId.trim().toUpperCase() : '';
      const room = rooms.get(roomId);
      if (!room) return socket.emit('error-msg', { message: 'Không tìm thấy phòng!' });
      if (room.kicked.has(socket.id)) return socket.emit('error-msg', { message: 'Chủ phòng đã mời bạn rời phòng này.' });
      if (room.phase !== 'waiting') return socket.emit('error-msg', { message: room.phase === 'finished' ? 'Phòng đang xem kết quả. Hãy thử lại khi mọi người về sảnh.' : 'Trò chơi đã bắt đầu!' });
      if (playerRoom.get(socket.id) === room) return broadcastRoomUpdate(room);
      const { capacity } = MODES[room.subMode];
      if (room.players.length >= capacity) {
        return socket.emit('error-msg', { message: 'Phòng đã đầy (tối đa ' + capacity + ' người)!' });
      }
      leaveActivity(socket);
      addPlayer(room, socket);
      room.notice = undefined;
      broadcastRoomUpdate(room);
    });

    socket.on('start-game-host', (ack) => {
      const room = playerRoom.get(socket.id);
      if (!room || room.host !== socket || room.phase !== 'waiting') {
        return reply(ack, 'Phòng chưa thể bắt đầu ván.');
      }
      if (!canStart(room)) {
        const message = 'Chưa đủ người để bắt đầu.';
        if (typeof ack === 'function') return reply(ack, message);
        return socket.emit('error-msg', { message });
      }
      startRoom(room);
      reply(ack);
    });

    socket.on('set-secret', (payload, ack) => {
      const room = playerRoom.get(socket.id);
      const secret = payload?.secret;
      if (!room || room.phase !== 'setting') return reply(ack, 'Đã kết thúc thời gian đặt mật mã.');
      if (room.players.some(player => !player.connected)) return reply(ack, 'Đang chờ người chơi kết nối lại.');
      if (!isFourDigits(secret)) return reply(ack, 'Nhập đủ 4 chữ số.');
      if (room.secrets.has(socket.id)) return reply(ack, 'Bạn đã đặt mật mã.');

      room.secrets.set(socket.id, secret);
      touchRoom(room);
      socket.emit('secret-set');
      reply(ack);
      if (room.secrets.size === room.players.length) startPlaying(room);
    });

    socket.on('guess-2p', (payload, ack) => {
      const room = playerRoom.get(socket.id);
      if (!room || room.phase !== 'playing') return reply(ack, 'Ván chơi đã kết thúc.');
      if (room.paused) return reply(ack, 'Đang chờ người chơi kết nối lại.');
      if (room.players[room.turn] !== socket) return reply(ack, 'Chưa đến lượt bạn.');
      if (payload?.turnId !== undefined && payload.turnId !== room.turnId) {
        return reply(ack, 'Lượt đoán đã thay đổi.');
      }
      if (performance.now() >= room.turnDeadline) {
        timeOutTurn(room);
        return reply(ack, 'Đã hết thời gian đoán.');
      }

      const guess = payload?.guess;
      if (!isGuessValid(guess, room.subMode)) return reply(ack, 'Dự đoán không hợp lệ.');
      const secret = room.subMode === 'perm5' ? room.secret : room.secrets.get(room.players[1 - room.turn].id);
      const { result, won } = scoreGuess(guess, secret, room.subMode);
      touchRoom(room);
      if (won) room.winners.add(socket.id);
      const broadcast = {
        playerNumber: playerNumber(room, socket), nickname: displayName(room, socket), guess, result, subMode: room.subMode,
      maxAttempts: MODES[room.subMode].roomMax, guessNumber: ++room.guessCount
      };
    if (room.history.length >= maxRoomHistory) room.history.shift();
      room.history.push(broadcast);
      io.to(room.id).emit('guess-broadcast-2p', broadcast);
      reply(ack);
      advanceTurn(room);
    });

    socket.on('disconnect', () => {
      releaseIp();
      if (socket.transport !== transport) return;
      soloGames.delete(socket.id);
      const room = playerRoom.get(socket.id);
      if (room) updatePresence(room);
      socket.expiry = setTimeout(() => {
        leaveActivity(socket);
        sessions.delete(socket.token);
        playersById.delete(socket.id);
      }, reconnectMs);
    });
  });

  function close() {
    for (const player of sessions.values()) clearTimeout(player.expiry);
    for (const room of rooms.values()) deleteRoom(room);
    io.disconnectSockets(true);
    for (const player of sessions.values()) clearTimeout(player.expiry);
    sessions.clear();
    playersById.clear();
    connectionsByIp.clear();
    return io.close();
  }

  return { server, close };
}

if (require.main === module) {
  const { server, close } = createGameServer();
  const port = process.env.PORT || 3000;
  server.listen(port, process.env.HOST, () => console.log('Code Cracker listening on port ' + server.address().port));
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    const deadline = setTimeout(() => {
      console.error('Shutdown timed out');
      process.exit(1);
    }, 5000);
    deadline.unref();
    try {
      await close();
    } finally {
      clearTimeout(deadline);
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createGameServer };
