// Floorball Clock – broadcast overlay (protocol v1, see docs/BROADCAST_OVERLAY.md).
//
// Receives `state` messages over a WebSocket and interpolates the clocks
// locally between messages. The look comes from the app (`display` in the
// message); URL parameters override it:
//   scale=1.2           size factor
//   pos=top|bottom      banner position (default top)
//   theme=dark|light
//   homeColor=d40000    team colors (hex, without #), override the app
//   guestColor=003399
//   names=auto|full|short  team names: full name, short name if it does not
//                          fit (auto, default), or always one of them
//   logos=0|1           team logos
//   penalties=0|1       penalty rows
//   accent=ffcc00       color of the period caption
//   layout=scorebug|goal|intermission
//                       scorebug: score banner (default); goal: goal
//                       announcement after each goal; intermission: board
//                       during breaks and after the final whistle. Use one
//                       browser source per layout.
//   duration=8          seconds the goal announcement stays (layout=goal)
//   layout=roster       roster (goalkeepers, players, staff) of
//   team=alternate|home|guest   one team, or both alternating (default)
//   interval=15         seconds per team when alternating
//   demo=1              plays a sample game without the app
(function () {
  'use strict';

  var params = new URLSearchParams(location.search);
  var root = document.getElementById('fc-root');
  var docEl = document.documentElement;
  var $ = function (sel) { return root.querySelector(sel); };

  var el = {
    clock: $('.fc-clock'),
    caption: $('.fc-caption'),
    home: teamElements('home'),
    guest: teamElements('guest'),
    goal: {
      title: $('.fc-goal-title'),
      team: $('.fc-goal-team'),
      logo: $('.fc-goal-logo'),
      logoImg: $('.fc-goal-logo img'),
      scorer: $('.fc-goal-scorer'),
      assist: $('.fc-goal-assist'),
      score: $('.fc-goal-score'),
      time: $('.fc-goal-time'),
    },
    roster: {
      logo: $('.fc-roster-logo'),
      logoImg: $('.fc-roster-logo img'),
      title: $('.fc-roster-title'),
      team: $('.fc-roster-team'),
      goalies: rosterSection('goalies'),
      players: rosterSection('players'),
      staff: rosterSection('staff'),
    },
    board: {
      title: $('.fc-board-title'),
      score: $('.fc-board-score'),
      periods: $('.fc-board-periods'),
      countdown: $('.fc-board-countdown'),
      home: boardTeam('home'),
      guest: boardTeam('guest'),
    },
  };

  function rosterSection(name) {
    var sel = '.fc-roster-' + name;
    return { box: $(sel), label: $(sel + ' .fc-roster-label'), list: $(sel + ' .fc-roster-list') };
  }

  function boardTeam(team) {
    var sel = '.fc-board-team.fc-team--' + team;
    return { logo: $(sel + ' .fc-board-logo'), logoImg: $(sel + ' img'), name: $(sel + ' .fc-board-name') };
  }

  function teamElements(team) {
    var sel = '.fc-team--' + team;
    return {
      logo: $('.fc-logo' + sel),
      logoImg: $('.fc-logo' + sel + ' img'),
      name: $('.fc-name' + sel + ' span'),
      score: $('.fc-score' + sel),
      penalties: $('.fc-penalty-list' + sel),
    };
  }

  // --- URL parameters ------------------------------------------------------

  function hexParam(name) {
    var v = (params.get(name) || '').replace(/^#/, '');
    return /^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? '#' + v : null;
  }
  function boolParam(name) {
    var v = params.get(name);
    return v === '1' || v === 'true' ? true : (v === '0' || v === 'false' ? false : null);
  }
  function oneOf(value, allowed) {
    return allowed.indexOf(value) >= 0 ? value : null;
  }
  var colorOverride = { home: hexParam('homeColor'), guest: hexParam('guestColor') };
  var urlScale = parseFloat(params.get('scale'));
  var urlDisplay = {
    theme: oneOf(params.get('theme'), ['dark', 'light']),
    pos: oneOf(params.get('pos'), ['top', 'bottom']),
    scale: urlScale > 0 && urlScale < 10 ? urlScale : null,
    names: oneOf(params.get('names'), ['auto', 'full', 'short']),
    logos: boolParam('logos'),
    penalties: boolParam('penalties'),
    accent: hexParam('accent'),
  };
  var namesMode = 'auto';
  var appliedDisplay = '';
  var layout = oneOf(params.get('layout'), ['scorebug', 'goal', 'intermission', 'roster']) || 'scorebug';
  var rosterMode = oneOf(params.get('team'), ['alternate', 'home', 'guest']) || 'alternate';
  var rosterSeconds = parseFloat(params.get('interval'));
  if (!(rosterSeconds >= 3 && rosterSeconds <= 600)) rosterSeconds = 15;
  var rosterTeam = rosterMode === 'guest' ? 'guest' : 'home';
  var rosterKey = '';
  docEl.classList.add('fc-layout-' + layout);
  var goalSeconds = parseFloat(params.get('duration'));
  if (!(goalSeconds > 0 && goalSeconds < 120)) goalSeconds = 8;
  var goalTimer = null;
  var seenGoalId; // undefined until the first message
  var seenGoalTotal = 0;

  // App settings (`display`), each value overridden by its URL parameter.
  function applyDisplay(fromApp) {
    var d = fromApp || {};
    var pick = function (key, fallback) {
      if (urlDisplay[key] !== null) return urlDisplay[key];
      return d[key] !== undefined && d[key] !== null ? d[key] : fallback;
    };
    var eff = {
      theme: pick('theme', 'dark'),
      pos: pick('pos', 'top'),
      scale: pick('scale', 1),
      names: pick('names', 'auto'),
      logos: pick('logos', true),
      penalties: pick('penalties', true),
      accent: pick('accent', null),
    };
    var key = JSON.stringify(eff);
    if (key === appliedDisplay) return false;
    appliedDisplay = key;
    docEl.style.setProperty('--fc-scale', String(eff.scale));
    docEl.classList.toggle('fc-pos-bottom', eff.pos === 'bottom');
    root.classList.toggle('fc-theme-light', eff.theme === 'light');
    root.classList.toggle('fc-hide-logos', !eff.logos);
    root.classList.toggle('fc-hide-penalties', !eff.penalties);
    // On the root element, so it wins over the theme class there.
    if (eff.accent) root.style.setProperty('--fc-caption-color', eff.accent);
    else root.style.removeProperty('--fc-caption-color');
    namesMode = eff.names;
    return true;
  }
  applyDisplay(null);

  // --- State ---------------------------------------------------------------

  var state = null;
  var receivedAt = 0;
  var connected = false;
  var penaltyKey = { home: '', guest: '' };
  var appliedColor = { home: undefined, guest: undefined };

  function onMessage(msg) {
    if (!msg || msg.v !== 1 || msg.type !== 'state') return;
    var previous = state;
    state = msg;
    applyDisplay(msg.display);
    receivedAt = performance.now();
    renderStatic(previous);
    if (layout === 'goal') renderGoal(previous);
    if (layout === 'intermission') renderBoard();
    if (layout === 'roster') renderRoster();
    root.classList.remove('fc-hidden');
  }

  // --- Goal layout ---------------------------------------------------------

  function renderGoal(previous) {
    var g = state.lastGoal;
    if (!g) {
      if (seenGoalId === undefined) seenGoalId = null;
      seenGoalTotal = state.home.score + state.guest.score;
      return;
    }
    var texts = state.texts || {};
    var t = state[g.team] || {};

    var title = texts.goal || 'Goal';
    if (g.penaltyGoal) title += ' · ' + (texts.penaltyGoal || '');
    if (g.technicalGoal) title += ' · ' + (texts.technicalGoal || '');
    setText(el.goal.title, title);
    // Without a known scorer the team name takes the big line (and only that).
    var scorer = g.ownGoal ? (texts.ownGoal || '') : personText(g.scorer);
    setText(el.goal.team, scorer ? t.name || '' : '');
    setText(el.goal.scorer, scorer || t.name || '');
    var assist = g.ownGoal ? '' : personText(g.assist);
    setText(el.goal.assist, assist ? (texts.assist || '') + ': ' + assist : '');
    setText(el.goal.score, g.homeScore + ' : ' + g.guestScore);
    setText(el.goal.time, g.time + (g.period ? ' · ' + g.period : ''));
    setLogo(el.goal.logo, el.goal.logoImg, t.logo, 'fc-no-logo');
    var color = colorOverride[g.team] || t.color;
    if (color) root.style.setProperty('--fc-goal-color', color);
    else root.style.setProperty('--fc-goal-color', 'var(--fc-' + g.team + '-color)');

    announceGoal(g);
  }

  // Only a goal that was just scored is announced: not the last goal of the
  // game when the page (re)loads, and not an older one after an undo. The app
  // may send the goal and the new score in two messages, so a new goal id is
  // only taken once the score has gone up.
  function announceGoal(g) {
    var total = state.home.score + state.guest.score;
    if (seenGoalId === undefined) {
      seenGoalId = g.id;
      seenGoalTotal = total;
      return;
    }
    if (g.id === seenGoalId) {
      seenGoalTotal = total;
      return;
    }
    if (total > seenGoalTotal) {
      root.classList.add('fc-goal-visible');
      clearTimeout(goalTimer);
      goalTimer = setTimeout(function () { root.classList.remove('fc-goal-visible'); }, goalSeconds * 1000);
    }
    if (total !== seenGoalTotal) {
      seenGoalId = g.id;
      seenGoalTotal = total;
    }
  }

  // "#17 Max Müller", "#17" or "".
  function personText(p) {
    if (!p) return '';
    var name = [p.firstName, p.lastName].filter(Boolean).join(' ');
    return [p.number ? '#' + p.number : '', name].filter(Boolean).join(' ');
  }

  function setLogo(box, img, src, hiddenClass) {
    if (src) {
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
      box.classList.remove(hiddenClass);
    } else {
      img.removeAttribute('src');
      box.classList.add(hiddenClass);
    }
  }

  // --- Roster layout -------------------------------------------------------

  function renderRoster() {
    var t = state[rosterTeam];
    var texts = state.texts || {};
    var key = JSON.stringify([rosterTeam, t.name, t.logo, t.color, t.players, t.staff, texts]);
    var color = colorOverride[rosterTeam] || t.color;
    if (color) {
      root.style.setProperty('--fc-roster-color', color);
      root.style.setProperty('--fc-roster-fg', (!colorOverride[rosterTeam] && t.colorFg) || readableOn(color));
    } else {
      root.style.setProperty('--fc-roster-color', 'var(--fc-' + rosterTeam + '-color)');
      root.style.setProperty('--fc-roster-fg', 'var(--fc-' + rosterTeam + '-fg)');
    }
    if (key === rosterKey) return;
    rosterKey = key;

    setText(el.roster.title, texts.roster || '');
    setText(el.roster.team, t.name || '');
    setLogo(el.roster.logo, el.roster.logoImg, t.logo, 'fc-no-logo');
    var players = t.players || [];
    fillRoster(el.roster.goalies, texts.goalies, players.filter(function (p) { return p.goalie; }), texts);
    fillRoster(el.roster.players, texts.players, players.filter(function (p) { return !p.goalie; }), texts);
    fillStaff(el.roster.staff, texts.staff, t.staff || []);
    // Nothing entered yet: only the header, no empty body.
    root.classList.toggle('fc-roster-empty', players.length === 0 && (t.staff || []).length === 0);
  }

  function fillRoster(section, label, players, texts) {
    setText(section.label, label || '');
    section.list.textContent = '';
    players.forEach(function (p) {
      var item = document.createElement('li');
      var number = document.createElement('span');
      number.className = 'fc-roster-number';
      number.textContent = p.number || '';
      var name = document.createElement('span');
      name.className = 'fc-roster-name';
      name.appendChild(document.createTextNode((p.firstName || '') + ' '));
      var last = document.createElement('b');
      last.textContent = p.lastName || '';
      name.appendChild(last);
      item.appendChild(number);
      item.appendChild(name);
      if (p.captain) {
        var flag = document.createElement('span');
        flag.className = 'fc-roster-flag';
        flag.textContent = texts.captain || 'C';
        item.appendChild(flag);
      }
      section.list.appendChild(item);
    });
    // Not :has(), which older OBS browser engines do not know.
    section.box.classList.toggle('fc-empty', players.length === 0);
  }

  function fillStaff(section, label, staff) {
    setText(section.label, label || '');
    section.list.textContent = '';
    staff.forEach(function (s) {
      var item = document.createElement('li');
      var name = document.createElement('span');
      name.className = 'fc-roster-name';
      name.appendChild(document.createTextNode((s.firstName || '') + ' '));
      var last = document.createElement('b');
      last.textContent = s.lastName || '';
      name.appendChild(last);
      item.appendChild(name);
      if (s.role) {
        var role = document.createElement('span');
        role.className = 'fc-roster-role';
        role.textContent = s.role;
        item.appendChild(role);
      }
      section.list.appendChild(item);
    });
    section.box.classList.toggle('fc-empty', staff.length === 0);
  }

  // Alternating: fade out, switch the team, fade in.
  if (layout === 'roster' && rosterMode === 'alternate') {
    setInterval(function () {
      if (!state) return;
      root.classList.add('fc-roster-swap');
      setTimeout(function () {
        rosterTeam = rosterTeam === 'home' ? 'guest' : 'home';
        renderRoster();
        root.classList.remove('fc-roster-swap');
      }, 450);
    }, rosterSeconds * 1000);
  }

  // --- Intermission layout -------------------------------------------------

  function renderBoard() {
    var texts = state.texts || {};
    var finished = state.status === 'finished';
    root.classList.toggle('fc-board-visible', finished || state.status === 'intermission');
    setText(el.board.title, finished ? (texts.final || '') : (texts.break || ''));
    setText(el.board.score, state.home.score + ' : ' + state.guest.score);
    ['home', 'guest'].forEach(function (team) {
      var t = state[team];
      var b = el.board[team];
      setText(b.name, t.name || '');
      setLogo(b.logo, b.logoImg, t.logo, 'fc-no-logo');
    });
    var key = JSON.stringify(state.periods || []);
    if (el.board.periods.getAttribute('data-key') !== key) {
      el.board.periods.setAttribute('data-key', key);
      el.board.periods.textContent = '';
      (state.periods || []).forEach(function (p) {
        var item = document.createElement('span');
        item.textContent = p.label;
        var score = document.createElement('b');
        score.textContent = p.home + ':' + p.guest;
        item.appendChild(score);
        el.board.periods.appendChild(item);
      });
    }
  }

  // --- Rendering -----------------------------------------------------------

  // Long names are first set smaller, step by step; only a name that does not
  // fit even at the smallest step falls back to the short name (names=auto) or
  // is cut with an ellipsis (names=full). Both teams always share one size so
  // the banner stays balanced.
  var NAME_FIT_STEPS = [1, 0.9, 0.8, 0.72, 0.64];

  function renderNames() {
    var teams = ['home', 'guest'];
    var fitOf = {};
    teams.forEach(function (team) {
      var node = el[team].name;
      var t = state[team];
      setText(node, namesMode === 'short' ? (t.short || t.name || '') : (t.name || ''));
      fitOf[team] = largestFit(node);
    });
    // Common size: the smallest one any name needs (names that never fit don't count).
    var common = 1;
    teams.forEach(function (team) {
      if (fitOf[team] !== null && fitOf[team] < common) common = fitOf[team];
    });
    teams.forEach(function (team) {
      var node = el[team].name;
      var t = state[team];
      var full = t.name || '';
      var short = t.short || full;
      var box = node.parentNode;
      if (fitOf[team] === null && namesMode === 'auto' && short !== full) setText(node, short);
      setNameFit(box, fitOf[team] === null && namesMode !== 'auto' ? NAME_FIT_STEPS[NAME_FIT_STEPS.length - 1] : common);
      box.classList.toggle('fc-name--short', node.textContent === short && short !== full);
    });
  }

  // Largest step at which the current text fits, or null if it never does.
  function largestFit(node) {
    for (var i = 0; i < NAME_FIT_STEPS.length; i++) {
      setNameFit(node.parentNode, NAME_FIT_STEPS[i]);
      if (node.scrollWidth <= node.clientWidth + 1) return NAME_FIT_STEPS[i];
    }
    return null;
  }

  function setNameFit(box, factor) {
    box.style.setProperty('--fc-name-fit', String(factor));
  }

  // Widths change once the fonts are loaded or the window is resized.
  function refitNames() {
    if (state) renderNames();
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(refitNames);
  window.addEventListener('resize', refitNames);

  function renderStatic(previous) {
    ['home', 'guest'].forEach(function (team) {
      var t = state[team];
      var e = el[team];
      if (e.score.textContent !== String(t.score)) {
        e.score.textContent = String(t.score);
        if (previous) flash(e.score);
      }
      if (t.logo) {
        if (e.logoImg.getAttribute('src') !== t.logo) e.logoImg.setAttribute('src', t.logo);
        e.logo.classList.remove('fc-no-logo');
      } else {
        e.logoImg.removeAttribute('src');
        e.logo.classList.add('fc-no-logo');
      }
      // A URL color wins; its text color is then computed here.
      if (colorOverride[team]) applyTeamColor(team, colorOverride[team], null);
      else applyTeamColor(team, t.color || null, t.colorFg);
      renderPenalties(team, t.penalties || []);
    });

    renderNames();

    root.className = root.className.replace(/\bfc-status-\S+/g, '').trim() + ' fc-status-' + state.status;
    setText(el.caption, captionText(state));
  }

  // Like the scoreboard: during a timeout the caption points to the team
  // that called it (home is always on the left).
  function captionText(s) {
    var caption = s.caption || '';
    if (s.status !== 'timeout' || !s.timeout) return caption;
    if (s.timeout.team === 'home') return '◀ ' + caption;
    if (s.timeout.team === 'guest') return caption + ' ▶';
    return caption;
  }

  function applyTeamColor(team, color, fg) {
    if (appliedColor[team] === color) return;
    appliedColor[team] = color;
    if (color) {
      docEl.style.setProperty('--fc-' + team + '-color', color);
      docEl.style.setProperty('--fc-' + team + '-fg', fg || readableOn(color));
    } else {
      docEl.style.removeProperty('--fc-' + team + '-color');
      docEl.style.removeProperty('--fc-' + team + '-fg');
    }
  }

  function renderPenalties(team, penalties) {
    var key = penalties.map(function (p) { return [p.id, p.state, p.phase, p.label, p.number].join('|'); }).join(';');
    if (key === penaltyKey[team]) return;
    penaltyKey[team] = key;

    var list = el[team].penalties;
    var existing = {};
    Array.prototype.forEach.call(list.children, function (row) { existing[row.dataset.id] = row; });
    list.textContent = '';

    penalties.forEach(function (p) {
      var row = existing[p.id] || createPenaltyRow(team, p.id);
      row.className = 'fc-penalty fc-penalty--' + p.state;
      row.querySelector('.fc-penalty-number').textContent = '#' + p.number;
      row.querySelector('.fc-penalty-type').textContent = p.label;
      row.querySelector('.fc-penalty-phase').textContent = p.phase ? '(' + p.phase + ')' : '';
      list.appendChild(row);
    });
  }

  function createPenaltyRow(team, id) {
    var row = document.createElement('div');
    row.dataset.id = id;
    var parts = ['number', 'type', 'time', 'phase'].map(function (name) {
      var span = document.createElement('span');
      span.className = 'fc-penalty-' + name;
      return span;
    });
    // Guest penalties mirror the home side: time towards the center.
    if (team === 'guest') parts.reverse();
    parts.forEach(function (p) { row.appendChild(p); });
    return row;
  }

  function renderTimes() {
    if (!state) return;
    var dt = connected ? performance.now() - receivedAt : 0;
    var clock = state.clock;
    var clockRunning = clock.running && connected;
    var remaining = clockRunning ? Math.max(0, clock.remainingMs - dt) : clock.remainingMs;

    var text;
    if (state.status === 'shootout' && state.shootout) {
      text = state.shootout.homeGoals + ':' + state.shootout.guestGoals;
    } else if (state.status === 'timeout') {
      var t = state.timeout;
      text = formatClock(t.running && connected ? Math.max(0, t.remainingMs - dt) : t.remainingMs, false, true);
    } else if (clock.mode === 'remaining') {
      text = formatClock(remaining, false, true);
    } else {
      // Like the scoreboard: tenths during the last five seconds of a period.
      var showTenths = remaining > 0 && remaining <= 5000;
      text = formatClock(Math.max(0, clock.totalMs - remaining), showTenths, false);
    }
    setText(el.clock, text);

    if (layout === 'intermission') {
      var countdown = state.status === 'intermission' && clock.mode === 'remaining'
        ? ((state.texts || {}).resumesIn || '') + ' ' + formatClock(remaining, false, true)
        : '';
      setText(el.board.countdown, countdown);
    }

    ['home', 'guest'].forEach(function (team) {
      var rows = el[team].penalties.children;
      (state[team].penalties || []).forEach(function (p, i) {
        var row = rows[i];
        if (!row) return;
        var ticking = p.state === 'running' && clockRunning && state.status !== 'timeout';
        var ms = ticking ? Math.max(0, p.remainingMs - dt) : p.remainingMs;
        setText(row.querySelector('.fc-penalty-time'), formatPenalty(ms));
      });
    });
  }

  function formatClock(ms, tenths, roundUp) {
    // Countdowns round up (0:00 only when really over), elapsed time rounds down.
    var totalTenths = roundUp && !tenths ? Math.ceil(ms / 1000) * 10 : Math.floor(ms / 100);
    var seconds = Math.floor(totalTenths / 10);
    var text = pad(Math.floor(seconds / 60)) + ':' + pad(seconds % 60);
    return tenths ? text + '.' + (totalTenths % 10) : text;
  }

  function formatPenalty(ms) {
    var seconds = Math.ceil(ms / 1000);
    return Math.floor(seconds / 60) + ':' + pad(seconds % 60);
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function flash(node) {
    node.classList.remove('fc-score-changed');
    void node.offsetWidth; // restart the animation
    node.classList.add('fc-score-changed');
  }

  function readableOn(hex) {
    var h = hex.replace('#', '');
    if (h.length === 3) h = h.replace(/(.)/g, '$1$1');
    var rgb = [0, 2, 4].map(function (i) {
      var c = parseInt(h.substr(i, 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    var luminance = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    return luminance > 0.179 ? '#000000' : '#ffffff';
  }

  function frame() {
    renderTimes();
    requestAnimationFrame(frame);
  }

  // --- Connection ----------------------------------------------------------

  function setConnected(value) {
    if (connected && !value && state) {
      // Freeze the clocks at the last known value.
      renderTimes();
      var dt = performance.now() - receivedAt;
      freeze(state, dt);
    }
    connected = value;
    root.classList.toggle('fc-disconnected', !value);
  }

  function freeze(s, dt) {
    if (s.clock.running) s.clock.remainingMs = Math.max(0, s.clock.remainingMs - dt);
    if (s.timeout.running) s.timeout.remainingMs = Math.max(0, s.timeout.remainingMs - dt);
    ['home', 'guest'].forEach(function (team) {
      (s[team].penalties || []).forEach(function (p) {
        if (p.state === 'running' && s.clock.running && s.status !== 'timeout') {
          p.remainingMs = Math.max(0, p.remainingMs - dt);
        }
      });
    });
  }

  function connect() {
    var delay = 500;
    var url = new URL('ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = '';

    function open() {
      var ws;
      try {
        ws = new WebSocket(url.href);
      } catch (e) {
        return retry();
      }
      ws.onopen = function () {
        delay = 500;
        setConnected(true);
      };
      ws.onmessage = function (event) {
        try { onMessage(JSON.parse(event.data)); } catch (e) { /* ignore malformed */ }
      };
      ws.onclose = function () {
        setConnected(false);
        retry();
      };
    }

    function retry() {
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 5000);
    }

    open();
  }

  // --- Demo mode (no app needed) -------------------------------------------

  function demoPlayers(list) {
    return list.map(function (s) {
      var f = s.split(':');
      return { number: f[0], firstName: f[1], lastName: f[2], goalie: f[3] === 'g', captain: f[3] === 'c' };
    });
  }

  function demo() {
    connected = true;
    var start = performance.now();
    var seq = 0;
    function tick() {
      var t = (performance.now() - start) / 1000;
      var remaining = Math.max(0, 1200000 - 754000 - t * 1000);
      var scored = t > 8;
      var inBreak = layout === 'intermission';
      onMessage({
        v: 1, type: 'state', seq: seq++, status: inBreak ? 'intermission' : 'running', caption: inBreak ? 'PAUSE' : '2.',
        period: { number: 2, of: 3, label: '2. Drittel', short: '2.' },
        home: {
          name: 'SSF Bonn', short: 'SSF', score: 3 + (t > 8 ? 1 : 0), logo: null, color: null, colorFg: null,
          players: demoPlayers(['1:Lukas:Becker:g', '30:Finn:Wagner:g', '4:Tom:Schulz', '7:Jan:Hoffmann:c', '9:Tim:Schmidt',
            '11:Paul:Koch', '13:Leon:Richter', '17:Max:Müller', '19:Noah:Klein', '21:Elias:Wolf', '23:Jonas:Weber',
            '27:Ben:Neumann', '33:Luca:Schwarz', '44:Felix:Zimmermann']),
          staff: [{ firstName: 'Anna', lastName: 'Krüger', role: 'Trainerin' }, { firstName: 'Peter', lastName: 'Lang', role: 'Betreuer' }],
          timeoutUsed: false,
          penalties: t > 3 ? [{ id: 'h1', number: '17', label: "2'", remainingMs: Math.max(0, 62000 - (t - 3) * 1000), state: 'running', phase: null }] : [],
        },
        guest: {
          name: 'FBC München', short: 'FBC', score: 2, logo: null, color: null, colorFg: null, timeoutUsed: true,
          players: demoPlayers(['29:Moritz:Huber:g', '5:Simon:Bauer', '8:David:Mayer:c', '9:Julian:Fischer',
            '14:Niklas:Weiß', '16:Philipp:Maier', '21:Erik:Lehmann', '24:Anton:Hahn', '77:Oskar:Vogel']),
          staff: [{ firstName: 'Martin', lastName: 'Seidel', role: 'Trainer' }],
          penalties: [
            { id: 'g1', number: '9', label: "2'+2'", remainingMs: 48000 - t * 1000, state: 'running', phase: '1/2' },
            { id: 'g2', number: '21', label: "10'", remainingMs: 600000, state: 'queued', phase: null },
          ],
        },
        clock: inBreak
          ? { remainingMs: Math.max(0, 540000 - t * 1000), totalMs: 600000, running: true, mode: 'remaining' }
          : { remainingMs: remaining, totalMs: 1200000, running: true, mode: 'elapsed' },
        timeout: { team: null, remainingMs: 30000, running: false },
        shootout: null,
        locale: 'de',
        lastGoal: {
          id: scored ? 'demo-goal-2' : 'demo-goal-1', team: 'home',
          scorer: { number: scored ? '17' : '9', firstName: scored ? 'Max' : 'Tim', lastName: scored ? 'Müller' : 'Schmidt' },
          assist: scored ? { number: '23', firstName: 'Jonas', lastName: 'Weber' } : null,
          time: scored ? '07:34' : '03:10', period: '2.',
          homeScore: scored ? 4 : 3, guestScore: 2, ownGoal: false, penaltyGoal: false, technicalGoal: false,
        },
        periods: [{ label: '1.', home: 2, guest: 1 }, { label: '2.', home: scored ? 2 : 1, guest: 1 }],
        texts: {
          goal: 'Tor', assist: 'Vorlage', ownGoal: 'Eigentor', penaltyGoal: 'Penaltytor',
          technicalGoal: 'Technisches Tor', break: 'Pause', final: 'Endstand', resumesIn: 'Weiter in',
          roster: 'Kader', goalies: 'Torhüter', players: 'Feldspieler', staff: 'Betreuer', captain: 'C',
        },
      });
    }
    tick();
    setInterval(tick, 1000);
  }

  if (params.get('demo') === '1') demo(); else connect();
  requestAnimationFrame(frame);
})();
