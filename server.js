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
// GESTOR DE QUOTA DIÁRIA
// Evita esgotar os limites gratuitos do NewsAPI e API-Football.
// Reinicia automaticamente à meia-noite (UTC) via chave de cache datada.
// ─────────────────────────────────────────────
const DAILY_LIMITS = {
  newsapi: 90,       // free tier: 100/dia — margem de segurança de 10
  apifootball: 90,   // free tier: 100/dia — margem de segurança de 10
};

function getQuotaKey(service) {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return `quota_${service}_${today}`;
}

function getQuotaUsed(service) {
  return cache.get(getQuotaKey(service)) || 0;
}

function incrementQuota(service) {
  const key = getQuotaKey(service);
  const current = cache.get(key) || 0;
  // TTL de 25h garante que mesmo perto da meia-noite a entrada não desaparece antes do dia rolar
  cache.set(key, current + 1, 25 * 3600);
  return current + 1;
}

function hasQuota(service) {
  return getQuotaUsed(service) < (DAILY_LIMITS[service] || Infinity);
}


app.get('/ping', (req, res) => {
  res.json({ status: 'ok', message: 'BetAnalytics Backend ativo!', timestamp: new Date().toISOString() });
});

// ─────────────────────────────────────────────
// QUOTA — estado de uso diário das APIs limitadas
// ─────────────────────────────────────────────
app.get('/quota-status', (req, res) => {
  res.json({
    newsapi: { used: getQuotaUsed('newsapi'), limit: DAILY_LIMITS.newsapi },
    apifootball: { used: getQuotaUsed('apifootball'), limit: DAILY_LIMITS.apifootball },
  });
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
// API-FOOTBALL — usado APENAS como reforço para ligas que o Understat não cobre
// (ex: Portugal). Resolve o ID da liga dinamicamente via pesquisa, com cache,
// e respeita a quota diária gratuita (100/dia).
// ─────────────────────────────────────────────
const APIFOOTBALL_LEAGUE_HINTS = {
  // IDs confirmados manualmente para as ligas do utilizador sem cobertura Understat — evita
  // gastar quota a pesquisar sempre que possível. Outras ligas caem na pesquisa dinâmica abaixo.
  'portugal 1': 94,
  'portugal 2': 95,
};

async function resolveApiFootballLeagueId(liga) {
  const key = liga.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  if (APIFOOTBALL_LEAGUE_HINTS[key]) return APIFOOTBALL_LEAGUE_HINTS[key];

  const cacheKey = `apif_league_${key}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const apiKey = process.env.APIFOOTBALL_KEY;
  if (!apiKey || !hasQuota('apifootball')) return null;

  try {
    incrementQuota('apifootball');
    const res = await axios.get('https://v3.football.api-sports.io/leagues', {
      headers: { 'x-apisports-key': apiKey },
      params: { search: liga },
      timeout: 8000
    });
    const leagues = res.data.response || [];
    const leagueId = leagues.length > 0 ? leagues[0].league.id : null;
    cache.set(cacheKey, leagueId, 86400 * 30); // cache 30 dias — IDs de liga não mudam
    return leagueId;
  } catch(e) {
    console.error('API-Football league resolve error:', e.message);
    return null;
  }
}

async function getXGFromApiFootball(home, away, league) {
  const apiKey = process.env.APIFOOTBALL_KEY;
  if (!apiKey) return null;
  if (!hasQuota('apifootball')) return null;

  const leagueId = await resolveApiFootballLeagueId(league);
  if (!leagueId) return null;

  const season = new Date().getMonth() >= 6 ? new Date().getFullYear() : new Date().getFullYear() - 1; // temporada europeia: julho-junho

  async function getTeamStats(teamName) {
    const teamCacheKey = `apif_team_${normalizeName(teamName)}_${leagueId}_${season}`;
    const cachedTeam = cache.get(teamCacheKey);
    if (cachedTeam !== undefined) return cachedTeam;

    if (!hasQuota('apifootball')) return null;

    try {
      incrementQuota('apifootball');
      const teamRes = await axios.get('https://v3.football.api-sports.io/teams', {
        headers: { 'x-apisports-key': apiKey },
        params: { search: teamName },
        timeout: 8000
      });
      const teams = teamRes.data.response || [];
      if (teams.length === 0) { cache.set(teamCacheKey, null, 3600); return null; }
      const teamId = teams[0].team.id;

      if (!hasQuota('apifootball')) return null;
      incrementQuota('apifootball');
      const statsRes = await axios.get('https://v3.football.api-sports.io/teams/statistics', {
        headers: { 'x-apisports-key': apiKey },
        params: { team: teamId, league: leagueId, season },
        timeout: 8000
      });
      const stats = statsRes.data.response;
      if (!stats) { cache.set(teamCacheKey, null, 3600); return null; }

      const goalsForAvg = parseFloat(stats.goals?.for?.average?.total) || 1.3;
      const goalsAgainstAvg = parseFloat(stats.goals?.against?.average?.total) || 1.2;

      const result = { goalsForAvg, goalsAgainstAvg };
      cache.set(teamCacheKey, result, 3600 * 6);
      return result;
    } catch(e) {
      console.error('API-Football team stats error:', e.message);
      return null;
    }
  }

  const [homeStats, awayStats] = await Promise.all([getTeamStats(home), getTeamStats(away)]);
  if (!homeStats || !awayStats) return null;

  const xgH = Math.max(0.3, (homeStats.goalsForAvg + awayStats.goalsAgainstAvg) / 2 * 1.06);
  const xgA = Math.max(0.3, (awayStats.goalsForAvg + homeStats.goalsAgainstAvg) / 2 * 0.94);

  return {
    xgH: parseFloat(xgH.toFixed(2)),
    xgA: parseFloat(xgA.toFixed(2)),
    source: 'API-Football',
    note: 'Baseado em médias de golos (não xG real) — usado para ligas sem cobertura Understat'
  };
}

// ─────────────────────────────────────────────
// NOTÍCIAS — Google News RSS (sem API key)
// ─────────────────────────────────────────────
async function getNewsFromNewsAPI(team) {
  const apiKey = process.env.NEWSAPI_KEY;
  if (!apiKey) return [];
  if (!hasQuota('newsapi')) return []; // quota esgotada — falha silenciosa, RSS continua a funcionar

  try {
    const query = encodeURIComponent(`"${team}" (lesão OR injury OR suspension OR lineup OR escalação)`);
    const url = `https://newsapi.org/v2/everything?q=${query}&language=pt&sortBy=publishedAt&pageSize=5&apiKey=${apiKey}`;
    incrementQuota('newsapi');
    const res = await axios.get(url, { timeout: 8000 });
    const articles = res.data.articles || [];
    return articles.map(a => `[${team} · NewsAPI] ${a.title}${a.publishedAt ? ' (' + new Date(a.publishedAt).toLocaleDateString('pt-PT') + ')' : ''}`);
  } catch(e) {
    // Tenta em inglês se português não devolver nada útil (NewsAPI tem cobertura PT limitada)
    try {
      const query = encodeURIComponent(`"${team}" (injury OR suspension OR lineup)`);
      const url = `https://newsapi.org/v2/everything?q=${query}&language=en&sortBy=publishedAt&pageSize=5&apiKey=${apiKey}`;
      const res = await axios.get(url, { timeout: 8000 });
      const articles = res.data.articles || [];
      return articles.map(a => `[${team} · NewsAPI EN] ${a.title}`);
    } catch(e2) {
      console.error('NewsAPI error:', e2.message);
      return [];
    }
  }
}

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

    // Reforço: NewsAPI em paralelo, só se houver chave configurada e quota disponível.
    // Falha silenciosa por design — o RSS já garante que sempre há alguma cobertura.
    try {
      const newsApiResults = await getNewsFromNewsAPI(team);
      news.push(...newsApiResults);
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

  const result = {
    news: news.slice(0, 10),
    fetchedAt: new Date().toISOString(),
    newsApiQuota: process.env.NEWSAPI_KEY ? { used: getQuotaUsed('newsapi'), limit: DAILY_LIMITS.newsapi } : null
  };
  cache.set(cacheKey, result, 1800); // 30 min cache
  return result;
}

// ─────────────────────────────────────────────
// TRANSFERMARKT — LESÕES E SUSPENSÕES
// Resolve dinamicamente o ID do clube via pesquisa (não depende de tabela fixa)
// ─────────────────────────────────────────────
async function resolveTransfermarktClub(teamName) {
  const cacheKey = `tm_club_${normalizeName(teamName)}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  try {
    const query = encodeURIComponent(teamName);
    const url = `https://www.transfermarkt.us/schnellsuche/ergebnis/schnellsuche?query=${query}`;
    const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
    const $ = cheerio.load(res.data);

    let bestMatch = null;

    // Transfermarkt search results: club links follow /slug/startseite/verein/ID pattern
    $('a[href*="/startseite/verein/"]').each((i, el) => {
      if (bestMatch) return;
      const href = $(el).attr('href');
      const text = $(el).text().trim();
      if (!href || !text) return;
      if (teamMatch(text, teamName)) {
        const match = href.match(/\/([^\/]+)\/startseite\/verein\/(\d+)/);
        if (match) {
          bestMatch = { slug: match[1], id: match[2], name: text };
        }
      }
    });

    // Fallback: take the first club result even without exact name match
    if (!bestMatch) {
      const firstLink = $('a[href*="/startseite/verein/"]').first();
      const href = firstLink.attr('href');
      if (href) {
        const match = href.match(/\/([^\/]+)\/startseite\/verein\/(\d+)/);
        if (match) {
          bestMatch = { slug: match[1], id: match[2], name: firstLink.text().trim() };
        }
      }
    }

    if (bestMatch) {
      cache.set(cacheKey, bestMatch, 86400 * 7); // cache 7 dias — IDs de clube não mudam
      return bestMatch;
    }
    return null;
  } catch(e) {
    console.error('Transfermarkt club resolve error:', e.message);
    return null;
  }
}

async function getTransfermarktInjuries(teamName) {
  const club = await resolveTransfermarktClub(teamName);
  if (!club) return null;

  const cacheKey = `tm_injuries_${club.id}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  try {
    const url = `https://www.transfermarkt.us/${club.slug}/sperrenundverletzungen/verein/${club.id}`;
    const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
    const $ = cheerio.load(res.data);

    const players = [];

    // The injuries/suspensions table — rows contain player name, position, reason, and expected return
    $('table.items tbody tr').each((i, el) => {
      const row = $(el);
      const playerName = row.find('td.hauptlink a').first().text().trim() || row.find('a[title]').first().attr('title');
      const position = row.find('td').eq(1).text().trim();
      // Reason is usually in a td with class or just plain text — varies by table type (injuries vs suspensions)
      const cells = row.find('td').map((j, td) => $(td).text().trim()).get();
      const reason = cells.find(c => /injury|verletzung|suspension|sperre|knie|muscul|lesão|ligament/i.test(c)) || cells[cells.length - 2] || '';
      const returnDate = cells[cells.length - 1] || '';

      if (playerName && playerName.length > 1) {
        players.push({
          player: playerName,
          position: position || '—',
          reason: reason || 'Indisponível',
          expectedReturn: returnDate || '—'
        });
      }
    });

    const result = {
      team: club.name,
      players: players.slice(0, 15), // top 15 most relevant
      fetchedAt: new Date().toISOString(),
      source: 'Transfermarkt'
    };

    cache.set(cacheKey, result, 3600 * 6); // cache 6h — lesões mudam pouco ao longo do dia
    return result;
  } catch(e) {
    console.error('Transfermarkt injuries error:', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────
// ENDPOINT: /injuries
// ─────────────────────────────────────────────
app.get('/injuries', async (req, res) => {
  const { team } = req.query;
  if (!team) return res.status(400).json({ error: 'team é obrigatório' });

  try {
    const data = await getTransfermarktInjuries(team);
    if (!data) {
      return res.status(404).json({ error: `Não foi possível encontrar dados de lesões/suspensões para "${team}"`, players: [] });
    }
    res.json(data);
  } catch(e) {
    console.error('Injuries endpoint error:', e.message);
    res.status(500).json({ error: 'Erro interno', players: [] });
  }
});


app.get('/xg', async (req, res) => {
  const { home, away, league } = req.query;
  if (!home || !away) return res.status(400).json({ error: 'home e away são obrigatórios' });

  const cacheKey = `xg_${normalizeName(home)}_${normalizeName(away)}_${normalizeName(league || '')}`;
  const cached = cache.get(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Try Understat first (melhor fonte de xG real)
    let data = await getXGFromUnderstat(home, away, league || '');

    // API-Football: usado especificamente quando a LIGA não tem cobertura Understat
    // (ex: Portugal) — não é um fallback genérico, é direcionado à lacuna conhecida.
    if (!data && getUnderstatLeague(league || '') === null) {
      data = await getXGFromApiFootball(home, away, league || '');
    }

    // Fallback final: football-data.org se tiver API key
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
    // Run news + injuries in parallel for speed
    const [newsData, homeInjuries, awayInjuries] = await Promise.all([
      getNews(home, away),
      getTransfermarktInjuries(home).catch(() => null),
      getTransfermarktInjuries(away).catch(() => null)
    ]);

    res.json({
      ...newsData,
      injuries: {
        home: homeInjuries ? homeInjuries.players : [],
        away: awayInjuries ? awayInjuries.players : [],
        source: 'Transfermarkt'
      }
    });
  } catch(e) {
    console.error('News endpoint error:', e.message);
    res.json({ news: [], injuries: { home: [], away: [] }, error: e.message });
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

// ─────────────────────────────────────────────
// GROQ LLM — ANÁLISE CONTEXTUAL ESTRUTURADA
// Transforma notícias + lesões em ajustes de lambda usáveis pelo Dixon-Coles
// Requer GROQ_API_KEY nas variáveis de ambiente do Render (gratuito em console.groq.com)
// ─────────────────────────────────────────────
async function analyzeContextWithGroq(home, away, newsItems, injuriesHome, injuriesAway) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;

  const injuriesHomeText = injuriesHome.length > 0
    ? injuriesHome.map(p => `${p.player} (${p.position}) — ${p.reason}, regresso: ${p.expectedReturn}`).join('; ')
    : 'Sem lesões/suspensões reportadas';
  const injuriesAwayText = injuriesAway.length > 0
    ? injuriesAway.map(p => `${p.player} (${p.position}) — ${p.reason}, regresso: ${p.expectedReturn}`).join('; ')
    : 'Sem lesões/suspensões reportadas';
  const newsText = newsItems.length > 0 ? newsItems.join('; ') : 'Sem notícias relevantes encontradas';

  const prompt = `Analisa o contexto deste jogo de futebol e devolve APENAS um JSON válido, sem texto adicional, sem markdown.

Jogo: ${home} (casa) vs ${away} (fora)

Lesões/Suspensões ${home}: ${injuriesHomeText}
Lesões/Suspensões ${away}: ${injuriesAwayText}

Notícias recentes: ${newsText}

Avalia o impacto destas informações na força ofensiva esperada de cada equipa. Considera apenas ausências de jogadores claramente importantes (titulares habituais, melhores marcadores, capitães) — ignora jogadores secundários ou reservas.

Devolve exatamente este formato JSON:
{
  "ajuste_xg_casa": <número entre -0.30 e 0.10, multiplicador relativo ao lambda base>,
  "ajuste_xg_fora": <número entre -0.30 e 0.10>,
  "confianca": "<baixa|media|alta>",
  "resumo": "<resumo em português, máximo 25 palavras, explicando o principal motivo do ajuste>"
}

Se não houver informação relevante o suficiente para justificar um ajuste, devolve ajustes a 0 e confiança "baixa".`;

  try {
    const res = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
      model: 'llama-3.3-70b-versatile',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
      max_tokens: 400,
      response_format: { type: 'json_object' }
    }, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    const content = res.data.choices[0].message.content;
    const parsed = JSON.parse(content);

    // Safety clamps — never let the LLM swing the model wildly
    parsed.ajuste_xg_casa = Math.max(-0.30, Math.min(0.10, parseFloat(parsed.ajuste_xg_casa) || 0));
    parsed.ajuste_xg_fora = Math.max(-0.30, Math.min(0.10, parseFloat(parsed.ajuste_xg_fora) || 0));

    return parsed;
  } catch(e) {
    console.error('Groq analysis error:', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────
// ENDPOINT: /analyze-context
// ─────────────────────────────────────────────
app.post('/analyze-context', async (req, res) => {
  const { home, away, news, injuriesHome, injuriesAway } = req.body;
  if (!home || !away) return res.status(400).json({ error: 'home e away são obrigatórios' });

  const cacheKey = `llm_ctx_${normalizeName(home)}_${normalizeName(away)}`;
  const cached = cache.get(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const result = await analyzeContextWithGroq(
      home, away,
      news || [],
      injuriesHome || [],
      injuriesAway || []
    );

    if (!result) {
      return res.status(503).json({
        error: 'Análise por IA não disponível (sem GROQ_API_KEY configurada ou erro na chamada)',
        ajuste_xg_casa: 0,
        ajuste_xg_fora: 0,
        confianca: 'baixa',
        resumo: 'Sem ajuste — análise contextual não disponível'
      });
    }

    cache.set(cacheKey, result, 3600 * 3); // cache 3h
    res.json(result);
  } catch(e) {
    console.error('Analyze-context endpoint error:', e.message);
    res.status(500).json({ error: 'Erro interno', ajuste_xg_casa: 0, ajuste_xg_fora: 0 });
  }
});

app.listen(PORT, () => {
  console.log(`✅ BetAnalytics Backend a correr na porta ${PORT}`);
});
