#!/usr/bin/env node
'use strict';
if (+process.versions.node.split('.')[0] < 18) { console.error(`🍍 Pineapple needs Node 18 or newer; this is ${process.version}`); process.exit(1); }
// Pineapple: reviews GitHub PRs for you with Claude Code or Codex. `pineapple help` lists the commands.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const L = require('./lib');
const alerts = require('./alerts');
const review = require('./review');

const DAEMON = path.join(L.HOME, 'pineapple.pid');
const running = () => L.readPid(DAEMON);
const say = (...a) => console.log(...a);
const fail = msg => { console.log(msg); process.exitCode = 1; };
const label = c => c.engine === 'codex' ? `codex · model: ${c.codexModel} · effort: ${c.codexEffort}` : `claude · model: ${c.model} · effort: ${c.effort}`;
const short = r => r.split('/')[1] || r;

const FEATURES = {
  approve: 'approve PRs you were asked to review when the review is clean',
  address: 'fix review comments on your own PRs and push the fixes',
  own: 'review your own PRs once and post the findings inline',
};
const HINTS = {
  git: { darwin: 'xcode-select --install', win32: 'winget install Git.Git', linux: 'sudo apt install git' },
  gh: { darwin: 'brew install gh', win32: 'winget install GitHub.cli', linux: 'see https://cli.github.com' },
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
};
const hint = t => typeof HINTS[t] === 'string' ? HINTS[t] : HINTS[t][process.platform] || HINTS[t].linux;

function settings(c) {   // what Pineapple watches and does, for status / awake / setup
  return [
    `   engine: ${label(c)} · ${L.keys()[c.engine] ? `API key …${L.keys()[c.engine].slice(-4)}` : 'personal account'}`,
    `   watching: ${c.orgs.length ? c.orgs.join(', ') : 'any repo you can see'}` +
      `${c.repos.length ? ` · reviewing: ${c.repos.join(' ')}` : ''}${c.ignore.length ? ` · ignoring: ${c.ignore.join(' ')}` : ''}`,
    `   features: ${Object.keys(FEATURES).map(f => `${f} ${c[f] ? 'on' : 'off'}`).join(' · ')}`,
    `   checks for PRs every ${L.human(c.checkEvery)} when idle` +
      (c.alertRepos.length ? ` · security alerts every ${L.human(c.alertsEvery)} (${c.alertRepos.map(short).join(' ')})` : ''),
  ];
}

async function preflight(c) {   // what's missing before Pineapple can run
  const p = [];
  if (!L.has('git')) p.push(`git isn't installed: ${hint('git')}`);
  if (!L.has('gh')) p.push(`GitHub CLI (gh) isn't installed: ${hint('gh')}`);
  else if ((await L.run('gh', ['api', 'user', '-q', '.login'])).code) p.push("gh isn't logged in: gh auth login");
  const other = c.engine === 'codex' ? 'claude' : 'codex';
  if (!L.has(c.engine)) p.push(`${c.engine} isn't installed: ${hint(c.engine)}${L.has(other) ? ` (or use ${other}: pineapple engine ${other})` : ''}`);
  return p;
}

// ---------- AI engine choices ----------
let codexModels;   // your Codex CLI's models, asked once per command
const catalog = () => codexModels || (codexModels = L.run('codex', ['debug', 'models']).then(r => {
  try { const j = JSON.parse(r.out); return Array.isArray(j) ? j : j.models || []; } catch { return []; }
}));
const models = async engine => engine === 'codex'
  ? (await catalog()).filter(m => m.visibility !== 'hide').map(m => m.slug) : ['opus', 'sonnet', 'haiku', 'fable'];
const efforts = async (engine, model) => engine === 'codex'
  ? ((await catalog()).find(m => m.slug === model)?.supported_reasoning_levels || []).map(l => l.effort) : ['low', 'medium', 'high', 'xhigh', 'max'];
async function checkModel(engine, m) {
  if (engine !== 'codex') return /^(opus|sonnet|haiku|fable|claude-.+)$/.test(m) ? '' : `unknown claude model '${m}': use opus, sonnet, haiku, fable, or a full claude-… id`;
  const cat = await catalog();
  return !cat.length || cat.some(x => x.slug === m) ? '' : `unknown codex model '${m}': use one of ${(await models('codex')).join(', ')}`;
}
async function checkEffort(engine, model, e) {
  const ok = await efforts(engine, model);
  return !ok.length || ok.includes(e) ? '' : `effort '${e}' isn't available for ${model}: use ${ok.join(' ')}`;
}

// ---------- logins: your personal account (default) or an API key used only by Pineapple ----------
const NAMES = { claude: 'Claude Code', codex: 'Codex' };
const loggedIn = async e => (e === 'codex' && !!process.env.CODEX_API_KEY) ||   // codex counts that key, its login status doesn't
  !(await L.run(e, e === 'claude' ? ['auth', 'status'] : ['login', 'status'])).code;
async function loginLabel(e) {
  const k = L.keys()[e];
  if (k) return `API key …${k.slice(-4)} (used only by Pineapple)`;
  return await loggedIn(e) ? 'personal account' : `personal account, but not logged in: pineapple login ${e}`;
}
async function checkKey(e, key) {   // one tiny request with the key; -> '' if it works, else why not
  const c = L.config(), opts = { input: 'Reply with OK', env: L.keyEnv(e, key), cwd: os.tmpdir() };
  const r = e === 'claude' ? await L.run('claude', ['-p', '--model', c.model, '--effort', 'low'], opts)
    : await L.run('codex', ['exec', '--skip-git-repo-check', '-m', c.codexModel, '-'], opts);
  if (!r.code) return '';
  const lines = `${r.out}\n${r.err}`.split('\n').map(l => l.trim()).filter(Boolean);
  const line = lines.find(l => /api key|401|unauthori|invalid/i.test(l)) || lines.pop() || `exit ${r.code}`;
  return (/(incorrect api key[^.]*|invalid api key[^·]*)/i.exec(line)?.[1] || line).trim().slice(0, 200);
}
function hidden(q) {   // read a line without showing it on screen (for API keys)
  return new Promise(resolve => {
    const stdin = process.stdin; let s = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');   // hidden first, so even an instant paste never shows
    process.stdout.write(q);
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\u0003') { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }   // Ctrl-C
        if (ch === '\r' || ch === '\n') { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); process.stdout.write('\n'); return resolve(s); }
        s = ch === '\u007f' || ch === '\b' ? s.slice(0, -1) : s + ch;
      }
    };
    stdin.on('data', onData);
  });
}
const readStdin = () => new Promise(r => { let s = ''; process.stdin.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => r(s)); });

let rl, answers, ended;   // one reader for all questions, so answers typed (or pasted) ahead aren't lost
async function question(q) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    answers = rl[Symbol.asyncIterator](); ended = false;
    rl.on('close', () => { ended = true; });   // Ctrl-D / end of input: queued answers still count, then defaults
  }
  if (ended) process.stdout.write(q); else { rl.setPrompt(q); rl.prompt(); }
  const { value, done } = await answers.next();
  return done ? '' : String(value).trim();
}
const doneAsking = () => { if (rl) rl.close(); rl = null; };
const tty = () => process.stdin.isTTY && process.stdout.isTTY;
async function pick(cmd, cur, choices) {   // a numbered menu in a terminal, else just the list
  if (!tty() || !choices.length) return say(`   choose: ${choices.join(', ')}   →  pineapple ${cmd} <choice>`);
  choices.forEach((x, i) => say(`  ${i + 1}) ${x}`));
  const x = choices[+(await question(`Pick a number (Enter keeps ${cur}): `)) - 1];
  doneAsking();
  return x ? main([cmd, x]) : say(`🍍 kept ${cur}`);
}

// ---------- PR references ----------
function parseRef(s) {   // a PR link, [owner/]repo#n, [owner/]repo n, repo-n or n repo -> {owner, repo, n}
  s = s.trim();
  let m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(s);
  if (m) return { owner: m[1], repo: m[2], n: +m[3] };
  if ((m = /^(?:([\w.-]+)\/)?([\w.-]+)(?:#|\s+)(\d+)$/.exec(s))) return { owner: m[1], repo: m[2], n: +m[3] };
  if ((m = /^(?:([\w.-]+)\/)?([A-Za-z][\w.-]*)-(\d+)$/.exec(s))) return { owner: m[1], repo: m[2], n: +m[3] };
  if ((m = /^(\d+)\s+(?:([\w.-]+)\/)?([A-Za-z][\w.-]*)$/.exec(s))) return { owner: m[2], repo: m[3], n: +m[1] };
  return null;
}
async function resolveRepo(name, orgs = L.config().orgs) {   // repo or owner/repo -> owner/repo that exists (bare names: your orgs, then you)
  if (name.includes('/')) return (await L.run('gh', ['repo', 'view', name, '--json', 'name'])).code ? null : name;
  for (const o of [...orgs, await L.login()]) if (!(await L.run('gh', ['repo', 'view', `${o}/${name}`, '--json', 'name'])).code) return `${o}/${name}`;
  return null;
}
async function prUrl(words) {
  const ref = parseRef(words.join(' '));
  const repo = ref && await resolveRepo(ref.owner ? `${ref.owner}/${ref.repo}` : ref.repo);
  return repo ? `https://github.com/${repo}/pull/${ref.n}` : null;
}
const splitUrl = url => { const [, R, N] = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url); return { R, N: +N, tag: `${short(R)}#${N}` }; };

// ---------- lists: org, repos, repo-ignore, folders, alerts repos ----------
const LISTS = {
  orgs: v => v.length ? `watching: ${v.join(', ')}` : 'watching: any repo you can see (no org filter)',
  repos: v => v.length ? `reviewing: ${v.join(' ')} (your own PRs: any watched repo)` : 'reviewing: every watched repo',
  ignore: v => v.length ? `ignoring: ${v.join(' ')}` : 'ignoring: nothing',
  folders: v => v.length ? `your code folders: ${v.join(', ')}` : "your code folders: none (only today's Claude Code sessions count as you being on a branch)",
  alertRepos: v => v.length ? `security alerts for: ${v.join(' ')}` : 'security alerts: no repos yet',
};
async function validate(key, items, orgs) {   // -> [cleaned items, problems]; orgs: for bare repo names (default: saved)
  const out = [], bad = [];
  for (const i of items) {
    if (key === 'orgs') { (await L.run('gh', ['api', `users/${i}`, '-q', '.login'])).code ? bad.push(`no GitHub org or user '${i}'`) : out.push(i); }
    else if (key === 'folders') { const p = L.untilde(i); fs.existsSync(p) ? out.push(L.tilde(p)) : bad.push(`no folder ${i}`); }
    else if (key === 'alertRepos') {
      const r = await resolveRepo(i, orgs);
      if (!r) { bad.push(`can't find repo '${i}'`); continue; }
      const archived = (await L.run('gh', ['repo', 'view', r, '--json', 'isArchived', '-q', '.isArchived'])).out.trim() === 'true';
      archived ? bad.push(`${r} is archived (GitHub has no alerts for archived repos)`) : out.push(r);
    } else out.push(i);
  }
  return [out, bad];
}
async function editList(key, cmd, words) {
  const c = L.config();
  let [verb, ...items] = words;
  if (!['add', 'remove', 'rm', 'set', 'clear'].includes(verb)) { items = words; verb = items.length ? 'add' : 'show'; }
  if (key !== 'folders') items = items.flatMap(i => i.split(',')).map(i => i.trim()).filter(Boolean);
  if (!items.length && !['show', 'clear'].includes(verb)) return fail(`usage: pineapple ${cmd} [add|remove|set|clear] <…>`);
  if (['add', 'set'].includes(verb)) {
    const [ok, bad] = await validate(key, items);
    bad.forEach(b => say(`   ✗ ${b}`));
    if (verb === 'add') c[key] = [...new Set([...c[key], ...ok])];
    else if (!bad.length) c[key] = ok;   // a set with mistakes changes nothing
    if (bad.length) process.exitCode = 1;
  } else if (verb === 'remove' || verb === 'rm') {
    const gone = i => items.some(x => x.toLowerCase() === i.toLowerCase() || x.toLowerCase() === short(i).toLowerCase() ||
      (key === 'folders' && L.untilde(x) === L.untilde(i)));
    c[key] = c[key].filter(i => !gone(i));
  } else if (verb === 'clear') c[key] = [];
  if (verb !== 'show') L.saveConfig(c);
  say(`🍍 ${LISTS[key](c[key])}`);
}

// ---------- setup ----------
function guessFolders() {   // common places people keep code, for the default answer
  const h = os.homedir();
  return ['code', 'src', 'projects', 'dev', 'repos', 'workspace', 'git', 'Developer', 'Documents/GitHub', 'source/repos']
    .map(f => path.join(h, f)).filter(f => fs.existsSync(f)).map(L.tilde);
}
async function setup() {
  say('🍍 Pineapple setup: press Enter to keep the value in [brackets]\n');
  const ok = { git: L.has('git'), gh: L.has('gh'), claude: L.has('claude'), codex: L.has('codex') };
  const me = ok.gh ? (await L.run('gh', ['api', 'user', '-q', '.login'])).out.trim() : '';
  say(`  ${ok.git ? '✓' : '✗'} git${ok.git ? '' : `            install: ${hint('git')}`}`);
  say(`  ${ok.gh ? '✓' : '✗'} GitHub CLI${ok.gh ? (me ? `     logged in as ${me}` : '     not logged in: gh auth login') : `     install: ${hint('gh')}`}`);
  say(`  ${ok.claude ? '✓' : '·'} Claude Code    ${ok.claude ? await loginLabel('claude') : `install: ${hint('claude')}`}`);
  say(`  ${ok.codex ? '✓' : '·'} Codex          ${ok.codex ? await loginLabel('codex') : `install: ${hint('codex')}`}`);
  if (L.MAC && spawnSync('which', ['terminal-notifier'], { stdio: 'ignore' }).status !== 0) say('  · terminal-notifier (optional, makes notifications clickable): brew install terminal-notifier');
  if (!ok.git || !me || !(ok.claude || ok.codex)) {
    return fail(`\nNeeded: git, the GitHub CLI logged in, and Claude Code or Codex. Install what's missing, then run pineapple setup again.`);
  }
  const c = L.config();
  if (!ok[c.engine]) c.engine = ok.claude ? 'claude' : 'codex';
  if (!tty()) {
    L.saveConfig(c);
    say(`\n${settings(c).join('\n')}\n\nChange any of it with pineapple engine | org | repos | repo-ignore | folders | feature | alerts repos, then: pineapple awake`);
    return;
  }
  const ask = async (q, cur) => { say(`\n${q}`); return question(`  [${cur}] `); };
  const list = async (key, q, none) => {
    for (;;) {
      const a = await ask(q, c[key].join(' ') || none);
      if (!a) return;
      if (a === '-' || a.toLowerCase() === none) { c[key] = []; return; }
      const [good, bad] = await validate(key, key === 'folders' ? a.split(',').map(s => s.trim()).filter(Boolean) : a.split(/[\s,]+/).filter(Boolean), c.orgs);
      if (!bad.length) { c[key] = good; return; }
      bad.forEach(b => say(`  ✗ ${b}`));
    }
  };
  const yes = async (q, cur) => { const a = (await ask(`${q} (y/n)`, cur ? 'y' : 'n')).toLowerCase(); return a ? a.startsWith('y') : cur; };

  if (ok.claude && ok.codex) {
    const e = (await ask('AI engine: claude or codex?', c.engine)).toLowerCase();
    if (e === 'claude' || e === 'codex') c.engine = e;
  }
  const how = await ask(`How should ${NAMES[c.engine]} log in for Pineapple? 1 = your personal account, 2 = an API key (yours or your organization's)`,
    L.keys()[c.engine] ? '2' : '1');
  if (how === '2') { doneAsking(); await main(['login', c.engine, 'key']); }   // asks for the key without showing it
  else {
    if (how === '1') L.saveKey(c.engine, '');
    if (!L.keys()[c.engine] && !(await loggedIn(c.engine))) { doneAsking(); await main(['login', c.engine, 'personal']); }   // its own login, now
  }
  const mine = (await L.run('gh', ['api', 'user/orgs', '--jq', '.[].login'])).out.trim().split('\n').filter(Boolean);
  await list('orgs', `GitHub orgs or users to watch, space-separated (- = any repo you can see)${mine.length ? `\n  your orgs: ${mine.join(', ')}` : ''}`, 'any');
  await list('repos', 'Repos to review: names or globs like web-*, space-separated (- = all)', 'all');
  await list('ignore', 'Repos to leave alone entirely (- = none)', 'none');
  c.own = await yes(`Review your own PRs once and post the findings?`, c.own);
  c.approve = await yes('Approve PRs you were asked to review when the review is clean?', c.approve);
  c.address = await yes('Fix review comments on your own PRs and push the fixes?', c.address);
  if (c.address) {
    if (!c.folders.length) c.folders = guessFolders();
    await list('folders', 'Where does your code live? Comma-separated folders; branches with local work there are left to you (- = none)', 'none');
  }
  await list('alertRepos', 'Repos to watch for Dependabot security alerts, space-separated (- = none)', 'none');
  doneAsking();
  L.saveConfig(c);
  say(`\n🍍 saved\n${settings(c).join('\n')}\n\nNext: pineapple awake`);
}

const HELP = `🍍 Pineapple reviews GitHub PRs for you with Claude Code or Codex

  pineapple setup                         check tools and pick settings (Enter accepts every default)
  pineapple login [claude|codex]          your personal account (default) or an API key used only by Pineapple
  pineapple awake | sleep | status        watch for PRs in the background / stop / what it's doing
  pineapple logs [n]                      the last n lines of the log (default 40)
  pineapple <repo> <n>                    review that PR now (also repo#n, owner/repo#n or a PR link)
  pineapple merge <repo> <n>              squash-merge after checking approval, CI, conflicts and open threads
  pineapple <anything in plain English>   e.g. pineapple what's waiting for my review?

What to watch and do:
  pineapple org [add|remove|set] <org…>      GitHub orgs/users to watch (default: any repo you can see)
  pineapple repos [add|remove|set] <repo…>   repos to review: names or globs like web-* (default: all)
  pineapple repo-ignore [add|remove] <repo…> repos Pineapple leaves alone entirely (or just: ignore)
  pineapple folders [add|remove] <dir…>      where your own checkouts live (used by address)
  pineapple feature [approve|address|own on|off]
  pineapple engine [claude|codex [model [effort]]] | model [name] | effort [level]
  pineapple frequency [prs|alerts <n><s|m|h|d>]

Security (Dependabot):
  pineapple alerts                        list open alerts
  pineapple alerts repos [add|remove] <repo…>
  pineapple fix-vulns [repo]              one PR per repo fixing the alerts Dependabot has no PR for

Add --dry to review, merge, fix-vulns, pass or address to see what would happen without changing anything.`;

async function main(argv) {
  const [cmd = 'status', ...rest] = argv;
  const c = L.config();
  switch (cmd) {
    case 'awake': case 'start': {
      if (running()) return say('🍍 Pineapple is already awake');
      const problems = await preflight(c);
      if (problems.length) { say("🍍 can't wake up yet:"); problems.forEach(p => say(`   • ${p}`)); return fail('   (pineapple setup checks everything)'); }
      if (!L.keys()[c.engine] && !(await loggedIn(c.engine))) {   // log in first, or every review would fail
        if (!tty()) return fail(`🍍 ${NAMES[c.engine]} isn't logged in yet. In your terminal, run: pineapple login ${c.engine}   (then pineapple awake)`);
        say(`🍍 ${NAMES[c.engine]} isn't logged in yet, so let's do that first.\n`);
        await main(['login', c.engine]);
        if (!L.keys()[c.engine] && !(await loggedIn(c.engine))) return fail(`🍍 not waking up: ${NAMES[c.engine]} still isn't logged in`);
      }
      // Mac, first time: notifications get the pineapple icon once you allow them. Asked before the loop starts, so
      // nothing else waits on that click.
      const first = L.pineappleApp();
      if (first) say('🍍 macOS asks once if "Pineapple" may send notifications: click Allow');
      L.notify('Awake', null, first ? 60e3 : undefined);
      const fd = fs.openSync(L.LOG, 'a');
      const child = spawn(process.execPath, [__filename, 'loop'], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, cwd: L.HOME });
      fs.writeFileSync(DAEMON, String(child.pid)); child.unref(); fs.closeSync(fd);
      L.logFile('awake');
      return say(`🍍 Pineapple is awake\n${settings(c).join('\n')}\n   change any of it: pineapple setup`);
    }
    case 'sleep': case 'stop': {
      const pid = running();
      if (!pid) return say('🍍 Pineapple is already asleep');
      const why = rest.join(' ') || 'by you';
      L.logFile(`asleep (${why})`); L.notify(`Asleep (${why})`); say('🍍 Pineapple is asleep');
      fs.rmSync(DAEMON, { force: true });
      L.killTree(pid, true);   // stops the loop, the review pass and the AI (and this process, when the loop sleeps itself)
      // Its review/address locks, so a reused process ID can't make a PR look busy later (the loop only sleeps itself when idle).
      for (const f of fs.readdirSync(L.WORK)) if (f.endsWith('.pid') && L.lines(path.join(L.WORK, f))[0] === String(pid)) fs.rmSync(path.join(L.WORK, f), { force: true });
      return;
    }
    case 'status': {
      const on = running();
      say(`🍍 Pineapple: ${on ? 'awake' : 'asleep'}\n${settings(c).join('\n')}`);
      const last = +(L.lines(path.join(L.HOME, 'alerts-last'))[0] || 0);
      if (last && c.alertRepos.length) say(`   security alerts last checked: ${L.stamp(new Date(last * 1000)).slice(0, 16)}`);
      for (const f of fs.readdirSync(L.WORK)) if (f.endsWith('.fixing') && L.readPid(path.join(L.WORK, f))) say(`   fixing vulnerabilities: ${f.slice(0, -7)}`);
      if (L.readPid(path.join(L.WORK, 'address.pid'))) say('   addressing review comments on your PRs');
      for (const s of review.sessions()) say(`   ${L.readPid(`${s.wt}.pid`) ? 'reviewing' : on ? 'queued' : 'paused'}: ${s.url}`);
      return;
    }
    case 'loop': {   // what `awake` starts: a pass whenever idle until put to sleep, or the computer slept while idle
      process.on('unhandledRejection', e => L.log('', `error: ${e && e.message || e}`));
      let prev = Date.now(), last = 0, busy = null, cfg = c;
      for (;;) {
        const now = Date.now();
        if (now - prev > 60e3) {   // just woke from sleep
          if (!busy) return main(['sleep', 'computer slept while idle']);
          L.log('', 'woke from sleep mid-review, carrying on');
        }
        prev = now;
        try { cfg = L.config(); } catch (e) { L.log('', e.message); }   // picks up setting changes without a restart
        if (!busy && now - last >= cfg.checkEvery * 1000) {
          last = now;
          busy = review.pass().catch(e => L.log('', `pass failed: ${e.message}`)).finally(() => { busy = null; });
        }
        await L.sleep(10e3);
      }
    }
    case 'pass': return review.pass(null, dry);   // one pass now, as the loop runs it
    case 'address': return require('./address').run(dry);
    case 'fix-run': return alerts.fix(rest);       // what fix-vulns starts in the background

    case 'engine': {   // which AI does Pineapple's work (reviews, comment fixes, fix-vulns, plain-English asks)
      if (!rest[0]) { say(`🍍 engine: ${label(c)}`); return pick('engine', c.engine, ['claude', 'codex']); }
      const e = rest[0];
      if (e !== 'claude' && e !== 'codex') return fail('usage: pineapple engine claude|codex [model] [effort]');
      const m = rest[1] || (e === 'codex' ? c.codexModel : c.model), ef = rest[2] || (e === 'codex' ? c.codexEffort : c.effort);
      const err = await checkModel(e, m) || await checkEffort(e, m, ef);
      if (err) return fail(err);
      c.engine = e;
      if (e === 'codex') { c.codexModel = m; c.codexEffort = ef; } else { c.model = m; c.effort = ef; }
      L.saveConfig(c); say(`🍍 engine: ${label(c)} (from the next run on, no restart needed)`);
      return L.has(e) || say(`   heads-up: ${e} isn't installed: ${hint(e)}`);
    }
    case 'model': case 'effort': {   // the current engine's model / effort
      const cx = c.engine === 'codex', m = cx ? c.codexModel : c.model, e = cx ? c.codexEffort : c.effort;
      if (cmd === 'model') {
        if (!rest[0]) { say(`🍍 ${c.engine} model: ${m}`); return pick('model', m, await models(c.engine)); }
        const err = await checkModel(c.engine, rest[0]);
        if (err) return fail(err);
        c[cx ? 'codexModel' : 'model'] = rest[0]; L.saveConfig(c); say(`🍍 ${c.engine} model set to ${rest[0]} (from the next run on, no restart needed)`);
        const warn = await checkEffort(c.engine, rest[0], e);
        return warn && say(`   heads-up: ${warn}; set it with pineapple effort`);
      }
      if (!rest[0]) { say(`🍍 ${c.engine} effort: ${e}`); return pick('effort', e, await efforts(c.engine, m)); }
      const err = await checkEffort(c.engine, m, rest[0]);
      if (err) return fail(err);
      c[cx ? 'codexEffort' : 'effort'] = rest[0]; L.saveConfig(c);
      return say(`🍍 ${c.engine} effort set to ${rest[0]} (from the next run on, no restart needed)`);
    }
    case 'frequency': {
      let [what, dur] = rest;
      if (what && !dur && !isNaN(L.seconds(what))) [what, dur] = ['prs', what];   // `frequency 2m` = PR checks
      if (!what) return say(`🍍 checks for PRs every ${L.human(c.checkEvery)} when idle · security alerts every ${L.human(c.alertsEvery)}`);
      const secs = L.seconds(dur);
      if (isNaN(secs) || !['prs', 'reviews', 'alerts'].includes(what)) return fail('usage: pineapple frequency prs|alerts <number><s|m|h|d>, e.g. prs 5m or alerts 12h');
      if (what === 'alerts') {
        if (secs < 3600) return fail('🍍 security alerts: 1h at the least');
        c.alertsEvery = secs; L.saveConfig(c); return say(`🍍 will check security alerts every ${L.human(secs)}`);
      }
      if (secs < 60) return fail('🍍 PR checks: 1m at the least');
      c.checkEvery = secs; L.saveConfig(c); return say(`🍍 will check for PRs every ${L.human(secs)} when idle (takes effect within 10 s)`);
    }
    case 'org': case 'orgs': return editList('orgs', 'org', rest);
    case 'repos': return editList('repos', 'repos', rest);
    case 'repo-ignore': case 'ignore': return editList('ignore', 'repo-ignore', rest);
    case 'folders': return editList('folders', 'folders', rest);
    case 'feature': case 'features': {
      if (!rest[0]) { for (const [f, d] of Object.entries(FEATURES)) say(`  ${f.padEnd(8)} ${c[f] ? 'on ' : 'off'}  ${d}`); return; }
      const [f, v] = rest;
      if (!FEATURES[f] || !['on', 'off'].includes(v)) return fail(`usage: pineapple feature ${Object.keys(FEATURES).join('|')} on|off`);
      c[f] = v === 'on'; L.saveConfig(c); say(`🍍 ${f} ${v}: ${FEATURES[f]}`);
      return f === 'address' && c.address && !c.folders.length && say('   tip: pineapple folders add <where your code lives>, so it never pushes over your local work');
    }
    case 'setup': return setup();
    case 'login': {   // how each AI logs in for Pineapple: your personal account (default) or an API key just for Pineapple
      const [e, how] = rest;
      if (!e) {
        for (const x of ['claude', 'codex'].filter(L.has)) say(`🍍 ${NAMES[x]}: ${await loginLabel(x)}`);
        return say('   change it: pineapple login claude | pineapple login codex');
      }
      if (!NAMES[e] || (how && !['personal', 'key'].includes(how))) return fail('usage: pineapple login [claude|codex] [personal|key]');
      let choice = how;
      if (!choice) {
        if (!tty()) return say(`   choose: personal, key   →  pineapple login ${e} <choice>   (type it in your own terminal, so a key never goes into a chat)`);
        say(`How should Pineapple log in to ${NAMES[e]}?\n  1) Personal account: the one ${e} is logged in with (default)\n  2) API key: yours or your organization's, used only by Pineapple`);
        choice = (await question('Pick 1 or 2 [1]: ')) === '2' ? 'key' : 'personal';
        doneAsking();
      }
      if (choice === 'personal') {
        L.saveKey(e, '');
        if (await loggedIn(e)) return say(`🍍 ${NAMES[e]}: personal account`);
        say(`🍍 ${NAMES[e]} isn't logged in yet, so here's its own login:`);
        return L.interactive(e, e === 'claude' ? ['auth', 'login'] : ['login']) === 0
          ? say(`🍍 ${NAMES[e]}: personal account`) : fail(`🍍 the ${NAMES[e]} login didn't finish; run pineapple login ${e} again`);
      }
      const key = (tty() ? await hidden(`Paste the ${NAMES[e]} API key (it won't show): `) : await readStdin()).trim();
      if (!key || /\s/.test(key)) return fail('🍍 no key saved (it was empty or had spaces in it)');
      say('   checking the key with one tiny request…');
      const why = await checkKey(e, key);
      if (why) return fail(`🍍 that key didn't work, so nothing was saved: ${why}`);
      L.saveKey(e, key);
      return say(`🍍 ${NAMES[e]}: API key …${key.slice(-4)}, used only by Pineapple (your personal login is unchanged)`);
    }

    case 'alerts': {   // list open Dependabot alerts, most severe first
      if (rest[0] === 'repos') return editList('alertRepos', 'alerts repos', rest.slice(1));
      if (!c.alertRepos.length) return say('🔒 no repos to check yet: pineapple alerts repos add <repo>…');
      const { rows, failed } = await alerts.open(c.alertRepos);
      failed.forEach(f => say(`   couldn't check ${f}`));
      if (failed.length === c.alertRepos.length) return fail("couldn't fetch Dependabot alerts");
      if (!rows.length) return say('🔒 no open Dependabot alerts');
      say(`🔒 ${rows.length} open Dependabot alerts`);
      rows.sort((a, b) => alerts.SEV[a.sev] - alerts.SEV[b.sev] || a.repo.localeCompare(b.repo) || a.number - b.number);
      for (const r of rows) say(`  ${r.sev.toUpperCase().padEnd(8)} ${short(r.repo).padEnd(19)} #${String(r.number).padEnd(4)} ${r.pkg}: ${r.summary}\n           ${r.url}`);
      return;
    }
    case 'fix-vulns': {   // runs detached, whether awake or asleep; notifies with each PR link
      const repos = rest[0] ? c.alertRepos.filter(r => r === rest[0] || short(r) === rest[0]) : c.alertRepos;
      if (!c.alertRepos.length) return fail('🔧 no repos yet: pineapple alerts repos add <repo>…');
      if (!repos.length) return fail(`unknown repo '${rest[0]}': use one of ${c.alertRepos.map(short).join(' ')}`);
      if (dry) return alerts.fix(repos, true);
      const fd = fs.openSync(L.LOG, 'a');
      spawn(process.execPath, [__filename, 'fix-run', ...repos], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, cwd: L.HOME }).unref();
      fs.closeSync(fd);
      return say(`🔧 fixing vulnerabilities in ${repos.map(short).join(' ')} in the background; you'll get a notification with each PR link`);
    }
    case 'review': {   // review one PR now, requested or not
      const url = await prUrl(rest);
      if (!url) return fail("🍍 couldn't find that PR; try: my-repo 420, my-repo#420, owner/repo#420 or a PR link");
      const { R, N, tag } = splitUrl(url);
      const st = (await L.gh(['pr', 'view', String(N), '-R', R, '--json', 'state', '-q', '.state'])).trim();
      if (st !== 'OPEN') return fail(`🍍 ${tag} is ${st.toLowerCase()} (not open), nothing to review`);
      say(`🍍 reviewing ${tag} with ${label(c).replace(/ · /g, ', ')}… (a few minutes)`);
      return review.pass(url, dry);
    }
    case 'merge': {
      const url = await prUrl(rest);
      if (!url) return main(['ask', 'merge', ...rest]);   // not a plain PR reference: let the AI read the request
      const { R, N, tag } = splitUrl(url);
      const fields = 'number,state,isDraft,mergeable,reviewDecision,latestReviews,statusCheckRollup,headRefOid,headRefName,isCrossRepository';
      const view = () => L.ghJson(['pr', 'view', String(N), '-R', R, '--json', fields]);
      let j = await view();
      if (j.mergeable === 'UNKNOWN') { await L.sleep(5000); j = await view(); }   // GitHub computes it lazily after a push
      const problems = [];
      if (j.state !== 'OPEN') problems.push(`it is ${j.state.toLowerCase()}, not open`);
      if (j.isDraft) problems.push('it is a draft');
      if (j.state === 'OPEN' && j.mergeable !== 'MERGEABLE') problems.push(`it has merge conflicts (GitHub says ${j.mergeable})`);
      if (!j.latestReviews.some(r => r.state === 'APPROVED')) problems.push('nobody has approved it');
      if (j.reviewDecision === 'CHANGES_REQUESTED' || j.latestReviews.some(r => r.state === 'CHANGES_REQUESTED')) problems.push('changes were requested');
      const bad = (j.statusCheckRollup || []).map(x => ({ n: x.name || x.context,
        s: x.__typename === 'CheckRun' ? (x.status !== 'COMPLETED' ? 'PENDING' : x.conclusion) : x.state }))
        .filter(x => !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(x.s));
      if (bad.length) problems.push(`checks not green: ${bad.map(x => `${x.n} (${String(x.s).toLowerCase()})`).join(', ')}`);
      const [o, r] = R.split('/');
      const open = await L.gql(`query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { pullRequest(number: $n) {
        reviewThreads(first: 100) { nodes { isResolved } } } } }`, { o, r, n: N })
        .then(d => d.repository.pullRequest.reviewThreads.nodes.filter(t => !t.isResolved).length).catch(() => '?');
      if (open !== 0) problems.push(`${open} unresolved review thread(s)`);
      if (problems.length) { say(`🍍 not merging ${tag}:`); problems.forEach(p => say(`   • ${p}`)); process.exitCode = 1; return; }
      const head = j.headRefOid, branch = j.headRefName;
      if (dry) return say(`🍍 all checks pass; would squash-merge ${tag} at ${head.slice(0, 8)} and delete ${branch}`);
      await L.gh(['pr', 'merge', String(N), '-R', R, '--squash', '--match-head-commit', head]);   // refuses if anything was pushed since the checks
      const keep = j.isCrossRepository || /^(main|master|develop)$|^release/.test(branch);
      // fails harmlessly if GitHub already deleted it
      const deleted = !keep && !(await L.run('gh', ['api', '-X', 'DELETE', `repos/${R}/git/refs/heads/${branch}`])).code;
      say(`🍍 merged ${tag} (squash, commit ${head.slice(0, 8)} as checked)${deleted ? ` and deleted branch ${branch}` : ''}`);
      return L.notify(`🍍 merged ${tag}`, url);
    }
    case 'ask': {   // plain-English request; also where anything unrecognised ends up
      const me = await L.login(), self = `node "${__filename}"`;
      const where = c.orgs.length ? `the GitHub org${c.orgs.length > 1 ? 's' : ''} ${c.orgs.join(', ')}` : 'GitHub';
      const prompt = `You are Pineapple, my PR assistant for ${where} (I am ${me}). I typed: "${rest.join(' ')}"
Do what I asked, then answer in a few short lines: what you found or did, with links.

Tools: gh (logged in as me), git, and Pineapple itself: ${self} (or \`pineapple\` if it's on PATH):
  review <repo> <n>   review a PR now (the repo's own review rules, inline comments, approves only if clean)
  merge <repo> <n>    squash-merge after checking approval, green CI, no conflicts, no unresolved threads; deletes the branch
  status | alerts | fix-vulns [repo] | awake | sleep | engine [claude|codex] | model [name] | effort [level] | frequency [prs|alerts <dur>]
  org | repos | repo-ignore | folders | feature | alerts repos   show or change what Pineapple watches and does
Local clones: ${path.join(L.REPOS, '<owner>', '<repo>')}. Log: ${L.LOG}.

Rules:
- Do only what I asked. If the request is unclear or you can't tell which PR I mean, say what you need instead of guessing.
- To review, use Pineapple's review command. Merge only if I said merge, and only through Pineapple's merge command (never gh pr merge directly, never bypass protections).
- Approve only if I asked to. First check CI is green, there are no conflicts, and every unresolved thread is fixed in the code or convincingly answered by the author (verify claims in the code). Resolve the threads you accept, then approve the exact head commit: gh api repos/<owner>/<repo>/pulls/<n>/reviews -f event=APPROVE -f commit_id=<head sha>. If it doesn't look OK, don't approve; say why.
- Never close PRs, request changes, push code or change settings unless I explicitly say so.
- Whatever you post goes out as me: short, plain English, no mention of AI, no footer.`;
      const { code, out } = await L.ai(prompt, { cwd: L.HOME });
      say(out.trim());
      process.exitCode = code;
      return;
    }
    case 'logs': case 'log': {   // the end of the log: what Pineapple did lately
      const n = Math.max(1, parseInt(rest[0], 10) || 40);
      return say(L.lines(L.LOG).slice(-n).join('\n') || '🍍 nothing logged yet');
    }
    case 'version': case '--version': case '-v': return say(require('./package.json').version);
    case 'help': case '-h': case '--help': return say(HELP);
    default: {
      const url = await prUrl(argv);   // a bare PR reference means: review it now
      return url ? main(['review', url]) : main(['ask', ...argv]);
    }
  }
}

const args = process.argv.slice(2);
const dry = !!process.env.DRY || args.includes('--dry');
if (require.main === module) {
  main(args.filter(a => a !== '--dry')).catch(e => fail(`🍍 ${e.message || e}`));
}
module.exports = { parseRef };
