const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const rooms = {};
const SUITS = ['♠', '♣', '♥', '♦'];
const RANKS = ['6', '7', '8', '9', '10', 'В', 'Д', 'К', 'Т'];
const BOT_NAMES = ['🤖 Вася', '🤖 Петрович', '🤖 Димон', '🤖 Жека'];

function createDeck() {
    const deck = new Array();
    for (let s of SUITS) {
        for (let i = 0; i < RANKS.length; i++) {
            deck.push({ suit: s, rank: RANKS.at(i), val: i });
        }
    }
    return deck.sort(() => Math.random() - 0.5);
}

function canBeat(attackCard, defendCard, trumpSuit) {
    if (attackCard.suit === defendCard.suit) return defendCard.val > attackCard.val;
    return defendCard.suit === trumpSuit && attackCard.suit !== trumpSuit;
}

io.on('connection', (socket) => {
    socket.on('createRoom', (name) => {
        const code = Math.floor(1000 + Math.random() * 9000).toString();
        rooms[code] = {
            code, host: socket.id,
            players: [{ id: socket.id, name, hand: new Array(), loses: 0, isBot: false }],
            draws: 0, gamesPlayed: 0,
            deck: new Array(), trump: null, table: new Array(), bitoCount: 0,
            status: 'lobby', attackerIdx: 0, defenderIdx: 1, winnerMsg: '', botTimer: null
        };
        socket.join(code);
        socket.emit('roomJoined', { code, isHost: true });
        io.to(code).emit('updateLobby', rooms[code].players);
    });

    socket.on('addBot', (code) => {
        const room = rooms[code];
        if (!room || room.host !== socket.id || room.status !== 'lobby' || room.players.length >= 5) return;
        const botName = BOT_NAMES.at(room.players.length - 1) || `🤖 Бот ${room.players.length}`;
        room.players.push({ id: 'bot_' + Date.now() + Math.random(), name: botName, hand: new Array(), loses: 0, isBot: true });
        io.to(code).emit('updateLobby', room.players);
    });

    socket.on('joinRoom', ({ code, name }) => {
        const room = rooms[code];
        if (!room || room.status !== 'lobby' || room.players.length >= 5) {
            return socket.emit('errorMsg', 'Комната не найдена, уже играет или заполнена (макс 5)');
        }
        room.players.push({ id: socket.id, name, hand: new Array(), loses: 0, isBot: false });
        socket.join(code);
        socket.emit('roomJoined', { code, isHost: false });
        io.to(code).emit('updateLobby', room.players);
    });

    socket.on('startGame', (code) => {
        const room = rooms[code];
        if (!room || room.host !== socket.id || room.players.length < 2) return;
        startNewRound(room);
    });

    socket.on('playCard', ({ code, cardIdx }) => {
        const room = rooms[code];
        if (!room || room.status !== 'playing') return;
        const pIdx = room.players.findIndex(p => p.id === socket.id);
        if (pIdx === -1) return;
        handlePlayCard(room, pIdx, cardIdx);
    });

    // Возврат случайно кинутой карты со стола обратно в руку
    socket.on('takeBackCard', ({ code, pairIdx, type }) => {
        const room = rooms[code];
        if (!room || room.status !== 'playing') return;
        const pIdx = room.players.findIndex(p => p.id === socket.id);
        if (pIdx === -1) return;

        const pair = room.table.at(pairIdx);
        if (!pair) return;

        // Забираем карту атаки (если она наша и ее еще не отбили)
        if (type === 'attack' && pair.attackerId === socket.id && !pair.defend) {
            room.players.at(pIdx).hand.push(pair.attack);
            room.table.splice(pairIdx, 1);
            broadcastState(room);
            scheduleBotMove(room);
        }
        // Забираем карту защиты (если она наша)
        else if (type === 'defend' && pair.defenderId === socket.id && pair.defend) {
            room.players.at(pIdx).hand.push(pair.defend);
            pair.defend = null;
            pair.defenderId = null;
            broadcastState(room);
            scheduleBotMove(room);
        }
    });

    socket.on('endTurn', ({ code, action }) => {
        const room = rooms[code];
        if (!room || room.status !== 'playing') return;
        const pIdx = room.players.findIndex(p => p.id === socket.id);
        if (pIdx === -1) return;
        handleEndTurn(room, pIdx, action);
    });
});

function handlePlayCard(room, pIdx, cardIdx) {
    const player = room.players.at(pIdx);
    const card = player.hand.at(cardIdx);
    if (!card) return false;

    const isDefender = pIdx === room.defenderIdx;
    const unbeaten = room.table.find(pair => !pair.defend);

    if (!isDefender) {
        if (room.table.length === 0 && pIdx !== room.attackerIdx) return false;
        if (room.table.length > 0) {
            const tableRanks = room.table.flatMap(p => [p.attack.rank, p.defend?.rank]).filter(Boolean);
            if (!tableRanks.includes(card.rank)) return false;
        }
        if (room.table.length >= room.players.at(room.defenderIdx).hand.length + room.table.filter(p => p.defend).length) return false;
        player.hand.splice(cardIdx, 1);
        room.table.push({ attack: card, attackerId: player.id, defend: null, defenderId: null });
    } else {
        const allDefended = room.table.every(p => !p.defend);
        const nextIdx = (room.defenderIdx + 1) % room.players.length;
        if (allDefended && room.table.length > 0 && room.table.at(0).attack.rank === card.rank && room.players.at(nextIdx).hand.length >= room.table.length + 1) {
            player.hand.splice(cardIdx, 1);
            room.table.push({ attack: card, attackerId: player.id, defend: null, defenderId: null });
            room.attackerIdx = room.defenderIdx;
            room.defenderIdx = nextIdx;
            broadcastState(room);
            scheduleBotMove(room);
            return true;
        }
        if (unbeaten && canBeat(unbeaten.attack, card, room.trump.suit)) {
            player.hand.splice(cardIdx, 1);
            unbeaten.defend = card;
            unbeaten.defenderId = player.id;

            const activePlayers = room.players.filter(p => p.hand.length > 0);
            if (room.deck.length === 0 && activePlayers.length === 0 && room.table.every(p => p.defend)) {
                finishRound(room, null);
            }
        } else {
            return false;
        }
    }
    checkWin(room);
    broadcastState(room);
    scheduleBotMove(room);
    return true;
}

function handleEndTurn(room, pIdx, action) {
    if (action === 'take' && pIdx === room.defenderIdx) {
        const cards = room.table.flatMap(p => [p.attack, p.defend]).filter(Boolean);
        room.players.at(room.defenderIdx).hand.push(...cards);
        room.table = new Array();
        refillHands(room);
        advanceTurn(room, true);
    } else if (action === 'bito' && pIdx !== room.defenderIdx && room.table.length > 0 && room.table.every(p => p.defend)) {
        room.bitoCount += room.table.length * 2;
        room.table = new Array();
        refillHands(room);
        advanceTurn(room, false);
    } else {
        return;
    }
    checkWin(room);
    broadcastState(room);
    scheduleBotMove(room);
}

function scheduleBotMove(room) {
    if (room.botTimer) clearTimeout(room.botTimer);
    if (room.status !== 'playing') return;

    room.botTimer = setTimeout(() => {
        if (room.status !== 'playing') return;
        const trumpSuit = room.trump.suit;
        const defIdx = room.defenderIdx;
        const defender = room.players.at(defIdx);
        const unbeaten = room.table.find(p => !p.defend);

        if (defender.isBot && unbeaten) {
            const allUndefended = room.table.every(p => !p.defend);
            const nextIdx = (defIdx + 1) % room.players.length;
            if (allUndefended && room.players.at(nextIdx).hand.length >= room.table.length + 1) {
                const transIdx = defender.hand.findIndex(c => c.rank === unbeaten.attack.rank);
                if (transIdx !== -1) return handlePlayCard(room, defIdx, transIdx);
            }
            let bestIdx = -1;
            let bestScore = 999;
            defender.hand.forEach((c, i) => {
                if (canBeat(unbeaten.attack, c, trumpSuit)) {
                    const score = c.val + (c.suit === trumpSuit ? 20 : 0);
                    if (score < bestScore) { bestScore = score; bestIdx = i; }
                }
            });
            if (bestIdx !== -1) return handlePlayCard(room, defIdx, bestIdx);
            return handleEndTurn(room, defIdx, 'take');
        }

        if (room.table.length === 0) {
            const attIdx = room.attackerIdx;
            const attacker = room.players.at(attIdx);
            if (attacker.isBot && attacker.hand.length > 0) {
                let bestIdx = 0;
                let bestScore = 999;
                attacker.hand.forEach((c, i) => {
                    const score = c.val + (c.suit === trumpSuit ? 20 : 0);
                    if (score < bestScore) { bestScore = score; bestIdx = i; }
                });
                return handlePlayCard(room, attIdx, bestIdx);
            }
        }

        if (room.table.length > 0 && room.table.every(p => p.defend)) {
            const tableRanks = room.table.flatMap(p => [p.attack.rank, p.defend?.rank]).filter(Boolean);
            for (let i = 0; i < room.players.length; i++) {
                if (i === defIdx) continue;
                const p = room.players.at(i);
                if (!p.isBot) continue;
                const addIdx = p.hand.findIndex(c => tableRanks.includes(c.rank) && (c.suit !== trumpSuit || room.deck.length === 0));
                if (addIdx !== -1 && defender.hand.length > 0) {
                    if (handlePlayCard(room, i, addIdx)) return;
                }
            }
            if (room.players.at(room.attackerIdx).isBot) {
                handleEndTurn(room, room.attackerIdx, 'bito');
            }
        }
    }, 1600);
}

function startNewRound(room) {
    room.deck = createDeck();
    room.trump = room.deck.at(0);
    room.table = new Array();
    room.bitoCount = 0;
    room.status = 'playing';
    room.winnerMsg = '';
    room.players.forEach(p => { p.hand = room.deck.splice(-6); });
    room.attackerIdx = room.gamesPlayed % room.players.length;
    room.defenderIdx = (room.attackerIdx + 1) % room.players.length;
    broadcastState(room);
    scheduleBotMove(room);
}

function refillHands(room) {
    for (let i = 0; i < room.players.length; i++) {
        const idx = (room.attackerIdx + i) % room.players.length;
        while (room.players.at(idx).hand.length < 6 && room.deck.length > 0) {
            room.players.at(idx).hand.push(room.deck.pop());
        }
    }
}

function advanceTurn(room, took) {
    const len = room.players.length;
    let nextAttacker = took ? (room.defenderIdx + 1) % len : room.defenderIdx;
    while (room.players.at(nextAttacker).hand.length === 0 && room.players.some(p => p.hand.length > 0)) {
        nextAttacker = (nextAttacker + 1) % len;
    }
    room.attackerIdx = nextAttacker;
    let nextDefender = (nextAttacker + 1) % len;
    while (room.players.at(nextDefender).hand.length === 0 && room.players.some(p => p.hand.length > 0)) {
        nextDefender = (nextDefender + 1) % len;
    }
    room.defenderIdx = nextDefender;
}

function finishRound(room, loserPlayer) {
    if (room.status === 'finished') return;
    room.status = 'finished';
    room.gamesPlayed += 1;
    if (loserPlayer) {
        loserPlayer.loses += 1;
        room.winnerMsg = `ДУРАК: ${loserPlayer.name}!`;
    } else {
        room.draws += 1;
        room.winnerMsg = 'НИЧЬЯ! Последние карты биты!';
    }
}

function checkWin(room) {
    if (room.status === 'finished' || room.deck.length > 0) return;
    const withCards = room.players.filter(p => p.hand.length > 0);
    if (withCards.length === 1) {
        finishRound(room, withCards.at(0));
    } else if (withCards.length === 0) {
        finishRound(room, null);
    }
}

function broadcastState(room) {
    room.players.forEach((p, idx) => {
        if (p.isBot) return;
        io.to(p.id).emit('gameState', {
            status: room.status, trump: room.trump, deckCount: room.deck.length,
            bitoCount: room.bitoCount, myId: p.id,
            table: room.table, myHand: p.hand, myIdx: idx,
            isHost: p.id === room.host,
            attackerIdx: room.attackerIdx, defenderIdx: room.defenderIdx,
            winnerMsg: room.winnerMsg, draws: room.draws, gamesPlayed: room.gamesPlayed,
            players: room.players.map((pl, i) => ({
                name: pl.name, count: pl.hand.length, loses: pl.loses,
                isDef: i === room.defenderIdx, isMe: i === idx
            }))
        });
    });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Сервер запущен: http://localhost:${PORT}`));
