'use strict';
// Dependabot alerts for your `alertRepos`: list them, notify about new critical/high ones (check, called by each
// pass, real work once per alertsEvery), and fix-vulns: one ready-for-review PR per repo for the alerts Dependabot
// has no PR for, keeping only upgrades that don't break the build.
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib');
const { log, run } = L;

const SEEN = path.join(L.HOME, 'alerts-seen.txt');   // owner/repo#number
const LAST = path.join(L.HOME, 'alerts-last');       // epoch seconds of the last check
const SEV = { critical: 0, high: 1, medium: 2, low: 3 };
let retryAt = 0;   // after a check where every repo failed: not before this (ms)

async function open(repos = L.config().alertRepos) {   // -> {rows, failed}; one repo failing doesn't stop the rest
  const rows = [], failed = [];
  for (const repo of repos) {
    try {
      for (const a of await L.ghList(`repos/${repo}/dependabot/alerts?state=open&per_page=100`)) {
        rows.push({ repo, number: a.number, sev: a.security_advisory.severity, pkg: a.dependency.package.name,
          manifest: a.dependency.manifest_path, range: a.security_vulnerability.vulnerable_version_range,
          patched: a.security_vulnerability.first_patched_version?.identifier || 'none', summary: a.security_advisory.summary, url: a.html_url });
      }
    } catch (e) { failed.push(`${repo}: ${e.message}`); }
  }
  return { rows, failed };
}

async function check() {
  const c = L.config();
  if (!c.alertRepos.length) return;
  const last = +(L.lines(LAST)[0] || 0);
  if (Date.now() / 1000 - last < c.alertsEvery || Date.now() < retryAt) return;
  const { rows, failed } = await open(c.alertRepos);
  failed.forEach(f => log('alerts', `couldn't check ${f}`));
  if (failed.length === c.alertRepos.length) { retryAt = Date.now() + 3600e3; return; }   // GitHub trouble: try again in an hour
  const seenList = L.lines(SEEN), seen = new Set(seenList);
  for (const repo of c.alertRepos) {
    const mine = rows.filter(r => r.repo === repo);
    if (!seenList.some(l => l.startsWith(`${repo}#`))) {   // a repo's first check: one summary; what's open now counts as seen
      const counts = {};
      mine.forEach(r => { counts[r.sev] = (counts[r.sev] || 0) + 1; });
      const sev = Object.entries(counts).sort((a, b) => SEV[a[0]] - SEV[b[0]]).map(([s, k]) => `${k} ${s}`).join(', ');
      if (sev) L.notify(`🔒 ${repo.split('/')[1]}: open Dependabot alerts (${sev})`, `https://github.com/${repo}/security/dependabot`);
      continue;
    }
    for (const r of mine) {   // afterwards: one notification per NEW critical/high alert
      if (seen.has(`${r.repo}#${r.number}`) || !(r.sev === 'critical' || r.sev === 'high')) continue;
      L.notify(`🔒 ${r.repo.split('/')[1]}: ${r.sev.toUpperCase()} · ${r.pkg}: ${r.summary}`, r.url);
      log('alerts', `new ${r.sev} Dependabot alert ${r.repo}#${r.number} (${r.pkg}): ${r.summary}`);
    }
  }
  const all = [...new Set([...seenList, ...rows.map(r => `${r.repo}#${r.number}`)])].sort();
  fs.writeFileSync(SEEN, all.join('\n') + '\n');
  fs.writeFileSync(LAST, `${Math.floor(Date.now() / 1000)}\n`);
  log('alerts', `checked Dependabot alerts (${rows.length} open)`);
}

async function fixRepo(repo, dry) {
  const name = repo.split('/')[1], tag = `fix:${name}`;
  const lockf = path.join(L.WORK, `${name}.fixing`);   // not .pid: status tells it apart from review locks
  if (!dry && !L.lock(lockf)) return log(tag, 'already fixing, skipped');
  try {
    const existing = (await L.ghJson(['pr', 'list', '-R', repo, '--state', 'open', '--author', '@me', '--limit', '100', '--json', 'headRefName,url']))
      .find(p => p.headRefName.startsWith('pineapple/fix-vulnerabilities'));
    if (existing) {
      log(tag, `a Pineapple fix PR is already open: ${existing.url}`);
      if (!dry) L.notify(`🔧 ${name}: a fix PR is already open`, existing.url);
      return;
    }
    // Open alerts minus those Dependabot already has an open PR for.
    const [o, r] = repo.split('/');
    const covered = new Set((await L.gql(`query($o: String!, $r: String!) { repository(owner: $o, name: $r) {
      vulnerabilityAlerts(states: OPEN, first: 100) { nodes { number dependabotUpdate { pullRequest { state } } } } } }`, { o, r }))
      .repository.vulnerabilityAlerts.nodes.filter(a => a.dependabotUpdate?.pullRequest?.state === 'OPEN').map(a => a.number));
    const { rows, failed } = await open([repo]);
    if (failed.length) throw new Error(failed[0]);
    const todo = rows.filter(a => !covered.has(a.number)), n = todo.length;
    if (!n) { log(tag, 'nothing to fix'); if (!dry) L.notify(`🔧 ${name}: no vulnerabilities to fix`); return; }
    if (dry) return log(tag, `would fix ${n} alert(s):\n${todo.map(a => `  #${a.number} ${a.sev} ${a.pkg} -> ${a.patched}`).join('\n')}`);

    L.notify(`🔧 Fixing ${n} vulnerabilities in ${name}…`, `https://github.com/${repo}/security/dependabot`);
    log(tag, `fixing ${n} alert(s)`);
    const wt = path.join(L.WORK, `fix-${name}`);
    // Title + body go in temp: Codex's sandbox can write there, but not next to the worktree.
    const tmp = path.join(os.tmpdir(), `pineapple-fix-${name}`), title = `${tmp}.title`, body = `${tmp}.body.md`;
    for (const f of [title, body]) fs.rmSync(f, { force: true });   // never a stale one from an earlier run
    const base = (await L.gh(['repo', 'view', repo, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'])).trim();
    const dir = await L.clone(repo, [base]);
    const branch = `pineapple/fix-vulnerabilities-${L.stamp().replace(/[-:]/g, '').replace(' ', '-').slice(0, 13)}`;
    // --no-track: the new branch must not have main as its upstream.
    await L.worktree(dir, wt, ['--no-track', '-b', branch, wt, `origin/${base}`]);

    const list = todo.map(a => [a.number, a.sev, a.pkg, a.manifest, a.range, a.patched, a.summary, a.url].join('\t')).join('\n');
    const prompt = `You are fixing security vulnerabilities in ${repo}. This worktree is a fresh branch (${branch}) off origin/${base}. Unattended run: don't ask for confirmation. Committing on this branch is pre-approved by me.

Open Dependabot alerts that have no Dependabot PR (tab-separated: number, severity, package, manifest, vulnerable range, first patched version, summary, url):
${list}

Goal: upgrade as many of these packages as possible to a non-vulnerable version WITHOUT BREAKING THE BUILD. Only dependency manifests and lockfiles may change (package.json, yarn.lock, package-lock.json, ...). Never edit source code to make an upgrade work.

1. Use the package manager the lockfile implies (yarn.lock: yarn, with the repo's yarn version; package-lock.json: npm) and the Node version from .nvmrc / .node-version / engines if present (use nvm, fnm or volta if one is installed).
2. Baseline: install dependencies, then run the repo's checks from package.json: build, type-check, lint and unit tests, where they exist (JS/TS level only, no native iOS/Android builds). Note which pass. If the build fails on the untouched branch, stop: change nothing, write nothing, and end with FIXED: 0 of ${n}.
3. Fix one package at a time. Prefer upgrading the direct dependency that pulls in the vulnerable version; otherwise pin the patched version with yarn "resolutions" or npm "overrides", as narrowly as possible. Reinstall so the lockfile updates, then rerun every check that passed at baseline. If any of them now fails, revert that package's change completely and record it as not fixed, with the failing command and error.
4. At the end, make sure the final state installs cleanly and every baseline-passing check still passes. Commit the kept changes on this branch (follow the repo's commit message style; no Co-Authored-By or other trailers). Do NOT push and do NOT open a PR; that is done for you.
5. Write the PR title (one line, in the repo's PR title style) to ${title} and the PR description (markdown) to ${body}: a table of fixed alerts (alert link, package, old -> new version, how), a table of alerts not fixed with the reason, and the checks you ran with their results. No AI attribution or footer.
6. The last line of your reply must be exactly: FIXED: <number of alerts fixed> of ${n}`;

    const { code, out } = await L.ai(prompt, { cwd: wt });
    log(tag, out.trim().split('\n').slice(-5).join('\n'));
    const fixed = +(/^FIXED: (\d+) of \d+$/.exec(out.trim().split('\n').pop().trim()) || [])[1] || 0;
    if (code !== 0) {
      L.notify(`🔧 ${name}: the fix run failed (see ${L.tilde(L.LOG)})`, `https://github.com/${repo}/security/dependabot`);
      return log(tag, `AI run failed (exit ${code}); worktree kept at ${wt}`);
    }
    const nonEmpty = f => { try { return fs.statSync(f).size > 0; } catch { return false; } };
    const onBranch = (await run('git', ['-C', wt, 'rev-parse', '--abbrev-ref', 'HEAD'])).out.trim() === branch;
    const commits = (await run('git', ['-C', wt, 'log', '--oneline', `origin/${base}..HEAD`])).out.trim();
    if (fixed > 0 && onBranch && commits && nonEmpty(title) && nonEmpty(body)) {
      const push = await run('git', ['-C', wt, 'push', '-q', '-u', 'origin', branch]);
      const pr = push.code ? push : await run('gh', ['pr', 'create', '-R', repo, '--base', base, '--head', branch,
        '--title', fs.readFileSync(title, 'utf8').trim().split('\n')[0], '--body-file', body]);
      if (pr.code) {
        L.notify(`🔧 ${name}: fixes committed but push/PR failed (see log)`, `https://github.com/${repo}`);
        return log(tag, `push or PR creation failed: ${pr.err.trim()}; worktree kept at ${wt}`);
      }
      L.notify(`🔧 ${name}: PR opened, fixed ${fixed} of ${n}`, pr.out.trim()); log(tag, `PR opened: ${pr.out.trim()}`);
    } else {
      L.notify(`🔧 ${name}: nothing could be fixed without breaking the build`, `https://github.com/${repo}/security/dependabot`);
      log(tag, `no PR: fixed=${fixed}`);
    }
    await L.dropWorktree(dir, wt, branch);   // pushed, or nothing to keep
    for (const f of [title, body]) fs.rmSync(f, { force: true });
    log(tag, 'done');
  } catch (e) {
    log(tag, `failed: ${e.message}`);
  } finally {
    if (!dry) L.unlock(lockf);
  }
}

const fix = (repos, dry = false) => Promise.all(repos.map(r => fixRepo(r, dry)));

module.exports = { open, check, fix, SEV };
