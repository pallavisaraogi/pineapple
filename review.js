'use strict';
// One review pass (what the background loop runs whenever idle), or one PR on request.
//   New review: you're personally added as reviewer.
//   Re-review:  you reviewed before and the author pushed new commits (merges of the base branch don't count).
//   Own PR:     your own ready PR updated in the last 30 days: reviewed once, findings posted inline; never approved
//               (GitHub doesn't allow it), a clean one just notifies you. Feature `own`.
// The AI reviews and posts inline comments; approving is done here, only on a clean, double-checked verdict
// (feature `approve`). Up to PAR reviews run at once, each in its own git worktree; one cut off by sleep, a shutdown
// or a crash continues on the next pass, on the engine that started it.
const fs = require('fs');
const path = require('path');
const L = require('./lib');
const { log, notify, run } = L;

const PAR = 3;
const DONE = path.join(L.HOME, 'reviewed.txt');   // url@headsha per handled commit
const FRAG = 'url number headRefOid baseRefName repository { nameWithOwner } reviews(author: $me, last: 1) { nodes { commit { oid } } }';
const row = (pr, req) => ({ req, repo: pr.repository.nameWithOwner, num: pr.number, head: pr.headRefOid, base: pr.baseRefName,
  last: req === 2 ? '-' : pr.reviews.nodes[0]?.commit?.oid || '-', url: pr.url });

// Paused reviews: work/<name>-<n>.session holds "head - start tries url".
// ponytail: worktrees are named <repo name>-<n>, so two watched orgs with the same repo name and PR number would collide
const sessions = () => fs.readdirSync(L.WORK).filter(f => f.endsWith('.session')).map(f => {
  const [head, , start, tries, url] = (L.lines(path.join(L.WORK, f))[0] || '').split(' ');
  return { file: path.join(L.WORK, f), wt: path.join(L.WORK, f.slice(0, -8)), head, start, tries: +tries || 0, url };
});
const repoOf = url => url.replace('https://github.com/', '').replace(/\/pull\/.*/, '');

async function candidates(oneUrl, c, me) {   // [{req, repo, num, head, base, last, url}]
  if (oneUrl) {   // a single PR on request: any repo, requested or not
    const [, o, name, n] = oneUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    const d = await L.gql(`query($o: String!, $name: String!, $n: Int!, $me: String!) {
      repository(owner: $o, name: $name) { pullRequest(number: $n) { state ${FRAG} } } }`, { o, name, n: +n, me });
    const pr = d.repository.pullRequest;
    return pr.state === 'OPEN' ? [row(pr, 1)] : [];
  }
  // a: review requested from me, b: re-review candidates, c: my own PRs
  const F = `is:pr is:open draft:false ${L.orgFilter(c)}`, stale = `updated:>=${L.daysAgo(30)}`;
  const d = await L.gql(`fragment P on PullRequest { ${FRAG} }
    query($a: String!, $b: String!, $c: String!, $me: String!) {
      a: search(query: $a, type: ISSUE, first: 100) { nodes { ...P } }
      b: search(query: $b, type: ISSUE, first: 100) { nodes { ...P } }
      c: search(query: $c, type: ISSUE, first: 50) { nodes { ...P } } }`,
  { a: `${F} user-review-requested:@me`, b: `${F} ${stale} reviewed-by:@me -author:@me`, c: `${F} ${stale} author:@me`, me });
  const byUrl = new Map();
  for (const pr of d.b.nodes.filter(p => p.url)) byUrl.set(pr.url, row(pr, 0));
  for (const pr of d.a.nodes.filter(p => p.url)) byUrl.set(pr.url, row(pr, 1));   // requested beats re-review
  const out = [...byUrl.values()].filter(p => L.wanted(c, p.repo));
  if (c.own) out.push(...d.c.nodes.filter(p => p.url).map(pr => row(pr, 2)).filter(p => L.wanted(c, p.repo, true)));
  return out;
}

async function approve(p, pr, me) {   // only if the head is unchanged since the review and no thread of mine is left open
  const now = await L.ghJson(['pr', 'view', p.url, '--json', 'headRefOid,state']);
  if (now.headRefOid !== p.head || now.state !== 'OPEN') {
    notify(`${pr}: review clean, not approved (new push or PR closed)`, p.url); return 'new push or PR no longer open, not approving';
  }
  const [o, r] = p.repo.split('/');
  const t = (await L.gql(`query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { pullRequest(number: $n) {
    reviewThreads(first: 100) { totalCount nodes { isResolved comments(first: 1) { nodes { author { login } } } } } } } }`,
  { o, r, n: p.num })).repository.pullRequest.reviewThreads;
  const open = t.totalCount > 100 ? '100+' : t.nodes.filter(x => !x.isResolved && x.comments.nodes[0]?.author?.login === me).length;
  if (open !== 0) {
    notify(`${pr}: review clean, not approved (${open} of your threads still open)`, p.url); return `${open} unresolved threads of mine, not approving`;
  }
  await L.gh(['api', '-X', 'POST', `repos/${p.repo}/pulls/${p.num}/reviews`, '-f', 'event=APPROVE', '-f', `commit_id=${p.head}`]);
  notify(`${pr}: approved`, p.url); return 'approved';
}

async function review(p, wt, dir, resume, me, tag) {
  const mode = p.last === '-' ? 'new' : 're-review';
  const prior = mode === 'new' ? '' : `
This is a RE-REVIEW; my last review was at commit ${p.last}. First go through every unresolved review thread started by ${me}: if the current code fixes it, just resolve the thread (GraphQL resolveReviewThread) without posting any reply or comment on it (no 'Fixed' messages); if not, leave it open and do not post it again.`;
  const prompt = `Review PR ${p.url}. The repo is checked out at the PR head (${p.head}), base branch ${p.base}. This is an unattended run: posting is pre-approved by me, never ask for confirmation.
Use this repo's own review rules, first match wins: a code review skill or agent in the repo (under .claude/ (skills, agents, commands) or .agent/ / .agents/, e.g. code-review, pr-reviewer, code-reviewer); otherwise .github/ai-review/config.yml if present (its instruction_files, reviewer_notes, prompt_fragments, ignored_paths, inline_comment_limit); otherwise /code-review high. Also follow AGENTS.md / CLAUDE.md.
Review every changed file in the full PR diff. Also look for dead code this PR creates or leaves behind: new code nothing calls, and code, imports, exports, files, flags or config that the PR's changes made unused (search the repo to confirm before flagging it). Leave older dead code elsewhere alone. Label it **Improvement:** (**Nit:** for a single stray unused import or variable). Also look for gaps, what the PR should do but doesn't: anything its description or linked issue asks for that isn't done, edge cases and error paths it doesn't handle, new logic without tests, and other places that need the same change (callers, config, migrations, docs). Label a gap **Bug:** if it would break something, otherwise **Improvement:**.${prior}
Post new findings as ONE review with inline comments (event COMMENT, commit_id ${p.head}). Start every inline comment with one label, so whoever fixes them knows what comes first: **Bug:** (wrong behavior, crash, security or data-loss risk: fix first), **Improvement:** (works, but should change: error handling, performance, a missing test, clarity), **Nit:** (small style or naming point: optional), **Question:** (needs an answer, not necessarily a change). If the repo's own review rules define their own labels, use those instead. Make the review body one line counting them, e.g. '2 bugs, 1 improvement, 3 nits'. Never APPROVE or REQUEST_CHANGES. Don't repeat a comment that is already on the PR. No new findings: post nothing.
Right before posting anything, run: gh pr view ${p.url} --json state -q .state. If it is not OPEN, post nothing and stop. Also re-read the PR's review comments at that moment and drop any finding someone else raised while you were reviewing.
The last line of your reply must be exactly one of: 'VERDICT: CLEAN' (no new findings and none of my threads left unresolved), 'VERDICT: FINDINGS <n>' (you posted a review with <n> new comments in this run), 'VERDICT: OPEN <n>' (nothing new to post, but <n> of my earlier threads are still unresolved), or 'VERDICT: STOPPED' (PR no longer open).`;

  // Who wrote the PR, for the notifications: their GitHub name, or their login if no name is set.
  const author = (await L.ghJson(['pr', 'view', p.url, '--json', 'author']).catch(() => ({}))).author || {};
  const mine = author.login === me;
  const pr = `${tag}${author.login ? ` by ${author.name || author.login.replace(/^app\//, '')}` : ''}`;
  const c = L.config();
  let start, msg;
  if (resume) {
    start = resume.start;
    fs.writeFileSync(`${wt}.session`, `${p.head} - ${start} ${resume.tries + 1} ${p.url}\n`);
    log(tag, `resume ${mode} @ ${p.head.slice(0, 8)} on ${L.lines(`${wt}.id`)[0].split(' ')[0]} (resume ${resume.tries + 1} of 3)`);
    notify(`Resuming ${mode} of ${pr}`, p.url);
    msg = `You were interrupted before finishing. Continue reviewing ${p.url} from where you left off. First check the reviews, comments and thread replies ${me} already has on the PR, so nothing is posted twice. Same rules as before, and end with the exact VERDICT line.`;
  } else {
    start = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    fs.rmSync(`${wt}.id`, { force: true });
    fs.writeFileSync(`${wt}.session`, `${p.head} - ${start} 0 ${p.url}\n`);
    log(tag, `start ${mode} @ ${p.head.slice(0, 8)} (${c.engine === 'codex' ? `codex, ${c.codexModel}, ${c.codexEffort}` : `${c.model}, ${c.effort}`})`);
    notify(`Reviewing ${pr} (${mode})`, p.url);
    msg = prompt;
  }

  // Every minute while the AI works: if the PR got merged or closed, stop the review so nothing gets posted.
  // ponytail: kills the AI + its direct children; a POST already in flight at that instant can still land
  let child, stopped = false;
  const timer = setInterval(async () => {
    const st = (await run('gh', ['pr', 'view', p.url, '--json', 'state', '-q', '.state'])).out.trim();
    if ((st === 'MERGED' || st === 'CLOSED') && child) { stopped = true; clearInterval(timer); L.killTree(child.pid); }
  }, 60e3);
  const { code, out, why, limited } = await L.ai(msg, { cwd: wt, idFile: `${wt}.id`, onSpawn: ch => { child = ch; } });
  clearInterval(timer);
  const cleanup = async () => {
    fs.rmSync(`${wt}.session`, { force: true }); fs.rmSync(`${wt}.id`, { force: true });
    await L.dropWorktree(dir, wt);
  };
  if (stopped) {
    log(tag, 'PR merged/closed mid-review: stopped, nothing posted');
    notify(`${pr}: merged/closed mid-review, stopped (nothing posted)`, p.url);
    return cleanup();
  }
  if (limited) {   // the AI's usage limit (you've been told): this try doesn't count, the review continues once it resets
    if (resume) fs.writeFileSync(`${wt}.session`, `${p.head} - ${start} ${resume.tries} ${p.url}\n`);
    return log(tag, 'paused until the usage limit resets, worktree + session kept');
  }
  if (code !== 0) {
    log(tag, `${out.trim().split('\n').slice(-3).join('\n')}\ninterrupted, worktree + session kept, next run continues it`);
    return notify(`${pr}: review interrupted${why ? ` (${why})` : ''}, continues on the next pass`, p.url);
  }
  log(tag, out.trim().split('\n').slice(-3).join('\n'));
  L.append(DONE, `${p.url}@${p.head}`);
  // Finish notification: approved / comments posted (review link) / posting failed / nothing new.
  const verdict = out.trim().split('\n').pop().trim();
  const n = +(/^VERDICT: FINDINGS (\d+)$/.exec(verdict) || [])[1] || 0;
  const open = (/^VERDICT: OPEN (\d+)$/.exec(verdict) || [])[1];
  if (verdict === 'VERDICT: CLEAN' && mine) {
    notify(`${pr}: your PR looks good, nothing to post`, p.url); log(tag, 'clean (own PR, nothing to approve)');
  } else if (verdict === 'VERDICT: CLEAN' && c.approve) {
    log(tag, await approve(p, pr, me).catch(e => `approve failed: ${e.message}`));
  } else if (verdict === 'VERDICT: CLEAN') {
    notify(`${pr}: review clean (auto-approve is off)`, p.url); log(tag, 'clean (auto-approve is off)');
  } else if (n > 0) {
    // The batched review is my last COMMENTED review at this head since start.
    const link = (await L.ghList(`repos/${p.repo}/pulls/${p.num}/reviews`).catch(() => []))
      .filter(r => r.user?.login === me && r.state === 'COMMENTED' && r.commit_id === p.head && r.submitted_at >= start).pop()?.html_url;
    if (link) { notify(`${pr}: done, posted ${n} comment(s)`, link); log(tag, `posted: ${link}`); }
    else { notify(`${pr}: found ${n} issue(s) but posting failed`, p.url); log(tag, 'posting failed'); }
  } else if (open) {
    notify(`${pr}: nothing new, ${open} of your earlier comments still open`, p.url); log(tag, `nothing new, ${open} of my threads still open`);
  } else {
    notify(`${pr}: review done, nothing new to post`, p.url);
  }
  await cleanup();
  log(tag, 'done');
}

// pass(oneUrl): oneUrl = review just that PR now. DRY (env or --dry) prints what it would do and posts nothing.
async function pass(oneUrl, dry = false) {
  const c = L.config(), me = await L.login();
  const extras = [];
  if (!oneUrl && !dry) {
    await require('./alerts').check().catch(e => log('alerts', e.message));   // real work at most once per alertsEvery
    if (!(await L.aiReady())) return;   // the AI's usage limit hasn't reset yet: reviews and comment fixes wait
    // Review comments on MY open PRs: fixed and pushed in the background, alongside the reviews below.
    if (c.address) extras.push(require('./address').run().catch(e => log('address', e.message)));
  }
  // Paused reviews whose PR got merged or closed while Pineapple was asleep: throw them away.
  for (const s of sessions()) {
    const st = (await run('gh', ['pr', 'view', s.url, '--json', 'state', '-q', '.state'])).out.trim();
    if (st !== 'MERGED' && st !== 'CLOSED') continue;
    await L.dropWorktree(path.join(L.REPOS, ...repoOf(s.url).split('/')), s.wt);
    for (const f of [s.wt, `${s.wt}.id`, s.file]) fs.rmSync(f, { recursive: true, force: true });
    log('', `dropped paused review of ${s.url} (no longer open)`);
  }
  const paused = new Set(sessions().map(s => s.url));
  const list = (await candidates(oneUrl, c, me)).sort((a, b) => paused.has(b.url) - paused.has(a.url));   // paused first
  const done = L.lines(DONE), doneSet = new Set(done);
  const jobs = new Set();
  for (const p of list) {
    const name = p.repo.split('/')[1], tag = `${name}#${p.num}`;
    if (p.req === 0 && p.head === p.last) continue;                                   // nothing pushed since my last review
    if (!oneUrl && doneSet.has(`${p.url}@${p.head}`)) continue;                       // this commit already handled
    if (p.req === 2 && done.some(l => l.startsWith(`${p.url}@`))) continue;           // my own PR: reviewed once only
    const wt = path.join(L.WORK, `${name}-${p.num}`), pidf = `${wt}.pid`;
    if (dry ? L.readPid(pidf) : !L.lock(pidf)) { log(tag, 'being reviewed right now'); continue; }
    let started = false;
    try {
      // Git work on a shared clone goes one step at a time (L.clone, L.worktree); the reviews themselves run in parallel.
      let dir;
      try { dir = await L.clone(p.repo, [p.base, `pull/${p.num}/head`]); } catch (e) { log(tag, `couldn't fetch: ${e.message}`); continue; }
      // Re-review only if the author added commits of their own (not just merged the base branch in).
      if (p.req === 0 && !(await run('git', ['-C', dir, 'cat-file', '-e', `${p.last}^{commit}`])).code) {
        const r = await run('git', ['-C', dir, 'rev-list', '--no-merges', p.head, `^${p.last}`, `^origin/${p.base}`]);
        if (!r.code && !r.out.trim()) { if (!dry) L.append(DONE, `${p.url}@${p.head}`); continue; }
      }
      if (dry) { log('', `would ${p.last === '-' ? 'review' : 're-review'} ${p.url}`); continue; }

      while (jobs.size >= PAR) await Promise.race(jobs);
      // Continue a paused review if one is saved for this same commit and AI (at most 3 times); otherwise start fresh,
      // on the AI you switched to if you did.
      const s = sessions().find(x => x.wt === wt), engine = (L.lines(`${wt}.id`)[0] || '').split(' ')[0];
      let resume = null;
      if (s && fs.existsSync(wt) && engine === c.engine && s.head === p.head && s.tries < 3) resume = s;
      else {
        fs.rmSync(`${wt}.session`, { force: true }); fs.rmSync(`${wt}.id`, { force: true });
        try { await L.worktree(dir, wt, ['--detach', wt, p.head]); } catch (e) { log(tag, `couldn't create worktree: ${e.message}`); continue; }
      }
      const job = review(p, wt, dir, resume, me, tag).catch(e => log(tag, `failed: ${e.message}`))
        .finally(() => { jobs.delete(job); L.unlock(pidf); });
      jobs.add(job); started = true;
    } finally {
      if (!started && !dry) L.unlock(pidf);
    }
  }
  await Promise.all([...jobs, ...extras]);   // address too, so the pass ("busy" for the sleep rule) lasts until it is done
}

module.exports = { pass, sessions };
