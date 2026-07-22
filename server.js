const { WebSocketServer } = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ============ GAME DATA ============
const SHOP_TYPES = [
  // 联动=别人店给我加钱 (synergy = giver, synVal = amount per giver)
  // synergy: [{shop:'giver_id', val:N}] — giver shop boosts THIS shop
  // 联动逻辑 (全部是给别人家):
  // 饮子铺→关扑铺+2 | 关扑铺→卦肆+2 | 茶馆→书坊+2
  // 说书场→茶馆/酒肆/饮子铺/首饰铺+1 | 首饰铺→瓷器铺/绸缎庄/说书场+1
  { id: 'guasi', name: '卦肆', price: 6, base: 'dice', synergy: [{shop:'guanpu',val:2}], desc: '🎲骰子，关扑铺给+2' },
  { id: 'cuju', name: '蹴鞠场', price: 6, base: 'extra_menu', baseVal: 2, desc: '多翻2张菜单' },
  { id: 'shufang', name: '书坊', price: 6, base: 'fixed', baseVal: 3, synergy: [{shop:'chaguan',val:2}], desc: '+3，茶馆给+2' },
  { id: 'jiusi', name: '酒肆', price: 7, base: 'menu_plus', baseVal: 1, synergy: [{shop:'shuoshu',val:1}], desc: '吃菜数+1，说书场给+1' },
  { id: 'goulan', name: '勾栏瓦肆', price: 8, base: 'house_count', desc: '收入=已建房屋数' },
  { id: 'ciqi', name: '瓷器铺', price: 9, base: 'fixed', baseVal: 6, synergy: [{shop:'shoushi',val:1}], desc: '+6，首饰铺给+1' },
  { id: 'yinzi', name: '饮子铺', price: 5, base: 'fixed', baseVal: 2, synergy: [{shop:'shuoshu',val:1}], desc: '+2，说书场给+1' },
  { id: 'guanpu', name: '关扑铺', price: 5, base: 'fixed', baseVal: 2, synergy: [{shop:'yinzi',val:2}], desc: '+2，饮子铺给+2' },
  { id: 'chaguan', name: '茶馆', price: 5, base: 'fixed', baseVal: 2, synergy: [{shop:'shuoshu',val:1}], desc: '+2，说书场给+1' },
  { id: 'shuoshu', name: '说书场', price: 5, base: 'fixed', baseVal: 2, synergy: [{shop:'shoushi',val:1}], desc: '+2，首饰铺给+1（给茶馆/酒肆/饮子铺+1）' },
  { id: 'shoushi', name: '首饰铺', price: 5, base: 'fixed', baseVal: 2, desc: '+2（给瓷器/绸缎/说书场+1）' },
  { id: 'chouduan', name: '绸缎庄', price: 7, base: 'fixed', baseVal: 4, synergy: [{shop:'shoushi',val:1}], desc: '+4，首饰铺给+1' }
];

const FOUNDATION_COST = [0, 2, 3, 4, 7, 8, 9, 10]; // index 0-7 = 地基1-8
const MENU_COST = { 4: 0, 3: 3, 2: 6, 1: 9 };
const MENU_INCOME = { 4: 1, 3: 2, 2: 3, 1: 'dice' }; // 一品收入2+骰子
const MENU_COUNT = { 4: 36, 3: 24, 2: 12, 1: 4 };
const SHOP_COUNT_PER_TYPE = 3;
const CUSTOMER_COUNT = 72;
const EVENT_COUNT = 9;
const WIN_SHOPS = 8;
const WIN_MONEY = 100;
const START_MONEY = 10;
const INIT_FOUR = 6;
const INIT_THREE = 2;
const REMOVE_COST = 3;
const UPGRADE_COST_3TO2 = 3;
const UPGRADE_COST_2TO1 = 3;

// ============ SHUFFLE ============
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function rollDice() { return Math.floor(Math.random() * 6) + 1; }
function uid() { return Math.random().toString(36).slice(2, 8); }
function genRoomId() { return String(Math.floor(1000 + Math.random() * 9000)); }

// ============ GENERATE DECKS ============
function createMenuDeck() {
  const cards = [];
  for (const [tier, count] of Object.entries(MENU_COUNT)) {
    for (let i = 0; i < count; i++) {
      cards.push({ id: uid(), tier: parseInt(tier) });
    }
  }
  return shuffle(cards);
}
function createShopDeck() {
  const cards = [];
  for (const st of SHOP_TYPES) {
    for (let i = 0; i < SHOP_COUNT_PER_TYPE; i++) {
      cards.push({ id: uid(), type: st.id, ...st });
    }
  }
  return shuffle(cards);
}
function createCustomerDeck() {
  const cards = [];
  const shopIds = SHOP_TYPES.map(s => s.id);
  const shopCount = {};
  shopIds.forEach(id => shopCount[id] = 0);

  for (let i = 0; i < CUSTOMER_COUNT; i++) {
    // Determine menu count first
    let menuNum;
    const r = Math.random();
    if (r < 0.35) menuNum = 3;       // 35% eat 3
    else if (r < 0.70) menuNum = 2;   // 35% eat 2
    else menuNum = 4;                  // 30% eat 4

    // Shop count inversely related to menu count (with occasional exceptions)
    let shopCount_target;
    if (menuNum === 4) {
      shopCount_target = Math.random() < 0.15 ? 4 : (Math.random() < 0.5 ? 2 : 3); // mostly 2-3, rare 4
    } else if (menuNum === 3) {
      shopCount_target = Math.random() < 0.15 ? 2 : (Math.random() < 0.5 ? 3 : 4); // mostly 3-4, rare 2
    } else {
      shopCount_target = Math.random() < 0.15 ? 3 : (Math.random() < 0.5 ? 4 : 5); // mostly 4-5, rare 3
    }

    // Pick shops, biased to balance
    const shuffled = [...shopIds].sort(() => Math.random() - 0.5);
    shuffled.sort((a, b) => (shopCount[a] || 0) - (shopCount[b] || 0));
    const picks = shuffled.slice(0, shopCount_target);
    picks.forEach(id => shopCount[id] = (shopCount[id] || 0) + 1);
    cards.push({ id: uid(), menuNum, shops: picks });
  }
  return shuffle(cards);
}
function createEventDeck() {
  const events = [
    { id: 'cijiu', name: '辞旧迎新', effect: 'cijiu', duration: 'instant', desc: '所有客人牌+告示架洗混，重翻4张' },
    { id: 'kejuan', name: '苛捐杂税', effect: 'kejuan', duration: 'instant', desc: '每间店铺模型付2两' },
    { id: 'shuoguo', name: '硕果累累', effect: 'shuoguo', duration: 'instant', desc: '每人拿2张四品菜单到后厨' },
    { id: 'jianyang', name: '俭以养德', effect: 'jianyang', duration: 'ongoing', desc: '客人消费菜单数-1' },
    { id: 'shifeng', name: '时和年丰', effect: 'shifeng', duration: 'ongoing', desc: '客人消费菜单数+1' },
    { id: 'wujian', name: '无尖不商', effect: 'wujian', duration: 'ongoing', desc: '所有店铺收入-1' },
    { id: 'menke', name: '门可罗雀', effect: 'menke', duration: 'ongoing', desc: '只选1家店铺结算(联动仍生效)' },
    { id: 'zhangdeng', name: '张灯结彩', effect: 'zhangdeng', duration: 'ongoing', desc: '客人队列扩至6张' },
    { id: 'yinzhuang', name: '银装素裹', effect: 'yinzhuang', duration: 'ongoing', desc: '客人队列缩至2张' },
  ];
  return shuffle(events);
}

// ============ GAME STATE ============
const rooms = new Map();

function createRoom() {
  const rid = genRoomId();
  rooms.set(rid, {
    id: rid,
    players: [],
    state: 'waiting', // waiting | rolling | playing | ended
    menuDeck: [],
    menuMarket: { 4: [], 3: [], 2: [], 1: [] }, // organized by tier
    shopDeck: [],
    shopMarket: [],
    customerDeck: [],
    customerQueue: [],
    customerDiscard: [],
    eventDeck: [],
    eventActive: null,
    customerQueueSize: 4,
    turnIndex: 0,
    phase: 'buy', // buy | prepare | serve
    roundEndTriggered: false,
    remainingInRound: [],
    logs: [],
    diceResult: null,
    rollResults: [], // for starting player rolls
  });
  return rid;
}

function initGame(rid) {
  const room = rooms.get(rid);
  // Create all decks
  const allMenu = createMenuDeck();
  // Organize menu by tier
  room.menuMarket = { 4: [], 3: [], 2: [], 1: [] };
  allMenu.forEach(c => room.menuMarket[c.tier].push(c));

  room.shopDeck = createShopDeck();
  room.shopMarket = room.shopDeck.splice(0, 4);

  room.customerDeck = createCustomerDeck();
  room.eventDeck = createEventDeck();
  // Shuffle event cards into customer deck
  room.customerDeck = shuffle([...room.customerDeck, ...room.eventDeck]);
  room.eventDeck = [];
  room.customerDiscard = [];
  // Draw first 4, skip events during init
  drawCustomers(room, 4, true);

  // Init players
  room.players.forEach(p => {
    p.money = START_MONEY;
    p.yage = []; // pavilion - face down
    p.kitchen = []; // kitchen/discard
    // Give initial cards: 6 four-tier + 2 three-tier
    const initCards = [];
    for (let i = 0; i < INIT_FOUR; i++) {
      const c = room.menuMarket[4].pop();
      c.owner = p.id;
      initCards.push(c);
    }
    for (let i = 0; i < INIT_THREE; i++) {
      const c = room.menuMarket[3].pop();
      c.owner = p.id;
      initCards.push(c);
    }
    p.yage = shuffle(initCards);
    p.kitchen = [];
    p.foundations = []; // bought plots: {cost, shopCard|null, built:bool}
    p.builtShops = [];
    p.builtThisTurn = false;
    p.boughtLandThisTurn = false;
    p.skipped = false;
  });

  room.turnIndex = 0;
  room.phase = 'buy';
  room.roundEndTriggered = false;
  room.remainingInRound = [];
  room.eventActive = null;
  room.customerQueueSize = 4;
  room.logs = [`游戏开始！当前${room.players.length}人`];
}

function drawCustomers(room, count, skipEvents) {
  for (let i = 0; i < count; i++) {
    if (room.customerQueue.length >= room.customerQueueSize) break; // 事件牌队列上限
    if (room.customerDeck.length === 0) {
      room.customerDeck = shuffle([...room.customerDiscard, ...room.eventDeck]);
      room.customerDiscard = [];
      room.eventDeck = [];
    }
    if (room.customerDeck.length === 0) break;
    const card = room.customerDeck.pop();
    if (card.effect) {
      if (skipEvents) {
        room.eventDeck.push(card);
        i--;
      } else {
        resolveEvent(room, card);
        i--;
      }
    } else {
      room.customerQueue.unshift(card);
    }
  }
}

function resolveEvent(room, event) {
  room.logs.push(`【事件】${event.name}：${event.desc}`);
  room.lastEvent = { name: event.name, desc: event.desc, duration: event.duration };
  if (event.duration === 'instant') {
    if (event.effect === 'cijiu') {
      room.customerDeck = shuffle([...room.customerDeck, ...room.customerQueue, ...room.customerDiscard]);
      room.customerQueue = [];
      room.customerDiscard = [];
      room.eventActive = null;
      room.customerQueueSize = 4;
      drawCustomers(room, 4, true);
      // Ensure exactly 4 customers (trim excess from event recursion)
      while (room.customerQueue.length > 4) {
        room.customerDiscard.push(room.customerQueue.shift());
      }
    } else if (event.effect === 'kejuan') {
      room.players.forEach(p => {
        const cost = p.builtShops.length * 2;
        const pay = Math.min(cost, p.money);
        p.money -= pay;
        room.logs.push(`${p.name} 付了 ${pay} 两（${p.builtShops.length}间店铺）`);
      });
    } else if (event.effect === 'shuoguo') {
      room.players.forEach(p => {
        for (let j = 0; j < 2; j++) {
          if (room.menuMarket[4].length > 0) {
            const c = room.menuMarket[4].pop();
            c.owner = p.id;
            p.kitchen.push(c);
          }
        }
      });
      room.logs.push('每人获得2张四品菜单');
    }
  } else {
    // Ongoing event - replace previous
    if (room.eventActive) {
      revertEvent(room);
    }
    room.eventActive = event;
    if (event.effect === 'zhangdeng') {
      room.customerQueueSize = 6;
      drawCustomers(room, 2, false);
    } else if (event.effect === 'yinzhuang') {
      room.customerQueueSize = 2;
      room.customerDiscard.push(...room.customerQueue.splice(2));
    }
  }
}

function revertEvent(room) {
  const ev = room.eventActive;
  if (!ev) return;
  if (ev.effect === 'zhangdeng') {
    room.customerDiscard.push(...room.customerQueue.splice(4, 2));
    room.customerQueueSize = 4;
  } else if (ev.effect === 'yinzhuang') {
    room.customerQueueSize = 4;
    drawCustomers(room, 2, false);
  }
  room.eventActive = null;
}

function getCurrentPlayer(room) {
  return room.players[room.turnIndex];
}

function calculateShopIncome(room, playerId, shopTypeId, menuCount) {
  const player = room.players.find(p => p.id === playerId);
  const def = SHOP_TYPES.find(s => s.id === shopTypeId);
  let income = 0;

  if (def.base === 'dice') {
    income = rollDice();
  } else if (def.base === 'extra_menu') {
    income = 0; // handled separately - adds to menu draw count
  } else if (def.base === 'menu_plus') {
    income = menuCount + 1;
  } else if (def.base === 'house_count') {
    income = player.builtShops.length;
  } else if (def.base === 'fixed') {
    income = def.baseVal;
  }

  return income;
}

function calculateSynergyIncome(room, playerId, shopTypeId) {
  const player = room.players.find(p => p.id === playerId);
  const def = SHOP_TYPES.find(s => s.id === shopTypeId);
  if (!def.synergy) return 0;
  let income = 0;
  for (const syn of def.synergy) {
    const count = player.builtShops.filter(s => s === syn.shop).length;
    income += count * syn.val;
  }
  return income;
}

// ============ HTTP SERVER ============
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else if (req.url.startsWith('/images/')) {
    const imgPath = path.join(__dirname, req.url);
    const ext = path.extname(imgPath).toLowerCase();
    const mime = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp'}[ext]||'image/jpeg';
    fs.readFile(imgPath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'max-age=3600' });
      res.end(data);
    });
  } else {
    res.writeHead(404); res.end('Not found');
  }
});

const wss = new WebSocketServer({ server });

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  room.players.forEach(p => {
    if (p.ws && p.ws.readyState === 1) p.ws.send(data);
  });
}

function sendState(room, playerId) {
  const player = room.players.find(p => p.id === playerId);
  if (!player || !player.ws) return;
  const state = buildClientState(room, playerId);
  player.ws.send(JSON.stringify({ type: 'state', state }));
}

function buildClientState(room, forPlayerId) {
  const p = room.players.find(pl => pl.id === forPlayerId);
  if (room.state === 'waiting' || room.state === 'rolling') {
    return {
      roomId: room.id,
      gameState: room.state,
      players: room.players.map(pl => ({ id: pl.id, name: pl.name })),
      rollResults: room.rollResults || [],
    };
  }
  const cp = room.players[room.turnIndex];
  return {
    roomId: room.id,
    gameState: room.state,
    phase: room.phase,
    turnPlayerId: cp ? cp.id : null,
    turnPlayerName: cp ? cp.name : null,
    myPlayerId: forPlayerId,
    players: room.players.map(pl => ({
      id: pl.id,
      name: pl.name,
      money: pl.money,
      yageCount: pl.yage.length,
      kitchenCount: pl.kitchen.length,
      cardCount: pl.yage.length + pl.kitchen.length,
      builtCount: pl.builtShops.length,
      foundationCount: pl.foundations.length,
      builtShops: pl.builtShops, // only own player can see details
      foundations: pl.id === forPlayerId ? pl.foundations.map(f => ({
        index: f.index,
        cost: f.cost,
        built: f.built,
        shopType: f.shopType || null,
      })) : pl.foundations.filter(f => f.built).map(f => ({ shopType: f.shopType })),
      yage: pl.id === forPlayerId ? pl.yage.map(c => ({ tier: c.tier })) : [],
      kitchen: pl.id === forPlayerId ? pl.kitchen.map(c => ({ tier: c.tier, id: c.id })) : [],
    })),
    shopMarket: room.shopMarket.map(s => ({ id: s.id, type: s.type, name: s.name, desc: s.desc })),
    customerQueue: room.customerQueue.map(c => ({
      id: c.id, menuNum: c.menuNum, shops: c.shops,
      tips: c.tips || 0,
    })),
    menuMarket: Object.fromEntries(
      Object.entries(room.menuMarket).map(([t, arr]) => [t, arr.length])
    ),
    eventActive: room.eventActive ? { name: room.eventActive.name, desc: room.eventActive.desc } : null,
    customerQueueSize: room.customerQueueSize,
    logs: room.logs.slice(-20),
    lastServe: room.lastServe || null,
    lastEvent: room.lastEvent || null,
    toast: room.toast || null,
    roundEndTriggered: room.roundEndTriggered,
    winMoney: WIN_MONEY,
    winShops: WIN_SHOPS,
    foundationCost: FOUNDATION_COST,
    myFunds: p.foundations.map(f => ({
      index: f.index,
      cost: f.cost,
      built: f.built,
      shopType: f.shopType || null,
    })),
    myKitchen: p.kitchen.map(c => ({ id: c.id, tier: c.tier })),
    myYageCount: p.yage.length,
  };
}

function broadcastAll(room) {
  room.players.forEach(p => {
    if (p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify({ type: 'state', state: buildClientState(room, p.id) }));
    }
  });
  // Clear one-shot fields after broadcast
  room.lastEvent = null;
  room.toast = null;
}

// ============ WEBSOCKET ============
wss.on('connection', (ws) => {
  let playerId = null;
  let currentRoom = null;

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      const room = currentRoom ? rooms.get(currentRoom) : null;

    switch (msg.type) {
      case 'create': {
        const rid = createRoom();
        currentRoom = rid;
        playerId = uid();
        const r = rooms.get(rid);
        r.players.push({ id: playerId, name: msg.name || '玩家1', ws });
        ws.send(JSON.stringify({ type: 'joined', roomId: rid, playerId }));
        broadcastAll(r);
        break;
      }
      case 'join': {
        const r = rooms.get(msg.roomId);
        if (!r) { ws.send(JSON.stringify({ type: 'error', msg: '房间不存在' })); return; }
        if (r.state !== 'waiting') { ws.send(JSON.stringify({ type: 'error', msg: '游戏已开始' })); return; }
        if (r.players.length >= 4) { ws.send(JSON.stringify({ type: 'error', msg: '房间已满' })); return; }
        currentRoom = msg.roomId;
        playerId = uid();
        r.players.push({ id: playerId, name: msg.name || `玩家${r.players.length + 1}`, ws });
        ws.send(JSON.stringify({ type: 'joined', roomId: currentRoom, playerId }));
        broadcastAll(r);
        break;
      }
      case 'start': {
        if (!room || room.players.length < 2) {
          ws.send(JSON.stringify({ type: 'error', msg: '至少需要2名玩家' })); return;
        }
        console.log('start game, players:', room.players.length);
        room.state = 'rolling';
        room.rollResults = [];
        broadcastAll(room);
        break;
      }
      case 'roll_start': {
        if (!room || room.state !== 'rolling') { console.log('roll_start: bad state', room?.state); return; }
        const dice = rollDice();
        const roller = room.players.find(p => p.id === playerId);
        if (!roller) { console.log('roll_start: player not found', playerId); return; }
        console.log('roll:', roller.name, dice, `${room.rollResults.length+1}/${room.players.length}`);
        room.rollResults.push({ playerId, playerName: roller.name, dice });
        broadcastAll(room);
        if (room.rollResults.length === room.players.length) {
          let results = [...room.rollResults];
          results.sort((a, b) => b.dice - a.dice);
          const maxRoll = results[0].dice;
          const tied = results.filter(r => r.dice === maxRoll);
          console.log('roll resolve: max=' + maxRoll + ' tied=' + tied.length);
          if (tied.length > 1) {
            room.rollResults = [];
            room.state = 'rolling';
            console.log('tie, re-roll');
            broadcastAll(room);
          } else {
            console.log('winner:', results[0].playerName);
            const winner = results[0];
            const sp = room.players.find(p => p.id === winner.playerId);
            const idx = room.players.indexOf(sp);
            room.players = [...room.players.slice(idx), ...room.players.slice(0, idx)];
            try {
              initGame(currentRoom);
              room.state = 'playing';
              room.logs.push(`${sp.name} 掷出 ${winner.dice}，成为起始玩家`);
            } catch(e) {
              console.error('initGame error:', e.message, e.stack);
              room.logs.push('初始化失败：' + e.message);
            }
            broadcastAll(room);
          }
        }
        break;
      }
      case 'action': {
        if (!room || room.state !== 'playing') return;
        handleAction(room, playerId, msg.action, msg.data);
        break;
      }
      case 'reconnect': {
        const p = room?.players.find(pl => pl.id === playerId);
        if (p) p.ws = ws;
        sendState(room, playerId);
        break;
      }
    }
    } catch(e) { console.error('WS error:', e.message); }
  });

  ws.on('close', () => {
    // Keep player in room for reconnect
  });
});

// ============ GAME ACTIONS ============
function handleAction(room, playerId, action, data) {
  const cp = room.players[room.turnIndex];
  if (!cp || cp.id !== playerId) {
    // Not your turn
    return;
  }
  const player = cp;

  switch (action) {
    case 'buy_menu': {
      if (room.phase !== 'buy') return;
      const tier = data.tier;
      if (room.menuMarket[tier].length === 0) return;
      const cost = MENU_COST[tier];
      if (player.money < cost) return;
      const card = room.menuMarket[tier].pop();
      card.owner = player.id;
      player.kitchen.push(card);
      player.money -= cost;
      room.logs.push(`【${player.name}】购买了 ${tier}品菜单（${cost}两）→ 余额 ${player.money}两`);
      advancePhase(room);
      break;
    }
    case 'buy_shop': {
      if (room.phase !== 'buy') return;
      if (player.boughtLandThisTurn) { room.logs.push(`【${player.name}】本回合已买过地`); break; }
      const shopCard = room.shopMarket.find(s => s.id === data.shopId);
      if (!shopCard) return;
      const fIndex = player.foundations.length;
      if (fIndex >= 8) return;
      const fCost = FOUNDATION_COST[fIndex];
      const shopPrice = shopCard.price || 5;
      // Can't build if already built this turn
      const canBuild = !data.buildNow || !player.builtThisTurn;
      if (data.buildNow && !canBuild) { room.logs.push(`【${player.name}】本回合已建造过，只能买地`); break; }
      if (player.money < fCost) { room.logs.push(`${player.name} 地价${fCost}不够`); break; }
      player.money -= fCost;
      const removedIndex = room.shopMarket.findIndex(s => s.id === data.shopId);
      room.shopMarket.splice(removedIndex, 1);
      if (room.shopDeck.length > 0) {
        room.shopMarket.splice(removedIndex, 0, room.shopDeck.pop());
        room.logs.push(`  市场补牌→${room.shopMarket.length}张 | 牌堆剩${room.shopDeck.length}张`);
      } else {
        room.logs.push(`  ⚠️牌堆空 | 市场${room.shopMarket.length}张`);
      }
      player.foundations.push({
        index: fIndex, cost: fCost, built: false,
        shopType: shopCard.type, shopPrice: shopPrice,
      });
      player.boughtLandThisTurn = true;
      room.logs.push(`【${player.name}】买入 ${shopCard.name} | 地价${fCost}两 | 余额${player.money}两 | 待建需${shopPrice}两`);
      if (data.buildNow && player.money >= shopPrice) {
        player.money -= shopPrice;
        player.foundations[fIndex].built = true;
        player.builtShops.push(shopCard.type);
        player.builtThisTurn = true;
        room.logs.push(`【${player.name}】同时建造 ${shopCard.name} | 建费${shopPrice}两 | 余额${player.money}两`);
      }
      advancePhase(room);
      break;
    }
    case 'build': {
      if (room.phase !== 'buy') return;
      if (player.builtThisTurn) { room.toast = '本回合已建造过，不能再建'; break; }
      const f = player.foundations.find(fd => fd.index === data.fIndex && !fd.built);
      if (!f) return;
      const earlier = player.foundations.find(fd => fd.index < data.fIndex && !fd.built);
      if (earlier) {
        room.logs.push(`【${player.name}】必须先建造第${earlier.index+1}块地基上的${SHOP_TYPES.find(s=>s.id===earlier.shopType)?.name||earlier.shopType}`);
        break;
      }
      const buildCost = f.shopPrice || 5;
      if (player.money < buildCost) return;
      player.money -= buildCost;
      f.built = true;
      player.builtShops.push(f.shopType);
      player.builtThisTurn = true;
      room.logs.push(`【${player.name}】建造 ${SHOP_TYPES.find(s=>s.id===f.shopType)?.name||f.shopType} | 建费${buildCost}两 | 余额${player.money}两 | 已建${player.builtShops.length}间`);
      checkWin(room);
      break;
    }
    case 'upgrade_menu': {
      if (room.phase !== 'prepare') return;
      const card = player.kitchen.find(c => c.id === data.cardId);
      if (!card) return;
      if (card.tier === 3) {
        if (player.money < UPGRADE_COST_3TO2) return;
        if (room.menuMarket[2].length === 0) return;
        player.money -= UPGRADE_COST_3TO2;
        // Remove old, get new
        player.kitchen = player.kitchen.filter(c => c.id !== data.cardId);
        const newCard = room.menuMarket[2].pop();
        newCard.owner = player.id;
        player.kitchen.push(newCard);
        room.logs.push(`【${player.name}】升级菜单 三品→二品(-3两) | 余额${player.money}两`);
      } else if (card.tier === 2) {
        if (player.money < UPGRADE_COST_2TO1) return;
        if (room.menuMarket[1].length === 0) { room.toast = '一品菜已用尽（共4张）！无法升级'; break; }
        player.money -= UPGRADE_COST_2TO1;
        player.kitchen = player.kitchen.filter(c => c.id !== data.cardId);
        const newCard = room.menuMarket[1].pop();
        newCard.owner = player.id;
        player.kitchen.push(newCard);
        room.logs.push(`【${player.name}】升级菜单 二品→一品(-3两) | 余额${player.money}两`);
      } else {
        return; // 4 or 1 can't upgrade
      }
      advancePhase(room);
      break;
    }
    case 'remove_menu': {
      if (room.phase !== 'prepare') return;
      const card = player.kitchen.find(c => c.id === data.cardId);
      if (!card) return;
      if (player.money < REMOVE_COST) return;
      if (player.yage.length + player.kitchen.length <= 6) {
        room.logs.push(`【${player.name}】牌库仅${player.yage.length + player.kitchen.length}张，不能剔菜（需>6张）`);
        break;
      }
      player.money -= REMOVE_COST;
      player.kitchen = player.kitchen.filter(c => c.id !== data.cardId);
      room.menuMarket[card.tier].push(card); // return to supply
      room.logs.push(`【${player.name}】剔除了 ${card.tier}品菜单(-3两) | 余额${player.money}两 | 个人牌库${player.yage.length+player.kitchen.length}张`);
      advancePhase(room);
      break;
    }
    case 'skip_buy': {
      if (room.phase !== 'buy') return;
      room.logs.push(`【${player.name}】跳过购买阶段`);
      advancePhase(room);
      break;
    }
    case 'skip_prepare': {
      if (room.phase !== 'prepare') return;
      advancePhase(room);
      break;
    }
    case 'serve_pick': {
      if (!room._pendingServe || room._pendingServe.playerId !== playerId) break;
      const pick = room._pendingServe;
      room._pendingServe = null;
      // Process with chosen shop only
      room.customerQueue.splice(pick.cIndex, 1);
      doServe(room, player, pick.customer, pick.menuNumRaw, [data.shopType], pick.skipCost);
      break;
    }
    case 'serve': {
      if (room.phase !== 'serve') return;
      const cIndex = room.customerQueue.findIndex(c => c.id === data.customerId);
      if (cIndex === -1) break;
      // Calculate skip cost
      let skipCost = 0;
      for (let i = cIndex + 1; i < room.customerQueue.length; i++) skipCost += 1;
      if (skipCost > 0 && player.money < skipCost) {
        room.logs.push(`【${player.name}】钱不够跳过(${skipCost}两)，请选右边的客人`);
        break;
      }
      player.money -= skipCost;
      if (skipCost > 0) room.logs.push(`【${player.name}】跳过${skipCost}位客人 | 小费${skipCost}两 | 余额${player.money}两`);
      for (let i = cIndex + 1; i < room.customerQueue.length; i++) {
        room.customerQueue[i].tips = (room.customerQueue[i].tips || 0) + 1;
      }
      const customer = room.customerQueue[cIndex];
      const menuNumRaw = customer.menuNum;
      // 门可罗雀：弹窗让玩家选店铺
      if (room.eventActive && room.eventActive.effect === 'menke') {
        room._pendingServe = { playerId, cIndex, customer, menuNumRaw, skipCost };
        player.ws.send(JSON.stringify({ type: 'choose_shop', shops: customer.shops }));
        break;
      }
      room.customerQueue.splice(cIndex, 1);
      doServe(room, player, customer, menuNumRaw, customer.shops, skipCost);
      break;
    }
    case 'skip_serve': {
      if (room.phase !== 'serve') return;
      room.logs.push(`${player.name} 跳过招待阶段`);
      advancePhase(room);
      break;
    }
  }
  broadcastAll(room);
}

function doServe(room, player, customer, menuNumRaw, shopsToUse, skipCost) {
  drawCustomers(room, 1, false);
  let menuDraw = menuNumRaw;
  let eventEffect = '';
  if (room.eventActive) {
    if (room.eventActive.effect === 'jianyang') { menuDraw = Math.max(0, menuDraw - 1); eventEffect = '俭以养德:-1'; }
    if (room.eventActive.effect === 'shifeng') { menuDraw += 1; eventEffect = '时和年丰:+1'; }
  }
  let extraMenu = 0;
  // 蹴鞠场：只有顾客光顾才触发
  if (shopsToUse.includes('cuju')) {
    const cujuCount = player.builtShops.filter(bs => bs === 'cuju').length;
    extraMenu = cujuCount * 2;
  }
  menuDraw += extraMenu;
  let menuIncome = 0; const drawn = [];
  for (let i = 0; i < menuDraw; i++) {
    if (player.yage.length === 0) { player.yage = shuffle(player.kitchen); player.kitchen = []; }
    if (player.yage.length > 0) {
      const card = player.yage.pop(); drawn.push(card);
      menuIncome += card.tier === 1 ? 2 + rollDice() : MENU_INCOME[card.tier];
    }
  }
  player.kitchen.push(...drawn);
  let shopIncome = 0; const shopResults = [];
  for (const st of shopsToUse) {
    const def = SHOP_TYPES.find(s => s.id === st);
    if (!def) continue;
    const owned = player.builtShops.filter(bs => bs === st).length;
    if (owned === 0) continue;
    let base = calculateShopIncome(room, player.id, st, menuDraw);
    const syn = calculateSynergyIncome(room, player.id, st);
    let perShop = base + syn;
    if (room.eventActive && room.eventActive.effect === 'wujian') perShop = Math.max(0, perShop - 1);
    const total = perShop * owned;
    shopIncome += total;
    const diceNote = def.base === 'dice' ? '🎲' : '';
    if (total > 0) shopResults.push(`${diceNote}${def.name}x${owned}=${total}(${base}${syn>0?'+联动'+syn:''}/间)`);
    if (room.eventActive && room.eventActive.effect === 'menke') room.logs.push(`  门可罗雀: 选择了${def.name}`);
  }
  const tips = customer.tips || 0;
  const totalIncome = menuIncome + shopIncome + tips;
  player.money += totalIncome;
  const menuDetail = drawn.map(c => `${c.tier}品+${c.tier===1?'2+骰':MENU_INCOME[c.tier]}`).join(',');
  room.logs.push(`━━━ ${player.name} 招待客人 ━━━`);
  room.logs.push(`  吃${menuDraw}道(${menuDetail}) = ${menuIncome}两`);
  if (skipCost > 0) room.logs.push(`  跳过${skipCost}位 = ${skipCost}两`);
  if (shopResults.length > 0) room.logs.push(`  店铺: ${shopResults.join(', ')}`);
  if (tips > 0) room.logs.push(`  小费 +${tips}两`);
  room.logs.push(`  💰 +${totalIncome} → ${player.money}两`);
  room.lastServe = { playerName:player.name, menuNumRaw, menuDraw, eventEffect, extraMenu, menuIncome, menuBreakdown:menuDetail, shopIncome, shopResults, skipCost, tips, totalIncome, balance:player.money };
  checkWin(room);
  advancePhase(room);
}

function advancePhase(room) {
  if (room.phase === 'buy') {
    room.phase = 'prepare';
  } else if (room.phase === 'prepare') {
    room.phase = 'serve';
  } else if (room.phase === 'serve') {
    // Reset current player's turn flags for next round
    const cp = room.players[room.turnIndex];
    if (cp) { cp.builtThisTurn = false; cp.boughtLandThisTurn = false; }
    if (room.roundEndTriggered && room.turnIndex >= room.players.length - 1) {
      // Last player in final round - end game
      endGame(room);
      return;
    }
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
    room.phase = 'buy';
    if (room.turnIndex === 0 && room.roundEndTriggered) {
      endGame(room);
    }
  }
}

function checkWin(room) {
  const player = room.players[room.turnIndex];
  if (player.builtShops.length >= WIN_SHOPS && player.money >= WIN_MONEY && !room.roundEndTriggered) {
    room.roundEndTriggered = true;
    room.logs.push(`【${player.name} 达成胜利条件！本轮结束后结算】`);
    // Mark all players
    room.remainingInRound = room.players.map(p => p.id);
  }
}

function endGame(room) {
  room.state = 'ended';
  const winners = room.players.filter(p => p.builtShops.length >= WIN_SHOPS && p.money >= WIN_MONEY);
  winners.sort((a, b) => b.money - a.money);
  if (winners.length === 0) {
    // Edge case: someone triggered but no one qualifies
    room.logs.push('无人达成条件，游戏结束');
  } else {
    const winner = winners[0];
    room.logs.push(`游戏结束！${winner.name} 获胜（${winner.money}两，${winner.builtShops.length}间店铺）`);
  }
  broadcastAll(room);
}

// ============ START ============
const PORT = process.env.PORT || 3456;
server.listen(PORT, () => {
  console.log(`大宋百商图 - 服务端已启动 http://localhost:${PORT}`);
});

// Prevent crashes
process.on('uncaughtException', (err) => {
  console.error('Uncaught:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});
