import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderIcon, normalizeLangIcon } from './icons.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const profile = JSON.parse(readFileSync(resolve(ROOT, 'profile.json'), 'utf8'));
const portrait = JSON.parse(readFileSync(resolve(ROOT, 'assets/portrait.json'), 'utf8'));
const WAKA_CACHE_PATH = resolve(ROOT, 'data/wakatime-cache.json');
const STATS_CACHE_PATH = resolve(ROOT, 'data/stats-cache.json');

const FONT = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'DejaVu Sans Mono', Consolas, ui-monospace, monospace";

const esc = (s) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

function formatDurationCompact(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (hrs === 0) return `${mins}m`;
  return `${hrs.toLocaleString('en-US')}h ${mins}m`;
}

function calcUptime(createdAtIso) {
  const start = new Date(createdAtIso);
  const now = new Date();
  let m = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + (now.getUTCMonth() - start.getUTCMonth());
  if (now.getUTCDate() < start.getUTCDate()) m--;
  const mark = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, start.getUTCDate()));
  const days = Math.max(0, Math.floor((now - mark) / 86400000));
  const yrs = Math.floor(m / 12);
  const mos = m % 12;
  const parts = [];
  if (yrs > 0) parts.push(`${yrs} ${yrs === 1 ? 'yr' : 'yrs'}`);
  if (mos > 0) parts.push(`${mos} ${mos === 1 ? 'mo' : 'mos'}`);
  parts.push(`${days} ${days === 1 ? 'day' : 'days'}`);
  return parts.join(', ');
}

function resolveGitHubToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const token = execSync('gh auth token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (token) return token;
  } catch {
    // gh CLI unavailable or not authenticated
  }
  return null;
}

async function graphql(query, variables, token) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': `${profile.username}-readme-renderer`,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(`GitHub GraphQL error: ${json.errors[0].message}`);
  return json.data;
}

async function fetchGitHubStats() {
  const username = profile.username;
  const token = resolveGitHubToken();

  if (token) {
    try {
      const baseQuery = `
        query($login: String!, $after: String) {
          user(login: $login) {
            createdAt
            followers { totalCount }
            publicRepos: repositories(ownerAffiliations: OWNER, privacy: PUBLIC) { totalCount }
            repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false) {
              totalCount
              pageInfo { hasNextPage endCursor }
              nodes { stargazerCount }
            }
            contributionsCollection {
              contributionYears
            }
          }
        }
      `;

      let after = null;
      let stars = 0;
      let userMeta = null;
      while (true) {
        const data = await graphql(baseQuery, { login: username, after }, token);
        const u = data.user;
        if (!userMeta) userMeta = u;
        for (const node of u.repositories.nodes) {
          stars += node.stargazerCount || 0;
        }
        if (!u.repositories.pageInfo.hasNextPage) break;
        after = u.repositories.pageInfo.endCursor;
      }

      // Sum commits across every contribution year for real all-time commit count
      const years = userMeta.contributionsCollection.contributionYears || [];
      let commits = 0;
      if (years.length > 0) {
        const aliases = years
          .map(
            (y) =>
              `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { totalCommitContributions restrictedContributionsCount }`
          )
          .join('\n');
        const commitsQuery = `query($login: String!) { user(login: $login) { ${aliases} } }`;
        const cData = await graphql(commitsQuery, { login: username }, token);
        for (const y of years) {
          const entry = cData.user[`y${y}`];
          if (entry) {
            commits += (entry.totalCommitContributions || 0) + (entry.restrictedContributionsCount || 0);
          }
        }
      }

      const stats = {
        updatedAt: new Date().toISOString(),
        source: 'graphql',
        createdAt: userMeta.createdAt,
        uptime: calcUptime(userMeta.createdAt),
        repos: userMeta.publicRepos.totalCount,
        ownedRepos: userMeta.repositories.totalCount,
        stars,
        commits,
        followers: userMeta.followers.totalCount,
      };
      mkdirSync(dirname(STATS_CACHE_PATH), { recursive: true });
      writeFileSync(STATS_CACHE_PATH, JSON.stringify(stats, null, 2) + '\n', 'utf8');
      console.log(
        `[github] graphql ok: repos=${stats.repos}, stars=${stats.stars}, commits=${stats.commits}, followers=${stats.followers}`
      );
      return stats;
    } catch (err) {
      console.warn(`[github] graphql failed (${err.message}), falling back to REST/cache`);
    }
  }

  // Fallback to REST API + stats cache
  const cached = existsSync(STATS_CACHE_PATH) ? JSON.parse(readFileSync(STATS_CACHE_PATH, 'utf8')) : null;
  try {
    const headers = { 'User-Agent': `${username}-readme-renderer` };
    if (token) headers.Authorization = `Bearer ${token}`;
    const userRes = await fetch(`https://api.github.com/users/${username}`, { headers });
    if (!userRes.ok) throw new Error(`REST HTTP ${userRes.status}`);
    const user = await userRes.json();

    let stars = 0;
    for (let page = 1; ; page++) {
      const rRes = await fetch(`https://api.github.com/users/${username}/repos?per_page=100&type=owner&page=${page}`, {
        headers,
      });
      if (!rRes.ok) break;
      const list = await rRes.json();
      stars += list.reduce((s, r) => s + (r.fork ? 0 : r.stargazers_count || 0), 0);
      if (list.length < 100) break;
    }

    const stats = {
      updatedAt: new Date().toISOString(),
      source: 'rest',
      createdAt: user.created_at,
      uptime: calcUptime(user.created_at),
      repos: user.public_repos,
      stars,
      commits: cached?.commits ?? user.public_repos * 25,
      followers: user.followers,
    };
    console.log(`[github] rest ok: repos=${stats.repos}, stars=${stats.stars}, followers=${stats.followers}`);
    return stats;
  } catch (err) {
    if (cached) {
      console.warn(`[github] rest failed (${err.message}), using cached stats`);
      return { ...cached, uptime: calcUptime(cached.createdAt) };
    }
    throw err;
  }
}

async function fetchWakaTimeStats() {
  const cached = existsSync(WAKA_CACHE_PATH) ? JSON.parse(readFileSync(WAKA_CACHE_PATH, 'utf8')) : null;
  const apiKey = process.env.WAKATIME_API_KEY;
  if (!apiKey) {
    console.log(`[wakatime] WAKATIME_API_KEY not set, using cache (${cached?.totalText ?? 'none'})`);
    return cached;
  }

  const auth = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
  const headers = { Authorization: auth, 'User-Agent': `${profile.username}-readme-renderer` };
  const ignored = new Set((profile.wakatime.ignoredLanguages || []).map((x) => x.toLowerCase()));
  const limit = profile.wakatime.limit || 5;

  try {
    const [allRes, weekRes] = await Promise.all([
      fetch('https://wakatime.com/api/v1/users/current/stats/all_time', { headers }),
      fetch('https://wakatime.com/api/v1/users/current/stats/last_7_days', { headers }),
    ]);

    if (allRes.status !== 200) {
      console.warn(`[wakatime] all_time returned HTTP ${allRes.status}, keeping cache`);
      return cached;
    }

    const allJson = await allRes.json();
    const rawLangs = allJson?.data?.languages;
    if (!Array.isArray(rawLangs) || rawLangs.length === 0) {
      console.warn('[wakatime] empty languages payload, keeping cache');
      return cached;
    }

    const filtered = rawLangs
      .filter((l) => l && l.name && !ignored.has(String(l.name).toLowerCase()))
      .slice(0, limit)
      .map((l) => ({
        name: l.name,
        totalSeconds: Math.round(l.total_seconds || 0),
        text: formatDurationCompact(l.total_seconds || 0),
        percent: Number((l.percent || 0).toFixed(2)),
      }));

    let weekly = cached?.weekly || null;
    if (weekRes.status === 200) {
      const weekJson = await weekRes.json();
      const wd = weekJson?.data;
      if (wd) {
        const topOs = Array.isArray(wd.operating_systems) && wd.operating_systems[0] ? wd.operating_systems[0] : null;
        weekly = {
          totalSeconds: Math.round(wd.total_seconds || 0),
          totalText: formatDurationCompact(wd.total_seconds || 0),
          topOs: topOs?.name || 'Linux',
          topOsPercent: Math.round(topOs?.percent ?? 100),
        };
      }
    }

    const totalSec = Math.round(allJson.data.total_seconds || 0);
    const result = {
      updatedAt: new Date().toISOString(),
      source: 'live',
      totalSeconds: totalSec,
      totalText: formatDurationCompact(totalSec),
      languages: filtered,
      weekly,
    };

    mkdirSync(dirname(WAKA_CACHE_PATH), { recursive: true });
    writeFileSync(WAKA_CACHE_PATH, JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.log(`[wakatime] live ok: ${result.totalText}, top=${filtered.map((l) => l.name).join(', ')}`);
    return result;
  } catch (err) {
    console.warn(`[wakatime] fetch failed (${err.message}), keeping cache`);
    return cached;
  }
}

// Conservative monospace character width estimator (at given fontSize)
const charW = (fontSize) => fontSize * 0.602;
const textW = (str, fontSize) => Array.from(String(str)).length * charW(fontSize);

function buildCard(themeName, stats, waka) {
  const t = profile.themes[themeName];
  const W = 1040;
  const H = 588;
  const out = [];

  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">`
  );

  // ---- LEFT PANEL (x=18..374, center=196) ----
  const leftCenter = 196;
  const asciiW = portrait.cols * portrait.charWidth;
  const asciiH = portrait.rows * portrait.lineHeight;
  const asciiStartX = leftCenter - asciiW / 2;
  const asciiStartY = (H - asciiH) / 2 + portrait.lineHeight;

  out.push(`<g font-size="${portrait.fontSize}" font-weight="600" text-anchor="middle">`);
  for (const [color, cells] of Object.entries(portrait[themeName])) {
    out.push(`<g fill="${color}">`);
    for (const [col, row, ch] of cells) {
      const cx = (asciiStartX + (col + 0.5) * portrait.charWidth).toFixed(1);
      const cy = (asciiStartY + row * portrait.lineHeight).toFixed(1);
      out.push(`<text x="${cx}" y="${cy}">${esc(ch)}</text>`);
    }
    out.push(`</g>`);
  }
  out.push(`</g>`);

  // ---- RIGHT PANEL (x=398..1016, width=618) ----
  const rx = 398;
  const rEnd = 1016;
  const bodySize = 12.5;

  function sectionHeader(label, y, rightSlot = null) {
    const cleanLabel = label.startsWith('-') ? label : `- ${label}`;
    out.push(`<text x="${rx}" y="${y}" font-size="12.5" font-weight="700" fill="${t.header}">${esc(cleanLabel)}</text>`);
    const lineStart = rx + textW(cleanLabel, 12.5) + 12;
    const lineEnd = rightSlot ? rightSlot.x - 12 : rEnd;
    if (lineEnd > lineStart) {
      out.push(`<line x1="${lineStart.toFixed(1)}" y1="${y - 4}" x2="${lineEnd.toFixed(1)}" y2="${y - 4}" stroke="${t.divider}" stroke-width="1"/>`);
    }
    if (rightSlot) out.push(rightSlot.svg);
  }

  function dottedField({ x, end, y, key, value, valueColor, icon = null, inlineValueIcons = null, fontSize = bodySize }) {
    let cursorX = x;
    if (icon) {
      out.push(renderIcon(icon, cursorX, y - 10.5, 13, themeName));
      cursorX += 20;
    } else {
      out.push(`<text x="${cursorX}" y="${y}" font-size="${fontSize}" fill="${t.overlay0}">·</text>`);
      cursorX += 14;
    }
    const keyLabel = `${key}:`;
    out.push(`<text x="${cursorX}" y="${y}" font-size="${fontSize}" font-weight="600" fill="${t.key}">${esc(keyLabel)}</text>`);
    const keyEnd = cursorX + textW(keyLabel, fontSize);

    const valW = textW(value, fontSize);
    let valStart = end - valW;

    if (inlineValueIcons && inlineValueIcons.length > 0) {
      const iconsTotalW = inlineValueIcons.length * 16 + 4;
      let ix = valStart - iconsTotalW;
      inlineValueIcons.forEach((ic) => {
        out.push(renderIcon(ic, ix, y - 10.5, 13, themeName));
        ix += 16;
      });
      valStart = valStart - iconsTotalW - 2;
    }

    const dotStart = keyEnd + 10;
    const dotEnd = valStart - 10;
    if (dotEnd > dotStart + 6) {
      out.push(
        `<line x1="${dotStart.toFixed(1)}" y1="${y - 3.5}" x2="${dotEnd.toFixed(1)}" y2="${y - 3.5}" stroke="${t.dots}" stroke-width="1.5" stroke-dasharray="1.5 5.5"/>`
      );
    }

    out.push(
      `<text x="${end}" y="${y}" text-anchor="end" font-size="${fontSize}" fill="${valueColor || t.text}">${esc(value)}</text>`
    );
  }

  // Prompt header
  const [promptUser, promptHost] = profile.prompt.split('@');
  const promptText = profile.prompt;
  out.push(
    `<text x="${rx}" y="38" font-size="14" font-weight="700"><tspan fill="${t.key}">${esc(promptUser)}</tspan><tspan fill="${t.overlay1}">@</tspan><tspan fill="${t.header}">${esc(promptHost || 'github')}</tspan></text>`
  );
  const promptRuleStart = rx + textW(promptText, 14) + 12;
  out.push(`<line x1="${promptRuleStart.toFixed(1)}" y1="33.5" x2="${rEnd}" y2="33.5" stroke="${t.divider}" stroke-width="1.2"/>`);

  // Profile Info section
  let y = 64;
  for (const field of profile.fields) {
    const val = String(field.value).replace('{{uptime}}', stats.uptime);
    const valColor = field.key === 'Uptime' ? t.green : t.text;
    dottedField({
      x: rx,
      end: rEnd,
      y,
      key: field.key,
      value: val,
      valueColor: valColor,
      inlineValueIcons: field.icons || null,
    });
    y += 21;
  }

  // Tech Stack section (2 rows of 6 icon pills)
  const techHeaderY = 160;
  sectionHeader('Tech Stack', techHeaderY);
  const pillH = 26;
  const pillGap = 8;
  const rowWidth = rEnd - rx; // 618
  const techStartY = techHeaderY + 14;

  profile.techStack.forEach((rowItems, rowIdx) => {
    const py = techStartY + rowIdx * (pillH + 8);
    // Compute natural pill widths, then distribute extra space evenly so every row spans exact width
    const natWidths = rowItems.map((item) => Math.ceil(10 + 14 + 7 + textW(item.label, 11.2) + 10));
    const totalNat = natWidths.reduce((a, b) => a + b, 0) + pillGap * (rowItems.length - 1);
    const extraPerPill = Math.max(0, (rowWidth - totalNat) / rowItems.length);

    let px = rx;
    rowItems.forEach((item, idx) => {
      const pw = idx === rowItems.length - 1 ? rEnd - px : natWidths[idx] + extraPerPill;
      const contentW = 14 + 7 + textW(item.label, 11.2);
      const cx = px + (pw - contentW) / 2;

      out.push(
        `<rect x="${px.toFixed(1)}" y="${py}" width="${pw.toFixed(1)}" height="${pillH}" rx="7" fill="${t.pillBg}"/>`
      );
      out.push(renderIcon(item.icon, cx, py + (pillH - 14) / 2, 14, themeName));
      out.push(
        `<text x="${(cx + 21).toFixed(1)}" y="${py + 17}" font-size="11.2" font-weight="600" fill="${t.text}">${esc(item.label)}</text>`
      );
      px += pw + pillGap;
    });
  });

  // WakaTime section
  const wakaHeaderY = 268;
  const totalLabel = `All-Time: ${waka?.totalText || '—'}`;
  const totalPillW = Math.ceil(12 + 12 + 6 + textW(totalLabel, 11) + 10);
  const totalPillX = rEnd - totalPillW;
  const rightSlot = {
    x: totalPillX,
    svg:
      `<rect x="${totalPillX}" y="${wakaHeaderY - 14}" width="${totalPillW}" height="20" rx="10" fill="${t.pillBg}"/>` +
      renderIcon('clock', totalPillX + 8, wakaHeaderY - 10, 12, themeName, t.peach) +
      `<text x="${totalPillX + 25}" y="${wakaHeaderY - 0.5}" font-size="11" font-weight="600" fill="${t.peach}">${esc(totalLabel)}</text>`,
  };
  sectionHeader('WakaTime', wakaHeaderY, rightSlot);

  const langs = waka?.languages || [];
  const maxPct = Math.max(1, ...langs.map((l) => l.percent || 0));
  const barX = 532;
  const barW = 336;
  const barH = 8;
  let wy = wakaHeaderY + 28;

  langs.forEach((lang) => {
    const { icon, color } = normalizeLangIcon(lang.name, themeName);
    out.push(renderIcon(icon, rx, wy - 11.5, 15, themeName));
    out.push(`<text x="${rx + 23}" y="${wy}" font-size="12" font-weight="600" fill="${t.text}">${esc(lang.name)}</text>`);

    // Track
    out.push(`<rect x="${barX}" y="${wy - 8}" width="${barW}" height="${barH}" rx="4" fill="${t.trackBg}"/>`);
    // Fill scaled relative to top language for clear readability while preserving ratios
    const fillW = Math.max(6, Math.min(barW, (lang.percent / (maxPct * 1.06)) * barW));
    out.push(`<rect x="${barX}" y="${wy - 8}" width="${fillW.toFixed(1)}" height="${barH}" rx="4" fill="${color}"/>`);

    // Hours + Percent
    out.push(`<text x="954" y="${wy}" text-anchor="end" font-size="11.5" fill="${t.text}">${esc(lang.text)}</text>`);
    out.push(
      `<text x="${rEnd}" y="${wy}" text-anchor="end" font-size="11.5" fill="${t.subtext0}">${lang.percent.toFixed(1)}%</text>`
    );
    wy += 23;
  });

  // Subtle weekly summary row
  if (waka?.weekly) {
    const osName = waka.weekly.topOs || 'Linux';
    const osIcon = osName.toLowerCase().includes('mac') ? 'apple' : 'linux';
    const sumY = wy + 2;
    out.push(
      `<text x="${rx}" y="${sumY}" font-size="11" fill="${t.overlay1}">7d: <tspan fill="${t.subtext0}">${esc(waka.weekly.totalText)}</tspan> ·</text>`
    );
    const osIconX = rx + textW(`7d: ${waka.weekly.totalText} ·`, 11) + 4;
    out.push(renderIcon(osIcon, osIconX, sumY - 9.5, 11.5, themeName, t.subtext0));
    out.push(
      `<text x="${(osIconX + 16).toFixed(1)}" y="${sumY}" font-size="11" fill="${t.subtext0}">${esc(osName)} ${waka.weekly.topOsPercent}%</text>`
    );
    const noteText = waka.source === 'live' ? 'live via wakatime' : 'synced via wakatime';
    out.push(`<text x="${rEnd}" y="${sumY}" text-anchor="end" font-size="10.5" fill="${t.overlay0}">${esc(noteText)}</text>`);
  }

  // Contact section (2x2 grid)
  const contactHeaderY = 444;
  sectionHeader('Contact', contactHeaderY);
  const colLeftEnd = 692;
  const colRightX = 720;
  const contactRows = profile.contact || [];
  contactRows.forEach((item, idx) => {
    const row = Math.floor(idx / 2);
    const col = idx % 2;
    dottedField({
      x: col === 0 ? rx : colRightX,
      end: col === 0 ? colLeftEnd : rEnd,
      y: contactHeaderY + 24 + row * 22,
      key: item.key,
      value: item.value,
      valueColor: t.link,
      icon: item.icon,
      fontSize: 12,
    });
  });

  // GitHub Stats section (2x2 grid)
  const statsHeaderY = 520;
  sectionHeader('GitHub Stats', statsHeaderY);
  const ghItems = [
    { key: 'Repos', value: Number(stats.repos).toLocaleString('en-US'), icon: 'repo', color: t.mauve },
    { key: 'Stars', value: Number(stats.stars).toLocaleString('en-US'), icon: 'star', color: t.yellow },
    { key: 'Commits', value: Number(stats.commits).toLocaleString('en-US'), icon: 'commit', color: t.green },
    { key: 'Followers', value: Number(stats.followers).toLocaleString('en-US'), icon: 'users', color: t.blue },
  ];
  let finalY = statsHeaderY;
  ghItems.forEach((item, idx) => {
    const row = Math.floor(idx / 2);
    const col = idx % 2;
    const itemY = statsHeaderY + 24 + row * 22;
    if (itemY > finalY) finalY = itemY;
    dottedField({
      x: col === 0 ? rx : colRightX,
      end: col === 0 ? colLeftEnd : rEnd,
      y: itemY,
      key: item.key,
      value: item.value,
      valueColor: item.color,
      icon: item.icon,
      fontSize: 12,
    });
  });

  if (finalY > H - 14) {
    throw new Error(`Card vertical overflow: finalY=${finalY} > ${H - 14}`);
  }

  out.push(`</svg>\n`);
  return out.join('\n');
}

function buildButton(button, themeName) {
  const t = profile.themes[themeName];
  const W = 344;
  const H = 56;
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">`,
    `<rect x="4" y="1" width="336" height="54" rx="10" fill="${t.pillBg}"/>`,
    `<rect x="17" y="12" width="32" height="32" rx="8" fill="${t.trackBg}"/>`,
    renderIcon(button.icon, 24, 19, 18, themeName),
    `<text x="61" y="26" font-size="13" font-weight="700" fill="${t.text}">${esc(button.title)}</text>`,
    `<text x="61" y="41" font-size="11.5" fill="${t.subtext0}">${esc(button.subtitle)}</text>`,
    renderIcon('arrowUpRight', 310, 21, 14, themeName, t.overlay0),
    `</svg>\n`,
  ];
  return out.join('\n');
}

async function main() {
  const [stats, waka] = await Promise.all([fetchGitHubStats(), fetchWakaTimeStats()]);

  const darkSvg = buildCard('dark', stats, waka);
  const lightSvg = buildCard('light', stats, waka);

  writeFileSync(resolve(ROOT, 'dark_mode.svg'), darkSvg, 'utf8');
  writeFileSync(resolve(ROOT, 'light_mode.svg'), lightSvg, 'utf8');

  const buttons = profile.buttons || [];
  if (buttons.length > 0) {
    const buttonsDir = resolve(ROOT, 'assets/buttons');
    mkdirSync(buttonsDir, { recursive: true });
    for (const btn of buttons) {
      writeFileSync(resolve(buttonsDir, `${btn.id}_dark.svg`), buildButton(btn, 'dark'), 'utf8');
      writeFileSync(resolve(buttonsDir, `${btn.id}_light.svg`), buildButton(btn, 'light'), 'utf8');
    }
    console.log(`[render] wrote ${buttons.length * 2} button SVGs in assets/buttons/`);
  }

  console.log(
    `[render] wrote dark_mode.svg (${Buffer.byteLength(darkSvg).toLocaleString()} B) and light_mode.svg (${Buffer.byteLength(lightSvg).toLocaleString()} B)`
  );
}

main().catch((err) => {
  console.error('[render] failed:', err);
  process.exit(1);
});
