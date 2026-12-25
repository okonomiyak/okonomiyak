// Generates the SVG images and the repository list for the profile README.
// Runs in GitHub Actions; no external services or npm deps.
// Private repos/contributions are included when the token belongs to the user
// (a personal access token); the default Actions token only sees public data.
//
// Usage: GITHUB_TOKEN=... GITHUB_USER=okonomiyak node scripts/generate-stats.mjs [outDir] [readme]
// When a readme path is given, its recent-repos section is rewritten in place.
// Set STATS_MOCK=path/to/data.json to render from saved data without calling the API.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const OUT_DIR = process.argv[2] ?? "generated";
const README = process.argv[3];
const TAGLINE = "私のメイン言語はRustです。";
const USER = process.env.GITHUB_USER;
const TOKEN = process.env.GITHUB_TOKEN;

// One palette per GitHub theme; the README picks the matching file with <picture>.
// Backgrounds stay transparent so the cards blend into the page.
const THEMES = {
  dark: { title: "#70a5fd", label: "#9da7b3", value: "#e6edf3", outline: "#8b949e", other: "#6e7681" },
  light: { title: "#0969da", label: "#59636e", value: "#1f2328", outline: "#8b949e", other: "#8c959f" },
};

const QUERY = `
query($login: String!, $after: String) {
  user(login: $login) {
    name
    login
    contributionsCollection {
      totalCommitContributions
      restrictedContributionsCount
      contributionCalendar { weeks { contributionDays { date contributionCount } } }
    }
    pullRequests { totalCount }
    issues { totalCount }
    repositoriesContributedTo(contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]) { totalCount }
    recentRepos: repositories(first: 10, privacy: PUBLIC, ownerAffiliations: OWNER, isFork: false, orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes { name description url isPrivate isArchived primaryLanguage { name } }
    }
    repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false) {
      pageInfo { hasNextPage endCursor }
      nodes {
        stargazerCount
        languages(first: 100, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name color } }
        }
      }
    }
  }
}`;

async function graphql(variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-stats-generator",
    },
    body: JSON.stringify({ query: QUERY, variables }),
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  if (!json.data.user) throw new Error(`User not found: ${variables.login}`);
  return json.data.user;
}

async function fetchData() {
  let after = null;
  let first;
  const repos = [];
  do {
    const user = await graphql({ login: USER, after });
    first ??= user;
    repos.push(...user.repositories.nodes);
    const { hasNextPage, endCursor } = user.repositories.pageInfo;
    after = hasNextPage ? endCursor : null;
  } while (after);

  const langs = new Map();
  for (const repo of repos) {
    for (const { size, node } of repo.languages.edges) {
      const cur = langs.get(node.name) ?? { name: node.name, color: node.color ?? "#858585", size: 0, repos: 0 };
      cur.size += size;
      cur.repos += 1;
      langs.set(node.name, cur);
    }
  }

  const cc = first.contributionsCollection;
  return {
    name: first.name || first.login,
    stars: repos.reduce((sum, r) => sum + r.stargazerCount, 0),
    commits: cc.totalCommitContributions + cc.restrictedContributionsCount,
    prs: first.pullRequests.totalCount,
    issues: first.issues.totalCount,
    contributedTo: first.repositoriesContributedTo.totalCount,
    languages: [...langs.values()],
    // The first and last weeks are usually partial and would show as false dips.
    weeks: cc.contributionCalendar.weeks
      .filter((w) => w.contributionDays.length === 7)
      .map((w) => ({
        start: w.contributionDays[0].date,
        count: w.contributionDays.reduce((sum, day) => sum + day.contributionCount, 0),
      })),
    // Public repos only: the token can also see private ones, and names are published.
    recentRepos: first.recentRepos.nodes
      .filter((r) => !r.isPrivate && !r.isArchived && r.name !== first.login)
      .slice(0, 5)
      .map((r) => ({ name: r.name, description: r.description, url: r.url, language: r.primaryLanguage?.name })),
  };
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n));

// Both cards share one size so they line up side by side in the README.
const CARD_W = 400;
const CARD_H = 195;
const PAD = 25;

function card(theme, title, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}" role="img" aria-label="${esc(title)}">
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif; }
    .title { font-size: 18px; font-weight: 600; fill: ${theme.title}; }
    .label { font-size: 14px; fill: ${theme.label}; }
    .value { font-size: 14px; font-weight: 600; fill: ${theme.value}; }
    .lang { font-size: 12px; fill: ${theme.label}; }
    .pct { font-size: 12px; font-weight: 600; fill: ${theme.value}; }
    .end { text-anchor: end; }
  </style>
  <rect x="0.5" y="0.5" rx="6" width="${CARD_W - 1}" height="${CARD_H - 1}" fill="none" stroke="${theme.outline}" stroke-opacity="0.4"/>
  <text x="${PAD}" y="36" class="title">${esc(title)}</text>
${body}
</svg>
`;
}

function statsCard(d, theme) {
  const rows = [
    ["Stars earned", d.stars],
    ["Commits (last year)", d.commits],
    ["Pull requests", d.prs],
    ["Issues", d.issues],
    ["Contributed to (last year)", d.contributedTo],
  ];
  const body = rows
    .map(([label, value], i) => {
      const y = 70 + i * 25;
      return `  <text x="${PAD}" y="${y}" class="label">${esc(label)}</text>
  <text x="${CARD_W - PAD}" y="${y}" class="value end">${fmt(value)}</text>`;
    })
    .join("\n");
  return card(theme, `${d.name}'s GitHub Stats`, body);
}

// Top languages plus "Other", so percentages match LANGUAGES.md.
function langsCard(d, theme, slots = 8) {
  const total = d.languages.reduce((s, l) => s + l.score, 0);
  if (total === 0) {
    return card(theme, "Most Used Languages", `  <text x="${PAD}" y="70" class="lang">No language data yet</text>`);
  }
  let shown = d.languages;
  if (shown.length > slots) {
    const rest = shown.slice(slots - 1);
    shown = [
      ...shown.slice(0, slots - 1),
      { name: "Other", color: theme.other, score: rest.reduce((s, l) => s + l.score, 0) },
    ];
  }

  const barWidth = CARD_W - PAD * 2;
  let x = PAD;
  const bar = shown
    .map((l) => {
      const w = (l.score / total) * barWidth;
      const seg = `    <rect x="${x.toFixed(2)}" y="54" width="${w.toFixed(2)}" height="8" fill="${esc(l.color)}"/>`;
      x += w;
      return seg;
    })
    .join("\n");

  const colWidth = 160;
  const legend = shown
    .map((l, i) => {
      const lx = i % 2 === 0 ? PAD : CARD_W - PAD - colWidth;
      const ly = 92 + Math.floor(i / 2) * 26;
      const pct = ((l.score / total) * 100).toFixed(1);
      return `  <circle cx="${lx + 5}" cy="${ly - 4}" r="4.5" fill="${esc(l.color)}" stroke="${theme.outline}"/>
  <text x="${lx + 17}" y="${ly}" class="lang">${esc(l.name)}</text>
  <text x="${lx + colWidth}" y="${ly}" class="pct end">${pct}%</text>`;
    })
    .join("\n");

  const body = `  <clipPath id="bar"><rect x="${PAD}" y="54" width="${barWidth}" height="8" rx="4"/></clipPath>
  <g clip-path="url(#bar)">
${bar}
  </g>
  <rect x="${PAD}" y="54" width="${barWidth}" height="8" rx="4" fill="none" stroke="${theme.outline}" stroke-opacity="0.6"/>
${legend}`;
  return card(theme, "Most Used Languages", body);
}

const WIDE = 820;

function header(d, theme) {
  const h = 170;
  // Each wave repeats every `len` px, so sliding it by one period loops seamlessly.
  const wave = (y, amp, len) => {
    let path = `M0 ${y}`;
    for (let x = 0; x < WIDE + len; x += len) {
      path += ` q${len / 4} ${-amp} ${len / 2} 0 t${len / 2} 0`;
    }
    return `${path} V${h} H0 Z`;
  };
  const greeting = `Hi, I'm ${d.name}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDE}" height="${h}" viewBox="0 0 ${WIDE} ${h}" role="img" aria-label="${esc(`${greeting}. ${TAGLINE}`)}">
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', 'Hiragino Sans', 'Noto Sans CJK JP', Meiryo, sans-serif; text-anchor: middle; }
    .name { font-size: 36px; font-weight: 700; fill: ${theme.title}; }
    .tagline { font-size: 17px; fill: ${theme.label}; }
    .wave { fill: ${theme.title}; }
    .a { animation: slide-a 14s linear infinite; }
    .b { animation: slide-b 9s linear infinite; }
    @keyframes slide-a { to { transform: translateX(-410px); } }
    @keyframes slide-b { to { transform: translateX(-274px); } }
    @media (prefers-reduced-motion: reduce) { .wave { animation: none; } }
  </style>
  <path class="wave a" d="${wave(136, 22, 410)}" fill-opacity="0.18"/>
  <path class="wave b" d="${wave(146, 16, 274)}" fill-opacity="0.3"/>
  <text x="${WIDE / 2}" y="58" class="name">${esc(greeting)}</text>
  <text x="${WIDE / 2}" y="94" class="tagline">${esc(TAGLINE)}</text>
</svg>
`;
}

function activityChart(d, theme) {
  const h = 210;
  const [left, right, top, bottom] = [54, WIDE - PAD, 66, 172];
  const weeks = d.weeks;
  const title = "Contributions per week (last year)";
  const max = Math.max(0, ...weeks.map((w) => w.count));
  let body;
  if (weeks.length < 2 || max === 0) {
    body = `  <text x="${PAD}" y="70" class="axis">No activity yet</text>`;
  } else {
    // Round the axis up to an even 1/2/4/5/6/8/10 x 10^n so the midpoint is clean.
    const mag = 10 ** Math.floor(Math.log10(max));
    const ceil = Math.max(2, [1, 2, 4, 5, 6, 8, 10].map((m) => m * mag).find((v) => v >= max));
    const px = (i) => left + (i / (weeks.length - 1)) * (right - left);
    const py = (v) => bottom - (v / ceil) * (bottom - top);
    const points = weeks.map((w, i) => `${px(i).toFixed(1)} ${py(w.count).toFixed(1)}`);
    const grid = [0, ceil / 2, ceil]
      .map(
        (v) => `  <line x1="${left}" x2="${right}" y1="${py(v)}" y2="${py(v)}" stroke="${theme.outline}" stroke-opacity="${v === 0 ? 0.6 : 0.2}"/>
  <text x="${left - 8}" y="${py(v) + 4}" class="axis end">${fmt(v)}</text>`,
      )
      .join("\n");
    const month = (w) => new Date(`${w.start}T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    const months = weeks
      .map((w, i) =>
        i > 0 && i < weeks.length - 1 && month(w) !== month(weeks[i - 1])
          ? `  <text x="${px(i).toFixed(1)}" y="${bottom + 20}" class="axis mid">${month(w)}</text>`
          : "",
      )
      .filter(Boolean)
      .join("\n");
    const peak = weeks.findIndex((w) => w.count === max);
    const peakX = Math.min(Math.max(px(peak), left + 14), right - 14);
    body = `${grid}
${months}
  <path d="M${left} ${bottom} L${points.join(" L")} L${right} ${bottom} Z" fill="${theme.title}" fill-opacity="0.12"/>
  <path d="M${points.join(" L")}" fill="none" stroke="${theme.title}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
  <circle cx="${px(peak).toFixed(1)}" cy="${py(max).toFixed(1)}" r="4" fill="${theme.title}"/>
  <text x="${peakX.toFixed(1)}" y="${(py(max) - 9).toFixed(1)}" class="peak mid">${fmt(max)}</text>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDE}" height="${h}" viewBox="0 0 ${WIDE} ${h}" role="img" aria-label="${esc(`${title}, peak ${max}`)}">
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif; }
    .title { font-size: 18px; font-weight: 600; fill: ${theme.title}; }
    .axis { font-size: 12px; fill: ${theme.label}; }
    .peak { font-size: 13px; font-weight: 600; fill: ${theme.value}; }
    .mid { text-anchor: middle; }
    .end { text-anchor: end; }
  </style>
  <rect x="0.5" y="0.5" rx="6" width="${WIDE - 1}" height="${h - 1}" fill="none" stroke="${theme.outline}" stroke-opacity="0.4"/>
  <text x="${PAD}" y="36" class="title">${title}</text>
${body}
</svg>
`;
}

function recentReposMarkdown(d) {
  if (d.recentRepos.length === 0) return "まだ公開リポジトリがありません。";
  const cell = (s) => esc(s ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|");
  return [
    "| リポジトリ | 説明 | 言語 |",
    "|---|---|---|",
    ...d.recentRepos.map((r) => `| [${cell(r.name)}](${r.url}) | ${cell(r.description)} | ${cell(r.language)} |`),
  ].join("\n");
}

async function updateReadme(path, d) {
  const [start, end] = ["<!-- recent-repos:start -->", "<!-- recent-repos:end -->"];
  const text = await readFile(path, "utf8");
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (i === -1 || j < i) {
    console.warn(`${path}: recent-repos markers not found, leaving it as is`);
    return;
  }
  await writeFile(path, `${text.slice(0, i + start.length)}\n${recentReposMarkdown(d)}\n${text.slice(j)}`);
}

const fmtBytes = (n) => {
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
};

// Full list of every language, unlike the card which only shows the top few.
function languagesMarkdown(d) {
  const total = d.languages.reduce((s, l) => s + l.score, 0);
  const lines = [
    `# ${d.name} が使っている言語`,
    "",
    "自分が所有するリポジトリ（フォークを除く）から集計しています。",
    "割合は「コード量」と「その言語を使ったリポジトリ数」を半々に加味した値です（√コード量 × √リポジトリ数）。",
    "`.github/workflows/stats.yml` で自動更新されます。",
    "",
  ];
  if (total === 0) return [...lines, "まだ言語データがありません。", ""].join("\n");
  lines.push(
    `全 ${d.languages.length} 言語`,
    "",
    "| # | 言語 | 割合 | コード量 | リポジトリ数 |",
    "|--:|---|--:|--:|--:|",
    ...d.languages.map(
      (l, i) =>
        `| ${i + 1} | ${l.name.replace(/\|/g, "\\|")} | ${((l.score / total) * 100).toFixed(2)}% | ${fmtBytes(l.size)} | ${l.repos ?? "-"} |`,
    ),
    "",
  );
  return lines.join("\n");
}

// Rank languages by sqrt(bytes) * sqrt(repo count), as github-readme-stats does
// with size_weight=0.5 & count_weight=0.5, so one huge repo can't dominate.
function weighLanguages(langs) {
  return langs
    .map((l) => ({ ...l, score: Math.sqrt(l.size) * Math.sqrt(l.repos ?? 1) }))
    .sort((a, b) => b.score - a.score);
}

async function main() {
  let data;
  if (process.env.STATS_MOCK) {
    data = JSON.parse(await readFile(process.env.STATS_MOCK, "utf8"));
  } else {
    if (!USER || !TOKEN) throw new Error("GITHUB_USER and GITHUB_TOKEN must be set");
    data = await fetchData();
  }
  data.languages = weighLanguages(data.languages);
  await mkdir(OUT_DIR, { recursive: true });
  for (const [mode, theme] of Object.entries(THEMES)) {
    await writeFile(join(OUT_DIR, `header-${mode}.svg`), header(data, theme));
    await writeFile(join(OUT_DIR, `activity-${mode}.svg`), activityChart(data, theme));
    await writeFile(join(OUT_DIR, `stats-${mode}.svg`), statsCard(data, theme));
    await writeFile(join(OUT_DIR, `top-langs-${mode}.svg`), langsCard(data, theme));
  }
  await writeFile(join(OUT_DIR, "LANGUAGES.md"), languagesMarkdown(data));
  if (README) await updateReadme(README, data);
  console.log(`Wrote the images and LANGUAGES.md to ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
