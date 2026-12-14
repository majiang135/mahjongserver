// 缺门八支麻将 —— 房主权威在线引擎（Node + ws）
// 运行：npm install ws && PORT=8080 node server.js
// 客户端以 ?ws=wss://host/ws 接入；无 ws 时网页走本地 AI，互不影响。
// 协议：C->S  {type:'create'|'join'|'start'|'void'|'draw'|'discard'|'claim'|'ready', ...}
//       S->C  {type:'created'|'joined'|'members'|'state'|'over'|'error', state/result}

const http = require('http');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 8080;

const HONG = 27;
function buildDeck(){
  const d = [];
  for(let t = 0; t <= 27; t++) for(let k = 0; k < 4; k++) d.push(t);
  for(let i = d.length - 1; i > 0; i--){
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}
const suitOf = t => t === HONG ? 3 : Math.floor(t / 9);
const sortHand = p => { p.hand.sort((a, b) => a - b); };

// 胡牌：一对将 + 4 副（刻/顺/杠），在线流程用基础判定；番值由客户端/结算细化
function isWin(hand){
  const cnt = Array(28).fill(0);
  hand.forEach(t => cnt[t]++);
  function decomp(c, start){
    while(start < 28 && c[start] === 0) start++;
    if(start === 28) return true;
    if(c[start] >= 3){ c[start]-=3; if(decomp(c,start)){c[start]+=3;return true;} c[start]+=3; }
    if(start < 27 && suitOf(start)===suitOf(start+1) && suitOf(start)===suitOf(start+2)
      && c[start]>0 && c[start+1]>0 && c[start+2]>0){
      c[start]--;c[start+1]--;c[start+2]--;
      if(decomp(c,start)){c[start]++;c[start+1]++;c[start+2]++;return true;}
      c[start]++;c[start+1]++;c[start+2]++;
    }
    return false;
  }
  for(let p=0;p<=27;p++){
    if(cnt[p]>=2){ const c=cnt.slice(); c[p]-=2; if(decomp(c,0)) return true; }
  }
  return false;
}

// 导出供本地自测
if(require.main !== module){ module.exports = { buildDeck, suitOf, isWin }; }

const rooms = new Map();
let nextId = 1;

function publicHand(room, p, i, viewer){
  return i === viewer || room.phase === 'over' ? p.hand.slice() : Array(p.hand.length).fill('?');
}
function snapshotFor(room, viewer){
  return {
    code: room.code, phase: room.phase, dealer: room.dealer, turn: room.turn,
    wall: room.deck.length, currentDiscard: room.currentDiscard,
    pending: room.pending || null, self: viewer,
    players: room.players.map((p,i)=>({
      idx:i, name:p.name, host:!!p.host,
      hand: publicHand(room,p,i,viewer), melds:p.melds, voidSuit:p.voidSuit,
      points:p.points, ready:!!p.ready, online:!!p.ws
    }))
  };
}
function broadcast(room, msg){
  room.players.forEach((p,i)=>{
    if(!p.ws||p.ws.readyState!==1) return;
    const out=(msg.type==='state'||msg.type==='over') ? {...msg, state:snapshotFor(room,i)} : msg;
    p.ws.send(JSON.stringify(out));
  });
}

// 旧调用保留兼容：state 由 broadcast 按观看者重建
const snapshot = () => null;

function clearTimer(room){ if(room.claimTimer){ clearTimeout(room.claimTimer); room.claimTimer=null; } }

function startGame(room){
  clearTimer(room);
  room.deck = buildDeck();
  room.phase = 'void';
  room.currentDiscard = null; room.pending = null;
  room.players.forEach(p=>{ p.hand=[]; p.melds=[]; p.voidSuit=null; p.ready=false; });
  for(let k=0;k<13;k++) room.players.forEach(p=>p.hand.push(room.deck.pop()));
  room.dealer = 0; room.turn = 0;
  room.players[0].hand.push(room.deck.pop()); // 庄家多摸一张
  room.players.forEach(sortHand);
  broadcast(room,{type:'state',state:snapshot(room)});
}

// 轮到某人：发摸牌
function giveTurn(room, idx){
  if(room.deck.length === 0) return endDraw(room);
  room.turn = idx;
  const tile = room.deck.pop();
  room.players[idx].hand.push(tile);
  sortHand(room.players[idx]);
  room.pending = { actor: idx, drawn: tile, claimWindow:false };
  room.currentDiscard = null;
  broadcast(room,{type:'state',state:snapshot(room)});
}

function endDraw(room){
  room.phase = 'over';
  broadcast(room,{type:'over',result:{type:'draw', reason:'荒庄'}, state:snapshot(room)});
}

function settleWin(room, winnerIdx, tile, self){
  const wp = room.players[winnerIdx];
  room.phase = 'over';
  clearTimer(room);
  // 基础底分：点炮闲3庄5，自摸4；精确支番嘴子由客户端计分面板细化
  const base = self ? 4 : (room.dealer===winnerIdx?5:3);
  room.players.forEach((p,i)=>{
    if(i===winnerIdx) return;
    const pay = (room.dealer===i?5:3) * (self?2:1);
    p.points -= pay; wp.points += pay;
  });
  broadcast(room,{type:'over',result:{type:'win', winner:winnerIdx, name:wp.name, tile, self, base}, state:snapshot(room)});
}

function openClaimWindow(room, tile, by){
  room.pending = { actor: by, discard: tile, claimWindow:true, opts:{} };
  clearTimer(room);
  room.claimTimer = setTimeout(()=>{ resolveClaim(room, null); }, 8000);
  broadcast(room,{type:'state',state:snapshot(room)});
}
function resolveClaim(room, choice){
  clearTimer(room);
  const pend = room.pending; if(!pend || !pend.claimWindow){ return; }
  room.pending = null;
  // choice = {who, act} 或 null（都过）
  if(choice){
    const {who, act} = choice;
    const p = room.players[who];
    if(act==='hu'){ settleWin(room, who, pend.discard, false); return; }
    if(act==='pong'){
      const i = p.hand.indexOf(pend.discard); if(i>=0) p.hand.splice(i,1);
      p.melds.push({type:'pong', tiles:[pend.discard,pend.discard,pend.discard]});
      sortHand(p);
      room.currentDiscard = null;
      giveTurn(room, who); return;
    }
    if(act==='gang'){
      const i = p.hand.indexOf(pend.discard); if(i>=0) p.hand.splice(i,1);
      p.melds.push({type:'gang', tiles:[pend.discard,pend.discard,pend.discard,pend.discard]});
      sortHand(p);
      giveTurn(room, who); return;
    }
  }
  // 无人认领，下家摸牌
  const next = (pend.actor + 1) % room.players.length;
  giveTurn(room, next);
}

const server = http.createServer((req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
  if(req.url==='/health'){res.writeHead(200);return res.end('ok');}
  res.writeHead(404);res.end();
});
const wss = new WebSocketServer({server, path:'/ws'});

wss.on('connection', ws => {
  let seat = null;
  ws.send(JSON.stringify({type:'hello', id:nextId++}));

  ws.on('message', raw => {
    let m; try{ m=JSON.parse(raw); }catch{ return; }
    const room = seat ? rooms.get(seat.code) : null;

    if(m.type==='create'){
      let code=String(Math.floor(100000+Math.random()*900000));
      while(rooms.has(code)) code=String(Math.floor(100000+Math.random()*900000));
      const r={code, players:[], deck:[], phase:'lobby', dealer:0, turn:0, currentDiscard:null, pending:null, claimTimer:null};
      rooms.set(code,r);
      seat={code,idx:0};
      r.players.push({id:m.id, idx:0, name:m.name||'房主', host:true, ws, hand:[],melds:[],voidSuit:null,points:30,ready:false});
      ws.send(JSON.stringify({type:'created', code, seats:1}));
      broadcast(r,{type:'members',members:r.players.map(p=>({name:p.name,host:!!p.host}))});
    }
    else if(m.type==='join'){
      const r=rooms.get(m.code);
      if(!r) return ws.send(JSON.stringify({type:'error',reason:'房间不存在'}));
      if(r.players.length>=4) return ws.send(JSON.stringify({type:'error',reason:'房间已满'}));
      const idx=r.players.length;
      seat={code:m.code,idx};
      r.players.push({id:m.id, idx, name:m.name||('玩家'+(idx+1)), host:false, ws, hand:[],melds:[],voidSuit:null,points:30,ready:false});
      broadcast(r,{type:'members',members:r.players.map(p=>({name:p.name,host:!!p.host}))});
      ws.send(JSON.stringify({type:'joined',code:m.code,seats:r.players.length}));
      // 立即把当前局面快照发给新加入者，避免停在等待页
      ws.send(JSON.stringify({type:'state', state:snapshotFor(r, idx)}));
    }
    else if(!room) return;
    else if(m.type==='ready'){
      room.players[seat.idx].ready=true;
      broadcast(room,{type:'members',members:room.players.map(p=>({name:p.name,host:!!p.host,ready:!!p.ready}))});
    }
    else if(m.type==='start' && room.players[seat.idx].host && room.phase==='lobby'){
      if(room.players.length<2) return ws.send(JSON.stringify({type:'error',reason:'至少2人开局'}));
      startGame(room);
    }
    else if(m.type==='void' && room.phase==='void'){
      const p=room.players[seat.idx]; p.voidSuit=m.suit;
      broadcast(room,{type:'state',state:snapshot(room)});
      if(room.players.every(x=>x.voidSuit!==null)){
        room.phase='play';
        giveTurn(room, room.dealer);
      }
    }
    else if(m.type==='discard' && room.phase==='play' && seat.idx===room.turn && room.pending && room.pending.claimWindow===false){
      const p=room.players[seat.idx];
      const i=p.hand.indexOf(m.tile);
      if(i<0) return;
      p.hand.splice(i,1);
      room.currentDiscard=m.tile;
      openClaimWindow(room, m.tile, seat.idx);
    }
    else if(m.type==='claim' && room.phase==='play' && room.pending && room.pending.claimWindow){
      const p=room.players[seat.idx];
      if(m.act==='hu' && isWin(p.hand.concat([room.pending.discard]))){
        resolveClaim(room,{who:seat.idx,act:'hu'}); return;
      }
      if(m.act==='pong' && p.hand.filter(t=>t===room.pending.discard).length>=2){
        resolveClaim(room,{who:seat.idx,act:'pong'}); return;
      }
      if(m.act==='gang' && p.hand.filter(t=>t===room.pending.discard).length===3){
        resolveClaim(room,{who:seat.idx,act:'gang'}); return;
      }
      // pass：记录该玩家放弃，最后一人或超时统一过
      room.pending.opts[seat.idx]='pass';
      if(Object.keys(room.pending.opts).length>=room.players.length-1){
        resolveClaim(room,null);
      }
    }
    else if(m.type==='selfhu' && room.phase==='play' && seat.idx===room.turn && room.pending && room.pending.claimWindow===false){
      if(isWin(room.players[seat.idx].hand)) settleWin(room, seat.idx, room.pending.drawn, true);
    }
  });

  ws.on('close', ()=>{
    if(!seat) return;
    const r=rooms.get(seat.code); if(!r) return;
    r.players=r.players.filter(p=>p.idx!==seat.idx);
    if(r.players.length===0){ rooms.delete(seat.code); return; }
    broadcast(r,{type:'members',members:r.players.map(p=>({name:p.name,host:!!p.host}))});
  });
});

if(require.main===module){
  server.listen(PORT,()=>console.log(`麻将权威引擎 ws://0.0.0.0:${PORT}/ws`));
}
