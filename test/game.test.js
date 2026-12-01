const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createGameServer } = require('../server');

const socketIoDirectory = path.resolve(path.dirname(require.resolve('socket.io')), '..');
const { io } = require(path.join(socketIoDirectory, 'client-dist', 'socket.io.js'));

function nextEvent(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, receive);
      reject(new Error('Timed out waiting for ' + event));
    }, 5000);

    function receive(value) {
      clearTimeout(timer);
      resolve(value);
    }

    socket.once(event, receive);
  });
}

function nextTurnOrResult(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stopListening();
      reject(new Error('Timed out waiting for a turn or match result'));
    }, 5000);

    function stopListening() {
      clearTimeout(timer);
      socket.off('turn-update', receiveTurn);
      socket.off('game-over-2p', receiveResult);
    }

    function receiveTurn(turn) {
      stopListening();
      resolve({ turn });
    }

    function receiveResult(result) {
      stopListening();
      resolve({ result });
    }

    socket.once('turn-update', receiveTurn);
    socket.once('game-over-2p', receiveResult);
  });
}

function sendForEvent(socket, request, response, payload) {
  const received = nextEvent(socket, response);
  socket.emit(request, payload);
  return received;
}

function sendWithAck(socket, event, data) {
  return socket.timeout(5000).emitWithAck(event, data);
}

async function fixture(t, options) {
  const { server, close } = createGameServer({ reconnectMs: 100, ...options });
  const clients = [];
  t.after(async () => {
    clients.forEach(client => client.disconnect());
    await close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;

  async function connect(sessionToken, nickname = 'Người chơi') {
    const client = io(url, { autoConnect: false, forceNew: true, reconnection: false, auth: { sessionToken }, transports: ['websocket'] });
    clients.push(client);
    client.on('session-restored', data => { client.restored = data; });
    const connected = nextEvent(client, 'connect');
    const token = nextEvent(client, 'session-token');
    client.connect();
    await connected;
    client.sessionToken = (await token).token;
    if (!sessionToken && nickname) await sendWithAck(client, 'set-nickname', { nickname });
    return client;
  }
  return { url, connect };
}

async function privateRoom(host, guest, subMode) {
  const { roomId } = await sendForEvent(host, 'create-room', 'room-updated', { subMode });
  const joined = await sendForEvent(guest, 'join-room', 'room-updated', { roomId: roomId.toLowerCase() });
  assert.equal(joined.canStart, true);
  return roomId;
}

async function startDuel(host, guest, hostSecret, guestSecret, subMode = 'wordle') {
  await privateRoom(host, guest, subMode);
  await sendForEvent(host, 'start-game-host', 'room-ready');
  assert.deepEqual(await sendWithAck(host, 'set-secret', { secret: hostSecret }), { ok: true });
  const started = nextEvent(host, 'game-started-2p');
  assert.deepEqual(await sendWithAck(guest, 'set-secret', { secret: guestSecret }), { ok: true });
  return started;
}

test('serves the page and its local assets', async t => {
  const { url } = await fixture(t);
  for (const route of ['/', '/style.css', '/script.js', '/socket.io/socket.io.js']) {
    const response = await fetch(url + route);
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
  const icon = await fetch(url + '/favicon.jpg');
  assert.equal(icon.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(0, 3)], [255, 216, 255]);
  for (const subset of ['latin', 'vietnamese']) {
    const font = await fetch(url + '/fonts/bricolage-' + subset + '.woff2');
    assert.equal(font.status, 200);
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString(), 'wOF2');
  }
});

test('solo HighLow can be won with guesses from 0000 to 9999', async t => {
  const { connect } = await fixture(t);
  const player = await connect();
  const started = await sendForEvent(player, 'start-1p', 'game-started-1p', { subMode: 'highlow' });
  assert.equal(started.max, 15);

  let lower = 0;
  let upper = 9999;
  for (let attempt = 1; attempt <= 14; attempt++) {
    const middle = Math.floor((lower + upper) / 2);
    const guess = String(middle).padStart(4, '0');
    const received = nextEvent(player, 'guess-result-1p');
    assert.deepEqual(await sendWithAck(player, 'guess-1p', { guess }), { ok: true });
    const result = await received;
    assert.equal(result.guess, guess);
    assert.equal(result.attemptsUsed, attempt);
    if (result.won) {
      assert.equal(result.gameOver, true);
      assert.equal(result.secret, guess);
      return;
    }
    assert.equal(result.secret, null);
    if (result.result === 'higher') lower = middle + 1;
    else if (result.result === 'lower') upper = middle - 1;
    else assert.fail('Unexpected clue: ' + result.result);
  }
  assert.fail('Binary search failed to guess the code');
});

test('solo Decoder and PermuRush advertise and apply their own attempt limits', async t => {
  const { connect } = await fixture(t);
  const player = await connect();
  for (const [subMode, guess, max] of [['wordle', '0123', 4], ['perm5', '12345', 99]]) {
    const started = await sendForEvent(player, 'start-1p', 'game-started-1p', { subMode });
    assert.equal(started.max, max);
    for (let attempt = 1; attempt <= max; attempt++) {
      const result = await sendForEvent(player, 'guess-1p', 'guess-result-1p', { guess });
      assert.equal(result.attemptsUsed, attempt);
      assert.equal(result.gameOver, result.won || attempt === max);
      const solved = subMode === 'wordle' ? result.result.every(clue => clue === 2) : result.result === 5;
      assert.equal(result.won, solved);
      if (result.gameOver) {
        assert.equal(result.secret === guess, result.won);
        break;
      }
      assert.equal(result.secret, null);
    }
  }
});

test('Decoder scores repeated digits and keeps a same-round draw', async t => {
  const { connect } = await fixture(t);
  const [host, guest] = await Promise.all([connect(), connect()]);
  let turn = await startDuel(host, guest, '0012', '2211');
  assert.equal(turn.currentTurn, 1);

  const guess = nextEvent(host, 'guess-broadcast-2p');
  const transfer = nextEvent(host, 'turn-update');
  assert.deepEqual(await sendWithAck(host, 'guess-2p', { guess: '1112', turnId: turn.turnId }), { ok: true });
  assert.deepEqual((await guess).result, [1, 0, 2, 1]);
  turn = await transfer;
  assert.equal(turn.currentTurn, 2);

  const nextRound = nextEvent(host, 'turn-update');
  guest.emit('guess-2p', { guess: '0000', turnId: turn.turnId });
  turn = await nextRound;
  assert.equal(turn.round, 2);
  turn = await sendForEvent(host, 'guess-2p', 'turn-update', { guess: '2211', turnId: turn.turnId });
  assert.equal(turn.currentTurn, 2);
  const drawHost = nextEvent(host, 'game-over-2p');
  const drawGuest = nextEvent(guest, 'game-over-2p');
  guest.emit('guess-2p', { guess: '0012', turnId: turn.turnId });
  for (const result of await Promise.all([drawHost, drawGuest])) {
    assert.equal(result.result, 'draw');
    assert.deepEqual(result.secrets, { player1: '0012', player2: '2211' });
  }
});

test('HighLow provides the numeric clue and waits for both turns before awarding a win', async t => {
  const { connect } = await fixture(t);
  const [host, guest] = await Promise.all([connect(), connect()]);
  const turn = await startDuel(host, guest, '0023', '0012', 'highlow');
  assert.equal(turn.max, 15);
  const clue = nextEvent(host, 'guess-broadcast-2p');
  const transfer = nextEvent(host, 'turn-update');
  host.emit('guess-2p', { guess: '0012', turnId: turn.turnId });
  assert.equal((await clue).result, 'equal');
  const guestTurn = await transfer;
  assert.equal(guestTurn.currentTurn, 2);
  const opponentClue = nextEvent(host, 'guess-broadcast-2p');
  const result = nextEvent(host, 'game-over-2p');
  guest.emit('guess-2p', { guess: '0111', turnId: guestTurn.turnId });
  assert.equal((await opponentClue).result, 'lower');
  assert.equal((await result).result, 'win');
});

test('the last player timing out still awards a win to the first player', async t => {
  const { connect } = await fixture(t, { turnMs: 700 });
  const [host, guest] = await Promise.all([connect(), connect()]);
  const turn = await startDuel(host, guest, '0012', '2211');
  await sendForEvent(host, 'guess-2p', 'turn-update', { guess: '2211', turnId: turn.turnId });

  const timeout = nextEvent(host, 'turn-timeout-notice');
  const hostResult = nextEvent(host, 'game-over-2p');
  const guestResult = nextEvent(guest, 'game-over-2p');
  assert.equal((await timeout).playerNumber, 2);
  assert.equal((await hostResult).result, 'win');
  assert.equal((await guestResult).result, 'lose');
});

test('Decoder ends after both players miss in all four rounds', async t => {
  const { connect } = await fixture(t);
  const [host, guest] = await Promise.all([connect(), connect()]);
  let turn = await startDuel(host, guest, '0012', '2211');
  for (let attempt = 0; attempt < 8; attempt++) {
    const player = turn.currentTurn === 1 ? host : guest;
    const next = nextTurnOrResult(host);
    assert.deepEqual(await sendWithAck(player, 'guess-2p', { guess: '0000', turnId: turn.turnId }), { ok: true });
    const outcome = await next;
    if (attempt === 7) assert.equal(outcome.result.result, 'both-lose');
    else {
      assert.equal(outcome.turn.round, Math.floor((attempt + 1) / 2) + 1);
      turn = outcome.turn;
    }
  }
});

test('a replacement can join after a guest leaves the lobby', async t => {
  const { connect } = await fixture(t);
  const [host, guest, replacement] = await Promise.all([connect(), connect(), connect()]);
  const roomId = await privateRoom(host, guest, 'wordle');
  const ready = nextEvent(host, 'room-updated');
  guest.emit('leave-room');
  const updated = await ready;
  assert.equal(updated.players.length, 1);
  assert.equal(updated.canStart, false);
  const joined = await sendForEvent(replacement, 'join-room', 'room-updated', { roomId });
  assert.equal(joined.playerNumber, 2);
  assert.equal(joined.canStart, true);
  await sendForEvent(host, 'start-game-host', 'room-ready');
  const notified = nextEvent(host, 'opponent-disconnected');
  replacement.disconnect();
  await notified;
});

test('the host receives a start confirmation or a clear rejection', async t => {
  const { connect } = await fixture(t);
  const [host, guest] = await Promise.all([connect(), connect()]);
  const room = await sendForEvent(host, 'create-room', 'room-updated', { subMode: 'wordle' });
  assert.deepEqual(await host.timeout(5000).emitWithAck('start-game-host'), {
    ok: false,
    message: 'Chưa đủ người để bắt đầu.'
  });
  await sendForEvent(guest, 'join-room', 'room-updated', { roomId: room.roomId });
  const ready = nextEvent(host, 'room-ready');
  assert.deepEqual(await host.timeout(5000).emitWithAck('start-game-host'), { ok: true });
  await ready;
});

test('PermuRush rotates four players and awards the first correct guess', async t => {
  const { connect } = await fixture(t);
  const [host, guest, third, fourth] = await Promise.all([connect(), connect(), connect(), connect()]);
  const roomId = await privateRoom(host, guest, 'perm5');
  for (const player of [third, fourth]) {
    await sendForEvent(player, 'join-room', 'room-updated', { roomId });
  }
  const game = await sendForEvent(host, 'start-game-host', 'game-started-2p');
  assert.equal(game.playerCount, 4);
  assert.equal(game.max, null);
  const players = [host, guest, third, fourth];
  let turn = game;
  for (let candidate = 12345; candidate <= 54321; candidate++) {
    const guess = String(candidate);
    if (!/^[1-5]{5}$/.test(guess) || new Set(guess).size !== 5) continue;

    const player = players[turn.currentTurn - 1];
    const clue = nextEvent(fourth, 'guess-broadcast-2p');
    const next = nextTurnOrResult(host);
    assert.deepEqual(await sendWithAck(player, 'guess-2p', { guess, turnId: turn.turnId }), { ok: true });
    const received = await clue;
    assert.equal(received.playerNumber, turn.currentTurn);
    const outcome = await next;
    if (outcome.result) {
      assert.equal(received.result, 5);
      assert.equal(outcome.result.result, player === host ? 'win' : 'lose');
      assert.equal(outcome.result.winnerNumber, turn.currentTurn);
      assert.equal(outcome.result.secrets.secret, guess);
      return;
    }
    assert.equal(outcome.turn.currentTurn, turn.currentTurn % 4 + 1);
    turn = outcome.turn;
  }
  assert.fail('Every permutation was tried without finding the answer');
});

test('PermuRush random match creates a public room with first player as host, fills up to 4, and opens a new room for the 5th player', async t => {
  const { connect } = await fixture(t);
  const [p1, p2, p3, p4, p5, p6] = await Promise.all(Array.from({ length: 6 }, () => connect()));
  const r1 = await sendForEvent(p1, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(r1.isPublic, true);
  assert.equal(r1.isHost, true);
  assert.equal(r1.capacity, 4);
  assert.equal(r1.players.length, 1);
  assert.equal(r1.canStart, false);

  for (const [idx, p] of [p2, p3, p4].entries()) {
    const joined = await sendForEvent(p, 'find-random-match', 'room-updated', { subMode: 'perm5' });
    assert.equal(joined.roomId, r1.roomId);
    assert.equal(joined.isHost, false);
    assert.equal(joined.players.length, idx + 2);
    assert.equal(joined.canStart, true);
  }

  // 5th player cannot fit in full room 1 -> creates a new public room as host.
  const r2 = await sendForEvent(p5, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.notEqual(r2.roomId, r1.roomId);
  assert.equal(r2.isPublic, true);
  assert.equal(r2.isHost, true);
  assert.equal(r2.players.length, 1);

  // 6th player joins room 2, and p5 can start with just 2 players.
  const r2Joined = await sendForEvent(p6, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(r2Joined.roomId, r2.roomId);
  assert.equal(r2Joined.players.length, 2);
  const started2 = nextEvent(p6, 'game-started-2p');
  assert.deepEqual(await p5.timeout(5000).emitWithAck('start-game-host'), { ok: true });
  assert.equal((await started2).playerCount, 2);
});

test('random match ignores private rooms, avoids rooms that kicked the player, and starts new rooms once active', async t => {
  const { connect } = await fixture(t);
  const [privHost, r1, r2, r3, r4] = await Promise.all(Array.from({ length: 5 }, () => connect()));
  const privRoom = await sendForEvent(privHost, 'create-room', 'room-updated', { subMode: 'perm5' });
  assert.equal(privRoom.isPublic, false);

  const pub1 = await sendForEvent(r1, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.notEqual(pub1.roomId, privRoom.roomId);
  const pub1WithR2 = await sendForEvent(r2, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(pub1WithR2.roomId, pub1.roomId);

  const kickedNotice = nextEvent(r2, 'room-kicked');
  assert.equal((await sendWithAck(r1, 'kick-player', { roomId: pub1.roomId, playerId: pub1WithR2.players[1].id })).ok, true);
  await kickedNotice;

  // Kicked player must not be matched back into pub1.
  const pub2 = await sendForEvent(r2, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.notEqual(pub2.roomId, pub1.roomId);
  assert.equal(pub2.isHost, true);

  // Once pub1 starts playing, a new player joins pub2 instead of pub1.
  const pub1WithR3 = await sendForEvent(r3, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(pub1WithR3.roomId, pub1.roomId);
  await sendForEvent(r1, 'start-game-host', 'game-started-2p');
  const r4Joined = await sendForEvent(r4, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(r4Joined.roomId, pub2.roomId);
});

test('random Decoder creates a public 2-player room and overflows 3rd player to a new room', async t => {
  const { connect } = await fixture(t);
  const [host, guest, third] = await Promise.all([connect(), connect(), connect()]);
  const room1 = await sendForEvent(host, 'find-random-match', 'room-updated', { subMode: 'wordle' });
  assert.equal(room1.isPublic, true);
  assert.equal(room1.isHost, true);
  assert.equal(room1.capacity, 2);

  const joined = await sendForEvent(guest, 'find-random-match', 'room-updated', { subMode: 'wordle' });
  assert.equal(joined.roomId, room1.roomId);
  assert.equal(joined.canStart, true);

  const room2 = await sendForEvent(third, 'find-random-match', 'room-updated', { subMode: 'wordle' });
  assert.notEqual(room2.roomId, room1.roomId);
  assert.equal(room2.isHost, true);

  const ready = nextEvent(guest, 'room-ready');
  assert.deepEqual(await host.timeout(5000).emitWithAck('start-game-host'), { ok: true });
  assert.equal((await ready).subMode, 'wordle');
});

test('only the current host can kick guests and a kicked session cannot return to that room', async t => {
  const { connect } = await fixture(t);
  const [host, guest, third, fourth] = await Promise.all(Array.from({ length: 4 }, () => connect()));
  const roomId = await privateRoom(host, guest, 'perm5');
  let lobby;
  for (const player of [third, fourth]) lobby = await sendForEvent(player, 'join-room', 'room-updated', { roomId });
  const target = { roomId, playerId: lobby.players[3].id };
  assert.equal((await sendWithAck(guest, 'kick-player', target)).ok, false);
  assert.equal((await sendWithAck(host, 'kick-player', { ...target, playerId: lobby.players[0].id })).ok, false);
  assert.equal((await sendWithAck(host, 'kick-player', { ...target, roomId: 'OTHER' })).ok, false);

  const removed = nextEvent(fourth, 'room-kicked');
  const updated = nextEvent(guest, 'room-updated');
  assert.equal((await sendWithAck(host, 'kick-player', target)).ok, true);
  assert.match((await removed).message, /mời bạn rời/);
  assert.equal((await updated).players.length, 3);
  assert.match((await sendForEvent(fourth, 'join-room', 'error-msg', { roomId })).message, /mời bạn rời/);

  const game = await sendForEvent(host, 'start-game-host', 'game-started-2p');
  const kickInGame = await sendWithAck(host, 'kick-player', { roomId, playerId: game.players[2].id });
  assert.equal(kickInGame.ok, false);
  assert.match(kickInGame.message, /đang diễn ra/);
});

test('room activity delays idle expiry and closing notifies the room', async t => {
  const { connect } = await fixture(t, { roomIdleMs: 700 });
  const [host, guest] = await Promise.all([connect(), connect()]);
  const { roomId } = await sendForEvent(host, 'create-room', 'room-updated', { subMode: 'wordle' });
  await delay(425);
  const join = await sendForEvent(guest, 'join-room', 'room-updated', { roomId });
  assert.equal(join.players.length, 2);
  const hostClosed = nextEvent(host, 'room-closed');
  const guestClosed = nextEvent(guest, 'room-closed');
  await delay(400);
  await sendForEvent(host, 'start-game-host', 'room-ready');
  await Promise.all([hostClosed, guestClosed]);
});


test('reconnect restores identity and history, pauses the clock and rejects duplicate sessions', async t => {
  const { connect, url } = await fixture(t, { turnMs: 200, reconnectMs: 1000 });
  const [host, guest] = await Promise.all([connect(), connect()]);
  await sendWithAck(guest, 'set-nickname', { nickname: 'Bạn An' });
  const turn = await startDuel(host, guest, '0012', '2211');
  const next = await sendForEvent(host, 'guess-2p', 'turn-update', { guess: '0000', turnId: turn.turnId });
  const paused = nextEvent(host, 'room-presence');
  guest.disconnect();
  assert.equal((await paused).paused, true);
  await delay(300);
  const resumed = await connect(guest.sessionToken);
  // session-restored is received before connect() resolves, retain it in the fixture below.
  const duplicate = io(url, { autoConnect: false, forceNew: true, reconnection: false, transports: ['websocket'], auth: { sessionToken: resumed.sessionToken } });
  const rejected = nextEvent(duplicate, 'connect_error');
  duplicate.connect();
  assert.match((await rejected).message, /kết nối khác/);
  duplicate.disconnect();
  const state = resumed.restored;
  assert.equal(state.playerNumber, 2);
  assert.equal(state.phase, 'playing');
  assert.equal(state.history.length, 1);
  assert.equal(state.currentTurn, next.currentTurn);
  assert.equal(state.players[1].nickname, 'Bạn An');
  assert.ok(!Object.hasOwn(state, 'secret'));
  const accepted = nextTurnOrResult(host);
  assert.deepEqual(await sendWithAck(resumed, 'guess-2p', { guess: '0012', turnId: state.turnId }), { ok: true });
  await accepted;
});

test('reconnect grace expiry closes an active room and removes membership', async t => {
  const { connect } = await fixture(t, { reconnectMs: 80 });
  const [host, guest] = await Promise.all([connect(), connect()]);
  await startDuel(host, guest, '0012', '2211');
  const closed = nextEvent(host, 'opponent-disconnected');
  guest.disconnect();
  await closed;
  const fresh = await connect(guest.sessionToken);
  assert.equal(fresh.restored, undefined);
});

test('rematch preserves room and names, updates scores once and resets secrets', async t => {
  const { connect } = await fixture(t);
  const [host, guest] = await Promise.all([connect(), connect()]);
  assert.equal((await sendWithAck(host, 'set-nickname', { nickname: '<Minh>' })).ok, true);
  assert.equal((await sendWithAck(guest, 'set-nickname', { nickname: 'x'.repeat(21) })).ok, false);
  const room = await privateRoom(host, guest, 'highlow');
  await sendForEvent(host, 'start-game-host', 'room-ready');
  await sendWithAck(host, 'set-secret', { secret: '0001' });
  const started = nextEvent(host, 'game-started-2p');
  await sendWithAck(guest, 'set-secret', { secret: '0002' });
  let turn = await started;
  turn = await sendForEvent(host, 'guess-2p', 'turn-update', { guess: '0002', turnId: turn.turnId });
  const result = nextEvent(host, 'game-over-2p');
  await sendWithAck(guest, 'guess-2p', { guess: '0000', turnId: turn.turnId });
  assert.equal((await result).players[0].wins, 1);
  const lobby = await sendForEvent(guest, 'return-to-room', 'room-updated');
  assert.equal(lobby.roomId, room);
  assert.equal(lobby.players[0].nickname, '<Minh>');
  assert.equal(lobby.players[0].wins, 1);
  assert.equal(lobby.phase, 'finished');
  assert.equal(lobby.canStart, false);
  assert.equal((await host.timeout(5000).emitWithAck('start-game-host')).ok, false);
  const ready = nextEvent(guest, 'room-updated');
  await host.timeout(5000).emitWithAck('return-to-room');
  assert.equal((await ready).canStart, true);
  await sendForEvent(host, 'start-game-host', 'room-ready');
  assert.equal((await sendWithAck(host, 'set-secret', { secret: '1234' })).ok, true);
  assert.equal((await sendWithAck(guest, 'set-secret', { secret: '5678' })).ok, true);
});

test('four-player mode capacity is enforced when host changes the room mode', async t => {
  const { connect } = await fixture(t);
  const players = await Promise.all([connect(), connect(), connect(), connect()]);
  const room = await privateRoom(players[0], players[1], 'perm5');
  for (const player of players.slice(2)) await sendForEvent(player, 'join-room', 'room-updated', { roomId: room });
  const error = nextEvent(players[0], 'error-msg');
  players[0].emit('change-room-submode', { subMode: 'wordle' });
  assert.match((await error).message, /quá nhiều/);
});


test('secret setup survives reload without exposing the opponent secret', async t => {
  const { connect } = await fixture(t, { reconnectMs: 1000 });
  const [host, guest] = await Promise.all([connect(), connect()]);
  await privateRoom(host, guest, 'wordle');
  await sendForEvent(host, 'start-game-host', 'room-ready');
  await sendWithAck(host, 'set-secret', { secret: '0012' });
  host.disconnect();
  const resumed = await connect(host.sessionToken);
  assert.equal(resumed.restored.phase, 'setting');
  assert.equal(resumed.restored.secretSet, true);
  assert.ok(!Object.hasOwn(resumed.restored, 'secrets'));
  assert.ok(!Object.hasOwn(resumed.restored, 'secret'));
  const start = nextEvent(resumed, 'game-started-2p');
  await sendWithAck(guest, 'set-secret', { secret: '2211' });
  assert.equal((await start).currentTurn, 1);
});

test('a guest leaving after results keeps the remaining room available', async t => {
  const { connect } = await fixture(t);
  const [host, guest] = await Promise.all([connect(), connect()]);
  let turn = await startDuel(host, guest, '0001', '0002', 'highlow');
  turn = await sendForEvent(host, 'guess-2p', 'turn-update', { guess: '0002', turnId: turn.turnId });
  await sendForEvent(guest, 'guess-2p', 'game-over-2p', { guess: '0000', turnId: turn.turnId });
  await host.timeout(5000).emitWithAck('return-to-room');
  const updated = nextEvent(host, 'room-updated');
  guest.emit('leave-room');
  const room = await updated;
  assert.equal(room.phase, 'waiting');
  assert.equal(room.players.length, 1);
  assert.equal(room.players[0].wins, 1);
});

test('wins belong to one room and reset when the same session joins another', async t => {
  const { connect } = await fixture(t);
  const [host, guest, friend] = await Promise.all([connect(), connect(), connect()]);
  await sendWithAck(host, 'set-nickname', { nickname: 'Minh' });
  let turn = await startDuel(host, guest, '0001', '0002', 'highlow');
  turn = await sendForEvent(host, 'guess-2p', 'turn-update', { guess: '0002', turnId: turn.turnId });
  const scored = nextEvent(host, 'game-over-2p');
  await sendWithAck(guest, 'guess-2p', { guess: '0000', turnId: turn.turnId });
  assert.equal((await scored).players[0].wins, 1);
  const lobby = await sendForEvent(guest, 'return-to-room', 'room-updated');
  const newRoom = await sendForEvent(friend, 'create-room', 'room-updated', { subMode: 'perm5' });
  const joined = await sendForEvent(host, 'join-room', 'room-updated', { roomId: newRoom.roomId });
  assert.equal(joined.players[1].nickname, 'Minh');
  assert.equal(joined.players[1].wins, 0);
  const rejoined = await sendForEvent(host, 'join-room', 'room-updated', { roomId: lobby.roomId });
  assert.equal(rejoined.players[1].wins, 1);
  const created = await sendForEvent(host, 'create-room', 'room-updated', { subMode: 'perm5' });
  assert.equal(created.players[0].wins, 0);
});

test('PermuRush transfers host on exit and skips an expired player without changing seats', async t => {
  const { connect } = await fixture(t, { reconnectMs: 100 });
  const [host, guest, third, fourth] = await Promise.all([connect(), connect(), connect(), connect()]);
  const roomId = await privateRoom(host, guest, 'perm5');
  for (const player of [third, fourth]) await sendForEvent(player, 'join-room', 'room-updated', { roomId });
  await sendForEvent(host, 'start-game-host', 'game-started-2p');
  let presence = nextEvent(guest, 'room-presence');
  host.emit('leave-room');
  const afterHostLeft = await presence;
  assert.equal(afterHostLeft.departed.playerNumber, 1);
  assert.equal(afterHostLeft.currentTurn, 2);
  assert.equal(afterHostLeft.players[0].isHost, true);

  presence = nextEvent(guest, 'room-presence');
  third.disconnect();
  assert.equal((await presence).paused, true);
  const remaining = await nextEvent(guest, 'room-presence');
  assert.equal(remaining.departed.playerNumber, 3);
  assert.deepEqual(remaining.players.map(p => p.number), [2, 4]);
  assert.equal(remaining.currentTurn, 2);
  assert.equal(remaining.paused, false);

  fourth.disconnect();
  const resumed = await connect(fourth.sessionToken);
  assert.equal(resumed.restored.roomId, roomId);
  assert.equal(resumed.restored.playerNumber, 4);
  const waiting = nextEvent(guest, 'room-updated');
  resumed.emit('leave-room');
  const lobby = await waiting;
  assert.equal(lobby.phase, 'waiting');
  assert.equal(lobby.roomId, roomId);
  assert.equal(lobby.players[0].isHost, true);
  assert.equal(lobby.canStart, false);
});

test('nickname is required on server only for multiplayer modes', async t => {
  const { connect } = await fixture(t);
  const unnamed = await connect(undefined, '');
  const host = await connect(undefined, 'Chủ phòng');
  const { roomId } = await sendForEvent(host, 'create-room', 'room-updated', { subMode: 'perm5' });

  const solo = await sendForEvent(unnamed, 'start-1p', 'game-started-1p', { subMode: 'wordle' });
  assert.equal(solo.subMode, 'wordle');

  for (const [event, payload] of [
    ['find-random-match', { subMode: 'perm5' }],
    ['create-room', { subMode: 'highlow' }],
    ['join-room', { roomId }]
  ]) {
    const err = await sendForEvent(unnamed, event, 'error-msg', payload);
    assert.match(err.message, /nhập tên/);
  }
});

test('public random rooms lock submode and setting secret while opponent disconnected explains reconnect wait', async t => {
  const { connect } = await fixture(t, { reconnectMs: 1000 });
  const [p1, p2] = await Promise.all([connect(), connect()]);
  const pub = await sendForEvent(p1, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(pub.isPublic, true);
  p1.emit('change-room-submode', { subMode: 'wordle' });
  await delay(50);
  // Join p2 to verify submode stayed perm5
  const joined = await sendForEvent(p2, 'find-random-match', 'room-updated', { subMode: 'perm5' });
  assert.equal(joined.roomId, pub.roomId);
  assert.equal(joined.subMode, 'perm5');

  const [d1, d2] = await Promise.all([connect(), connect()]);
  await privateRoom(d1, d2, 'wordle');
  await sendForEvent(d1, 'start-game-host', 'room-ready');
  const presence = nextEvent(d1, 'room-presence');
  d2.disconnect();
  await presence;
  const res = await sendWithAck(d1, 'set-secret', { secret: '1234' });
  assert.equal(res.ok, false);
  assert.match(res.message, /kết nối lại/);
});

test('serves /health and security headers without x-powered-by', async t => {
  const { url } = await fixture(t);
  const res = await fetch(url + '/health');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.rooms, 'number');
  assert.equal(typeof body.uptime, 'number');
});

test('enforces maxRooms cap and per-socket rate limiting', async t => {
  const { connect } = await fixture(t, { maxRooms: 1, rateLimitMax: 3, rateLimitWindowMs: 5000 });
  const [p1, p2] = await Promise.all([connect(), connect()]);
  const room = await sendForEvent(p1, 'create-room', 'room-updated', { subMode: 'wordle' });
  assert.ok(room.roomId);

  const capErr = await sendForEvent(p2, 'create-room', 'error-msg', { subMode: 'wordle' });
  assert.match(capErr.message, /giới hạn số phòng/);

  // p1 already used 2 events (set-nickname in connect + create-room); 3rd passes, 4th hits rate limit
  const ack3 = await sendWithAck(p1, 'set-nickname', { nickname: 'Tester3' });
  assert.equal(ack3.ok, true);
  const ack4 = await sendWithAck(p1, 'set-nickname', { nickname: 'Tester4' });
  assert.equal(ack4.ok, false);
  assert.match(ack4.message, /quá nhanh/);
});

test('enforces maxConnectionsPerIp', async t => {
  const { url, connect } = await fixture(t, { maxConnectionsPerIp: 1 });
  const p1 = await connect();
  assert.ok(p1.connected);

  const client2 = io(url, { reconnection: false, forceNew: true, transports: ['websocket'] });
  t.after(() => client2.close());
  const err = await new Promise((resolve) => {
    client2.on('connect', () => resolve(null));
    client2.on('connect_error', resolve);
  });
  assert.ok(err instanceof Error);
  assert.match(err.message, /Quá nhiều kết nối/);
});

test('the configured browser origin applies to the Socket.IO handshake', async t => {
  const siteOrigin = 'https://game.example.test';
  const { url } = await fixture(t, { allowedOrigins: ['HTTPS://GAME.EXAMPLE.TEST:443/'] });
  const handshake = url + '/socket.io/?EIO=4&transport=polling';
  const accepted = await fetch(handshake, { headers: { Origin: siteOrigin } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('access-control-allow-origin'), siteOrigin);
  assert.equal(accepted.headers.get('access-control-allow-credentials'), 'true');
  await accepted.text();

  const rejected = await fetch(handshake, { headers: { Origin: 'https://other.example.test' } });
  assert.equal(rejected.status, 403);
  await rejected.text();
});

test('reconnect retains recent guesses and the total after reaching the history limit', async t => {
  const { connect } = await fixture(t, { reconnectMs: 1000, maxRoomHistory: 2 });
  const host = await connect(null, 'Chủ phòng');
  const guest = await connect(null, 'Khách');
  await startDuel(host, guest, '9999', '0001', 'highlow');
  for (const player of [host, guest, host, guest]) {
    const turnChanged = nextEvent(host, 'turn-update');
    assert.deepEqual(await sendWithAck(player, 'guess-2p', { guess: '3333' }), { ok: true });
    await turnChanged;
  }

  const guestLeft = nextEvent(host, 'room-presence');
  guest.disconnect();
  assert.equal((await guestLeft).paused, true);
  const resumed = await connect(guest.sessionToken);
  assert.deepEqual(resumed.restored.history.map(guess => guess.guessNumber), [3, 4]);
  assert.equal(resumed.restored.historyLimit, 2);
});

test('keeps twelve concurrently active rooms and their results isolated', async t => {
  const { connect } = await fixture(t);
  const clients = await Promise.all(Array.from({ length: 24 }, (_, index) => connect(null, 'Người chơi ' + index)));
  const guesses = Array.from({ length: 12 }, (_, index) => String(index).padStart(4, '0'));
  await Promise.all(guesses.map(async (secret, index) => {
    const [host, guest] = clients.slice(index * 2, index * 2 + 2);
    const start = await startDuel(host, guest, '9999', secret, 'highlow');
    const next = nextEvent(host, 'turn-update');
    assert.deepEqual(await sendWithAck(host, 'guess-2p', { guess: secret, turnId: start.turnId }), { ok: true });
    const turn = await next;
    const result = nextEvent(host, 'game-over-2p');
    assert.deepEqual(await sendWithAck(guest, 'guess-2p', { guess: secret, turnId: turn.turnId }), { ok: true });
    const hostResult = await result;
    assert.equal(hostResult.result, 'win');
    assert.equal(hostResult.secrets.player2, secret);
  }));
});
