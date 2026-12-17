'use strict';
// Shared helpers: where state lives, settings, running commands on any OS, GitHub calls, notifications, the AI engine.
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const HOME = process.env.PINEAPPLE_HOME || path.join(os.homedir(), '.pineapple');   // state, never code
const WORK = path.join(HOME, 'work');            // worktrees + per-review session/pid files
const REPOS = path.join(HOME, 'repos');          // shared clones, repos/<owner>/<name>
const LOG = path.join(HOME, 'log.txt');
fs.mkdirSync(WORK, { recursive: true });

// ---------- settings (~/.pineapple/config.json) ----------
const DEFAULTS = {
  engine: 'claude', model: 'sonnet', effort: 'medium', codexModel: 'gpt-6.3-astra', codexEffort: 'high',
  checkEvery: 60, alertsEvery: 86400,      // seconds
  orgs: [],          // GitHub orgs/users to watch; empty = anywhere
  repos: [],         // repos to review (names, owner/name or globs); empty = all
  ignore: [],        // repos Pineapple leaves alone entirely
  alertRepos: [],    // owner/name, for Dependabot alerts + fix-vulns
  folders: [],       // where your own checkouts live (address skips branches with local work)
  approve: false, address: false, own: true,
};
const CONFIG = path.join(HOME, 'config.json');
function config() {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`can't read ${CONFIG}: ${e.message}`);
    // First run: pick whichever AI CLI is installed, so it works without any setup.
    saved = { engine: !has('claude') && has('codex') ? 'codex' : 'claude' };
    saveConfig({ ...DEFAULTS, ...saved });
  }
  return { ...DEFAULTS, ...saved };
}
function saveConfig(c) {   // write + rename, so the running loop never reads half a file
  fs.writeFileSync(CONFIG + '.tmp', JSON.stringify(c, null, 2) + '\n');
  fs.renameSync(CONFIG + '.tmp', CONFIG);
}

// ---------- processes ----------
// Windows can't start npm's .cmd shims (claude, codex) without a shell; those get one, with every arg quoted.
// Prompts always go over stdin, so no arg ever needs more than plain quoting.
const resolved = {};
function resolveCmd(name) {
  if (!WIN) return { cmd: name, shell: false };
  if (resolved[name]) return resolved[name];
  const hits = (spawnSync('where', [name], { encoding: 'utf8', windowsHide: true }).stdout || '').split(/\r?\n/);
  const exe = hits.find(h => /\.(exe|com)$/i.test(h)), script = hits.find(h => /\.(cmd|bat)$/i.test(h));
  return (resolved[name] = exe ? { cmd: exe, shell: false } : script ? { cmd: `"${script}"`, shell: true } : { cmd: name, shell: false });
}
function has(name) {
  const r = resolveCmd(name);
  return spawnSync(r.cmd, ['--version'], { shell: r.shell, stdio: 'ignore', windowsHide: true }).status === 0;
}
// run(cmd, args, {cwd, input, env, onSpawn}) -> {code, out, err}; never throws. env: extra variables for this command only.
function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    const r = resolveCmd(cmd);
    if (r.shell && args.some(a => a.includes('"'))) return resolve({ code: 2, out: '', err: `can't pass a " to ${cmd} on Windows` });
    const child = spawn(r.cmd, r.shell ? args.map(a => `"${a}"`) : args, { cwd: opts.cwd, shell: r.shell, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], env: opts.env && { ...process.env, ...opts.env } });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', d => { out += d; });
    child.stderr.setEncoding('utf8').on('data', d => { err += d; });
    child.on('error', e => resolve({ code: 127, out, err: err + e.message }));
    child.on('close', code => resolve({ code: code ?? 1, out, err }));
    child.stdin.on('error', () => {});   // the command may exit without reading it
    child.stdin.end(opts.input ?? '');
    if (opts.onSpawn) opts.onSpawn(child);
  });
}
function interactive(cmd, args) {   // run a command in this terminal (a program's own login asks questions); -> exit code
  const r = resolveCmd(cmd);
  return spawnSync(r.cmd, r.shell ? args.map(a => `"${a}"`) : args, { shell: r.shell, stdio: 'inherit' }).status;
}
async function must(cmd, args, opts) {   // like run, but throws on failure and returns stdout
  const r = await run(cmd, args, opts);
  if (r.code) throw new Error((r.err.trim() || `${cmd} exited with ${r.code}`).split('\n').pop());
  return r.out;
}
const gh = (args, opts) => must('gh', args, opts);
const ghJson = async args => JSON.parse(await gh(args));
async function ghList(apiPath) {   // every item of a paginated REST list
  const out = await gh(['api', '--paginate', apiPath, '--jq', '.[] | tojson']);
  return out.split('\n').filter(Boolean).map(l => JSON.parse(l));
}
async function gql(query, variables = {}) {
  return JSON.parse(await gh(['api', 'graphql', '--input', '-'], { input: JSON.stringify({ query, variables }) })).data;
}
let me;
const login = async () => me || (me = (await gh(['api', 'user', '-q', '.login'])).trim());

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// ponytail: pid files can be fooled by PID reuse after a crash; fine for one person's machine
function readPid(f) { try { const p = parseInt(fs.readFileSync(f, 'utf8'), 10); return p && alive(p) ? p : 0; } catch { return 0; } }
function lock(f) {   // false if a live process holds it
  if (readPid(f)) return false;
  fs.rmSync(f, { force: true });
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); return true; } catch { return false; }
}
const unlock = f => fs.rmSync(f, { force: true });
// Stop a process and what it started. group: it leads its own process group (the background loop).
function killTree(pid, group = false) {
  if (WIN) return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  if (group) { try { process.kill(-pid, 'SIGTERM'); } catch {} return; }
  spawnSync('pkill', ['-TERM', '-P', String(pid)], { stdio: 'ignore' });
  try { process.kill(pid, 'SIGTERM'); } catch {}
}

// ---------- shared clones ----------
// Git work on a clone goes one step at a time (reviews and address share clones in a pass); the AI work stays parallel.
// ponytail: per process only; fix-vulns and one-off reviews run in their own process, where a clash makes git refuse
// cleanly and the step is retried on the next pass. A lock file per clone if that ever bites.
const queues = new Map();
function serial(dir, fn) {
  const next = (queues.get(dir) || Promise.resolve()).then(fn);
  queues.set(dir, next.catch(() => {}));
  return next;
}
const clone = (repo, refs) => {   // the shared clone of owner/name (cloned if missing) with refs fetched; -> its folder
  const dir = path.join(REPOS, ...repo.split('/'));
  return serial(dir, async () => {
    if (!fs.existsSync(dir)) await must('gh', ['repo', 'clone', repo, dir, '--', '-q']);
    await must('git', ['-C', dir, 'fetch', '-q', 'origin', ...refs]);
    return dir;
  });
};
const worktree = (dir, wt, args) => serial(dir, async () => {   // a fresh worktree at wt: git worktree add -q <args> (args name wt)
  await run('git', ['-C', dir, 'worktree', 'remove', '--force', wt]);
  fs.rmSync(wt, { recursive: true, force: true });
  await run('git', ['-C', dir, 'worktree', 'prune']);
  await must('git', ['-C', dir, 'worktree', 'add', '-q', ...args]);
});
const dropWorktree = (dir, wt, branch) => serial(dir, async () => {   // remove a worktree (and its local branch)
  await run('git', ['-C', dir, 'worktree', 'remove', '--force', wt]);
  if (branch) await run('git', ['-C', dir, 'branch', '-q', '-D', branch]);
});

// ---------- small things ----------
const pad = n => String(n).padStart(2, '0');
const stamp = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const daysAgo = n => stamp(new Date(Date.now() - n * 86400e3)).slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(tag, msg) {
  for (const line of String(msg).trimEnd().split('\n')) console.log(`${stamp()} ${tag ? `[${tag}] ` : ''}${line}`);
}
const logFile = msg => fs.appendFileSync(LOG, `${stamp()} ${msg}\n`);
const tilde = p => p.startsWith(os.homedir()) ? '~' + p.slice(os.homedir().length) : p;
const untilde = p => path.resolve(p.replace(/^~(?=$|[/\\])/, os.homedir()));
const lines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const append = (f, text) => fs.appendFileSync(f, text.endsWith('\n') ? text : text + '\n');
const encodePath = p => p.replace(/[^a-zA-Z0-9]/g, '-');   // how Claude Code names ~/.claude/projects/<dir>

function human(s) {   // seconds -> 90s / 5m / 12h / 1d
  return s % 86400 === 0 ? `${s / 86400}d` : s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`;
}
function seconds(d) {  // 90s / 5m / 12h / 1d -> seconds, or NaN
  const m = /^([1-9]\d*)([smhd])$/.exec(d || '');
  return m ? +m[1] * { s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : NaN;
}

// Repo filters: names match the repo name, patterns with a / match owner/name; * and ? are wildcards.
const globRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
const matches = (patterns, full) => patterns.some(p => globRe(p).test(p.includes('/') ? full : full.split('/')[1]));
function wanted(c, full, own = false) {   // own: your own PRs ignore the `repos` list, but not orgs/ignore
  if (matches(c.ignore, full)) return false;
  if (c.orgs.length && !c.orgs.some(o => o.toLowerCase() === full.split('/')[0].toLowerCase())) return false;
  return own || !c.repos.length || matches(c.repos, full);
}
const orgFilter = c => c.orgs.map(o => `org:${o}`).join(' ');

// ---------- notifications ----------
// With the pineapple icon. macOS takes a notification's icon from the app that sends it, so on a Mac Pineapple sends
// through Pineapple.app, its own copy of terminal-notifier with that icon (what terminal-notifier's README suggests).
// `pineapple awake` makes it. Without it, or until you allow it: plain terminal-notifier, then AppleScript.
const ICON = path.join(__dirname, 'pineapple.png');
const MAC_APP = path.join(HOME, 'Pineapple.app'), MAC_BIN = path.join(MAC_APP, 'Contents', 'MacOS', 'terminal-notifier');
let macApp = true;   // false after it timed out: macOS is still waiting for you to allow it
function pineappleApp() {   // makes Pineapple.app if it's missing -> true if it did (macOS then asks you once to allow it)
  if (!MAC || fs.existsSync(MAC_BIN)) return false;
  try {
    // Homebrew's terminal-notifier is a script that runs …/terminal-notifier.app/Contents/MacOS/terminal-notifier
    const tn = fs.realpathSync((process.env.PATH || '').split(':').map(d => path.join(d, 'terminal-notifier')).find(f => fs.existsSync(f)));
    const src = /^(.*?\.app)\//.exec(tn)?.[1] || /(\/[^"'\s]+?\.app)\/Contents\/MacOS\//.exec(fs.readFileSync(tn, 'utf8'))?.[1];
    const plist = path.join(MAC_APP, 'Contents', 'Info.plist');
    for (const [cmd, ...a] of [['ditto', src, MAC_APP],
      ['plutil', '-replace', 'CFBundleIdentifier', '-string', 'local.pineapple.notifier', plist],
      ['plutil', '-replace', 'CFBundleName', '-string', 'Pineapple', plist],
      ['sips', '-s', 'format', 'icns', ICON, '--out', path.join(MAC_APP, 'Contents', 'Resources', 'Terminal.icns')],
      ['codesign', '--force', '--deep', '--sign', '-', MAC_APP],
      // registered, or macOS won't let it ask for permission
      ['/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', '-f', MAC_APP]]) {
      if (spawnSync(cmd, a, { stdio: 'ignore' }).status !== 0) throw new Error(`${cmd} failed`);
    }
    return true;
  } catch { fs.rmSync(MAC_APP, { recursive: true, force: true }); return false; }
}
function notify(msg, url, wait = 3e3) {   // wait: for Pineapple.app, whose first notification waits for your OK
  try {
    if (MAC) {
      const a = ['-title', 'Pineapple', '-message', msg, '-group', url || 'pineapple-state'];
      if (url) a.push('-open', url, '-sound', 'default');
      if (macApp && fs.existsSync(MAC_BIN)) {
        const r = spawnSync(MAC_BIN, a, { stdio: 'ignore', timeout: wait });
        if (r.status === 0) return;
        if (r.status === null) macApp = false;
      }
      if (spawnSync('terminal-notifier', a, { stdio: 'ignore' }).status === 0) return;
      spawnSync('osascript', ['-e', 'on run a', '-e', 'display notification (item 1 of a) with title "Pineapple"', '-e', 'end run', msg], { stdio: 'ignore' });
    } else if (WIN) {   // a toast; clicking it opens the link
      const x = s => s.replace(/[<>&"']/g, ch => `&#${ch.charCodeAt(0)};`);
      const xml = `<toast${url ? ` activationType="protocol" launch="${x(url)}"` : ''}><visual><binding template="ToastGeneric"><image placement="appLogoOverride" src="${x(pathToFileURL(ICON).href)}"/><text>Pineapple</text><text>${x(msg)}</text></binding></visual></toast>`;
      const ps = '[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]|Out-Null;' +
        '[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]|Out-Null;' +
        `$x=New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml('${xml}');` +
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))";
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true });
    } else {
      spawnSync('notify-send', ['-i', ICON, 'Pineapple', url ? `${msg}\n${url}` : msg], { stdio: 'ignore' });
    }
  } catch {}   // a missing notifier must never stop a review
}

// ---------- API keys (opt-in) ----------
// By default each AI program uses its own personal login. `pineapple login <ai>` can instead keep an API key (yours or
// your organization's) that Pineapple passes to its own runs only, so your personal login stays as it is.
// ponytail: a file only you can read, the way Claude Code and Codex keep their own logins on Linux and Windows;
// move it to the OS keychain if that's ever not enough
const KEYS = path.join(HOME, 'keys.json');
const KEY_ENV = { claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' };   // how each program takes a key for one run
function keys() { try { return JSON.parse(fs.readFileSync(KEYS, 'utf8')); } catch { return {}; } }
function saveKey(engine, key) {   // '' = back to the personal login
  const k = keys();
  if (key) k[engine] = key; else delete k[engine];
  fs.writeFileSync(`${KEYS}.tmp`, JSON.stringify(k, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(`${KEYS}.tmp`, KEYS);
  fs.chmodSync(KEYS, 0o600);
}
const keyEnv = (engine, key = keys()[engine]) => key ? { [KEY_ENV[engine]]: key } : undefined;

// ---------- the AI engine ----------
// ai(prompt, {cwd, idFile, onSpawn}) -> {code, out, why, limited}: runs Claude Code or Codex unattended, prompt on
// stdin. On failure, why is the reason in one line, and limited says it was the account's usage limit.
// idFile holds "<engine> <session id>": if it exists the session is resumed on the engine that started it,
// otherwise a new session's id is written there, so an interrupted review can continue later.
// Claude runs in auto permission mode. Codex runs sandboxed: it can write the current folder, temp, package caches
// and this checkout's git folders, with network on (for gh and installs), and never asks for approval.
const CODEX_NOTE = "(You are running as Codex inside Pineapple, unattended. Where these instructions mention Claude Code skills, agents or slash commands such as /code-review, you can't run them: read their files (under .claude/, .agent/ or .agents/ in this repo, or ~/.claude/) and follow them yourself; if there is nothing to follow, do the job thoroughly on your own.)";
async function ai(prompt, { cwd = HOME, idFile, onSpawn } = {}) {
  const c = config();
  let engine = c.engine, id = '';
  const saved = idFile && fs.existsSync(idFile) ? fs.readFileSync(idFile, 'utf8').trim() : '';
  if (saved) [engine, id] = saved.split(/\s+/);
  const env = keyEnv(engine);   // an API key just for Pineapple, if `pineapple login` set one; else the personal login

  if (engine !== 'codex') {
    const a = ['-p', '--model', c.model, '--effort', c.effort, '--permission-mode', 'auto'];
    if (id) a.push('--resume', id);
    else if (idFile) { id = crypto.randomUUID(); fs.writeFileSync(idFile, `claude ${id}\n`); a.push('--session-id', id); }
    const r = await run('claude', a, { cwd, input: prompt, env, onSpawn });
    return result(engine, r.code, r.out + (r.code ? r.err : ''), `${r.out}\n${r.err}`);
  }

  // Codex makes git folders read-only, even a worktree's (it lives in the clone's .git); listing them as
  // writable roots of their own lets it commit like Claude does.
  const roots = [];
  for (const a of [['rev-parse', '--absolute-git-dir'], ['rev-parse', '--path-format=absolute', '--git-common-dir']]) {
    const r = await run('git', a, { cwd });
    if (!r.code && r.out.trim()) roots.push(r.out.trim());
  }
  const h = os.homedir(), local = process.env.LOCALAPPDATA;
  roots.push(...[path.join(h, '.npm'), path.join(h, '.cache'), path.join(h, '.yarn'), path.join(h, 'Library', 'pnpm'),
    path.join(h, 'Library', 'Caches', 'Yarn'), local && path.join(local, 'npm-cache'), local && path.join(local, 'pnpm'),
    local && path.join(local, 'Yarn')].filter(d => d && fs.existsSync(d)));
  const last = path.join(os.tmpdir(), `pineapple-codex-${process.pid}-${Date.now()}.txt`);
  const a = ['exec', ...(id ? ['resume', id] : []), '--json', '-m', c.codexModel,
    '-c', `model_reasoning_effort=${c.codexEffort}`, '-c', 'approval_policy=never', '-c', 'sandbox_mode=workspace-write',
    '-c', 'sandbox_workspace_write.network_access=true',
    '-c', `sandbox_workspace_write.writable_roots=[${[...new Set(roots)].map(r => `'${r}'`).join(',')}]`,
    '--skip-git-repo-check', '-o', last, '-'];
  let buf = '';
  const r = await run('codex', a, {
    cwd, input: `${prompt}\n\n${CODEX_NOTE}`, env,
    onSpawn: child => {
      if (onSpawn) onSpawn(child);
      if (!idFile || id) return;
      child.stdout.on('data', d => {   // the JSON event stream: keep only the session id, for resuming
        if (id) return;
        buf += d;
        const parts = buf.split('\n'); buf = parts.pop();
        for (const l of parts) {
          try { const e = JSON.parse(l); if (e.type === 'thread.started' && e.thread_id) { id = e.thread_id; fs.writeFileSync(idFile, `codex ${id}\n`); } } catch {}
        }
      });
    },
  });
  let out = '';
  try { out = fs.readFileSync(last, 'utf8'); fs.rmSync(last); } catch {}
  const why = r.code ? codexWhy(r.out) : '';
  return result(engine, r.code, out + (r.code ? `${r.err}\n${why}` : ''), why);
}
// Why a Codex run failed: the error events in its JSON stream (its stderr is mostly MCP start-up noise).
const codexWhy = stream => [...new Set(stream.split('\n').map(l => {
  try { const e = JSON.parse(l); return e.type === 'error' ? e.message : e.type === 'turn.failed' ? e.error?.message : ''; } catch { return ''; }
}).filter(Boolean))].join('\n');

// A usage limit (Codex's 5-hour or weekly limit, Claude's session limit, an API key's rate limit) makes every run
// fail at once until it resets. You're told once; AI work then waits, and aiReady checks every 15 minutes.
// Switching to the other AI (pineapple engine) ends the wait at once.
const LIMIT = /usage limit|rate.?limit|hit your (\w+ )?limit|limit reached|quota/i;
let limit = null;   // { engine, until } while that AI's usage limit lasts
function result(engine, code, out, text) {
  const lines = code ? text.split('\n').map(s => s.trim()).filter(Boolean) : [];
  const hit = lines.find(l => LIMIT.test(l)), why = hit || lines.pop() || '';
  if (hit) {
    if (limit?.engine !== engine) {
      const name = engine === 'codex' ? 'Codex' : 'Claude Code', when = /\b(?:try again|resets?)\b[^.(·|]*/i.exec(hit)?.[0].trim();
      log('', `${name} hit its usage limit: ${hit}`);
      notify(`⏸ ${name} hit its usage limit${when ? ` (${when})` : ''}. Pineapple waits, then carries on where it left off.`);
    }
    limit = { engine, until: Date.now() + 15 * 60e3 };
  } else if (!code && limit?.engine === engine) limit = null;
  return { code, out, why, limited: !!hit };
}
async function aiReady() {   // false while the chosen AI's usage limit lasts; every 15 minutes one tiny request checks
  if (limit?.engine !== config().engine) return true;   // no limit, or you switched to the other AI
  if (Date.now() < limit.until) return false;
  return !(await ai('Reply with just: OK')).limited;
}

module.exports = {
  WIN, MAC, HOME, WORK, REPOS, LOG, CONFIG, DEFAULTS, config, saveConfig, has, run, interactive, gh, ghJson, ghList, gql, clone, worktree, dropWorktree,
  login, readPid, lock, unlock, killTree, stamp, daysAgo, sleep, log, logFile, tilde, untilde, lines, append,
  encodePath, human, seconds, matches, wanted, orgFilter, notify, pineappleApp, ai, aiReady, codexWhy, LIMIT, KEYS, keys, saveKey, keyEnv,
};
