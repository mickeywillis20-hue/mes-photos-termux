(function(){
'use strict';

var $ = function(sel, root){ return (root || document).querySelector(sel); };
var esc = function(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); };
var norm = function(s){ return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); };

var S = { photos: [], people: [], cats: [], labels: {} };
var view = { tab: 'toutes', person: null, folder: null, query: '', from: '', to: '', sort: 'date_desc', limit: 120 };
var selecting = false;
var selected = new Set();
var detailId = null;
var bulk = null;
var sheetOnClose = null;
var toastTimer = null;

function toast(msg){
  var t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function(){ t.hidden = true; }, 2800);
}
function personById(id){ for(var i = 0; i < S.people.length; i++){ if(S.people[i].id === id) return S.people[i]; } return null; }
function catById(id){ for(var i = 0; i < S.cats.length; i++){ if(S.cats[i].id === id) return S.cats[i]; } return null; }
function photoById(id){ for(var i = 0; i < S.photos.length; i++){ if(S.photos[i].i === id) return S.photos[i]; } return null; }
function labOf(id){ return S.labels[id] || { people: [], categories: [], tags: [] }; }
function ensureLab(id){ if(!S.labels[id]) S.labels[id] = { people: [], categories: [], tags: [] }; return S.labels[id]; }
function cleanLab(id){ var l = S.labels[id]; if(l && !l.people.length && !l.categories.length && !l.tags.length) delete S.labels[id]; }
function newId(prefix){ return prefix + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }
function nPhotos(n){ return n + (n > 1 ? ' photos' : ' photo'); }
function toggleIn(arr, id){ var i = arr.indexOf(id); if(i >= 0) arr.splice(i, 1); else arr.push(id); }
function addTo(arr, id){ if(arr.indexOf(id) < 0) arr.push(id); }
function removeFrom(arr, val){ var i = arr.indexOf(val); if(i >= 0) arr.splice(i, 1); }
function fmtDate(iso){
  if(!iso) return 'date inconnue';
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if(!m) return String(iso);
  var d = new Date(+m[1], +m[2] - 1, +m[3]);
  try { return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }); } catch(e){ return iso.slice(0, 10); }
}
function fmtSize(n){
  n = +n || 0;
  if(n >= 1048576) return (n / 1048576).toFixed(1).replace('.', ',') + ' mo';
  if(n >= 1024) return Math.round(n / 1024) + ' ko';
  return n + ' o';
}
function pad2(n){ return (n < 10 ? '0' : '') + n; }
function isoDay(d){ return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function lastDayOfMonth(y, m){ return isoDay(new Date(y, m, 0)); }
function periodRange(kind){
  var now = new Date();
  var y = now.getFullYear(), m = now.getMonth() + 1;
  if(kind === 'year') return { from: y + '-01-01', to: isoDay(now) };
  if(kind === 'lastyear') return { from: (y - 1) + '-01-01', to: (y - 1) + '-12-31' };
  if(kind === 'month') return { from: y + '-' + pad2(m) + '-01', to: lastDayOfMonth(y, m) };
  return { from: '', to: '' };
}
function periodLabel(){
  if(view.from && view.to) return 'du ' + fmtDate(view.from) + ' au ' + fmtDate(view.to);
  if(view.from) return 'à partir du ' + fmtDate(view.from);
  if(view.to) return 'jusqu\'au ' + fmtDate(view.to);
  return '';
}
function syncPeriodUI(){
  var f = $('#dateFrom'), t = $('#dateTo'), m = $('#dateMonth');
  if(f) f.value = view.from || '';
  if(t) t.value = view.to || '';
  Array.prototype.forEach.call(document.querySelectorAll('#dateChips [data-period]'), function(c){
    var r = periodRange(c.getAttribute('data-period'));
    var on = !!(view.from || view.to) && r.from === view.from && r.to === view.to;
    c.classList.toggle('on', on);
    c.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  if(m){
    var mm = /^(\d{4})-(\d{2})/.exec(view.from || '');
    if(mm && view.to === lastDayOfMonth(+mm[1], +mm[2])) m.value = mm[1] + '-' + mm[2];
    else m.value = '';
  }
}
function applyPeriod(from, to, quiet){
  from = from || '';
  to = to || '';
  if(from && to && from > to){
    var tmp = from; from = to; to = tmp;
    if(!quiet) toast('les dates étaient inversées : je les ai remises dans l\'ordre');
  }
  view.from = from;
  view.to = to;
  view.limit = 120;
  syncPeriodUI();
  render();
}
function genreEmoji(g){ return g === 'fille' ? '👧' : (g === 'garcon' ? '👦' : '🙂'); }
function genreLabel(g){ return g === 'fille' ? 'fille' : (g === 'garcon' ? 'garçon' : 'non précisé'); }

/* ----- enregistrement des etiquettes ----- */
var saveChain = Promise.resolve();
function saveLabels(){
  var body = JSON.stringify({ people: S.people, categories: S.cats, photos: S.labels });
  saveChain = saveChain.then(function(){
    return fetch('/api/labels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body }).then(function(r){
      if(!r.ok) throw new Error('http ' + r.status);
    });
  }).catch(function(){
    toast('⚠️ les étiquettes n\'ont pas pu être enregistrées');
  });
  return saveChain;
}

/* ----- chargement ----- */
function loadState(){
  return fetch('/api/state', { cache: 'no-store' }).then(function(r){
    if(!r.ok) throw new Error('etat illisible');
    return r.json();
  }).then(function(d){
    S.photos = d.photos || [];
    S.people = d.people || [];
    S.cats = d.categories || [];
    S.labels = d.labels || {};
    $('#subtitle').textContent = nPhotos(S.photos.length) + ' · tout reste sur le téléphone';
    if(view.person && !personById(view.person)) view.person = null;
    if(view.tab.indexOf('cat:') === 0 && !catById(view.tab.slice(4))) view.tab = 'toutes';
    Array.from(selected).forEach(function(id){ if(!photoById(id)) selected.delete(id); });
    render();
  });
}

/* ----- filtres et tri ----- */
function haystack(p){
  var l = labOf(p.i);
  var parts = [p.n, p.f];
  l.people.forEach(function(id){ var x = personById(id); if(x) parts.push(x.name); });
  l.categories.forEach(function(id){ var x = catById(id); if(x) parts.push(x.name); });
  l.tags.forEach(function(t){ parts.push(t); });
  return norm(parts.join(' '));
}
function currentPhotos(){
  var tokens = norm(view.query).split(/\s+/).filter(Boolean);
  var tab = view.tab;
  var list = S.photos.filter(function(p){
    var l = labOf(p.i);
    if(tab === 'famille' && !l.people.length) return false;
    if(tab === 'filles' && !l.people.some(function(id){ var x = personById(id); return x && x.genre === 'fille'; })) return false;
    if(tab === 'garcons' && !l.people.some(function(id){ var x = personById(id); return x && x.genre === 'garcon'; })) return false;
    if(tab.indexOf('cat:') === 0 && l.categories.indexOf(tab.slice(4)) < 0) return false;
    if(tab === 'personnes' && view.person && l.people.indexOf(view.person) < 0) return false;
    if(view.folder && p.f !== view.folder) return false;
    if(view.from || view.to){
      var day = (p.d || '').slice(0, 10);
      if(!day) return false;
      if(view.from && day < view.from) return false;
      if(view.to && day > view.to) return false;
    }
    if(tokens.length){
      var hay = haystack(p);
      for(var k = 0; k < tokens.length; k++){ if(hay.indexOf(tokens[k]) < 0) return false; }
    }
    return true;
  });
  function byDateDesc(a, b){ return (b.d || '').localeCompare(a.d || '') || (b.a || '').localeCompare(a.a || '') || a.i.localeCompare(b.i); }
  function firstNameOf(p, kind){
    var l = labOf(p.i);
    var ids = kind === 'people' ? l.people : l.categories;
    var names = [];
    ids.forEach(function(id){
      var x = kind === 'people' ? personById(id) : catById(id);
      if(x) names.push(norm(x.name));
    });
    names.sort();
    return names.length ? names[0] : null;
  }
  if(view.sort === 'date_asc'){
    list.sort(function(a, b){ return (a.d || '').localeCompare(b.d || '') || a.i.localeCompare(b.i); });
  } else if(view.sort === 'added_desc'){
    list.sort(function(a, b){ return (b.a || '').localeCompare(a.a || '') || byDateDesc(a, b); });
  } else if(view.sort === 'person'){
    list.sort(function(a, b){
      var x = firstNameOf(a, 'people'), y = firstNameOf(b, 'people');
      if(x === y) return byDateDesc(a, b);
      if(x === null) return 1;
      if(y === null) return -1;
      return x.localeCompare(y);
    });
  } else if(view.sort === 'cat'){
    list.sort(function(a, b){
      var x = firstNameOf(a, 'categories'), y = firstNameOf(b, 'categories');
      if(x === y) return byDateDesc(a, b);
      if(x === null) return 1;
      if(y === null) return -1;
      return x.localeCompare(y);
    });
  } else if(view.sort === 'folder'){
    list.sort(function(a, b){ return norm(a.f).localeCompare(norm(b.f)) || byDateDesc(a, b); });
  } else {
    list.sort(byDateDesc);
  }
  return list;
}

/* ----- affichage ----- */
function renderTabs(){
  var tabs = [['toutes', 'toutes'], ['famille', 'famille'], ['personnes', 'personnes'], ['filles', 'filles'], ['garcons', 'garçons']];
  var h = tabs.map(function(t){
    var active = view.tab === t[0];
    return '<button type="button" role="tab" class="tab' + (active ? ' active' : '') + '" data-tab="' + t[0] + '" aria-selected="' + active + '">' + esc(t[1]) + '</button>';
  }).join('');
  h += S.cats.map(function(c){
    var key = 'cat:' + c.id;
    var active = view.tab === key;
    return '<button type="button" role="tab" class="tab' + (active ? ' active' : '') + '" data-tab="' + esc(key) + '" aria-selected="' + active + '">' + esc(c.name) + ' <span class="cat-n">' + countForCat(c.id) + '</span></button>';
  }).join('');
  h += '<button type="button" class="tab tab-add" id="tabAdd">＋ catégorie</button>';
  $('#tabs').innerHTML = h;
}
function countForCat(cid){
  var n = 0;
  S.photos.forEach(function(p){ if(labOf(p.i).categories.indexOf(cid) >= 0) n++; });
  return n;
}
function renderActiveFilters(){
  var h = '';
  if(view.tab === 'personnes' && view.person){
    var p = personById(view.person);
    if(p) h += '<button type="button" class="fchip" data-clear="person">personne : ' + esc(p.name) + ' ✕</button>';
  }
  if(view.folder) h += '<button type="button" class="fchip" data-clear="folder">dossier : ' + esc(view.folder) + ' ✕</button>';
  if(view.from || view.to) h += '<button type="button" class="fchip" data-clear="period">période : ' + esc(periodLabel()) + ' ✕</button>';
  $('#activeFilters').innerHTML = h;
  $('#folderHint').hidden = !view.folder;
}
function renderPeople(){
  var h = '';
  if(!S.people.length){
    h += '<p class="lead">aucune personne pour le moment. ajoute les membres de la famille : tu pourras retrouver leurs photos en un geste, et remplir les onglets filles et garçons.</p>';
  }
  h += '<div class="people-grid">';
  S.people.forEach(function(p){
    var count = 0, best = null;
    S.photos.forEach(function(ph){
      if(labOf(ph.i).people.indexOf(p.id) < 0) return;
      count++;
      if(!best || (ph.d || '') > (best.d || '')) best = ph;
    });
    h += '<div class="person-tile">' +
      '<button type="button" class="person-open" data-person="' + esc(p.id) + '">' +
        '<span class="person-ava">' + (best ? '<img src="/api/thumb/' + encodeURIComponent(best.i) + '" alt="" loading="lazy">' : '<span class="person-emoji">' + genreEmoji(p.genre) + '</span>') + '</span>' +
        '<span class="person-name">' + esc(p.name) + '</span>' +
        '<span class="person-meta">' + esc(genreLabel(p.genre)) + ' · ' + nPhotos(count) + '</span>' +
      '</button>' +
      '<div class="person-tools"><button type="button" class="btn btn-soft" data-edit-person="' + esc(p.id) + '">✏️ renommer</button></div>' +
    '</div>';
  });
  h += '<button type="button" class="person-add" id="btnAddPerson"><span class="plus">＋</span><span>ajouter une personne</span></button>';
  h += '</div>';
  $('#peopleView').innerHTML = h;
}
function renderGrid(){
  var list = currentPhotos();
  var shown = list.slice(0, view.limit);
  var h = '';
  shown.forEach(function(p){
    var l = labOf(p.i);
    var tagged = (l.people.length + l.categories.length + l.tags.length) > 0;
    var sel = selected.has(p.i);
    h += '<button type="button" class="cell' + (sel ? ' sel' : '') + '" data-photo="' + esc(p.i) + '" aria-label="' + esc(p.n) + '">' +
      '<img src="/api/thumb/' + encodeURIComponent(p.i) + '" alt="" loading="lazy" decoding="async">' +
      (selecting ? '<span class="pick">' + (sel ? '✓' : '') + '</span>' : (tagged ? '<span class="dot" aria-hidden="true">✓</span>' : '')) +
    '</button>';
  });
  var more = list.length - shown.length;
  if(more > 0){
    h += '<button type="button" class="btn btn-soft btn-big grid-more" id="btnMore">afficher plus (' + more + ' restante' + (more > 1 ? 's' : '') + ')</button>';
  }
  $('#grid').innerHTML = h;
  $('#count').textContent = nPhotos(list.length) + ' affichée' + (list.length > 1 ? 's' : '');
  var empty = $('#empty');
  empty.hidden = list.length > 0;
  if(list.length === 0){
    var msg = 'aucune photo ici.';
    if(S.photos.length === 0) msg = 'aucune photo dans l\'index. lance le scan depuis termux avec « python photos.py », puis recharge cette page.';
    else if(view.query) msg = 'aucune photo ne correspond à « ' + view.query + ' ».';
    else if(view.folder) msg = 'aucune photo dans ce dossier avec ce filtre.';
    else if(view.from || view.to) msg = 'aucune photo sur cette période avec ce filtre.';
    empty.innerHTML = '<div class="empty-box"><div class="empty-emoji">🖼️</div><p>' + esc(msg) + '</p></div>';
  } else {
    empty.innerHTML = '';
  }
}
function render(){
  renderTabs();
  renderActiveFilters();
  var peopleTiles = view.tab === 'personnes' && !view.person;
  $('#peopleView').hidden = !peopleTiles;
  $('#grid').hidden = peopleTiles;
  if(peopleTiles){
    renderPeople();
    $('#empty').hidden = true;
    $('#count').textContent = S.people.length ? (S.people.length + (S.people.length > 1 ? ' personnes' : ' personne')) : '';
  } else {
    renderGrid();
  }
  renderSelbar();
}
function renderSelbar(){
  var bar = $('#selbar');
  bar.hidden = !selecting;
  document.body.classList.toggle('selecting', selecting);
  $('#btnSelect').textContent = selecting ? '✖ annuler' : '☑️ choisir';
  if(!selecting) return;
  var n = selected.size;
  $('#selCount').textContent = n === 0 ? 'aucune photo choisie' : nPhotos(n) + ' choisie' + (n > 1 ? 's' : '');
  $('#btnTagSel').disabled = n === 0;
}
function setSelecting(on){
  selecting = on;
  if(!on) selected.clear();
  render();
}

/* ----- feuilles (modales) ----- */
function openSheet(html, onClose){
  $('#sheet').innerHTML = html;
  $('#overlay').hidden = false;
  document.body.classList.add('sheet-open');
  sheetOnClose = onClose || null;
  $('#sheet').scrollTop = 0;
}
function closeSheet(){
  $('#overlay').hidden = true;
  $('#sheet').innerHTML = '';
  document.body.classList.remove('sheet-open');
  var cb = sheetOnClose;
  sheetOnClose = null;
  if(cb) cb();
}
function isSheetOpen(){ return !$('#overlay').hidden; }

/* ----- detail d'une photo ----- */
function suggestionsFor(p){
  var hay = norm(p.f + ' ' + p.n);
  var words = hay.split(/[^a-z0-9]+/).filter(function(w){ return w.length >= 3; });
  function matches(name){
    var n = norm(name).trim();
    if(n.length < 3) return false;
    if(words.indexOf(n) >= 0) return true;
    if(n.length >= 5 && hay.indexOf(n) >= 0) return true;
    return n.split(/[^a-z0-9]+/).some(function(w){ return w.length >= 4 && words.indexOf(w) >= 0; });
  }
  return { people: S.people.filter(function(x){ return matches(x.name); }), cats: S.cats.filter(function(c){ return matches(c.name); }) };
}
function detailFieldsHTML(p){
  var l = labOf(p.i);
  var peopleChips = S.people.map(function(x){
    return '<button type="button" class="chip' + (l.people.indexOf(x.id) >= 0 ? ' on' : '') + '" data-dp="' + esc(x.id) + '">' + genreEmoji(x.genre) + ' ' + esc(x.name) + '</button>';
  }).join('');
  var catChips = S.cats.map(function(c){
    return '<button type="button" class="chip' + (l.categories.indexOf(c.id) >= 0 ? ' on' : '') + '" data-dc="' + esc(c.id) + '">' + esc(c.name) + '</button>';
  }).join('');
  var tagChips = l.tags.map(function(t){
    return '<button type="button" class="chip on" data-dt="' + esc(t) + '">' + esc(t) + ' ✕</button>';
  }).join('');
  var sug = suggestionsFor(p);
  var sp = sug.people.filter(function(x){ return l.people.indexOf(x.id) < 0; }).map(function(x){
    return '<button type="button" class="chip sug" data-sp="' + esc(x.id) + '">＋ ' + esc(x.name) + '</button>';
  }).join('');
  var sc = sug.cats.filter(function(c){ return l.categories.indexOf(c.id) < 0; }).map(function(c){
    return '<button type="button" class="chip sug" data-sc="' + esc(c.id) + '">＋ ' + esc(c.name) + '</button>';
  }).join('');
  var sugHTML = (sp || sc) ? '<div class="sug-box"><div class="sug-title">suggestions d\'après le dossier ou le nom du fichier</div><div class="chips">' + sp + sc + '</div></div>' : '';
  return sugHTML +
    '<div class="field-title">personnes</div>' +
    '<div class="chips">' + (peopleChips || '<span class="muted">aucune personne pour le moment</span>') + '<button type="button" class="chip add" data-new-person>＋ personne</button></div>' +
    '<div class="field-title">catégories</div>' +
    '<div class="chips">' + catChips + '<button type="button" class="chip add" data-new-cat>＋ catégorie</button></div>' +
    '<div class="field-title">mots libres</div>' +
    '<div class="chips">' + (tagChips || '<span class="muted">aucun mot</span>') + '</div>' +
    '<div class="tag-add"><input type="text" id="tagInput" maxlength="30" placeholder="un mot, par exemple : plage" autocomplete="off"><button type="button" class="btn btn-soft" id="tagAddBtn">ajouter</button></div>';
}
function bindDetailFields(p){
  var sheet = $('#sheet');
  sheet.querySelectorAll('[data-dp]').forEach(function(b){
    b.addEventListener('click', function(){
      toggleIn(ensureLab(p.i).people, b.getAttribute('data-dp'));
      cleanLab(p.i); saveLabels(); refreshDetailFields(); renderGrid();
    });
  });
  sheet.querySelectorAll('[data-dc]').forEach(function(b){
    b.addEventListener('click', function(){
      toggleIn(ensureLab(p.i).categories, b.getAttribute('data-dc'));
      cleanLab(p.i); saveLabels(); refreshDetailFields(); renderGrid();
    });
  });
  sheet.querySelectorAll('[data-dt]').forEach(function(b){
    b.addEventListener('click', function(){
      removeFrom(ensureLab(p.i).tags, b.getAttribute('data-dt'));
      cleanLab(p.i); saveLabels(); refreshDetailFields(); renderGrid();
    });
  });
  sheet.querySelectorAll('[data-sp]').forEach(function(b){
    b.addEventListener('click', function(){
      addTo(ensureLab(p.i).people, b.getAttribute('data-sp'));
      saveLabels(); refreshDetailFields(); renderGrid();
    });
  });
  sheet.querySelectorAll('[data-sc]').forEach(function(b){
    b.addEventListener('click', function(){
      addTo(ensureLab(p.i).categories, b.getAttribute('data-sc'));
      saveLabels(); refreshDetailFields(); renderGrid();
    });
  });
  var np = sheet.querySelector('[data-new-person]');
  if(np) np.addEventListener('click', function(){
    openPersonSheet(null, function(person){
      addTo(ensureLab(p.i).people, person.id);
      saveLabels(); openDetail(p.i); renderGrid();
      toast('personne ajoutée et cochée ✅');
    });
  });
  var nc = sheet.querySelector('[data-new-cat]');
  if(nc) nc.addEventListener('click', function(){
    openCategorySheet(function(cat){
      addTo(ensureLab(p.i).categories, cat.id);
      saveLabels(); openDetail(p.i); renderGrid();
      toast('catégorie ajoutée et cochée ✅');
    });
  });
  var input = sheet.querySelector('#tagInput');
  var addBtn = sheet.querySelector('#tagAddBtn');
  function addTag(){
    var v = (input.value || '').trim().slice(0, 30);
    if(!v) return;
    var l = ensureLab(p.i);
    if(!l.tags.some(function(t){ return norm(t) === norm(v); })) l.tags.push(v);
    input.value = '';
    saveLabels(); refreshDetailFields(); renderGrid();
  }
  if(addBtn) addBtn.addEventListener('click', addTag);
  if(input) input.addEventListener('keydown', function(e){ if(e.key === 'Enter'){ e.preventDefault(); addTag(); } });
}
function refreshDetailFields(){
  var p = detailId ? photoById(detailId) : null;
  if(!p) return;
  var el = $('#detailFields');
  if(!el) return;
  el.innerHTML = detailFieldsHTML(p);
  bindDetailFields(p);
}
function openDetail(id){
  var p = photoById(id);
  if(!p) return;
  detailId = id;
  var sheet = $('#sheet');
  sheet.innerHTML =
    '<div class="sheet-head"><h2>photo</h2><button type="button" class="x" data-close aria-label="fermer">✕</button></div>' +
    '<div class="sheet-body">' +
      '<div class="detail-img"><img src="/api/photo/' + encodeURIComponent(p.i) + '" alt="' + esc(p.n) + '"></div>' +
      '<div class="detail-meta"><strong>' + esc(fmtDate(p.d)) + '</strong><br>dossier : ' + esc(p.f) + '<br>' + esc(p.n) + ' · ' + esc(fmtSize(p.s)) + '</div>' +
      '<div id="detailFields">' + detailFieldsHTML(p) + '</div>' +
      '<a class="btn btn-soft btn-big btn-block" href="/api/photo/' + encodeURIComponent(p.i) + '" target="_blank" rel="noopener">🔎 voir en grand</a>' +
      '<p class="small">chaque touche est enregistrée tout de suite. la photo d\'origine n\'est jamais modifiée.</p>' +
    '</div>';
  $('#overlay').hidden = false;
  document.body.classList.add('sheet-open');
  sheetOnClose = function(){ detailId = null; };
  sheet.scrollTop = 0;
  bindDetailFields(p);
}

/* ----- personne ----- */
function openPersonSheet(person, onDone){
  var isNew = !person;
  var p = person ? { id: person.id, name: person.name, genre: person.genre || '' } : { id: null, name: '', genre: '' };
  var genre = p.genre;
  openSheet(
    '<div class="sheet-head"><h2>' + (isNew ? 'ajouter une personne' : 'modifier la personne') + '</h2><button type="button" class="x" data-close aria-label="fermer">✕</button></div>' +
    '<div class="sheet-body">' +
      '<label class="field-title" for="pName">prénom ou surnom</label>' +
      '<input type="text" id="pName" maxlength="40" value="' + esc(p.name) + '" placeholder="par exemple : mamie" autocomplete="off">' +
      '<div class="field-title">c\'est...</div>' +
      '<div class="chips" id="genreChips">' +
        '<button type="button" class="chip' + (genre === 'fille' ? ' on' : '') + '" data-genre="fille">👧 fille</button>' +
        '<button type="button" class="chip' + (genre === 'garcon' ? ' on' : '') + '" data-genre="garcon">👦 garçon</button>' +
        '<button type="button" class="chip' + (genre === '' ? ' on' : '') + '" data-genre="">🙂 non précisé</button>' +
      '</div>' +
      '<p class="small">les onglets filles et garçons utilisent ce choix.</p>' +
      '<button type="button" class="btn btn-primary btn-big btn-block" id="pSave">enregistrer</button>' +
      (isNew ? '' : '<button type="button" class="btn btn-danger-soft btn-big btn-block" id="pDelete">supprimer cette personne</button>') +
    '</div>'
  );
  $('#genreChips').addEventListener('click', function(e){
    var b = e.target.closest('[data-genre]');
    if(!b) return;
    genre = b.getAttribute('data-genre');
    Array.prototype.forEach.call($('#genreChips').querySelectorAll('.chip'), function(c){ c.classList.toggle('on', c === b); });
  });
  $('#pSave').addEventListener('click', function(){
    var name = ($('#pName').value || '').trim().slice(0, 40);
    if(!name){ toast('écris un prénom ou un surnom'); $('#pName').focus(); return; }
    if(S.people.some(function(x){ return x.id !== p.id && norm(x.name) === norm(name); })){ toast('ce nom existe déjà'); return; }
    var target;
    if(isNew){
      target = { id: newId('p'), name: name, genre: genre };
      S.people.push(target);
    } else {
      target = personById(p.id);
      if(!target) return;
      target.name = name;
      target.genre = genre;
    }
    saveLabels();
    closeSheet();
    render();
    if(onDone) onDone(target); else toast(isNew ? 'personne ajoutée ✅' : 'personne modifiée ✅');
  });
  if(!isNew){
    $('#pDelete').addEventListener('click', function(){
      if(!window.confirm('supprimer « ' + p.name + ' » ? la personne sera retirée de toutes les photos. les photos restent sur le téléphone.')) return;
      S.people = S.people.filter(function(x){ return x.id !== p.id; });
      Object.keys(S.labels).forEach(function(k){
        S.labels[k].people = S.labels[k].people.filter(function(x){ return x !== p.id; });
        cleanLab(k);
      });
      if(view.person === p.id) view.person = null;
      saveLabels();
      closeSheet();
      render();
      toast('personne supprimée');
    });
  }
}

/* ----- categories ----- */
function openCategorySheet(onDone){
  openSheet(
    '<div class="sheet-head"><h2>catégories</h2><button type="button" class="x" data-close aria-label="fermer">✕</button></div>' +
    '<div class="sheet-body">' +
      '<label class="field-title" for="cName">nouvelle catégorie</label>' +
      '<div class="tag-add"><input type="text" id="cName" maxlength="40" placeholder="par exemple : vacances, école, noël" autocomplete="off"><button type="button" class="btn btn-primary" id="cAdd">ajouter</button></div>' +
      '<div id="catList" class="cat-list"></div>' +
      '<p class="small">une catégorie apparaît comme un onglet en haut de la page. tu peux la renommer ou la supprimer ici.</p>' +
    '</div>'
  );
  var listEl = $('#catList');
  function renderList(){
    if(!S.cats.length){ listEl.innerHTML = '<p class="muted">aucune catégorie pour le moment.</p>'; return; }
    listEl.innerHTML = S.cats.map(function(c){
      return '<div class="cat-row"><span class="cat-name">' + esc(c.name) + '</span><span class="cat-n">' + countForCat(c.id) + '</span>' +
        '<button type="button" class="btn btn-sm btn-soft" data-cren="' + esc(c.id) + '">renommer</button>' +
        '<button type="button" class="btn btn-sm btn-danger-soft" data-cdel="' + esc(c.id) + '" aria-label="supprimer ' + esc(c.name) + '">🗑</button></div>';
    }).join('');
  }
  renderList();
  function addCat(){
    var name = ($('#cName').value || '').trim().slice(0, 40);
    if(!name){ toast('écris un nom de catégorie'); $('#cName').focus(); return; }
    if(S.cats.some(function(c){ return norm(c.name) === norm(name); })){ toast('cette catégorie existe déjà'); return; }
    var cat = { id: newId('c'), name: name };
    S.cats.push(cat);
    saveLabels();
    if(onDone){
      closeSheet();
      render();
      onDone(cat);
    } else {
      $('#cName').value = '';
      renderList();
      render();
      toast('catégorie ajoutée ✅');
    }
  }
  $('#cAdd').addEventListener('click', addCat);
  $('#cName').addEventListener('keydown', function(e){ if(e.key === 'Enter'){ e.preventDefault(); addCat(); } });
  listEl.addEventListener('click', function(e){
    var ren = e.target.closest('[data-cren]');
    if(ren){
      var c = catById(ren.getAttribute('data-cren'));
      if(!c) return;
      var v = window.prompt('nouveau nom de la catégorie', c.name);
      if(v == null) return;
      var name = v.trim().slice(0, 40);
      if(!name) return;
      if(S.cats.some(function(x){ return x.id !== c.id && norm(x.name) === norm(name); })){ toast('ce nom existe déjà'); return; }
      c.name = name;
      saveLabels(); renderList(); render();
      toast('catégorie renommée ✅');
      return;
    }
    var del = e.target.closest('[data-cdel]');
    if(del){
      var c2 = catById(del.getAttribute('data-cdel'));
      if(!c2) return;
      if(!window.confirm('supprimer la catégorie « ' + c2.name + ' » ? elle sera retirée de toutes les photos.')) return;
      S.cats = S.cats.filter(function(x){ return x.id !== c2.id; });
      Object.keys(S.labels).forEach(function(k){
        S.labels[k].categories = S.labels[k].categories.filter(function(x){ return x !== c2.id; });
        cleanLab(k);
      });
      if(view.tab === 'cat:' + c2.id) view.tab = 'toutes';
      saveLabels(); renderList(); render();
      toast('catégorie supprimée');
    }
  });
}

/* ----- etiquetage en lot ----- */
function openTagSheet(){
  if(!selected.size){ toast('choisis au moins une photo'); return; }
  bulk = { people: {}, cats: {}, tags: {}, newTags: [], ids: Array.from(selected) };
  renderTagSheet();
}
function triChip(kind, id, label, mark){
  var st = bulk[kind][id] || 0;
  var cls = st === 1 ? ' on' : (st === -1 ? ' off' : '');
  var badge = st === 1 ? ' ＋' : (st === -1 ? ' －' : '');
  return '<button type="button" class="chip' + cls + '" data-bk="' + kind + '" data-bid="' + esc(id) + '">' + (mark ? mark + ' ' : '') + esc(label) + badge + '</button>';
}
function renderTagSheet(){
  var n = bulk.ids.length;
  var existingTags = [];
  bulk.ids.forEach(function(id){
    var p = photoById(id);
    if(!p) return;
    labOf(p.i).tags.forEach(function(t){
      if(!existingTags.some(function(x){ return norm(x) === norm(t); })) existingTags.push(t);
    });
  });
  var peopleChips = S.people.map(function(x){ return triChip('people', x.id, x.name, genreEmoji(x.genre)); }).join('');
  var catChips = S.cats.map(function(c){ return triChip('cats', c.id, c.name, ''); }).join('');
  var tagChips = existingTags.map(function(t){ return triChip('tags', t, t, ''); }).join('');
  var newChips = bulk.newTags.map(function(t){
    return '<button type="button" class="chip on" data-brmnew="' + esc(t) + '">' + esc(t) + ' ✕</button>';
  }).join('');
  openSheet(
    '<div class="sheet-head"><h2>étiqueter ' + nPhotos(n) + '</h2><button type="button" class="x" data-close aria-label="fermer">✕</button></div>' +
    '<div class="sheet-body">' +
      '<p class="small">touche un nom : une fois pour l\'ajouter à toutes les photos choisies (bleu), deux fois pour l\'enlever (rouge), trois fois pour ne rien changer. les noms non touchés ne changent pas.</p>' +
      '<div class="field-title">personnes</div>' +
      '<div class="chips">' + (peopleChips || '<span class="muted">aucune personne</span>') + '<button type="button" class="chip add" id="bulkNewPerson">＋ personne</button></div>' +
      '<div class="field-title">catégories</div>' +
      '<div class="chips">' + (catChips || '<span class="muted">aucune catégorie</span>') + '<button type="button" class="chip add" id="bulkNewCat">＋ catégorie</button></div>' +
      '<div class="field-title">mots libres</div>' +
      '<div class="chips">' + (tagChips || '') + newChips + '</div>' +
      '<div class="tag-add"><input type="text" id="bulkTagInput" maxlength="60" placeholder="un ou des mots, séparés par une virgule" autocomplete="off"><button type="button" class="btn btn-soft" id="bulkTagAdd">ajouter</button></div>' +
      '<button type="button" class="btn btn-primary btn-big btn-block" id="bulkApply">appliquer à ' + nPhotos(n) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-big btn-block" data-close>annuler</button>' +
    '</div>'
  );
  var sheet = $('#sheet');
  sheet.querySelectorAll('[data-bk]').forEach(function(b){
    b.addEventListener('click', function(){
      var kind = b.getAttribute('data-bk'), id = b.getAttribute('data-bid');
      var cur = bulk[kind][id] || 0;
      var nxt = cur === 0 ? 1 : (cur === 1 ? -1 : 0);
      if(nxt === 0) delete bulk[kind][id]; else bulk[kind][id] = nxt;
      renderTagSheet();
    });
  });
  sheet.querySelectorAll('[data-brmnew]').forEach(function(b){
    b.addEventListener('click', function(){
      var t = b.getAttribute('data-brmnew');
      bulk.newTags = bulk.newTags.filter(function(x){ return x !== t; });
      renderTagSheet();
    });
  });
  $('#bulkNewPerson').addEventListener('click', function(){
    openPersonSheet(null, function(person){
      bulk.people[person.id] = 1;
      renderTagSheet();
    });
  });
  $('#bulkNewCat').addEventListener('click', function(){
    openCategorySheet(function(cat){
      bulk.cats[cat.id] = 1;
      renderTagSheet();
    });
  });
  var tIn = $('#bulkTagInput');
  function addNewTags(){
    var raw = (tIn.value || '').trim();
    if(!raw) return;
    raw.split(',').forEach(function(w){
      var word = w.trim().slice(0, 30);
      if(!word) return;
      if(!bulk.newTags.some(function(x){ return norm(x) === norm(word); })) bulk.newTags.push(word);
    });
    renderTagSheet();
  }
  $('#bulkTagAdd').addEventListener('click', addNewTags);
  tIn.addEventListener('keydown', function(e){ if(e.key === 'Enter'){ e.preventDefault(); addNewTags(); } });
  $('#bulkApply').addEventListener('click', function(){
    var ids = bulk.ids.slice();
    ids.forEach(function(id){
      var l = ensureLab(id);
      Object.keys(bulk.people).forEach(function(pid){
        if(bulk.people[pid] === 1) addTo(l.people, pid);
        else if(bulk.people[pid] === -1) removeFrom(l.people, pid);
      });
      Object.keys(bulk.cats).forEach(function(cid){
        if(bulk.cats[cid] === 1) addTo(l.categories, cid);
        else if(bulk.cats[cid] === -1) removeFrom(l.categories, cid);
      });
      Object.keys(bulk.tags).forEach(function(t){
        if(bulk.tags[t] === 1){ if(!l.tags.some(function(x){ return norm(x) === norm(t); })) l.tags.push(t); }
        else if(bulk.tags[t] === -1){ l.tags = l.tags.filter(function(x){ return norm(x) !== norm(t); }); }
      });
      bulk.newTags.forEach(function(t){ if(!l.tags.some(function(x){ return norm(x) === norm(t); })) l.tags.push(t); });
      cleanLab(id);
    });
    saveLabels();
    var n = ids.length;
    bulk = null;
    setSelecting(false);
    closeSheet();
    render();
    toast('étiquettes enregistrées pour ' + nPhotos(n) + ' ✅');
  });
}

/* ----- ranger par dossier ----- */
function openFolderSheet(){
  var counts = {};
  S.photos.forEach(function(p){ counts[p.f] = (counts[p.f] || 0) + 1; });
  var folders = Object.keys(counts).sort(function(a, b){ return norm(a).localeCompare(norm(b)); });
  openSheet(
    '<div class="sheet-head"><h2>ranger par dossier</h2><button type="button" class="x" data-close aria-label="fermer">✕</button></div>' +
    '<div class="sheet-body">' +
      '<p class="small">choisis un dossier pour voir ses photos, puis « choisir » et « tout choisir » pour les étiqueter en une fois.</p>' +
      '<div class="folder-list">' + (folders.map(function(f){
        return '<button type="button" class="folder-row" data-folder="' + esc(f) + '"><span>📁 ' + esc(f) + '</span><span class="cat-n">' + counts[f] + '</span></button>';
      }).join('') || '<p class="muted">aucun dossier.</p>') + '</div>' +
    '</div>'
  );
  $('#sheet').querySelectorAll('[data-folder]').forEach(function(b){
    b.addEventListener('click', function(){
      view.folder = b.getAttribute('data-folder');
      view.limit = 120;
      selected.clear();
      closeSheet();
      render();
    });
  });
}

/* ----- sauvegarde et restauration ----- */
function openBackupSheet(){
  openSheet(
    '<div class="sheet-head"><h2>sauvegarde</h2><button type="button" class="x" data-close aria-label="fermer">✕</button></div>' +
    '<div class="sheet-body">' +
      '<p>ta sauvegarde contient les personnes, les catégories, les mots et le classement de chaque photo. les photos elles-mêmes restent sur le téléphone et ne sont jamais copiées.</p>' +
      '<a class="btn btn-primary btn-big btn-block" href="/api/export" download>⬇️ télécharger la sauvegarde</a>' +
      '<button type="button" class="btn btn-soft btn-big btn-block" id="btnRestore">📥 restaurer depuis un fichier</button>' +
      '<input type="file" id="restoreFile" accept=".json,application/json,text/plain" hidden>' +
      '<p class="small">la restauration remplace les personnes, les catégories et les étiquettes actuelles par celles du fichier. les photos ne sont ni copiées, ni déplacées, ni supprimées.</p>' +
      '<p class="small">sur le téléphone, les étiquettes sont aussi enregistrées à chaque geste dans le fichier etiquettes.json du dossier ~/mes-photos, avec une copie de secours etiquettes.json.bak.</p>' +
    '</div>'
  );
  $('#btnRestore').addEventListener('click', function(){ $('#restoreFile').click(); });
  $('#restoreFile').addEventListener('change', function(e){
    var f = e.target.files && e.target.files[0];
    if(!f) return;
    f.text().then(function(text){
      var data;
      try { data = JSON.parse(text); } catch(err){ throw new Error('json'); }
      if(!data || typeof data !== 'object' || !Array.isArray(data.people) || !Array.isArray(data.categories)) throw new Error('format');
      var etiq = (data.etiquettes && typeof data.etiquettes === 'object') ? data.etiquettes : ((data.photos && !Array.isArray(data.photos) && typeof data.photos === 'object') ? data.photos : {});
      var count = Object.keys(etiq).length;
      if(!window.confirm('restaurer cette sauvegarde ? ' + nPhotos(count) + ' étiquetée' + (count > 1 ? 's' : '') + ', ' + data.people.length + ' personne' + (data.people.length > 1 ? 's' : '') + ', ' + data.categories.length + ' catégorie' + (data.categories.length > 1 ? 's' : '') + '. le classement actuel sera remplacé.')) return null;
      return fetch('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text }).then(function(r){
        return r.json().catch(function(){ return {}; }).then(function(d){
          if(!r.ok || !d.ok) throw new Error(d.error || 'import');
        });
      }).then(function(){ return loadState(); }).then(function(){
        closeSheet();
        toast('sauvegarde restaurée ✅');
      });
    }).catch(function(){
      toast('❌ fichier illisible. choisis une sauvegarde de mes photos.');
    });
  });
}

/* ----- evenements ----- */
$('#tabs').addEventListener('click', function(e){
  if(e.target.closest('#tabAdd')){ openCategorySheet(null); return; }
  var t = e.target.closest('[data-tab]');
  if(!t) return;
  view.tab = t.getAttribute('data-tab');
  view.person = null;
  view.limit = 120;
  render();
});
$('#activeFilters').addEventListener('click', function(e){
  var c = e.target.closest('[data-clear]');
  if(!c) return;
  var what = c.getAttribute('data-clear');
  if(what === 'person') view.person = null;
  if(what === 'folder') view.folder = null;
  if(what === 'period'){ applyPeriod('', ''); return; }
  render();
});
$('#dateFrom').addEventListener('change', function(){ applyPeriod($('#dateFrom').value, view.to); });
$('#dateTo').addEventListener('change', function(){ applyPeriod(view.from, $('#dateTo').value); });
$('#dateChips').addEventListener('click', function(e){
  var b = e.target.closest('[data-period]');
  if(!b) return;
  var r = periodRange(b.getAttribute('data-period'));
  if(view.from === r.from && view.to === r.to) applyPeriod('', '', true);
  else applyPeriod(r.from, r.to, true);
});
$('#dateMonth').addEventListener('change', function(){
  var v = $('#dateMonth').value;
  var mm = /^(\d{4})-(\d{2})$/.exec(v || '');
  if(!mm){ syncPeriodUI(); return; }
  applyPeriod(mm[1] + '-' + mm[2] + '-01', lastDayOfMonth(+mm[1], +mm[2]), true);
});
$('#peopleView').addEventListener('click', function(e){
  var edit = e.target.closest('[data-edit-person]');
  if(edit){ openPersonSheet(personById(edit.getAttribute('data-edit-person')), null); return; }
  if(e.target.closest('#btnAddPerson')){ openPersonSheet(null, null); return; }
  var open = e.target.closest('[data-person]');
  if(open){
    view.tab = 'personnes';
    view.person = open.getAttribute('data-person');
    view.limit = 120;
    render();
  }
});
$('#grid').addEventListener('click', function(e){
  if(e.target.closest('#btnMore')){
    view.limit += 120;
    renderGrid();
    return;
  }
  var cell = e.target.closest('.cell');
  if(!cell) return;
  var id = cell.getAttribute('data-photo');
  if(selecting){
    if(selected.has(id)) selected.delete(id); else selected.add(id);
    cell.classList.toggle('sel', selected.has(id));
    var pick = cell.querySelector('.pick');
    if(pick) pick.textContent = selected.has(id) ? '✓' : '';
    renderSelbar();
  } else {
    openDetail(id);
  }
});
$('#grid').addEventListener('error', function(e){
  var t = e.target;
  if(t && t.tagName === 'IMG'){
    var cell = t.closest('.cell');
    if(cell) cell.classList.add('broken');
  }
}, true);
var searchTimer = null;
$('#search').addEventListener('input', function(){
  clearTimeout(searchTimer);
  searchTimer = setTimeout(function(){
    view.query = $('#search').value;
    view.limit = 120;
    render();
  }, 140);
});
$('#sort').addEventListener('change', function(){
  view.sort = $('#sort').value;
  view.limit = 120;
  render();
});
$('#btnSelect').addEventListener('click', function(){ setSelecting(!selecting); });
$('#btnSelectDone').addEventListener('click', function(){ setSelecting(false); });
$('#btnSelNone').addEventListener('click', function(){ selected.clear(); renderSelbar(); renderGrid(); });
$('#btnSelAll').addEventListener('click', function(){
  selected.clear();
  currentPhotos().forEach(function(p){ selected.add(p.i); });
  renderSelbar();
  renderGrid();
});
$('#btnTagSel').addEventListener('click', function(){ openTagSheet(); });
$('#btnFolder').addEventListener('click', function(){ openFolderSheet(); });
$('#btnBackup').addEventListener('click', function(){ openBackupSheet(); });
$('#sheet').addEventListener('click', function(e){
  if(e.target.closest('[data-close]')) closeSheet();
});
$('#overlay').addEventListener('click', function(e){
  if(e.target === $('#overlay')) closeSheet();
});
document.addEventListener('keydown', function(e){
  if(e.key === 'Escape' && isSheetOpen()) closeSheet();
});

loadState().catch(function(){
  var el = $('#loadError');
  el.hidden = false;
  el.textContent = 'impossible de joindre le serveur de mes photos. vérifie que le script tourne toujours dans termux, puis recharge la page.';
});
})();
