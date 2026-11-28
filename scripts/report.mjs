#!/usr/bin/env node
// GitHub 활동 리포트를 Markdown 파일로 내보낸다. 의존성 없음 (Node 18+).
//
//   node scripts/report.mjs                        # 최근 30일
//   node scripts/report.mjs --from 2026-11-01 --to 2026-11-30
//   node scripts/report.mjs --days 7 --out weekly.md
//
// GITHUB_TOKEN(또는 GH_TOKEN)이 있으면 사용한다. 없어도 공개 데이터로 동작하지만 호출 한도가 낮다.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`사용법: node scripts/report.mjs [옵션]

  --user <name>   GitHub 사용자 (기본: iinow)
  --from <날짜>   시작일 YYYY-MM-DD
  --to <날짜>     종료일 YYYY-MM-DD (기본: 오늘)
  --days <n>      --from 이 없을 때 종료일 기준 며칠 전부터 (기본: 30)
  --out <경로>    출력 파일 (기본: reports/report-<from>_<to>.md)
  --stdout        파일 대신 표준 출력으로`);
  process.exit(0);
}

const user = args.user ?? 'iinow';
const to = args.to ?? isoDate(new Date());
const from = args.from ?? isoDate(addDays(new Date(`${to}T00:00:00Z`), -(Number(args.days ?? 30) - 1)));
for (const [name, value] of [['from', from], ['to', to]]) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    fail(`--${name} 은 YYYY-MM-DD 형식이어야 합니다: ${value}`);
  }
}
if (from > to) fail(`--from(${from}) 이 --to(${to}) 보다 늦습니다.`);

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const range = `${from}..${to}`;

const [commits, prs, issues, repos] = await Promise.all([
  search('commits', `author:${user} author-date:${range}`, 'author-date'),
  search('issues', `author:${user} type:pr created:${range}`, 'created'),
  search('issues', `author:${user} type:issue created:${range}`, 'created'),
  activeRepos(),
]);

const markdown = render();
if (args.stdout) {
  process.stdout.write(markdown);
} else {
  const out = args.out ?? `reports/report-${from}_${to}.md`;
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, markdown, 'utf8');
  console.log(`리포트 생성: ${out}`);
}

// ---------------------------------------------------------------- 수집

async function api(path) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-activity-report',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    const hint = res.status === 403 || res.status === 429
      ? ' (호출 한도 초과일 수 있습니다. GITHUB_TOKEN 을 설정해 보세요.)' : '';
    fail(`GitHub API ${res.status} ${path}${hint}\n${body.slice(0, 300)}`);
  }
  return res.json();
}

// 검색 API는 최대 1000건까지만 돌려준다.
async function search(kind, query, sort) {
  const items = [];
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const data = await api(
      `/search/${kind}?q=${encodeURIComponent(query)}&sort=${sort}&order=desc&per_page=100&page=${page}`,
    );
    total = data.total_count;
    items.push(...data.items);
    if (data.items.length < 100 || items.length >= total) break;
  }
  return { total, items };
}

async function activeRepos() {
  const result = [];
  for (let page = 1; page <= 10; page++) {
    const data = await api(`/users/${user}/repos?sort=pushed&direction=desc&per_page=100&page=${page}`);
    for (const repo of data) {
      const pushed = (repo.pushed_at ?? '').slice(0, 10);
      if (pushed < from) return result; // pushed 내림차순이므로 여기서 끝
      if (pushed <= to) result.push(repo);
    }
    if (data.length < 100) break;
  }
  return result;
}

// ---------------------------------------------------------------- 렌더링

function render() {
  const byRepo = new Map();
  for (const c of commits.items) {
    const name = c.repository.full_name;
    if (!byRepo.has(name)) byRepo.set(name, []);
    byRepo.get(name).push(c);
  }
  const repoGroups = [...byRepo.entries()].sort((a, b) => b[1].length - a[1].length);

  const merged = prs.items.filter((p) => p.pull_request?.merged_at).length;
  const langs = new Map();
  for (const r of repos) if (r.language) langs.set(r.language, (langs.get(r.language) ?? 0) + 1);

  const lines = [];
  lines.push(`# GitHub 활동 리포트 — ${user}`, '');
  lines.push(`- 기간: ${from} ~ ${to}`);
  lines.push(`- 생성: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  if (!token) lines.push('- 범위: 공개 데이터만 (토큰 없이 생성)');
  lines.push('');

  lines.push('## 요약', '');
  lines.push('| 항목 | 수 |', '| --- | ---: |');
  lines.push(`| 커밋 | ${commits.total} |`);
  lines.push(`| 커밋한 저장소 | ${repoGroups.length} |`);
  lines.push(`| 연 PR | ${prs.total} (머지 ${merged}) |`);
  lines.push(`| 연 이슈 | ${issues.total} |`);
  lines.push(`| 푸시가 있었던 내 저장소 | ${repos.length} |`);
  lines.push('');
  if (commits.total > commits.items.length) {
    lines.push(`> 커밋은 검색 API 한도 때문에 최근 ${commits.items.length}건만 아래에 나열했습니다.`, '');
  }

  lines.push('## 저장소별 커밋', '');
  if (repoGroups.length === 0) lines.push('해당 기간에 커밋이 없습니다.', '');
  for (const [name, list] of repoGroups) {
    lines.push(`### [${name}](https://github.com/${name}) — ${list.length}건`, '');
    for (const c of list) {
      const date = c.commit.author.date.slice(0, 10);
      const title = cell(c.commit.message.split('\n')[0]);
      lines.push(`- ${date} [\`${c.sha.slice(0, 7)}\`](${c.html_url}) ${title}`);
    }
    lines.push('');
  }

  lines.push('## Pull Request', '');
  lines.push(...issueTable(prs.items, (p) => (p.pull_request?.merged_at ? '머지' : p.state === 'open' ? '열림' : '닫힘')));

  lines.push('## 이슈', '');
  lines.push(...issueTable(issues.items, (i) => (i.state === 'open' ? '열림' : '닫힘')));

  lines.push('## 활동한 내 저장소', '');
  if (repos.length === 0) {
    lines.push('해당 기간에 푸시된 저장소가 없습니다.', '');
  } else {
    lines.push('| 저장소 | 언어 | ⭐ | 마지막 푸시 | 설명 |', '| --- | --- | ---: | --- | --- |');
    for (const r of repos) {
      lines.push(
        `| [${r.name}](${r.html_url}) | ${r.language ?? '-'} | ${r.stargazers_count} | ${r.pushed_at.slice(0, 10)} | ${cell(r.description ?? '')} |`,
      );
    }
    lines.push('');
    if (langs.size > 0) {
      const summary = [...langs.entries()].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(' · ');
      lines.push(`주 언어 분포: ${summary}`, '');
    }
  }

  return lines.join('\n');
}

function issueTable(items, status) {
  if (items.length === 0) return ['해당 기간에 없습니다.', ''];
  const rows = ['| 날짜 | 저장소 | 제목 | 상태 |', '| --- | --- | --- | --- |'];
  for (const it of items) {
    const repo = it.repository_url.split('/repos/')[1];
    rows.push(`| ${it.created_at.slice(0, 10)} | ${repo} | [${cell(it.title)}](${it.html_url}) | ${status(it)} |`);
  }
  rows.push('');
  return rows;
}

// ---------------------------------------------------------------- 유틸

function cell(text) {
  return text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(d, n) {
  return new Date(d.getTime() + n * 86_400_000);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--stdout') out.stdout = true;
    else if (a.startsWith('--') && i + 1 < argv.length) out[a.slice(2)] = argv[++i];
    else fail(`알 수 없는 인자: ${a}`);
  }
  return out;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
