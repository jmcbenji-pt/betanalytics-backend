const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const NodeCache = require('node-cache');

const app = express();
const cache = new NodeCache({ stdTTL: 3600 }); // cache 1 hora
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Headers para parecer browser
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

// ─────────────────────────────────────────────
// PING — testar se o backend está ativo
// ─────────────────────────────────────────────
app.get('/ping', (req, res) => {
  res.json({ status: 'ok', message: 'BetAnalytics Backend ativo!', timestamp: new Date().toISOString() });
});

// ─────────────────────────────────────────────
// MAPEAMENTO DE NOMES DE EQUIPAS
// Liga → id Understat
// ─────────────────────────────────────────────
const LEAGUE_MAP = {
  'portugal 1': null,       // Understat não tem Liga portuguesa - usamos FBRef
  'portugal 2': null,
  'espanha 1': 'La_liga',
  'espanha 2': null,
  'franca 1': 'Ligue_1',
  'franca 2': null,
  'italia 1': 'Serie_A',
  'italia 2': null,
  'inglaterra 1': 'EPL',
  'inglaterra 2': null,
  'alemanha 1': 'Bundesliga',
  'alemanha 2': null,
  'escócia': null,
  'escocia': null,
  'paises baixos': null,
  'belgica': null,
  'liga dos campeoes': 'EPL', // fallback
  'liga dos campeões': 'EPL',
};

function getUnderstatLeague(liga) {
  const key = liga.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim();
  return LEAGUE_MAP[key] || null;
}

// ─────────────────────────────────────────────
// NORMALIZAR NOME DE EQUIPA para matching
// ─────────────────────────────────────────────
function normalizeName(name) {
  return name.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function teamMatch(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  // Abreviações comuns
  const words_a = na.split(' ');
  const words_b = nb.split(' ');
  const common = words_a.filter(w => w.length > 3 && words_b.includes(w));
  return common.length > 0;
}

// ─────────────────────────────────────────────
// XG — UNDERSTAT
// ─────────────────────────────────────────────
async function getXGFromUnderstat(home, away, league) {
  const leagueSlug = getUnderstatLeague(league);
  if (!leagueSlug) return null;

  const cacheKey = `understat_${leagueSlug}`;
  let leagueData = cache.get(cacheKey);

  if (!leagueData) {
    try {
      const url = `https://understat.com/league/${leagueSlug}`;
      const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
      const $ = cheerio.load(res.data);

      // Understat embeds data in <script> tags as JSON strings
      let teamsData = null;
      $('script').each((i, el) => {
        const text = $(el).html() || '';
        if (text.includes('teamsData')) {
          const match = text.match(/teamsData\s*=\s*JSON\.parse\('(.+?)'\)/);
          if (match) {
            try {
              teamsData = JSON.parse(match[1].replace(/\\/g, ''));
            } catch (e) {
              // try alternative parsing
              try {
                const decoded = match[1].replace(/\\x/g, '%').replace(/\\u/g, '%u');
                teamsData = JSON.parse(unescape(decoded));
              } catch(e2) {}
            }
          }
        }
      });

      if (teamsData) {
        leagueData = teamsData;
        cache.set(cacheKey, leagueData, 3600);
      }
    } catch(e) {
      console.error('Understat error:', e.message);
      return null;
    }
  }

  if (!leagueData) return null;

  // Find home and away teams
  let homeTeam = null, awayTeam = null;
  for (const [id, team] of Object.entries(leagueData)) {
    if (teamMatch(team.title, home)) homeTeam = team;
    if (teamMatch(team.title, away)) awayTeam = team;
  }

  if (!homeTeam || !awayTeam) return null;

  // Calculate season averages
  const homeXGFor = parseFloat(homeTeam.history?.reduce((s, g) => s + parseFloat(g.xG || 0), 0) / (homeTeam.history?.length || 1) || homeTeam.xG / (homeTeam.wins + homeTeam.draws + homeTeam.loses || 1));
  const awayXGFor = parseFloat(awayTeam.history?.reduce((s, g) => s + parseFloat(g.xG || 0), 0) / (awayTeam.history?.length || 1) || awayTeam.xG / (awayTeam.wins + awayTeam.draws + awayTeam.loses || 1));
  const homeXGAgainst = parseFloat(homeTeam.history?.reduce((s, g) => s + parseFloat(g.xGA || 0), 0) / (homeTeam.history?.length || 1) || homeTeam.xGA / (homeTeam.wins + homeTeam.draws + homeTeam.loses || 1));
  const awayXGAgainst = parseFloat(awayTeam.history?.reduce((s, g) => s + parseFloat(g.xGA || 0), 0) / (awayTeam.history?.length || 1) || awayTeam.xGA / (awayTeam.wins + awayTeam.draws + awayTeam.loses || 1));

  // Dixon-Coles style: combine attack vs defence
  const xgH = Math.max(0.2, (homeXGFor + awayXGAgainst) / 2 * 1.08); // home advantage factor
  const xgA = Math.max(0.2, (awayXGFor + homeXGAgainst) / 2 * 0.92);

  return {
    xgH: parseFloat(xgH.toFixed(2)),
    xgA: parseFloat(xgA.toFixed(2)),
    homeAvgXG: parseFloat(homeXGFor.toFixed(2)),
    awayAvgXG: parseFloat(awayXGFor.toFixed(2)),
    homeAvgXGA: parseFloat(homeXGAgainst.toFixed(2)),
    awayAvgXGA: parseFloat(awayXGAgainst.toFixed(2)),
    source: 'Understat',
    homeTeamName: homeTeam.title,
    awayTeamName: awayTeam.title,
    league: leagueSlug
  };
}

// ─────────────────────────────────────────────
// XG — FOOTBALL-DATA.ORG (histórico de resultados)
// ─────────────────────────────────────────────
const FDORG_LEAGUE_MAP = {
  'inglaterra 1': { code: 'PL', name: 'Premier League' },
  'espanha 1': { code: 'PD', name: 'La Liga' },
  'alemanha 1': { code: 'BL1', name: 'Bundesliga' },
  'italia 1': { code: 'SA', name: 'Serie A' },
  'franca 1': { code: 'FL1', name: 'Ligue 1' },
  'portugal 1': { code: 'PPL', name: 'Primeira Liga' },
  'paises baixos': { code: 'DED', name: 'Eredivisie' },
  'belgica': { code: 'BSA', name: 'Belgian First Division A' },
  'liga dos campeoes': { code: 'CL', name: 'Champions League' },
  'liga dos campeões': { code: 'CL', name: 'Champions League' },
  'liga europa': { code: 'EL', name: 'Europa League' },
};

async function getFromFootballData(home, away, league, apiKey) {
  if (!apiKey) return null;
  const leagueInfo = FDORG_LEAGUE_MAP[league.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()];
  if (!leagueInfo) return null;

  const cacheKey = `fdorg_${leagueInfo.code}`;
  let matches = cache.get(cacheKey);

  if (!matches) {
    try {
      const res = await axios.get(`https://api.football-data.org/v4/competitions/${leagueInfo.code}/matches?status=FINISHED&limit=100`, {
        headers: { 'X-Auth-Token': apiKey },
        timeout: 8000
      });
      matches = res.data.matches || [];
      cache.set(cacheKey, matches, 1800);
    } catch(e) {
      console.error('football-data.org error:', e.message);
      return null;
    }
  }

  // Find last 5 matches for home team at home, away team away
  const homeMatches = matches.filter(m => teamMatch(m.homeTeam?.name || '', home)).slice(-5);
  const awayMatches = matches.filter(m => teamMatch(m.awayTeam?.name || '', away)).slice(-5);

  if (homeMatches.length === 0 && awayMatches.length === 0) return null;

  const homeGoalsAvg = homeMatches.length > 0
    ? homeMatches.reduce((s, m) => s + (m.score?.fullTime?.home || 0), 0) / homeMatches.length
    : 1.3;
  const awayGoalsAvg = awayMatches.length > 0
    ? awayMatches.reduce((s, m) => s + (m.score?.fullTime?.away || 0), 0) / awayMatches.length
    : 1.0;
  const homeGoalsAgainstAvg = homeMatches.length > 0
    ? homeMatches.reduce((s, m) => s + (m.score?.fullTime?.away || 0), 0) / homeMatches.length
    : 1.0;
  const awayGoalsAgainstAvg = awayMatches.length > 0
    ? awayMatches.reduce((s, m) => s + (m.score?.fullTime?.home || 0), 0) / awayMatches.length
    : 1.3;

  return {
    xgH: parseFloat(((homeGoalsAvg + awayGoalsAgainstAvg) / 2 * 1.05).toFixed(2)),
    xgA: parseFloat(((awayGoalsAvg + homeGoalsAgainstAvg) / 2 * 0.95).toFixed(2)),
    source: 'football-data.org',
    homeRecentForm: homeMatches.slice(-3).map(m => `${m.score?.fullTime?.home}-${m.score?.fullTime?.away}`),
    awayRecentForm: awayMatches.slice(-3).map(m => `${m.score?.fullTime?.home}-${m.score?.fullTime?.away}`),
  };
}

// ─────────────────────────────────────────────
// NOTÍCIAS — Google News RSS (sem API key)
// ─────────────────────────────────────────────
async function getNews(home, away) {
  const cacheKey = `news_${normalizeName(home)}_${normalizeName(away)}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const news = [];

  // Try Google News RSS for each team
  for (const team of [home, away]) {
    try {
      const query = encodeURIComponent(`${team} lesão suspensão futebol`);
      const url = `https://news.google.com/rss/search?q=${query}&hl=pt-PT&gl=PT&ceid=PT:pt`;
      const res = await axios.get(url, { headers: HEADERS, timeout: 6000 });
      const $ = cheerio.load(res.data, { xmlMode: true });
      $('item').slice(0, 3).each((i, el) => {
        const title = $(el).find('title').text().trim();
        const pubDate = $(el).find('pubDate').text().trim();
        if (title && title.length > 10) {
          news.push(`[${team}] ${title}${pubDate ? ' (' + new Date(pubDate).toLocaleDateString('pt-PT') + ')' : ''}`);
        }
      });
    } catch(e) {}

    // Also try English news for better coverage
    try {
      const query = encodeURIComponent(`${team} injury suspension lineup`);
      const url = `https://news.google.com/rss/search?q=${query}&hl=en&gl=GB&ceid=GB:en`;
      const res = await axios.get(url, { headers: HEADERS, timeout: 6000 });
      const $ = cheerio.load(res.data, { xmlMode: true });
      $('item').slice(0, 2).each((i, el) => {
        const title = $(el).find('title').text().trim();
        if (title && title.length > 10) {
          news.push(`[${team} EN] ${title}`);
        }
      });
    } catch(e) {}
  }

  // Match-specific news
  try {
    const query = encodeURIComponent(`"${home}" "${away}"`);
    const url = `https://news.google.com/rss/search?q=${query}&hl=pt-PT&gl=PT&ceid=PT:pt`;
    const res = await axios.get(url, { headers: HEADERS, timeout: 6000 });
    const $ = cheerio.load(res.data, { xmlMode: true });
    $('item').slice(0, 3).each((i, el) => {
      const title = $(el).find('title').text().trim();
      if (title) news.unshift(`[JOGO] ${title}`);
    });
  } catch(e) {}

  const result = { news: news.slice(0, 10), fetchedAt: new Date().toISOString() };
  cache.set(cacheKey, result, 1800); // 30 min cache
  return result;
}

// ─────────────────────────────────────────────
// ENDPOINT: /xg
// ─────────────────────────────────────────────
app.get('/xg', async (req, res) => {
  const { home, away, league } = req.query;
  if (!home || !away) return res.status(400).json({ error: 'home e away são obrigatórios' });

  const cacheKey = `xg_${normalizeName(home)}_${normalizeName(away)}_${normalizeName(league || '')}`;
  const cached = cache.get(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Try Understat first (melhor fonte de xG real)
    let data = await getXGFromUnderstat(home, away, league || '');

    // Fallback: football-data.org se tiver API key
    if (!data) {
      const apiKey = req.headers['x-fd-key'] || process.env.FOOTBALL_DATA_KEY;
      data = await getFromFootballData(home, away, league || '', apiKey);
    }

    // Se não encontrou nada, retornar erro para o frontend usar estimativa
    if (!data) {
      return res.status(404).json({
        error: 'Equipa não encontrada nas fontes disponíveis',
        hint: `Não foi possível encontrar xG para "${home}" vs "${away}" na liga "${league}". O frontend usará estimativa.`
      });
    }

    cache.set(cacheKey, data, 3600);
    res.json(data);
  } catch(e) {
    console.error('xG endpoint error:', e.message);
    res.status(500).json({ error: 'Erro interno ao buscar xG', details: e.message });
  }
});

// ─────────────────────────────────────────────
// ENDPOINT: /news
// ─────────────────────────────────────────────
app.get('/news', async (req, res) => {
  const { home, away } = req.query;
  if (!home || !away) return res.status(400).json({ error: 'home e away são obrigatórios' });

  try {
    const data = await getNews(home, away);
    res.json(data);
  } catch(e) {
    console.error('News endpoint error:', e.message);
    res.json({ news: [], error: e.message });
  }
});

// ─────────────────────────────────────────────
// ENDPOINT: /leagues — ligas suportadas
// ─────────────────────────────────────────────
app.get('/leagues', (req, res) => {
  res.json({
    understat: Object.entries(LEAGUE_MAP).filter(([, v]) => v).map(([k, v]) => ({ name: k, id: v })),
    footballData: Object.entries(FDORG_LEAGUE_MAP).map(([k, v]) => ({ name: k, code: v.code }))
  });
});

// ─────────────────────────────────────────────
// ENDPOINT: /cache/clear
// ─────────────────────────────────────────────
app.post('/cache/clear', (req, res) => {
  cache.flushAll();
  res.json({ message: 'Cache limpo com sucesso' });
});

app.listen(PORT, () => {
  console.log(`✅ BetAnalytics Backend a correr na porta ${PORT}`);
});
