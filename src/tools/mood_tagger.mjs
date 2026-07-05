/**
 * Mood tagging UI — select a mood, click songs to tag them.
 * Run: node src/tools/mood_tagger.mjs
 * Open: http://localhost:4242
 */

import { createServer } from 'http'
import { readFileSync, writeFileSync, renameSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'

const MOOD_INDEX_FILE = join(homedir(), '.junior', 'mood_index.json')
const PORT = 4242

const MOODS = ['romantic', 'upbeat', 'party', 'sad', 'chill', 'devotional', 'bhangra']
const MOOD_COLORS = {
  romantic: '#e84393', upbeat: '#f5a623', party: '#9b59b6',
  sad: '#4a90d9', chill: '#27ae60', devotional: '#f39c12', bhangra: '#e67e22',
}

const REGISTRY_FILE = join(homedir(), '.junior', 'song_registry.json')

// ── Load all songs: mood_index + registry (fast, no AppleScript) ──────────────
function loadLibrary() {
  const moodIdx = loadMoodIndex()
  const registry = JSON.parse(readFileSync(REGISTRY_FILE, 'utf8'))

  const seen = new Set()
  const songs = []

  // All mood-indexed songs
  for (const arr of Object.values(moodIdx)) {
    if (!Array.isArray(arr)) continue
    for (const s of arr) {
      if (!s.song || !s.artist) continue
      const k = norm(s.song) + '||' + norm(s.artist)
      if (!seen.has(k)) { seen.add(k); songs.push({ song: s.song, artist: s.artist, genre: '' }) }
    }
  }

  // Registry songs (played songs, may overlap)
  for (const s of registry) {
    if (!s.song || !s.artist) continue
    const k = norm(s.song) + '||' + norm(s.artist)
    if (!seen.has(k)) { seen.add(k); songs.push({ song: s.song, artist: s.artist, genre: '' }) }
  }

  return songs
}

// ── Load / save mood index ─────────────────────────────────────────────────────
function loadMoodIndex() {
  try { return JSON.parse(readFileSync(MOOD_INDEX_FILE, 'utf8')) }
  catch { return Object.fromEntries([...MOODS, '_untagged'].map(m => [m, []])) }
}
function saveMoodIndex(idx) {
  const tmp = MOOD_INDEX_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(idx, null, 2))
  renameSync(tmp, MOOD_INDEX_FILE)
}
const norm = s => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

// ── Build initial tag map: songKey → [moods] ─────────────────────────────────
function buildTagMap(moodIdx) {
  const map = {}
  for (const mood of MOODS) {
    for (const s of (moodIdx[mood] ?? [])) {
      const k = norm(s.song) + '||' + norm(s.artist)
      if (!map[k]) map[k] = []
      if (!map[k].includes(mood)) map[k].push(mood)
    }
  }
  return map
}

// ── HTML UI ───────────────────────────────────────────────────────────────────
function renderHTML(songs, tagMap) {
  // Group by artist, sort by song count desc
  const byArtist = {}
  for (const s of songs) {
    if (!byArtist[s.artist]) byArtist[s.artist] = []
    byArtist[s.artist].push(s)
  }
  const artists = Object.entries(byArtist).sort((a, b) => b[1].length - a[1].length)

  const tagged = Object.values(tagMap).filter(v => v.length > 0).length
  const total = songs.length

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Junior Mood Tagger</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body { font-family: -apple-system, sans-serif; background: #0f0f0f; color: #eee; height: 100vh; display: flex; flex-direction: column; }

  #top { padding: 12px 16px; background: #1a1a1a; border-bottom: 1px solid #333; display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
  #title { font-weight: 700; font-size: 15px; color: #fff }
  #progress { font-size: 12px; color: #888; }

  #moods { display: flex; gap: 8px; flex-wrap: wrap; }
  .mood-btn {
    padding: 6px 14px; border-radius: 20px; border: 2px solid transparent;
    cursor: pointer; font-size: 13px; font-weight: 600; color: #fff; opacity: 0.5;
    transition: all 0.15s;
  }
  .mood-btn:hover { opacity: 0.8 }
  .mood-btn.active { opacity: 1; border-color: #fff; transform: scale(1.05) }

  #search { margin-left: auto; padding: 6px 12px; border-radius: 8px; border: 1px solid #444; background: #222; color: #eee; font-size: 13px; width: 220px; }

  #show-all-btn { padding: 5px 10px; border-radius: 8px; border: 1px solid #555; background: #222; color: #aaa; font-size: 12px; cursor: pointer; white-space: nowrap; }
  #show-all-btn:hover { background: #333; color: #eee }

  #main { flex: 1; overflow-y: auto; padding: 12px 16px; }

  .artist-section { margin-bottom: 18px; }
  .artist-header {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 8px; background: #1a1a1a; border-radius: 8px;
    margin-bottom: 6px; cursor: pointer; user-select: none;
  }
  .artist-header:hover { background: #222 }
  .artist-name { font-weight: 600; font-size: 14px; color: #ddd; flex: 1 }
  .artist-count { font-size: 11px; color: #666 }
  .tag-all-btn {
    padding: 3px 10px; border-radius: 12px; font-size: 11px; font-weight: 600;
    border: none; color: #fff; cursor: pointer; opacity: 0.85;
  }
  .tag-all-btn:hover { opacity: 1 }

  .songs-grid { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 4px; }
  .song-chip {
    padding: 5px 10px; border-radius: 16px; font-size: 12px;
    cursor: pointer; border: 1.5px solid #333; background: #1e1e1e;
    color: #ccc; transition: all 0.1s; max-width: 220px; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap;
  }
  .song-chip:hover { border-color: #666; color: #fff }
  .song-chip.tagged { color: #fff }

  #status { padding: 8px 16px; background: #1a1a1a; border-top: 1px solid #333; font-size: 12px; color: #888; display: flex; gap: 16px; align-items: center }
  #save-btn { padding: 6px 18px; background: #27ae60; border: none; color: #fff; border-radius: 8px; cursor: pointer; font-size: 13px; font-weight: 600; }
  #save-btn:hover { background: #2ecc71 }
  #save-msg { color: #27ae60; font-size: 12px }

  .hidden { display: none !important }
</style>
</head>
<body>

<div id="top">
  <div id="title">🎵 Junior Mood Tagger</div>
  <div id="progress"><span id="prog-count">${tagged}</span> / ${total} tagged</div>

  <div id="moods">
    ${MOODS.map(m => `<button class="mood-btn" data-mood="${m}" style="background:${MOOD_COLORS[m]}" onclick="selectMood('${m}')">${m}</button>`).join('\n    ')}
    <button class="mood-btn" data-mood="clear" style="background:#555" onclick="selectMood('clear')">clear tag</button>
  </div>

  <input id="search" type="text" placeholder="Search artist or song…" oninput="filterSongs(this.value)">
  <button id="show-all-btn" onclick="toggleUntagged()" title="Toggle show only untagged">show untagged</button>
</div>

<div id="main">
${artists.map(([artist, songs]) => {
  const artistId = 'a-' + norm(artist)
  const songChips = songs.map(s => {
    const k = norm(s.song) + '||' + norm(s.artist)
    const moods = tagMap[k] || []
    const primary = moods[0]
    const style = primary ? `background:${MOOD_COLORS[primary]}22; border-color:${MOOD_COLORS[primary]}; color:${MOOD_COLORS[primary]}` : ''
    const moodAttr = moods.join(',')
    return `<div class="song-chip${primary ? ' tagged' : ''}" style="${style}" data-key="${k}" data-song="${s.song.replace(/"/g, '&quot;')}" data-artist="${s.artist.replace(/"/g, '&quot;')}" data-moods="${moodAttr}" onclick="tagSong(this)" title="${s.song}">${s.song}</div>`
  }).join('\n        ')

  return `
  <div class="artist-section" data-artist="${artist.toLowerCase()}">
    <div class="artist-header" onclick="toggleArtist('${artistId}')">
      <span class="artist-name">${artist}</span>
      <span class="artist-count">${songs.length} songs</span>
      <button class="tag-all-btn" id="tab-${artistId}" style="background:#555" onclick="tagAllArtist(event, '${norm(artist)}')" title="Tag all songs from this artist">tag all</button>
    </div>
    <div class="songs-grid" id="${artistId}">
        ${songChips}
    </div>
  </div>`
}).join('\n')}
</div>

<div id="status">
  <button id="save-btn" onclick="saveAll()">💾 Save to mood_index.json</button>
  <span id="save-msg"></span>
  <span style="margin-left:auto">Selected mood: <strong id="cur-mood" style="color:#aaa">none</strong></span>
</div>

<script>
const MOOD_COLORS = ${JSON.stringify(MOOD_COLORS)};
const MOODS = ${JSON.stringify(MOODS)};
let currentMood = null;
let showUntaggedOnly = false;
const tagMap = ${JSON.stringify(tagMap)};

function selectMood(mood) {
  currentMood = mood === currentMood ? null : mood;
  document.querySelectorAll('.mood-btn').forEach(b => b.classList.toggle('active', b.dataset.mood === currentMood));
  document.getElementById('cur-mood').textContent = currentMood || 'none';
  document.getElementById('cur-mood').style.color = currentMood && MOOD_COLORS[currentMood] ? MOOD_COLORS[currentMood] : '#aaa';
}

function tagSong(el) {
  if (!currentMood) return;
  const k = el.dataset.key;
  if (currentMood === 'clear') {
    tagMap[k] = [];
    el.className = 'song-chip';
    el.style.cssText = '';
    el.dataset.moods = '';
  } else {
    if (!tagMap[k]) tagMap[k] = [];
    // Toggle: if already has this mood remove it, else set it as primary
    const idx = tagMap[k].indexOf(currentMood);
    if (idx >= 0) {
      tagMap[k].splice(idx, 1);
    } else {
      tagMap[k].unshift(currentMood); // add as primary
    }
    el.dataset.moods = tagMap[k].join(',');
    const primary = tagMap[k][0];
    if (primary) {
      const c = MOOD_COLORS[primary];
      el.style.cssText = \`background:\${c}22; border-color:\${c}; color:\${c}\`;
      el.className = 'song-chip tagged';
    } else {
      el.className = 'song-chip';
      el.style.cssText = '';
    }
  }
  updateProgress();
}

function tagAllArtist(e, artistNorm) {
  e.stopPropagation();
  if (!currentMood) { alert('Select a mood first'); return; }
  const chips = document.querySelectorAll(\`.song-chip[data-key*="\${artistNorm}"]\`);
  chips.forEach(el => {
    const k = el.dataset.key;
    if (currentMood === 'clear') {
      tagMap[k] = [];
      el.className = 'song-chip'; el.style.cssText = ''; el.dataset.moods = '';
    } else {
      if (!tagMap[k]) tagMap[k] = [];
      if (!tagMap[k].includes(currentMood)) tagMap[k].unshift(currentMood);
      el.dataset.moods = tagMap[k].join(',');
      const c = MOOD_COLORS[currentMood];
      el.style.cssText = \`background:\${c}22; border-color:\${c}; color:\${c}\`;
      el.className = 'song-chip tagged';
    }
  });
  // Update tag-all button color
  const btn = e.target;
  if (currentMood && currentMood !== 'clear') {
    btn.style.background = MOOD_COLORS[currentMood];
    btn.textContent = currentMood;
  }
  updateProgress();
}

function toggleArtist(id) {
  document.getElementById(id).classList.toggle('hidden');
}

function updateProgress() {
  const count = Object.values(tagMap).filter(v => v && v.length > 0).length;
  document.getElementById('prog-count').textContent = count;
}

function filterSongs(q) {
  const lq = q.toLowerCase();
  document.querySelectorAll('.artist-section').forEach(sec => {
    const artistMatch = sec.dataset.artist.includes(lq);
    let visibleSongs = 0;
    sec.querySelectorAll('.song-chip').forEach(chip => {
      const show = artistMatch || chip.dataset.song.toLowerCase().includes(lq) || chip.dataset.artist.toLowerCase().includes(lq);
      chip.classList.toggle('hidden', !show);
      if (show) visibleSongs++;
    });
    sec.classList.toggle('hidden', visibleSongs === 0 && !artistMatch);
    if (q && !sec.querySelector('.songs-grid').classList.contains('hidden') === false) {
      sec.querySelector('.songs-grid').classList.remove('hidden');
    }
  });
}

function toggleUntagged() {
  showUntaggedOnly = !showUntaggedOnly;
  document.getElementById('show-all-btn').textContent = showUntaggedOnly ? 'show all' : 'show untagged';
  document.querySelectorAll('.artist-section').forEach(sec => {
    let visibleSongs = 0;
    sec.querySelectorAll('.song-chip').forEach(chip => {
      const untagged = !chip.dataset.moods || chip.dataset.moods === '';
      const show = !showUntaggedOnly || untagged;
      chip.classList.toggle('hidden', !show);
      if (show) visibleSongs++;
    });
    sec.classList.toggle('hidden', visibleSongs === 0);
  });
}

async function saveAll() {
  const btn = document.getElementById('save-btn');
  btn.textContent = 'Saving…';
  const res = await fetch('/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tagMap }),
  });
  const d = await res.json();
  btn.textContent = '💾 Save to mood_index.json';
  document.getElementById('save-msg').textContent = d.message || 'Saved!';
  setTimeout(() => document.getElementById('save-msg').textContent = '', 3000);
}

// Keyboard shortcuts: 1-7 for moods, Escape to deselect
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  const keys = {'1':'romantic','2':'upbeat','3':'party','4':'sad','5':'chill','6':'devotional','7':'bhangra','8':'clear'};
  if (keys[e.key]) selectMood(keys[e.key]);
  if (e.key === 'Escape') selectMood(currentMood);
});
</script>
</body>
</html>`
}

// ── HTTP server ───────────────────────────────────────────────────────────────
console.log('Loading songs from mood_index + registry...')
const songs = loadLibrary()
console.log(`Loaded ${songs.length} songs`)
let moodIdx = loadMoodIndex()
let tagMap = buildTagMap(moodIdx)

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    moodIdx = loadMoodIndex()
    tagMap = buildTagMap(moodIdx)
    const html = renderHTML(songs, tagMap)
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(html)
    return
  }

  if (req.method === 'POST' && req.url === '/save') {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      try {
        const { tagMap: newTagMap } = JSON.parse(body)

        // Build fresh mood index from tag map
        const newIdx = Object.fromEntries([...MOODS, '_untagged'].map(m => [m, []]))
        const seen = new Set()

        for (const [key, moods] of Object.entries(newTagMap)) {
          if (!moods || moods.length === 0) continue
          // Find the song in our library to get proper casing
          const [songNorm, artistNorm] = key.split('||')
          const song = songs.find(s => norm(s.song) === songNorm && norm(s.artist) === artistNorm)
          if (!song) continue
          const entry = { song: song.song, artist: song.artist, score: 2 }
          for (const mood of moods) {
            if (MOODS.includes(mood)) {
              newIdx[mood].push(entry)
            }
          }
          seen.add(key)
        }

        // Songs not in tagMap → _untagged
        for (const s of songs) {
          const k = norm(s.song) + '||' + norm(s.artist)
          if (!seen.has(k)) newIdx._untagged.push({ song: s.song, artist: s.artist, score: 2 })
        }

        saveMoodIndex(newIdx)
        tagMap = newTagMap
        moodIdx = newIdx

        const counts = MOODS.map(m => `${m}: ${newIdx[m].length}`).join(', ')
        console.log(`[tagger] saved — ${counts}`)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: `Saved! ${seen.size} songs tagged.` }))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'Error: ' + e.message }))
      }
    })
    return
  }

  res.writeHead(404)
  res.end()
})

server.listen(PORT, () => {
  console.log(`\n✅ Mood tagger running at http://localhost:${PORT}`)
  console.log('Keyboard shortcuts: 1=romantic 2=upbeat 3=party 4=sad 5=chill 6=devotional 7=bhangra 8=clear')
  execSync(`open http://localhost:${PORT}`)
})
