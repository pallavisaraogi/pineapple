'use strict';
// Self-check: `node test.js`. Needs no GitHub login; CI runs it on macOS, Windows and Linux.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.PINEAPPLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pineapple-test-'));
const L = require('./lib');
const { parseRef } = require('./pineapple');

(async () => {
  // PR references
  assert.deepStrictEqual(parseRef('https://github.com/acme/web/pull/12'), { owner: 'acme', repo: 'web', n: 12 });
  assert.deepStrictEqual(parseRef('web#12'), { owner: undefined, repo: 'web', n: 12 });
  assert.deepStrictEqual(parseRef('acme/web 12'), { owner: 'acme', repo: 'web', n: 12 });
  assert.deepStrictEqual(parseRef('my-web-app-12'), { owner: undefined, repo: 'my-web-app', n: 12 });
  assert.deepStrictEqual(parseRef('12 web'), { owner: undefined, repo: 'web', n: 12 });
  assert.strictEqual(parseRef("what's waiting for me"), null);

  // repo filters: orgs, repos (names, owner/name, globs), ignore
  const c = { ...L.DEFAULTS, orgs: ['acme'], repos: ['web', 'api-*'], ignore: ['api-old'] };
  assert.ok(L.wanted(c, 'acme/web') && L.wanted(c, 'ACME/api-new'));
  assert.ok(!L.wanted(c, 'acme/api-old') && !L.wanted(c, 'acme/docs') && !L.wanted(c, 'other/web'));
  assert.ok(L.wanted(c, 'acme/docs', true) && !L.wanted(c, 'acme/api-old', true));   // own PRs: any watched repo, never an ignored one
  assert.ok(L.wanted(L.DEFAULTS, 'anyone/anything'));
  assert.ok(L.matches(['acme/w*'], 'acme/web') && !L.matches(['acme/w*'], 'other/web'));

  // durations
  assert.strictEqual(L.seconds('5m'), 300);
  assert.strictEqual(L.human(86400), '1d');
  assert.ok(isNaN(L.seconds('5x')));

  // why an AI run failed, and whether it was the account's usage limit
  const limit = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 6:25 PM.';
  assert.strictEqual(L.codexWhy(`{"type":"thread.started","thread_id":"x"}\nnot json\n{"type":"error","message":"${limit}"}\n{"type":"turn.failed","error":{"message":"${limit}"}}\n`), limit);
  assert.ok(L.LIMIT.test(limit) && L.LIMIT.test("You've hit your session limit · resets 6pm") && L.LIMIT.test('rate_limit_error'));
  assert.ok(!L.LIMIT.test('stream disconnected before completion') && !L.LIMIT.test('MCP server unavailable: authentication required'));

  // first run creates the settings, with the safe defaults
  const cfg = L.config();
  assert.ok(fs.existsSync(L.CONFIG) && cfg.own && !cfg.approve && !cfg.address);

  // running commands: prompt on stdin, missing commands, Windows .cmd shims (how npm installs claude and codex)
  const echo = await L.run('node', ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'a "quoted"\nprompt' });
  assert.strictEqual(echo.out, 'a "quoted"\nprompt');
  assert.strictEqual((await L.run('npm', ['--version'])).code, 0);
  assert.notStrictEqual((await L.run('no-such-command-xyz', [])).code, 0);
  if (L.WIN) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pineapple-shim-'));
    // shaped like npm's own shims (how claude and codex are installed): a .cmd that runs a script file with the args
    fs.writeFileSync(path.join(dir, 'echoargs.js'), 'console.log(JSON.stringify(process.argv.slice(2)))\n');
    fs.writeFileSync(path.join(dir, 'echoargs.cmd'), '@node "%~dp0echoargs.js" %*\r\n');
    process.env.PATH = dir + path.delimiter + process.env.PATH;
    const args = ['-c', "writable_roots=['C:\\a b\\.npm','D:\\c']", 'model_reasoning_effort=high', '-'];
    assert.deepStrictEqual(JSON.parse((await L.run('echoargs', args)).out), args);
  }

  // extra environment for one command only (how an API key reaches claude/codex), and the key file
  assert.strictEqual((await L.run('node', ['-e', 'process.stdout.write(process.env.PINEAPPLE_T || "")'], { env: { PINEAPPLE_T: 'x' } })).out, 'x');
  assert.strictEqual(process.env.PINEAPPLE_T, undefined);
  assert.strictEqual(L.keyEnv('claude'), undefined);                       // default: the personal login
  L.saveKey('claude', 'sk-test-1234');
  assert.deepStrictEqual(L.keyEnv('claude'), { ANTHROPIC_API_KEY: 'sk-test-1234' });
  assert.deepStrictEqual(L.keyEnv('codex'), undefined);
  if (!L.WIN) assert.strictEqual(fs.statSync(L.KEYS).mode & 0o777, 0o600);   // only you can read it
  L.saveKey('claude', '');
  assert.strictEqual(L.keyEnv('claude'), undefined);

  // pid locks: held by a live process, free when the holder is gone
  const f = path.join(L.WORK, 't.pid');
  assert.ok(L.lock(f) && !L.lock(f));
  L.unlock(f);
  fs.writeFileSync(f, '999999');
  assert.ok(L.lock(f));
  L.unlock(f);

  // shared-clone git steps run one at a time: two worktrees made at once on one clone both work, and both go away
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pineapple-clone-'));
  await L.run('git', ['init', '-q', repo]);
  await L.run('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const [w1, w2] = [`${repo}-wt1`, `${repo}-wt2`];
  await Promise.all([L.worktree(repo, w1, ['--detach', w1, 'HEAD']), L.worktree(repo, w2, ['--detach', w2, 'HEAD'])]);
  assert.ok(fs.existsSync(path.join(w1, '.git')) && fs.existsSync(path.join(w2, '.git')));
  await Promise.all([L.dropWorktree(repo, w1), L.dropWorktree(repo, w2)]);
  assert.ok(!fs.existsSync(w1) && !fs.existsSync(w2));

  // the CLI starts
  assert.ok((await L.run('node', [path.join(__dirname, 'pineapple.js'), 'help'])).out.includes('pineapple setup'));
  console.log('ok');
})().catch(e => { console.error(e); process.exit(1); });
