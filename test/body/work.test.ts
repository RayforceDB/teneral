import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import { UPDATE_LINE, standing } from '../../brain/owned';
import { agenda, heldBack, INTENTION_KIND, known, knownText, SETTLE_KIND } from '../../brain/known';
import { library, ray } from '../brain/rayforce';
import { openStore } from '../../brain/store';
import { knownProjection, knownFrom } from '../../brain/known-table';
import { mended } from '../../brain/loop';
import { offered, toAsk } from '../../brain/agenda';
import { aheadText, dueWorkOf, heldByInterrupt, work, workDueAtOf } from '../../body/work';

const workDueAt = (events: JournalEvent[], now = Date.now()) => workDueAtOf(known(standing(events)), now);

const dueWork = (journal: string, gen: string, now: number) => dueWorkOf(journal, gen, now, journalPast(journal).known());

/** The heart asks `dueWork` between turns (heart/coordinator.ts); here a timer stands in for it, held off while `busy`. */
const resumeWork = (journal: string, gen: string, busy: () => boolean, now: () => number, ms: number) => (emit: (s: { source: string; text: string }) => void): (() => void) => {
  const timer = setInterval(() => { if (busy()) return; const s = dueWork(journal, gen, now()); if (s !== null) emit(s); }, ms);
  return () => clearInterval(timer);
};
import { chatSend, register } from '../../body/chat-tools';
import { TOOLS, type ToolContext } from '../../body/tools';
import { journalPast } from '../../brain/past';

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-journal-'));
  return { dir, journal: join(dir, 'journal.jsonl'), ctx: { journal: join(dir, 'journal.jsonl'), past: journalPast(join(dir, 'journal.jsonl')), gen: 'g1' } as ToolContext };
};
const item = (journal: string, task: string) => known(readEvents(journal)).intentions.find((i) => i.text === task);

test('queued, waiting and done are journal notes; other commitments and checkpoints survive', async () => {
  const s = setup();
  try {
    await work.run({ status: 'queued', task: 'A', next: 'Inspect receipt', outcome: 'Verified A', recovery: 'receipt-A' }, s.ctx);
    await work.run({ status: 'queued', task: 'B', next: 'Inspect B' }, s.ctx);
    await work.run({ status: 'waiting', task: 'A', next: 'A real dependency' }, s.ctx);
    expect(item(s.journal, 'A')?.work).toMatchObject({ status: 'waiting', recovery: 'receipt-A', outcome: 'Verified A' });
    expect(agenda(known(readEvents(s.journal)), '2026-11-14').map((i) => i.text)).toEqual(['A', 'B']);
    expect(item(s.journal, 'B')?.work?.next).toBe('Inspect B');
    const receipt = await work.run({ status: 'done', task: 'A', next: 'Dependency resolved and result verified', evidence: 'receipt-A' }, s.ctx);
    expect(receipt).toContain('Verified A');
    expect(receipt).toContain('queue it now');
    expect(receipt).toContain('advice only');
    expect(known(readEvents(s.journal)).intentions.map(i => i.text)).toEqual(['B']);
    expect(item(s.journal, 'A')).toBeUndefined();
    expect(item(s.journal, 'B')?.work?.status).toBe('queued');
    expect(readEvents(s.journal).filter((e) => e.type === 'note' && e.kind === 'memory.intention.done.v1')).toHaveLength(1);
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('scheduler resumes only ready work, preserves the bounded no-progress budget, then waits', async () => {
  const s = setup();
  let busy = true, now = Date.now() + 20000;
  const notices: string[] = [];
  try {
    await work.run({ status: 'queued', task: 'test', next: 'step' }, s.ctx);
    const stop = resumeWork(s.journal, 'g1', () => busy, () => now, 5)((stimulus) => notices.push(stimulus.text));
    try {
      await Bun.sleep(25);
      expect(notices).toHaveLength(0);
      busy = false;
      await Bun.sleep(25);
      expect(notices).toHaveLength(1);
      expect(item(s.journal, 'test')?.work?.attempts).toBe(1);
      now += 61000;
      await Bun.sleep(25);
      expect(item(s.journal, 'test')?.work?.attempts).toBe(2);
      now += 61000;
      await Bun.sleep(25);
      expect(item(s.journal, 'test')?.work?.attempts).toBe(3);
      now += 61000;
      await Bun.sleep(25);
      expect(item(s.journal, 'test')?.work?.status).toBe('waiting');
      expect(notices).toHaveLength(4);
      expect(notices.at(-1)).toContain('paused after three resumptions');
    } finally { stop(); }
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('work cannot turn an unsure idea into an authorized commitment', async () => {
  const s = setup();
  try {
    appendEvent(s.journal, 'g1', { type: 'note', kind: INTENTION_KIND, data: { text: 'May I?', origin: 'own', unsure: true } });
    await expect(work.run({ status: 'queued', task: 'May I?', next: 'Do it anyway' }, s.ctx)).rejects.toThrow("owner's word");
    expect(item(s.journal, 'May I?')?.waits).toBe(true);
    expect(item(s.journal, 'May I?')?.work).toBeUndefined();
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('checkpoints appear once in the coherent request agenda and never append a separate footer', async () => {
  const s = setup();
  try {
    await work.run({ status: 'queued', task: 'Test outcome', next: 'Inspect existing receipt', outcome: 'A verified result', recovery: '/tmp/receipt', evidence: 'Started' }, s.ctx);
    const text = knownText(known(readEvents(s.journal)), '2026-11-14', '[memory]')!;
    expect(text).toContain('queued; next: Inspect existing receipt');
    expect(text).toContain('outcome: A verified result');
    expect(text).toContain('recovery: /tmp/receipt');
    expect(text).toContain('evidence: Started');
    expect(text.match(/Test outcome/g)).toHaveLength(1);
    await work.run({ status: 'done', task: 'Test outcome', next: 'Verified' }, s.ctx);
    expect(knownText(known(readEvents(s.journal)), '2026-11-14', '[memory]')).toBeNull();
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('malformed checkpoints are rejected without changing the journal', async () => {
  const s = setup();
  try {
    await work.run({ status: 'queued', task: 'Valid', next: 'Inspect', outcome: 'Established outcome' }, s.ctx);
    const before = readEvents(s.journal);
    for (const key of ['outcome', 'recovery', 'evidence']) {
      for (const value of [42, {}, 'x'.repeat(2001)]) {
        await expect(work.run({ status: 'queued', task: 'Valid', next: 'Inspect', [key]: value }, s.ctx)).rejects.toThrow();
        expect(readEvents(s.journal)).toEqual(before);
      }
    }
    await expect(work.run({ status: 'done', task: 'Valid', next: 'Finished', outcome: 'A different outcome' }, s.ctx)).rejects.toThrow('stays as it was set down');
    expect(readEvents(s.journal)).toEqual(before);
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('an owner interrupt holds queued work until something arrives', () => {
  const t = (type: string) => ({ type });
  expect(heldByInterrupt([])).toBe(false);
  expect(heldByInterrupt([t('stimulus'), t('assistant')])).toBe(false);
  expect(heldByInterrupt([t('stimulus'), t('turn.interrupted')])).toBe(true);
  expect(heldByInterrupt([t('stimulus'), t('turn.interrupted'), t('note')])).toBe(true);
  expect(heldByInterrupt([t('turn.interrupted'), t('stimulus')])).toBe(false);
});

test('a commitment is named by its mark or its words; a mark that names nothing never becomes a commitment of its own', async () => {
  const s = setup();
  try {
    await work.run({ status: 'queued', task: 'Publish the signed offer', next: 'Run the check', outcome: 'A pull request is open' }, s.ctx);
    const mark = item(s.journal, 'Publish the signed offer')!.mark;
    expect(await work.run({ status: 'waiting', task: mark, next: "The owner's approval of the commit" }, s.ctx)).toContain('Nothing looks at it on a schedule');
    const held = known(readEvents(s.journal)).intentions;
    expect(held).toHaveLength(1);
    expect(held[0]!.work).toMatchObject({ status: 'waiting', next: "The owner's approval of the commit", outcome: 'A pull request is open' });
    expect(held[0]!.work!.checkAt).toBeUndefined();
    await expect(work.run({ status: 'waiting', task: 'I0000zzzz', next: 'Something' }, s.ctx)).rejects.toThrow(`no open commitment has the mark I0000zzzz. Open: ${mark}`);
    expect(known(readEvents(s.journal)).intentions).toHaveLength(1);

    // Only what nobody will announce gets a time to look again.
    const before = Date.now();
    expect(await work.run({ status: 'waiting', task: mark, next: 'The nightly build', check: 45 }, s.ctx)).toContain('offered it again in 45 minutes');
    const checkAt = item(s.journal, 'Publish the signed offer')!.work!.checkAt!;
    expect(checkAt).toBeGreaterThanOrEqual(before + 45 * 60_000);
    expect(checkAt).toBeLessThanOrEqual(Date.now() + 45 * 60_000);
    await expect(work.run({ status: 'waiting', task: mark, next: 'x', check: 0 }, s.ctx)).rejects.toThrow('check is minutes from now');
    // Ready again: the time to look is no part of a queued state.
    await work.run({ status: 'queued', task: mark, next: 'Publish it' }, s.ctx);
    expect(item(s.journal, 'Publish the signed offer')!.work!.checkAt).toBeUndefined();
    expect(known(readEvents(s.journal)).intentions[0]!.work!.at).toBeDefined();
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('the time the agent set to look again wakes it when it comes, once, and then after a wait that doubles', async () => {
  const s = setup();
  let now = Date.now();
  const woken: string[] = [];
  try {
    await work.run({ status: 'waiting', task: 'Publish after the test run', next: 'The detached test run to finish.', check: 3 }, s.ctx);
    const mark = item(s.journal, 'Publish after the test run')!.mark;
    const stop = resumeWork(s.journal, 'g1', () => false, () => now, 5)((stimulus) => woken.push(stimulus.text));
    try {
      await Bun.sleep(25);
      // Not before its time.
      expect(woken).toEqual([]);
      now += 3 * 60_000 + 1000;
      await Bun.sleep(25);
      expect(woken).toHaveLength(1);
      expect(woken[0]).toStartWith(`The time you set to look again at ${mark} has come. It waits for: The detached test run to finish.`);
      expect(woken[0]).toEndWith('Task: Publish after the test run');
      // Looked at once: the next look is half an hour on, not at the next poll.
      const after = item(s.journal, 'Publish after the test run')!.work!;
      expect(after).toMatchObject({ status: 'waiting', attempts: 1 });
      expect(after.checkAt).toBe(now + 30 * 60_000);
      await Bun.sleep(25);
      expect(woken).toHaveLength(1);
      now += 30 * 60_000;
      await Bun.sleep(25);
      expect(woken).toHaveLength(2);
      expect(item(s.journal, 'Publish after the test run')!.work!.checkAt).toBe(now + 60 * 60_000);
    } finally { stop(); }
    // What waits for an arrival, with no time set, is never woken for by the clockwork.
    const quiet = setup();
    try {
      await work.run({ status: 'waiting', task: 'Publish once approved', next: "The owner's approval." }, quiet.ctx);
      const none: string[] = [];
      const halt = resumeWork(quiet.journal, 'g1', () => false, () => Date.now() + 10 * 24 * 3_600_000, 5)((stimulus) => none.push(stimulus.text));
      await Bun.sleep(25);
      halt();
      expect(none).toEqual([]);
    } finally { rmSync(quiet.dir, { recursive: true }); }
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('what was to come after a commitment is on the agenda from the start, and the agent is woken to take it when that one is closed', async () => {
  const s = setup();
  try {
    const T0 = Date.parse('2026-11-21T12:00:00Z');
    await work.run({ status: 'waiting', task: 'Finish the skill task with the others', next: 'Wait for the review of the implementation' }, s.ctx);
    const first = item(s.journal, 'Finish the skill task with the others')!;
    // "finish this, then go back to that": the second is set down when the first is taken on.
    expect(String(await work.run({ status: 'waiting', task: 'Go back to the Rayforce tasks', next: 'Read the board and take the first open task', after: first.mark }, s.ctx)))
      .toContain(`You are woken to take it when ${first.mark} is closed.`);
    const second = item(s.journal, 'Go back to the Rayforce tasks')!;
    expect(second.work).toMatchObject({ status: 'waiting', after: first.id });
    expect(knownText(known(readEvents(s.journal)), '2026-11-21', '[memory]')).toContain(`to be taken up when ${first.mark} is closed`);
    // While the first is open nothing is due and nothing is told.
    expect(workDueAt(readEvents(s.journal), T0)).toBeUndefined();
    expect(dueWork(s.journal, 'g1', T0)).toBeNull();
    // It is closed: the second is due at once, told once, and from then on is ordinary ready work.
    await work.run({ status: 'done', task: first.mark, next: 'Merged and adopted.' }, s.ctx);
    expect(workDueAt(readEvents(s.journal), T0)).toBe(T0);
    const told = dueWork(s.journal, 'g1', T0)!;
    expect(told.source).toBe('work');
    expect(told.text).toContain(`What ${second.mark} was to come after is closed, so it is its turn now.`);
    expect(told.text).toContain('Task: Go back to the Rayforce tasks Step: Read the board and take the first open task');
    expect(item(s.journal, 'Go back to the Rayforce tasks')!.work).toMatchObject({ status: 'queued' });
    expect(item(s.journal, 'Go back to the Rayforce tasks')!.work!.after).toBeUndefined();
    expect(dueWork(s.journal, 'g1', T0)).toBeNull();
    // What it names must be open, another, and it goes with waiting.
    await expect(work.run({ status: 'waiting', task: 'Third thing to do', next: 'x step', after: 'I00000000' }, s.ctx)).rejects.toThrow('no open commitment has the mark');
    await expect(work.run({ status: 'queued', task: 'Third thing to do', next: 'x step', after: second.mark }, s.ctx)).rejects.toThrow('after goes with waiting');
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('the time of the next thing due is the earliest that the scheduler would take, and none when nothing waits for a time', async () => {
  const s = setup();
  try {
    expect(workDueAt(readEvents(s.journal))).toBeUndefined();
    await work.run({ status: 'waiting', task: 'no time', next: 'the owner answers' }, s.ctx);
    expect(workDueAt(readEvents(s.journal))).toBeUndefined();
    const before = Date.now();
    await work.run({ status: 'waiting', task: 'the suite', next: 'the tests end', check: 3 }, s.ctx);
    const at = workDueAt(readEvents(s.journal))!;
    expect(at).toBeGreaterThanOrEqual(before + 3 * 60_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 3 * 60_000);
    // Before its time nothing is told; at it, once.
    expect(dueWork(s.journal, 'g1', at - 1)).toBeNull();
    expect(dueWork(s.journal, 'g1', at)?.text).toContain('The time you set to look again');
    expect(dueWork(s.journal, 'g1', at)).toBeNull();
    await work.run({ status: 'queued', task: 'a step', next: 'take it' }, s.ctx);
    expect(workDueAt(readEvents(s.journal))!).toBeLessThan(at);
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('seven synthetic waits share one durable owner decision', async () => {
  const s = setup();
  try {
    for (let n = 1; n <= 7; n++) await work.run({ status: 'waiting', task: `Fixture ${n}`, next: 'Prepare draft', ownerAsk: 'Which sample color?' }, s.ctx);
    const held = known(readEvents(s.journal));
    const asks = held.intentions.filter(i => i.origin === 'ask');
    expect(asks).toHaveLength(1);
    expect(asks[0]?.text).toBe('Which sample color?');
    const ask = asks[0]!;
    for (let n = 1; n <= 7; n++) expect(knownText(held, '2026-01-01', '')).toContain('Fixture ' + n);
    await work.run({status:'queued',task:'Own check',next:'Read the fixture'},s.ctx);
    await work.run({status:'waiting',task:'External review',next:'Wait for reviewer'},s.ctx);
    // Merely drafting a tool call is not a confirmed delivery to the owner.
    appendEvent(s.journal,'g1',{type:'assistant',text:'',toolCalls:[{id:'draft',name:'chat_send',args:{question_mark:ask.mark}}]});
    const reopened = known(readEvents(s.journal));
    expect(toAsk(reopened, Date.now()).map(i => i.mark)).toEqual([ask.mark]);
    let messages: string[]=[];
    register({name:'fixturewait',limit:2000,knows:()=>true,reply:async()=>'',send:async(_ctx,_to,content)=>{messages.push(content);return 'received';}});
    s.ctx.isOwner=(service,user)=>service==='fixturewait' && user==='owner';
    // What reaches the owner is what the agent wrote, and nothing of the agenda's own wording beside it.
    await chatSend.run({service:'fixturewait',user:'owner',content:'Какой цвет образца взять? От ответа зависят семь задач.',question_mark:ask.mark},s.ctx);
    expect(messages).toEqual(['Какой цвет образца взять? От ответа зависят семь задач.']);
    expect(toAsk(known(readEvents(s.journal)),Date.now())).toHaveLength(0);
    const checkPersisted = () => {
      if (!library) return;
      const st = openStore(ray(),s.journal,undefined,[knownProjection()]);
      st.persist();
      let steps=0; const p=knownProjection();
      openStore(ray(),s.journal,undefined,[{...p,step(e,seq){steps++;return p.step(e,seq)}}]);
      expect(steps).toBe(0);
      expect(knownFrom(ray())).toEqual(known(readEvents(s.journal)));
    };
    checkPersisted();
    const close=TOOLS.find(t=>t.spec.name==='done')!;
    const args={intention:ask.mark,how:'color selected',words:'Use blue.'};
    await expect(close.run(args,s.ctx)).rejects.toThrow('owner');
    appendEvent(s.journal,'g1',{type:'stimulus',source:'terminal',text:'Use blue.'});
    await close.run(args,s.ctx);
    const after=known(readEvents(s.journal));
    expect(after.intentions.filter(i=>i.text.startsWith('Fixture ')&&i.work?.status==='queued')).toHaveLength(7);
    expect(after.intentions.find(i=>i.text==='External review')?.work?.status).toBe('waiting');
    expect(after.facts).toHaveLength(0);
    checkPersisted();
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('provider-shaped notification waits need no check, dependency or owner decision', async () => {
  const s = setup();
  try {
    for (const empty of [null, '  ']) {
      const args = { status: 'waiting', task: 'External review', next: 'Review notification', check: empty, after: empty, ownerAsk: empty };
      expect(await work.run(mended(work.spec.parameters, args), s.ctx)).toContain('Nothing looks at it on a schedule');
      const held = known(readEvents(s.journal));
      expect(held.intentions).toHaveLength(1);
      expect(workDueAt(readEvents(s.journal))).toBeUndefined();
      const state = held.intentions[0]!.work!;
      for (const key of ['checkAt', 'after', 'ownerDecision']) expect(state).not.toHaveProperty(key);
    }
  } finally { rmSync(s.dir, { recursive: true }); }
});

test('with no heartbeat the heart takes an unplanned commitment after a step, not paused work or optional ideas', async () => {
  const s = setup();
  try {
    const { Heart } = await import('../../heart/coordinator');
    const now = Date.parse('2026-12-12T12:00Z');
    const add = (data: object) => appendEvent(s.journal, 'g', {type:'note',kind:INTENTION_KIND,data});
    add({text:'Ask', origin:'ask'});
    add({text:'Proposal', origin:'own', unsure:true});
    add({text:'Optional', origin:'own'});
    add({text:'Later', due:'2026-12-13'});
    await work.run({status:'waiting',task:'On hold',next:'Owner resumes'},s.ctx);
    add({text:'Finish the requested integration'});
    await work.run({status:'queued',task:'One experiment',next:'Run it'},s.ctx);
    await work.run({status:'done',task:'One experiment',next:'Test passed'},s.ctx);
    const emitted: string[] = [];
    const restart = () => new Heart({born:()=>true, arrived:()=>dueWork(s.journal,'g',now),
      emit:e=>emitted.push(e.text), settle:async()=>{}, remember:async()=>false,onError:e=>{throw e},
      asks: { known:()=>journalPast(s.journal).known(), owed:()=>false, owner:()=>'', pulse:()=>{throw Error('unexpected pulse')} } });
    expect(await restart().next()).toBe('wake');
    expect(emitted[0]).toContain('Finish the requested integration');
    expect(await restart().next()).toBe('wait');
    expect(workDueAt(readEvents(s.journal), now)).toBeGreaterThan(now);
    await work.run({status:'waiting',task:'Finish the requested integration',next:'Paused'},s.ctx);
    expect(workDueAt(readEvents(s.journal),now)).toBe(Date.parse('2026-12-13T00:00Z'));
    expect(dueWork(s.journal,'g',now+120000)).toBeNull();
    const proposal = item(s.journal, 'Proposal')!;
    appendEvent(s.journal, 'g', { type:'note', kind:'memory.intention.allowed.v1', data:{intention:proposal.id, words:'yes'} });
    expect(dueWork(s.journal,'g',now)?.text).toContain('Proposal');
    await work.run({status:'done',task:proposal.mark,next:'Checked'},s.ctx);
    expect(dueWork(s.journal,'g',Date.parse('2026-12-13T00:00Z'))?.text).toContain('Later');
  } finally { rmSync(s.dir, {recursive:true,force:true}); }
});

test('a legacy commitment is assessed before action, not repeated by the clock during backoff', async () => {
  const s = setup();
  try {
    const { offered } = await import('../../brain/agenda');
    const now = Date.now();
    const text = 'Wait until the maintainer replies before publishing';
    appendEvent(s.journal, 'g', { type: 'note', kind: INTENTION_KIND, data: { text } });
    expect(dueWork(s.journal, 'g', now)?.text).toContain('Check the original request');
    expect(offered(known(readEvents(s.journal)), now)).not.toContain(text);
    for (const n of [1, 2]) expect(dueWork(s.journal, 'g', now + n * 60000)?.text).toContain('Resume');
    expect(dueWork(s.journal, 'g', now + 180000)?.text).toContain('paused');
    expect(dueWork(s.journal, 'g', now + 240000)).toBeNull();
    expect(workDueAt(readEvents(s.journal), now + 240000)).toBeUndefined();
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('one call records the goal; replay after the step wakes it once unless paused', async () => {
  for (const pause of [false,true]) {
    const s = setup();
    try {
      const request = appendEvent(s.journal,'g',{type:'stimulus',source:'terminal',text:'Write the guide; first check examples'});
      const args = {goal:'Write the guide',task:'Check examples',status:'waiting',next:'Waiting for CI'};
      await work.run(args,s.ctx);
      await work.run(args,s.ctx);
      const parent = item(s.journal,args.goal)!;
      expect(parent?.work?.after).toBe(item(s.journal,args.task)!.id);
      expect(parent.work?.recovery).toContain(request.id);
      const now = Date.now()+60000;
      expect(dueWork(s.journal,'restart',now)).toBeNull();
      if(pause) await work.run({task:parent.mark,status:'waiting',next:'Paused until resumed'},s.ctx);
      await work.run({task:args.task,status:'done',next:'Verified',evidence:'Examples passed'},s.ctx);
      const wake = dueWork(s.journal,'restart',now);
      if(pause) expect(wake).toBeNull(); else expect(wake?.text).toContain(args.goal);
      expect(dueWork(s.journal,'restart2',now)).toBeNull();
      expect(journalPast(s.journal).known().intentions).toHaveLength(1);
    } finally { rmSync(s.dir,{recursive:true,force:true}); }
  }
});

test('every committed prefix retains the project and replay cannot undo a later wait', async () => {
  const s = setup();
  try {
    const args = {goal:'Deliver release notes',task:'Validate samples',status:'queued',next:'Run tests'};
    await work.run(args,s.ctx);
    const events = readEvents(s.journal);
    expect(events).toHaveLength(1);
    expect(known(events).intentions.map(i=>i.text)).toEqual([args.task,args.goal]);
    if (library) {
      openStore(ray(),s.journal,undefined,[knownProjection()]).persist();
      openStore(ray(),s.journal,undefined,[knownProjection()]);
      expect(knownFrom(ray())).toEqual(known(events));
    }
    await work.run({task:args.task,status:'waiting',next:'Paused by owner'},s.ctx);
    const before = readEvents(s.journal);
    await work.run(args,s.ctx);
    expect(readEvents(s.journal)).toEqual(before);
  } finally { rmSync(s.dir,{recursive:true,force:true}); }
});

test('a step cannot wait on its goal even indirectly; refusal preserves the queue', async () => {
  const s = setup();
  try {
    await work.run({ goal: 'Deliver guide', task: 'Validate examples', status: 'queued', next: 'Run examples' }, s.ctx);
    const goal = item(s.journal, 'Deliver guide')!;
    await work.run({ task: 'Archive', status: 'waiting', after: goal.mark, next: 'Save the guide' }, s.ctx);
    const before = readEvents(s.journal);
    for (const after of [goal.mark, item(s.journal, 'Archive')!.mark]) {
      await expect(work.run({ task: 'Validate examples', status: 'waiting', after, next: 'Run examples' }, s.ctx)).rejects.toThrow('cycle');
      expect(readEvents(s.journal)).toEqual(before);
    }
    expect(dueWork(s.journal, 'restart', Date.now() + 60000)?.text).toContain('Validate examples');
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('an ending names the ready work taken up since it was started, newest first, and says nothing when there is none', async () => {
  const s = setup();
  try {
    await work.run({ status: 'queued', task: 'Earlier project', next: 'Await the suite' }, s.ctx);
    await Bun.sleep(5);
    const started = Date.now();
    await Bun.sleep(5);
    const held = () => known(readEvents(s.journal));
    // Nothing was taken up since: the ending is told as it always was.
    expect(aheadText(held(), started)).toBe('');
    // No start is known (a worker recorded before this): nothing is said.
    expect(aheadText(held(), undefined)).toBe('');
    await work.run({ status: 'queued', task: 'What the owner asked for meanwhile', next: 'Build the first screen' }, s.ctx);
    await Bun.sleep(5);
    await work.run({ status: 'waiting', task: 'Something that waits', next: 'The owner answers' }, s.ctx);
    await work.run({ status: 'queued', task: 'A second request', next: 'Start it' }, s.ctx);
    const text = aheadText(held(), started);
    expect(text).toStartWith('Since this was started you took up other work, and it is ready now:');
    expect(text).toContain(`${item(s.journal, 'What the owner asked for meanwhile')!.mark} What the owner asked for meanwhile`);
    expect(text.indexOf('A second request')).toBeLessThan(text.indexOf('What the owner asked for meanwhile'));
    expect(text).not.toContain('Earlier project');
    expect(text).not.toContain('Something that waits');
    expect(text).toEndWith('what waited for this comes after it.');
    // What the job was started for, taken up again after it: it is ready and newer, so it is named too, and the text leaves the choice.
    await work.run({ status: 'queued', task: item(s.journal, 'Earlier project')!.mark, next: 'Read the result' }, s.ctx);
    expect(aheadText(held(), started)).toContain('Earlier project');
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

for (const variant of ['identical', 'rephrased', 'event-only', 'zero rephrased', 'zero removed', 'after rephrased', 'distinct task', 'changed timer']) {
  test(`Responses work loop: ${variant}`, async () => {
    const stillInvalid = variant === 'distinct task' || variant === 'changed timer';
    const repeat = ['identical', 'rephrased', 'zero rephrased'].includes(variant);
    const { runTurn } = await import('../../brain/loop');
    const { toResponsesTools } = await import('../../brain/provider');
    const s = setup();
    const ctx: ToolContext = { ...s.ctx, workspace: s.dir, soul: s.dir, inbox: join(s.dir, 'inbox'),
      peers: join(s.dir, 'peers.json'), id: 'fixture', mutationCommit: null };
    try {
      await work.run({ status: 'queued', task: 'Fixture review', next: 'Request decision', outcome: 'Decision received' }, ctx);
      const intentions = () => known(readEvents(s.journal)).intentions;
      const before = intentions();
      const wait = { status: 'waiting', task: before[0]!.mark, next: 'Receive fixture decision' };
      const zero = variant.startsWith('zero');
      const after = variant === 'after rephrased';
      const invalid = after ? { ...wait, ownerAsk: 'Which fixture?', after: 'I12345678' } : zero ? { ...wait, check: 0 } : { ...wait, check: 1, ownerAsk: 'Which fixture?' };
      const second = variant === 'identical' ? invalid : repeat || after ? { ...invalid, next: 'Await fixture reply' }
        : variant === 'distinct task' ? { ...invalid, task: 'Other fixture' } : variant === 'changed timer' ? { ...invalid, check: 2 } : wait;
      const runs: string[] = [];
      const counted: typeof work = { ...work, run(args, ctx, signal, call) {
        runs.push(call!.id);
        return work.run(args, ctx, signal, call);
      } };
      appendEvent(s.journal, ctx.gen, { type: 'stimulus', source: 'terminal', text: 'Record fixture wait' });
      let round = 0;
      await runTurn({ journal: s.journal, gen: ctx.gen, ctx, tools: [counted], budgetChars: 200_000, system: () => 'Fixture',
        provider: async (messages, specs) => {
          switch (++round) {
            case 1:
              expect(toResponsesTools(specs)).toMatchObject([{ name: 'work', strict: false, parameters: { required: ['status', 'task', 'next'] } }]);
              return { text: '', toolCalls: [{ id: 'bad', name: 'work', args: invalid }] };
            case 2:
              expect(messages.slice(-3)).toMatchObject([
                { role: 'assistant', tool_calls: [{ id: 'bad', function: { name: 'work' } }] },
                { role: 'tool', tool_call_id: 'bad', content: expect.stringContaining(zero ? 'between 1 and 43200' : 'without after or check') },
                { role: 'user', content: expect.stringContaining('[memory] What you mean to do') },
              ]);
              expect(intentions()).toEqual(before);
              return { text: '', toolCalls: [{ id: 'second', name: 'work', args: second }] };
            case 3:
              if (stillInvalid) {
                expect(intentions()).toEqual(before);
                return { text: '', toolCalls: [{ id: 'corrected', name: 'work', args: wait }] };
              }
            default:
              return { text: 'Finished fixture', toolCalls: [] };
          }
        } });
      const events = readEvents(s.journal);
      const intents = events.filter(e => e.type === 'tool.intent').map(e => e.callId);
      expect(runs).toEqual(repeat ? ['bad'] : stillInvalid ? ['bad', 'second', 'corrected'] : ['bad', 'second']);
      expect(intents).toEqual(runs);
      expect(events.filter(e => e.type === 'note' && e.kind === 'work.invalid-retry.v1')).toHaveLength(repeat ? 1 : 0);
      expect(events.find(e => e.type === 'tool.result' && e.callId === 'second')).toMatchObject({ ok: !after && !repeat && !stillInvalid,
        ...(repeat ? { output: expect.stringContaining('Not retried:') } : {}) });
      if (after) expect(round).toBe(2);
      if (repeat || after) expect(intentions()).toEqual(before);
      else {
        expect(intentions()).toMatchObject([{ id: before[0]!.id, work: { status: 'waiting', next: wait.next, outcome: 'Decision received' } }]);
        expect(intentions()[0]!.work).not.toHaveProperty('checkAt');
        expect(dueWork(s.journal, ctx.gen, Date.now() + 86400000)).toBeNull();
      }
    } finally { rmSync(s.dir, { recursive: true, force: true }); }
  });
}

test('a turn of the owner\'s holds back the older work it did not take up, until what it took up is closed or the owner takes the older up again', async () => {
  const s = setup();
  try {
    let n = 0;
    const say = (source: string, text: string) => appendEvent(s.journal, 'g1', { type: 'stimulus', source, text });
    // As a turn journals a call: the intent, what the tool records, the result.
    const record = async (args: Record<string, unknown>): Promise<string> => {
      const callId = `c${n++}`;
      appendEvent(s.journal, 'g1', { type: 'tool.intent', callId, name: 'work', args });
      const out = String(await work.run(args, s.ctx));
      appendEvent(s.journal, 'g1', { type: 'tool.result', callId, ok: true, output: out });
      return out;
    };
    const now = () => Date.now() + 3_600_000 * ++n;
    const held = () => known(readEvents(s.journal));
    const back = () => [...heldBack(held())].map((id) => held().intentions.find((i) => i.id === id)!.text).sort();
    const resumed = () => dueWork(s.journal, 'g1', now())?.text ?? '';

    // A notification began the turn the older work was recorded in.
    say('agent:github', 'You were mentioned on pull request 7');
    await record({ status: 'queued', task: 'Older pull request', next: 'Answer the review' });
    expect(item(s.journal, 'Older pull request')).not.toHaveProperty('turned');
    expect(back()).toEqual([]);
    await Bun.sleep(5);

    // The owner turns it to another project: the older work is held back, by whatever tool the new was recorded.
    const turn = say('owner:zulip', 'Leave that, work on the web project now');
    await record({ status: 'queued', task: 'Web project', next: 'Read the layout' });
    appendEvent(s.journal, 'g1', { type: 'tool.intent', callId: 'i', name: 'intend', args: {} });
    appendEvent(s.journal, 'g1', { type: 'note', kind: INTENTION_KIND, data: { text: 'Tidy the web notes', origin: 'own' } });
    appendEvent(s.journal, 'g1', { type: 'tool.result', callId: 'i', ok: true, output: '' });
    expect(item(s.journal, 'Web project')?.turned).toBe(Date.parse(turn.ts));
    expect(item(s.journal, 'Tidy the web notes')?.turned).toBe(Date.parse(turn.ts));
    expect(back()).toEqual(['Older pull request']);
    expect(knownText(held(), '2026-06-01', '[memory]')).toContain('[held back: your owner turned you to other work since');
    expect(resumed()).toContain('Web project');

    // The newer work waits for a job: the older is ready, and is still not taken up, nor offered at a tick.
    say('work', 'Resume the web project');
    await record({ status: 'waiting', task: 'Web project', next: 'The build' });
    expect(await record({ status: 'queued', task: 'Older pull request', next: 'Answer the second review' })).toContain('It is held back');
    expect(back()).toEqual(['Older pull request']);
    expect(resumed()).not.toContain('Older pull request');
    expect(workDueAtOf(held(), Date.now())).toBeUndefined();
    expect(offered(held(), now())).not.toContain('Older pull request');
    expect(offered(held(), now())).toContain('Tidy the web notes');
    // A time set to look again at it is kept all the same.
    await record({ status: 'waiting', task: 'Older pull request', next: 'A review', check: 1 });
    expect(resumed()).toContain('The time you set to look again');
    // The line that hands out the species is sent in the owner's name, and turns the agent to nothing.
    say('terminal', UPDATE_LINE);
    await record({ status: 'queued', task: 'Take the species', next: 'Merge it' });
    expect(item(s.journal, 'Take the species')).not.toHaveProperty('turned');
    expect(back()).toEqual(['Older pull request']);
    await record({ status: 'done', task: 'Take the species', next: 'Taken' });
    await record({ status: 'queued', task: 'Older pull request', next: 'Answer the second review' });

    // What is taken on after the owner's turn is not held.
    await Bun.sleep(5);
    say('agent:github', 'You were mentioned on pull request 9');
    await record({ status: 'queued', task: 'Newer mention', next: 'Read it' });
    expect(back()).toEqual(['Older pull request']);
    expect(resumed()).toContain('Newer mention');
    await record({ status: 'done', task: 'Newer mention', next: 'Answered' });

    // The body's own record between turns, with no call under way and no settling after it, is no word of the owner's.
    say('terminal', 'How is it going?');
    appendEvent(s.journal, 'g1', { type: 'note', kind: 'memory.work.v1', data: { intention: item(s.journal, 'Older pull request')!.id, work: { status: 'queued', next: 'Resumed by the body', attempts: 1, resumeAt: 0 } } });
    say('work', 'Resume');
    expect(back()).toEqual(['Older pull request']);
    // The settling of a turn the owner began is the turn's own: what it records is taken up.
    say('terminal', 'And the release?');
    appendEvent(s.journal, 'g1', { type: 'assistant', text: 'I will list it.', toolCalls: [] });
    appendEvent(s.journal, 'g1', { type: 'note', kind: INTENTION_KIND, data: { text: 'Release', work: { status: 'queued', next: 'List what goes in', attempts: 0, resumeAt: 0 } } });
    expect(item(s.journal, 'Release')).not.toHaveProperty('turned');
    appendEvent(s.journal, 'g1', { type: 'note', kind: SETTLE_KIND, data: { next: 1, waiting: 0, closed: 0 } });
    expect(item(s.journal, 'Release')?.turned).toBeGreaterThan(Date.parse(turn.ts));
    expect(back()).toEqual(['Older pull request', 'Tidy the web notes', 'Web project']);
    await record({ status: 'done', task: 'Release', next: 'Listed' });

    // Closed, it gives way to what the owner turned the agent to before it, and when that is closed too the older work is free.
    expect(back()).toEqual(['Older pull request']);
    await record({ status: 'done', task: 'Web project', next: 'Shipped' });
    appendEvent(s.journal, 'g1', { type: 'note', kind: 'memory.intention.done.v1', data: { intention: item(s.journal, 'Tidy the web notes')!.id, how: 'tidied' } });
    expect(back()).toEqual([]);
    expect(resumed()).toContain('Older pull request');

    // The owner takes the older work up again while the newer is open: now the newer is held.
    say('owner:zulip', 'Start the docs');
    await record({ status: 'queued', task: 'Docs', next: 'Outline' });
    await Bun.sleep(5);
    say('owner:zulip', 'No, back to the pull request first');
    await record({ status: 'queued', task: 'Older pull request', next: 'Answer the third review' });
    expect(back()).toEqual(['Docs']);
    expect(resumed()).toContain('Older pull request');

    // The same from the past as the body asks it.
    expect(journalPast(s.journal).known().intentions.map((i) => [i.text, i.turned])).toEqual(held().intentions.map((i) => [i.text, i.turned]));
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});
