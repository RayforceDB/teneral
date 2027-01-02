import { ORDINARY, assembled, having } from './capabilities';
import { steady } from '../brain/steady';
import { providerFor } from '../brain/providers';
import { dailyOwnCap } from "../brain/budget";
import { REFUSED_KIND, SENT_KIND, configuredBudget, shares } from './adaptive-budget';
import { ownChanges, speciesRef, standing as speciesStanding } from '../species/species';
import { gitRemote } from '../species/github';
import { install as speciesInstall, retireStale, retiredText } from '../species/offer';
import { repoRoot } from '../immune/gates';
import { git } from '../immune/run';
import { SUBAGENT_KIND, Subagents, endedSubagent, limitsFrom, subagentsSince, subagentTool, tiersFrom } from './subagents';
import { dueIn, think } from '../heart/hold';
import { broken, freed, setAside } from '../heart/aside';
import { GLANCE_SAID, OVERHEARD_KIND, decide, glance, ignoredTalk, lastSaid, setDown, waitingTalk } from '../heart/glance';
import { aheadText, dueWorkOf, heldByInterrupt, workDueAtOf } from './work';
import { dueSchedule, scheduleDueAt } from './schedule';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DAY_MS, appendEvent, appendEvents, readEventsFrom, type JournalEvent } from '../brain/journal';
import { PAIRED_SOURCE } from '../brain/owners';
import { frameFrom, turnOwed } from '../brain/frame';
import { swapped } from '../brain/logbook';
import { assemble } from '../brain/memory';
import { DEFAULT_IMAGES, IMAGE_MAX_BYTES, imageRoute, imageStore, keepImage, rootOf } from './images';
import { runTurn, mayStayQuiet } from '../brain/loop';
import { ProviderError, connect, type Provider } from '../brain/provider';
import { PATIENCE, describeDelay, failureKind, refusalNote, whySilent, retryDelayMs, verdict, type FailureKind } from '../brain/retry';
import { recordStimulus, TIMER_MAX_MS, clockMayTick, clockTick, inbox, owner, ownerStimulus, terminal, watchJournal, type Sensor, type Stimulus } from './sensors';
import { sshHeal } from './ssh-heal';
import { RESULT_KIND, due, sitPortion, sittingOf, type Sitting } from '../brain/exam';
import { passagesOf } from '../brain/standing';
import { BACK_KIND, noteOf, parseWord, type Word } from '../brain/owned';
import { clockText } from './sensors';
import { TICK_HELD_KIND } from '../brain/idle';
import { REFLECTION_KIND, followUps, shownToLook, lookedAt, offered, shownLately, nothingOffered, silentSince, reportAsk, settle, kitsText, ownText, standingText, tickDueAt, tickDueOf } from '../brain/agenda';
import { WORK_KIND } from '../brain/known';
import { openServedPast, sourceOf } from '../brain/past';
import { openDoor } from './door';
import { bringModel, modelPin, modelState } from '../brain/model';
import { OVER_KIND, TROUBLE_KIND, ender, teller } from '../brain/trouble';
import { REMINDED_KIND, chooseReminder, chooseTalk, lately, lookedBy, REMINDER_LOOKED } from '../brain/reminded';
import { EPISODE_KIND, MERGE_KIND } from '../brain/remembered';
import { sleep } from '../brain/sleep';
import { birth, composeSystem, loadSoul } from '../brain/soul';
import { WHO_ASKED_KIND, soulWritten, whoNow } from '../brain/self';
import { KIN_NEWS_KIND, newsSince, speciesAccount } from './kin';
import { Owners, SPENT_KIND, readPairing } from './pairing';
import { TOOLS, killLiveBash, type Tool, type ToolContext } from './tools';
import { roomOf } from './room';
import { leftoversOf } from './leftovers';
import { KIT_API, gitTreeOf, kitVar, kitsPrompt, loadKits, looseCode, ownKitsOf, readInstalled, type Kits, type KitSensor } from './kits';
import { kitSettingsFile } from './kit-settings';
import { asKitTools, kitCore, names } from './kit-core';
import { KITS_REPOSITORY, primalOf, kitTool, kitsBehind } from './kit-tools';
import { updateTool } from './update-tool';
import { scriptTool } from './script';
import { SKILL_TOOLS, keepVerified, refreshSkillTools, keptSkills, offerFor, openSkills, seedBuiltIn, skillUse } from './skill-tools';
import { JOB_KIND, endedJob, jobHistory, jobsNow, jobsSince, stopCurrentJobs, stopPreviousJobs, stoppedUnder, tellStopped } from './jobs';
import { GATHER_MS, alongWith, dueEvents, gathered, together, waitingEvents } from './gather';
import { foregroundPrompt } from './prompt';
import { COMPARED_KIND, CONTACT_KIND, PARTICIPANT_KIND, PLACE_KIND, compareOnce, enter, meet, supposeAll, whoLines } from './participants';
import type { ChatMessage, Mode, Speaker } from './chat';
import { GOALS_KIND, goalsOf, towardTick } from '../brain/direction';
import { LATELY_MS, whereabouts } from './whereabouts';
import { HEARD_KIND, communityReads, openCommunity, type Heard, type How } from './community';
import { Teller } from './tell';
import { QUIET_RUN, attentionChosen, ensureHeard, modeFrom, typingFor } from './chat-tools';
import { Heart, REST_MINUTES, heartCommand, restInOf } from '../heart/coordinator';

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set`);
    process.exit(1);
  }
  return value;
}

const gen = env('TENERAL_GEN');
const journal = env('TENERAL_JOURNAL');
// The agent's past, for `recall` and `open`: asked of the database when its library is pinned and at hand, of the journal itself otherwise.
const organs = process.env.TENERAL_ORGANS ?? '';
/** Between two portions the database embeds while the agent waits, how long the agent listens for anything said to it. */
const EMBED_PAUSE_MS = 250;
/** How long after a fetch of the model failed it is tried again. */
const MODEL_RETRY_MS = 60 * 60_000;
let modelBusy = false, modelNext = 0;
const modelStop = new AbortController();
// What the body says of its own working: said as ever, and what says that something failed is set down too, so that the owner sees it (brain/trouble.ts).
// A state that has ended: the owner is not shown for a day a trouble that was over in a minute. Only of one that was open (brain/trouble.ts).
const ended = ender((data) => { appendEvent(journal, gen, { type: 'note', kind: OVER_KIND, data }); });
const say = teller((data) => { appendEvent(journal, gen, { type: 'note', kind: TROUBLE_KIND, data }); }, undefined, undefined, ended.over);
const past = await openServedPast(journal, organs === '' ? null : organs, say);
ended.from(() => past.notes([TROUBLE_KIND, OVER_KIND]));
// The owner's page and terminal ask the past here, by the functions the agent asks it with (body/door.ts).
const door = openDoor(journal, past, { gen, budget: () => budgetChoice.budgetChars }, say);
process.once('exit', () => door.close());
// What the body reads of the journal, asked of the past: the notes of some kinds, what the owner typed, and the end of the
// journal from the latest thing said to the agent on. None of it is the journal held whole.
const noted = (...kinds: string[]): JournalEvent[] => past.notes(kinds);
const ownerTyped = (): JournalEvent[] => past.stimuli(['terminal', PAIRED_SOURCE]);
const sinceSaid = (): JournalEvent[] => {
  const from = past.asked();
  const tail = from === null ? [] : readEventsFrom(journal, from);
  if (tail[0]?.type === 'stimulus') return tail;
  // Nothing was said yet, or the place leads to something else than a thing said: the past is asked for the latest
  // thing said that stands and what stands from there on, as for whether a turn is owed (`turnOwed` in brain/frame.ts).
  const said = past.chosen({ type: 'stimulus' }, true, 1)[0];
  return past.standingFrom(said === undefined ? 0 : past.places([said.id]).get(said.id) ?? 0);
};
const workspace = env('TENERAL_WORKSPACE');
// Which provider, over which protocol, with which credentials: brain/provider.ts reads that from the environment.
let provider: Provider;
try {
  provider = connect(process.env);
} catch (err) {
  say(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const formationWriter = { provider: providerFor(process.env.TENERAL_PROVIDER).id, model: env('TENERAL_MODEL') };
const heartbeatMinutes = Number(process.env.TENERAL_HEARTBEAT_MINUTES ?? '30');
// Minutes of the owner's silence after which the agent is at rest, and does what is its own: memories, looking ahead, ticks. Not a number of 0 or more, or not set: the default in heart/coordinator.ts. 0: always.
const restSet = Number(process.env.TENERAL_REST_MINUTES ?? '');
const restMs = (process.env.TENERAL_REST_MINUTES?.trim() ?? '') !== '' && restSet >= 0 ? restSet * 60_000 : REST_MINUTES * 60_000;
// Tokens a day that turns woken by a clock tick may spend. Unset: no cap; zero disables clock spending.
const ownTokensDay = dailyOwnCap(process.env.TENERAL_OWN_TOKENS_DAY);
// Hours between regular reports to the owner of what was done on the agent's own, when the owner asks for them. Unset or not positive: none.
// No report on a timer unless the owner asks for one: the agent owes no account of what it did in time of its own
// (brain/prompt.md). A report every 24 hours, the default until 11 Dec 2026, was a message owed to the clock, written whether there was
// anything to say or not.
const reportHours = Number(process.env.TENERAL_REPORT_HOURS) > 0 ? Number(process.env.TENERAL_REPORT_HOURS) : 0;
// Characters of the conversation shown as it happened. Not a positive number, or not set: the default in brain/logbook.ts.
const tailSet = Number(process.env.TENERAL_TAIL_CHARS);
// Characters the memories of older episodes may take. As above.
const logbookSet = Number(process.env.TENERAL_LOGBOOK_CHARS);
// The budget for this run, chosen from the journal's measurements against the window the provider table gives this model.
const budgetChoice = configuredBudget(noted(SENT_KIND, REFUSED_KIND), process.env);
// How much of the past a request shows: the owner's word where it is given, else a share of that budget (body/adaptive-budget.ts).
const tailChars = tailSet > 0 ? Math.floor(tailSet) : shares(budgetChoice.budgetChars).tailChars;
const logbookChars = logbookSet > 0 ? Math.floor(logbookSet) : shares(budgetChoice.budgetChars).logbookChars;
// Images in one request. Not a whole number of 0 or more, or not set: the default in body/images.ts. 0 sends none.
const imagesSet = process.env.TENERAL_IMAGES_PER_REQUEST?.trim() ?? '';
// The image store is `memory/images` in the directory that holds `memory/`, which the journal's own path gives.
const sight = { load: imageStore(rootOf(journal)), max: /^\d+$/.test(imagesSet) ? Number(imagesSet) : DEFAULT_IMAGES };
// What the owner sends in a chat, once the service has said it is theirs, enters the same content-addressed store as terminal images.
// A temporary file is required only because keepImage performs the byte-level image validation.
async function keepChatImage(bytes: Buffer): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-chat-image-'));
  const file = join(dir, 'upload');
  try { writeFileSync(file, bytes); return (await keepImage(rootOf(journal), file)).marker; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
/** What kind of individual this is. Until an individual can be born of a recipe there is one kind (body/capabilities.ts). */
const kind = ORDINARY;
const corePrompt = assembled(readFileSync(join(import.meta.dir, '..', 'brain', 'prompt.md'), 'utf8'), kind);
const letter = readFileSync(join(import.meta.dir, '..', 'BIRTH.md'), 'utf8');
const soulDir = env('TENERAL_SOUL');
// Talk that addressed nobody is glanced at before it costs a turn, unless the owner turned that off; on another model when one is named.
const GLANCE = process.env.TENERAL_GLANCE !== '0';
/** Whether a trouble brought to the agent is held until it is over (heart/hold.ts). */
const HOLD = process.env.TENERAL_HOLD !== '0';
const glanceProvider = process.env.TENERAL_GLANCE_MODEL?.trim() ? connect({ ...process.env, TENERAL_MODEL: process.env.TENERAL_GLANCE_MODEL.trim() }) : provider;
const soulHead = (): string => { for (const name of ['SOUL.md', 'identity.md']) { try { return readFileSync(join(soulDir, name), 'utf8'); } catch { /* the next one */ } } return ''; };
const inboxDir = env('TENERAL_INBOX');
const ownerDir = env('TENERAL_OWNER');
// The owner's accounts in every chat service: what they typed in their terminal, and what they paired (body/pairing.ts).
// What is known is also written beside the owner's directory, for `/owner` in their terminal to show.
const owners = new Owners({
  events: [...ownerTyped(), ...noted(SPENT_KIND)], emit: (s) => emit(s), note: (data) => { appendEvent(journal, gen, { type: 'note', kind: SPENT_KIND, data }); }, status: join(ownerDir, '..', 'owners.json'), log: say,
});
// Who said what where, in the same database when it is at hand: made from the journal's notes at every start.
const community = openCommunity(past.ray ?? null, noted(...communityReads()));
const id = env('TENERAL_ID');
/** The species' tools this kind has. Everything that advertises or hands out tools takes them from here. */
const baseTools = having(TOOLS, kind);
// Workers use only the base tools; the parent advertises its complete tool set to the skill registry.
const subagents = new Subagents({
  notes: () => noted(SUBAGENT_KIND),
  journal, gen, workspace, dir: join(dirname(workspace), 'subagents'), tools: baseTools, id,
  provider: process.env.TENERAL_SUBAGENT_MODEL?.trim() ? connect({ ...process.env, TENERAL_MODEL: process.env.TENERAL_SUBAGENT_MODEL.trim() }) : provider,
  limits: limitsFrom(process.env), budgetChars: budgetChoice.budgetChars,
  // The kinds of worker beside its own come with kits (body/kit-core.ts): each brings its own, with what a tier is for it.
  // What the agent wrote of a tier in body/agents.json stands before that.
  tiers: (() => { try { return tiersFrom(JSON.parse(readFileSync(join(import.meta.dir, 'agents.json'), 'utf8'))); } catch { return {}; } })(),
  ...(Number(process.env.TENERAL_AGENT_MINUTES) > 0 ? { agentMs: Math.floor(Number(process.env.TENERAL_AGENT_MINUTES) * 60_000) } : {}),
  // The heart finds its note at the next beat. End sleep or work at rest as an arrival would.
  onEnded: () => wake?.(),
});
// The kits the agent took, from beside its generations (body/kits.ts), and the tool that takes them. A kit is the
// agent's from its next request: the tool reads them again, and what it finds replaces what was there.
const kitsDir = join(dirname(workspace), 'kits');
let prompt = corePrompt.trimEnd();
let kitSensors: (() => void)[] = [];
/** Set once the sensors have somewhere to speak to; until then a kit's sensors wait. */
let startKitSensors: ((sensors: KitSensor[]) => (() => void)[]) | null = null;
let kitsNow: Kits = { loaded: [], problems: [], notes: [] };
/** The tools' context, once there is one: it names the tools the agent has. */
let toolsOf: ToolContext | null = null;
// The kits every agent of the species has, as the stem read them from this generation's species/primal.json. A body started by nothing of the stem's has none.
const primal = primalOf(process.env.TENERAL_PRIMAL);
// The tool that takes kits is held by itself: the kits an individual is born with are taken with it at the start, whether or not taking kits is among its hands.
const kitsHand = kitTool(kitsDir, { ...(process.env.TENERAL_KITS_REPOSITORY ? { repository: process.env.TENERAL_KITS_REPOSITORY } : {}), changed: () => readKits(), primal });
// Taking what the species brings into the workspace (body/update-tool.ts): the agent's own, and no worker's or script's.
const coreTools: Tool[] = having([...baseTools, ...SKILL_TOOLS, subagentTool(subagents), kitsHand, updateTool()], kind);
// Always there, like any other tool: what a script may call is said by each tool itself (body/script.ts).
// A kit's tools come after and are not a script's to call: nobody looks at each call of a script.
const ownTools: Tool[] = having([...coreTools, scriptTool(coreTools)], kind);
const allTools: Tool[] = [...ownTools];
/** When what is written down as taken last changed, as far as this body has read it. */
let kitsRead = 0;
const kitsChanged = (): number => { try { return statSync(join(kitsDir, '.installed.json')).mtimeMs; } catch { return 0; } };
/** How what each kit brought through its core is taken away when the kits are read anew. */
const kitDisposers: (() => void)[] = [];
/** What a kit may ask of this agent (body/kit-core.ts). Each part is asked when the kit uses it: most of it is made further down this file. */
const coreOf = (kit: string) => {
  const made = kitCore(kit, {
    api: KIT_API, id,
    emit: () => (startKitSensors === null ? null : emit),
    owners: (service) => ownersOn(service),
    who: whoSpeaks, peer: (service) => peerOn(service), mode: listening, heard: heardOn,
    // What was told on these sources, and what of them was set down for a glance (heart/glance.ts).
    delivered: (sources) => past.picked(sources, [OVERHEARD_KIND]),
    // The agent's own work, as it wrote it down itself: what it holds open and does not wait for its owner's word on, and what it published.
    concerns: (address) => past.known().intentions.some((i) => !i.waits && [i.text, i.work?.next, i.work?.outcome, i.work?.evidence, i.work?.recovery].some((said) => said !== undefined && names(said, address)))
      || past.ofType('offer.published').some((e) => e.type === 'offer.published' && names(e.url, address)),
    gathering: (source) => waitingEvents(past, source),
    entered: (service, place, members) => enter(journal, gen, noted(PLACE_KIND, PARTICIPANT_KIND, CONTACT_KIND), service, place, members === null ? null : members.map((m) => ({ service, ...m }))),
    notes: { put: (kind, data) => { appendEvent(journal, gen, { type: 'note', kind, data }); }, all: (kind) => past.notes([kind]) },
    // A kit's own database lies beside the agent's store, and is asked through the same server (brain/base.ts).
    base: { ray: () => past.ray ?? null, memory: dirname(journal) },
    // A kit's own request goes beside whatever turn runs: the pulse is the turn's to write.
    model: async (messages, signal) => { const reply = await provider(messages, [], { ...(signal ? { signal } : {}), mayPulse: () => false }); return { text: reply.text, ...(reply.usage ? { usage: reply.usage } : {}) }; },
    keepImage: keepChatImage, imageMaxBytes: IMAGE_MAX_BYTES, say,
    species: () => {
      const species = speciesRef(workspace, process.env.TENERAL_UPSTREAM);
      if ('problem' in species || !species.remote) return null;
      const url = git(workspace, 'remote', 'get-url', species.remote.name).trim();
      return url === '' ? null : { url, branch: species.remote.branch };
    },
    auth: process.env.TENERAL_AUTH,
    gen, worker: (driver, tiers) => subagents.bring(driver, tiersFrom({ [driver.name]: tiers ?? {} })[driver.name]),
    // The tools as they are when a kit's tool calls one: kits read anew have replaced theirs by then, and the context is made further down.
    hands: (name) => ({ tools: allTools, own: kitsNow.loaded.find((loaded) => loaded.name === name)?.tools.map((tool) => tool.spec.name) ?? [], kits: kitsNow.loaded.flatMap((loaded) => loaded.tools.map((tool) => tool.spec.name)), ctx: toolsOf }),
  });
  // Once: a kit refused after it was loaded is taken away then, and not again when the kits are read anew.
  let disposed = false;
  const dispose = (): void => { if (disposed) return; disposed = true; made.dispose(); };
  kitDisposers.push(dispose);
  return { core: made.core, dispose };
};
async function readKits(): Promise<string> {
  for (const dispose of kitDisposers.splice(0)) { try { dispose(); } catch { /* what it brought is left */ } }
  const kits = await loadKits(kitsDir, { workspace, journal }, ownTools.map((tool) => tool.spec.name), undefined, coreOf, primal?.trees ?? {});
  for (const problem of kits.problems) console.error(`[teneral] the kit ${problem.name} is not loaded: ${problem.why}`);
  // Each as the kit's own: what it calls through its core runs in the turn's context and is stopped with it (body/kit-core.ts).
  allTools.splice(ownTools.length, Infinity, ...kits.loaded.flatMap((kit) => asKitTools(kit.name, kit.tools)));
  const bins = kits.loaded.flatMap((kit) => kit.bins).join(':');
  if (bins === '') delete process.env.TENERAL_KIT_BINS; else process.env.TENERAL_KIT_BINS = bins;
  // A kit that brings programs has them told where its own answers lie (`TENERAL_KIT_<KIT>_SETTINGS`), and no other kit's:
  // the directory of all sign-ins is no command's to know (body/path.ts).
  const auth = process.env.TENERAL_AUTH;
  if (auth !== undefined && auth !== '') for (const kit of kits.loaded) if (kit.bins.length > 0) kit.vars[kitVar(kit.name, 'settings')] = kitSettingsFile(auth, kit.name);
  // Where each kit's archives lie, for its programs: said in the environment of what the body starts.
  for (const kit of kitsNow.loaded) for (const name of Object.keys(kit.vars)) delete process.env[name];
  for (const kit of kits.loaded) Object.assign(process.env, kit.vars);
  prompt = [corePrompt.trimEnd(), kitsPrompt(kits)].filter((part) => part !== '').join('\n\n');
  for (const stop of kitSensors.splice(0)) { try { stop(); } catch { /* a sensor that cannot stop is left */ } }
  if (startKitSensors !== null) kitSensors = startKitSensors(kits.loaded.flatMap((kit) => kit.sensors));
  kitsNow = kits;
  kitsRead = kitsChanged();
  if (toolsOf !== null) {
    try { refreshSkillTools(toolsOf, allTools.map((tool) => tool.spec.name)); }
    catch (err) { say(`[skills] verification after kit reload failed: ${err instanceof Error ? err.message : String(err)}`); }
  }
  return [
    kits.loaded.length === 0 ? 'You have no kits now.' : `Your kits now: ${kits.loaded.map((kit) => `${kit.name} ${kit.version}`).join(', ')}. Their tools are yours from your next request.`,
    ...kits.problems.map((problem) => `Not loaded, ${problem.name}: ${problem.why}`),
  ].join(' ');
}
await readKits();
// What every agent has is taken here with nobody asking, and nothing else is: one that is not here, or is here as another
// commit had it than the one this generation pins. A kit that cannot be taken now is tried at the next start. One the
// agent took from its own repository in place of the pinned one is left as it is: the kits' prompt reminds it to go back.
const taking: { kit: string; why: string; without: string }[] = primal === null ? [] : primal.kits.filter((kit) => { if (readInstalled(kitsDir)[kit]?.source === ownKitsOf(kitsDir)) return false; if (readInstalled(kitsDir)[kit]?.commit !== primal.commit) return true; try { return gitTreeOf(join(kitsDir, kit)) !== primal.trees[kit]; } catch { return true; } })
  .map((kit) => ({ kit, why: `${kit} is primal, and is not here as your species pins it (${primal.commit.slice(0, 12)})`, without: 'you are without what every agent has' }));
for (const { kit, why, without } of taking) {
  try { say(`[kits] ${why}; taking it. ${await kitsHand.run({ action: 'take', name: kit }, { workspace, journal, gen, mutationCommit: null } as ToolContext)}`); }
  catch (err) { say(`[kits] ${why}, and it could not be taken: ${err instanceof Error ? err.message : String(err)}. It is tried again at the next start, and you can take it yourself (\`kit\` with \`take\`, name \`${kit}\`); until then ${without}.`); }
}
const ctx: ToolContext = { isOwner: (service, user) => owners.is(service, user), workspace, journal, gen, mutationCommit: null, id, inbox: inboxDir, peers: env('TENERAL_PEERS'), soul: soulDir, past, community, toolNames: allTools.map(t => t.spec.name) };
/** What the body says to the owner in their chat when the model cannot. */
const tellOwner = new Teller({ journal, gen, past: { notes: (k) => { past.sync(); return past.notes(k); }, stimuli: (k) => past.stimuli(k) }, ctx, say: (line) => say(line) });
ctx.chooser = { provider: glanceProvider, note: (body) => { appendEvent(journal, gen, body); } };
toolsOf = ctx;
/**
 * The tools that wait for something now (a command that has not ended), each told when something arrives for the
 * agent: a waited command is then let go as a job and the turn goes on (`runBash` in body/tools.ts). The agent's own
 * clock arrives too: a turn that waits is not given a tick, so a command still waited for when a beat of the heart
 * has passed is let go as at a tick. Nothing is killed by either, and with the heart turned off only what arrives lets go.
 */
const waitingTools = new Set<() => void>();
ctx.arrives = (heard) => {
  waitingTools.add(heard);
  const beat = heartbeatMs > 0 ? setTimeout(heard, heartbeatMs) : undefined;
  return () => { waitingTools.delete(heard); clearTimeout(beat); };
};
ctx.skills = openSkills(ctx);
try { seedBuiltIn(ctx); } catch (err) { say(`[skills] the built-in skills were not seeded: ${err instanceof Error ? err.message : String(err)}`); }
// A verification holds for one generation: the enabled skills are verified again for this one, so that they go on being found and offered.
// Of everyone already met: who bears the name of someone on another service and so may be the same one. Asked of the owner, once; nothing is joined (body/participants.ts).
try {
  const met = noted(PARTICIPANT_KIND, CONTACT_KIND, COMPARED_KIND);
  const asked = supposeAll(journal, gen, met);
  if (asked > 0) say(`[contacts] ${asked} ${asked === 1 ? 'question' : 'questions'} set down for the owner about accounts that may be one person`);
  // And what a name cannot tell is the agent's own to go over, once.
  if (compareOnce(journal, gen, met)) say('[contacts] the agent was set to go over everyone it has met for accounts that are one person');
} catch (err) { say(`[contacts] look-alikes among those met were not gone over: ${err instanceof Error ? err.message : String(err)}`); }
try { const again = keepVerified(ctx); if (again > 0) say(`[skills] verified ${again} enabled ${again === 1 ? 'skill' : 'skills'} for this generation`); } catch (err) { say(`[skills] the enabled skills could not be verified again: ${err instanceof Error ? err.message : String(err)}`); }
// A previous generation's process groups must not write into the candidate under the new gates.
// Same-generation restarts keep their registry so `jobs` can list and stop them deliberately.
const stoppedJobs = stopPreviousJobs(journal, gen, noted(JOB_KIND));
if (stoppedJobs.length > 0) say(`[jobs] stopped previous-generation groups: ${stoppedJobs.join(', ')}`);
// What was stopped under the agent, by this start or as the process before it ended, is told to it once, with its other
// work: such a job is closed in the journal as it is killed, so nothing else would ever say that it had ended.
let stoppedLooked = false;
function stoppedJobsTold(): ReturnType<typeof tellStopped> {
  if (stoppedLooked) return null;
  stoppedLooked = true;
  try {
    const told = tellStopped(journal, gen, stoppedUnder(past.states('job', { state: 'stopped' }).map((row) => row.event)));
    if (told !== null) say('[jobs] the agent is told of jobs that were stopped under it');
    return told;
  } catch (err) { say(`[jobs] jobs stopped under the agent could not be looked for: ${err instanceof Error ? err.message : String(err)}`); return null; }
}
// Told to stop by whoever started this body: the stem, for a change of model, the owner's `back` or `down`, or a
// terminal that closed. A signal that is not handled ends the process where it stands, and nothing registered for
// its exit runs: a command in the middle of its run went on with nobody to end it, and what the store had
// gained was laid out again at the next start. So it is handled, and ends the process the ordinary way.
/**
 * Ends this body with `code`, the store written first: what was laid out since it was last written
 * is not laid out again by the next body. Every way out but the first failures of a start goes by
 * here, the hand-over to a new generation too, which is the commonest of them.
 */
function leave(code: number): never {
  try { past.sync(); past.persist(); } catch (err) { say(`[memory] the store could not be written: ${err instanceof Error ? err.message : String(err)}`); }
  process.exit(code);
}
/** Set once this body was told to stop. */
let toldToStop = false;
for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (toldToStop) return;
    toldToStop = true;
    // What runs now, with all it started: commands and scripts are killed here and once more as the process exits.
    killLiveBash();
    try { subagents.stopAll(); } catch { /* not made yet: nothing runs */ }
    try { stopBackground(); } catch { /* as above */ }
    // As one that was killed by the signal: never 0, which says the owner ended it in good order (stem/supervisor.ts).
    leave(signal === 'SIGTERM' ? 143 : 129);
  });
}
// A job the agent left running is not stopped for that: the same generation is started again and finds it, and tells
// the agent when it ends; another generation stops it before it works (above).
process.on('exit', () => { if (!toldToStop) stopCurrentJobs(journal, gen); });

let quitting = false;
let working = false;
let wake: (() => void) | null = null;
/**
 * True while a request of the agent's own is under way: settling a turn, a memory, a look ahead.
 * Such a request is given up only for something that calls for a turn. The journal grows for other
 * reasons too, a sensor's checkpoint or the stem's own records, and those must not end it.
 */
let resting = false;
/** Wakes only the sleep between beats; background requests install their own abort wake. */
let idleWake: (() => void) | null = null;
/** Owner stimuli journaled by this process: only these may shorten a failed turn's backoff. */
let ownerArrived = 0;
/** Aborts the turn in progress; null between turns. */
let current: AbortController | null = null;
/**
 * When the next try of a failed turn is due, or null when none is. After a provider-side failure
 * (a rate or usage limit) the turn is only retried at or after this time, unless something is said
 * to the agent first: that is in emit.
 */
let retryAt: number | null = null;
/**
 * How many things were said to the agent: by its owner, by anyone who wrote to it, by a service that
 * told it something. Each gets one try of a failed turn at once, whatever wait the failures had come
 * to: only whoever says it knows that a limit is over, and the agent had no way to learn it but its
 * own timer. What nobody said is not among them: a tick of the clock, the agent's own work coming due
 * or ending, and talk that addressed nobody. So a provider at its limit is asked as often as the
 * agent is spoken to, and no more.
 */
let saidArrived = 0;
/** The already-requested mutation to hand to the stem once no foreground terminal line is unanswered. */
let handoff: string | null = null;
/** The one turn given, after a mutation was requested, to an owner's line that arrived beside it has been run. */
let answeredBeside = false;
const terminalPrompt = foregroundPrompt(text => process.stdout.write(text));

/**
 * How the agent listens in a channel, for any service: what it chose, or what its own silence
 * there shows (body/chat-tools.ts). Asked for every message of a busy channel, so the answer is
 * kept for a minute rather than worked out from the whole journal each time.
 */
const listened = new Map<string, { at: number; mode: Mode }>();
// What the agent chose holds from its next message on, not a minute later: a channel it muted went on waking it meanwhile.
attentionChosen.add(() => listened.clear());
/**
 * A channel the agent takes part in is one it hears. Some services send a channel's ordinary talk
 * only to those who asked, and an agent that was only ever mentioned there would hear nothing else
 * and never know: so it asks by itself, once for each channel while this body lives, unless it
 * chose to hear nothing there (body/chat-tools.ts). Failing is not fatal; it is tried at the next start.
 */
const askedToHear = new Set<string>();
function hearIn(service: string, channel: string): void {
  const key = `${service}:${channel}`;
  if (askedToHear.has(key)) return;
  askedToHear.add(key);
  void ensureHeard(ctx, service, channel, { muted: past.stateOf('attention', [`${service}\n${channel}`]) === 'muted' })
    .then((asked) => { if (asked) say(`[chat] ${service} was not sending the talk of ${channel}; asked it to`); })
    .catch((err) => say(`[chat] ${service} could not be asked for the talk of ${channel}: ${err instanceof Error ? err.message : String(err)}`));
}
function listening(service: string, channel: { id: string; name: string }): Mode {
  const key = `${service}:${channel.id}`;
  const kept = listened.get(key);
  if (kept !== undefined && Date.now() - kept.at < 60_000) return kept.mode;
  const now = modeFrom(past, service, channel);
  // The first message from a channel in this life of the body: it is one the agent takes part in, so it is to hear it.
  if (kept === undefined) hearIn(service, channel.name);
  if (now.why === 'quiet' && kept?.mode !== 'mentions') say(`[chat] ${channel.name} on ${service}: woken ${QUIET_RUN} times running with nothing to say; listening for mentions only`);
  listened.set(key, { at: Date.now(), mode: now.mode });
  return now.mode;
}

/**
 * Who speaks in what a chat sensor is about to show: everyone not met before is recorded, and each
 * is shown with what the agent knows of them. For any service: only its name differs.
 */
function whoSpeaks(service: string, speakers: Speaker[]): string {
  // Whom it has met, the contacts and what was heard are notes; what it knows of them is asked of the past.
  const events = noted(PARTICIPANT_KIND, ...communityReads());
  const seen = speakers.map((s) => ({ service, id: s.id, name: s.name, ...(s.bot === undefined ? {} : { bot: s.bot }), ...(s.where === undefined ? {} : { met: s.where }) }));
  community.refresh(events);
  return whoLines(events, seen, meet(journal, gen, events, seen), community, past.known().facts, (ids) => past.direct(ids));
}

/**
 * Who has spoken to this agent, by service and id: a direct message, a mention, an answer to
 * something it said. Of those the service has not called people, these are the agents it has
 * dealings with, whose talk in a channel it hears (body/chat.ts). Read from the journal's own
 * notes of what was heard, so a restart forgets none of them.
 */
const SPOKE_TO_ME = new Set<How>(['dm', 'mention', 'quote']);
const dealings = new Set<string>();
for (const e of noted(HEARD_KIND)) {
  if (e.type !== 'note' || e.kind !== HEARD_KIND || typeof e.data !== 'object' || e.data === null || Array.isArray(e.data)) continue;
  const d = e.data as Partial<Heard>;
  if (typeof d.service === 'string' && typeof d.sender === 'string' && d.how !== undefined && SPOKE_TO_ME.has(d.how)) dealings.add(`${d.service}:${d.sender}`);
}
const peerOn = (service: string) => (sender: { id: string }): boolean => dealings.has(`${service}:${sender.id}`);

/** Every message a chat sensor takes is noted, for the table of who said what where (body/community.ts). Never its words: those are in the stimulus, when it was shown. */
function heardOn(service: string): (m: ChatMessage, how: How) => void {
  return (m, how) => {
    if (m.sender === undefined) return;
    if (SPOKE_TO_ME.has(how)) dealings.add(`${service}:${m.sender.id}`);
    appendEvent(journal, gen, { type: 'note', kind: HEARD_KIND, data: { service, id: m.id, place: m.place.replace(/\n/g, ' / '), where: m.where ?? m.place, sender: m.sender.id, name: m.sender.name, how } satisfies Heard });
  };
}

// A glance reads the overheard talk and what was decided of it, what the agent last said, and its agenda: each asked of the past.
const glanceDeps = () => ({
  journal, gen, provider: glanceProvider, who: soulHead, emit,
  asks: { said: saidLately, agenda: (now: number) => agendaNow(now), waiting: () => waitingTalk(past), ignored: () => ignoredTalk(past) },
});
/** What the agent last said in words (`lastSaid` in heart/glance.ts): looked for from the journal's end, further back while too few are found. */
function saidLately(): string[] {
  const upTo = past.count();
  for (let back = 200; ; back *= 4) {
    const from = Math.max(0, upTo - back);
    const said = lastSaid(past.standingFrom(from, upTo));
    if (said.length >= GLANCE_SAID || from === 0) return said;
  }
}
/** The glance being made beside a running turn, if one is. */
let glancing: Promise<unknown> | null = null;
function glanceBeside(): Promise<unknown> {
  // What fails in it (the journal could not be written) is said and ends nothing: the talk still waits, and the heart glances at it at rest.
  // Begun a moment later, so that what one sensor tells in one go is decided in one request.
  glancing ??= Promise.resolve().then(() => decide(glanceDeps()))
    .then((decided) => { if (decided !== null) say(`[glance] overheard talk, beside the turn: ${decided}`); })
    .catch((err: unknown) => { say(`[glance] the glance beside the turn failed: ${err instanceof Error ? err.message : String(err)}`); })
    .finally(() => { glancing = null; });
  return glancing;
}

// A stimulus is on disk before anything reacts to it, so a crash right after cannot lose it.
function emit(s: Stimulus): void {
  if (s.source === 'terminal') terminalPrompt.submitted();
  if (s.source === 'terminal' && heartCommand(s.text)) {
    heart.requestPulse();
    // A pulse is work for the next beat, not a cancellation of reflection, memory or a live turn.
    idleWake?.();
    return;
  }
  if (s.overheard !== undefined && GLANCE) {
    // Talk that addressed nobody is set down and glanced at by the heart before a turn is spent on it (heart/glance.ts).
    if (setDown(journal, gen, waitingTalk(past), { ...s, overheard: s.overheard })) {
      // While a turn runs the heart is not asked: the deciding is done beside it, so that what concerns the agent reaches that turn.
      if (working) glanceBeside();
      idleWake?.();
    }
    return;
  }
  recordStimulus(journal, gen, s);
  for (const heard of [...waitingTools]) heard();
  // A typed line may name one of the owner's chat accounts, or take the accounts of a service back (brain/owners.ts).
  if (s.source === 'terminal' && / (is|account is) me$/i.test(s.text.trim())) owners.heard(ownerTyped());
  if (ownerStimulus(s)) ownerArrived += 1;
  if (s.source !== 'clock' && s.source !== 'work' && s.overheard === undefined) {
    saidArrived += 1;
    retryAt = null;
  }
  wake?.();
}

/**
 * The owner asked for the work in progress to stop: only the owner's channel can (body/sensors.ts).
 * A turn that is running is aborted, and journals that itself (brain/loop.ts). A turn that is owed
 * but not running, because it failed and waits to be tried again or is only about to begin, is
 * ended here. When nothing is owed there is nothing to stop and the request is dropped: it is
 * never kept for a turn that has not been asked for yet.
 */
function interrupt(): void {
  if (current !== null) return current.abort();
  if (!turnOwed(past, journal)) return;
  appendEvent(journal, gen, { type: 'turn.interrupted' });
  say('[interrupted]');
  wake?.();
}

/** The owner's words about memory that are not journaled yet (brain/owned.ts). */
const words: Word[] = [];

/**
 * The owner said something about the agent's memory. It is journaled between turns, never in the
 * middle of one, so that a note stands at a place where nothing is half done. Taking the
 * conversation back also ends the turn in progress: that turn belongs to what is taken back.
 */
function ownerWord(text: string): void {
  const word = parseWord(text);
  if (word === null) return say('[owner] a word about memory that could not be read was dropped');
  words.push(word);
  if (word.do === 'back') current?.abort();
  wake?.();
}

/** The owner asked in their terminal for one of their chat accounts to be paired (body/pairing.ts). The code is kept here and never journaled. */
function ownerPairing(text: string): void {
  const pairing = readPairing(text);
  if (pairing === null) return say('[owner] a pairing that could not be read was dropped');
  owners.offer(pairing);
}
/** The owner's accounts of one service, as a chat adapter asks about them. */
function ownersOn(service: string) {
  owners.serves(service);
  return { is: (id: string) => owners.is(service, id), claim: (m: ChatMessage) => owners.claim(service, m), any: () => owners.any(service) };
}

/** Journals the owner's words that wait. A word about something the journal does not hold is dropped. */
function settleWords(): void {
  for (const word of words.splice(0)) {
    // Only the events the word names are looked up: whether they are there, and what they are.
    const names = word.do === 'withdraw' ? word.ids : [word.do === 'back' ? word.to : word.event];
    const note = noteOf(word, names.flatMap((id) => { const found = past.around(id, 0, 0); return found === null ? [] : [found.events[found.at]!]; }));
    if (note === null) say(`[owner] nothing in the journal for the word "${word.do}"; it was dropped`);
    else appendEvent(journal, gen, note);
  }
}

/**
 * The species, heard from now and then, and the agent's own offers looked over against it: one the species has moved past can no longer
 * go out, so it is retired here and the agent is told, to make again what is still wanted. The
 * owner is asked nothing and sees only offers that can go out.
 */
const OFFERS_FIRST_MS = 60_000;
const OFFERS_EVERY_MS = 10 * 60_000;
let offersLookAt = Date.now() + OFFERS_FIRST_MS;
/** That look, when its time has come; what the agent is told when an offer was retired, or null. The heart asks (heart/coordinator.ts). */
function staleOffers(now: number): Stimulus | null {
  if (now < offersLookAt) return null;
  offersLookAt = now + OFFERS_EVERY_MS;
  try {
    const install = speciesInstall(repoRoot(import.meta.dir));
    // Hear where the species stands: the owner's screen says what it brings (/update) from this, and
    // an offer is stale against this. A fetch only moves the remote's own refs; nothing is merged.
    const species = speciesRef(workspace, process.env.TENERAL_UPSTREAM);
    if (!('problem' in species) && species.remote) gitRemote(install.root, install.auth, ['fetch', '--quiet', species.remote.name, species.remote.branch]);
    const gone = retireStale(install);
    return gone.length > 0 ? { source: 'species', text: retiredText(gone) } : null;
  } catch { return null; /* no install around this body, or no species known here: nothing to retire */ }
}

const sensors: Sensor[] = [
  // The terminal this process was started in, if any. In the background there is none: the input ends at once and the rest go on.
  terminal(console, () => {
    quitting = true;
    // Foreground /quit is an exit, unlike ./one talk's detach: abort the live provider/tool turn.
    // runTurn journals its interruption and bounded cleanup before the main loop exits normally.
    current?.abort();
    wake?.();
  }),
  // The owner's lines from `./one talk`, which may come and go while this process lives.
  owner(ownerDir, interrupt, ownerWord, ownerPairing),
  inbox(inboxDir, ctx.id, ctx.peers),

  // Optional SSH self-heal: when a persistent key directory is named, keep the ephemeral ~/.ssh
  // linked to it across a home wipe (container recreate). Off unless TENERAL_SSH_AUTH_DIR is set, so
  // the species is not forced to run it. Emits no stimulus.
  ...((process.env.TENERAL_SSH_AUTH_DIR ?? '') !== '' ? [sshHeal({ sshAuthDir: process.env.TENERAL_SSH_AUTH_DIR! })] : []),
];

/** The requests of the agent's own conversation, held from one to the next (brain/steady.ts). */
const requests = steady();

/** One turn. Returns what was thrown, or null when it ran to its end. */
/** Whether the model answered in the turn that ended last: an interrupted one failed at nothing, and shows nothing of the provider either. */
let modelAnswered = false;
async function turn(): Promise<{ error: unknown } | null> {
  modelAnswered = false;
  // Any wake except the owner's terminal/birth may settle quietly. Keep streamed markers out of the terminal.
  const quietTick = mayStayQuiet(sourceOf(past.latest('stimulus')));
  const genericTyping = typingFor(workspace);
  const ownerBefore = ownerArrived;
  // To stderr, so the terminal is not silent for the minutes a reply or a tool can take.
  // A kit taken from outside the body (`./one setup <kit>` takes one for the owner), or set up there, is the agent's from its next turn.
  if (kitsChanged() !== kitsRead) await readKits();
  say('[thinking]');
  current = new AbortController();
  try {
    const outcome = await runTurn({
      journal, gen, provider, tools: allTools, ctx, tailChars, logbookChars, sight,
      // Each request goes on from the one before, across turns, until it no longer fits its budget.
      steady: requests,
      // Older memories the thing just said brings back: the search `recall` makes, asked once for each thing said, also in the middle of a turn. One a later memory made outdated is left out.
      // The latest reminders are asked of the past: the turn hands over only the end of the journal it holds.
      // A skill the agent keeps that fits what was said: offered by a line, opened by the agent if it judges that it fits.
      offer: (question) => offerFor(ctx, question),
      // What was said in another language than English is put into English first: the memories are written in it (brain/reminded.ts).
      remind: async (question, inFront) => {
        const by = await lookedBy(question, glanceProvider, current?.signal);
        past.sync();
        const before = past.notes([REMINDED_KIND]);
        return chooseReminder(past.find(by, { kinds: ['memory'], limit: REMINDER_LOOKED, words: true }), inFront, lately(before), past, lately(before, 'lines'));
      },
      talk: (e, request) => { past.sync(); return chooseTalk(past, e, request); },
      aside: {
        leaveOut: (shown, times) => { past.sync(); return setAside({ journal, gen, past, shown, times, provider: glanceProvider, say, ...(current === null ? {} : { signal: current.signal }) }); },
        freed: () => { past.sync(); const what = freed({ journal, gen, past, say }); if (what !== null) void tellOwner.aside(`${what.length === 1 ? 'one text' : `${what.length} texts`} (from ${[...new Set(what)].join(', ')})`); },
      },
      imageRoute: imageRoute(process.env), budget: budgetChoice,
      // Composed again every round: the agent may have just rewritten its soul.
      system: () => composeSystem(prompt, soulDir, journal),
      onText: (t) => { console.log(`\n${t}\n`); terminalPrompt.answered(); },
      // Once the owner has said something in the middle of such a turn, what follows is said to them and is printed like any reply.
      onDelta: (t) => { if (!quietTick || ownerArrived !== ownerBefore) console.log(t); },
      onTool: (name) => say(`[tool] ${name}`),
      // The next tick, later the more ticks in a row came to nothing: the cache is kept warm until it when it is near.
      nextWake: nextTickAt,
      // The chat adapter shows composition only for the exact stimulus that warrants it.
      onTyping: genericTyping,
      signal: current.signal,
    });
    if (outcome === 'mutation') handoff = ctx.mutationCommit;
    // Not a failure: nothing is counted and nothing is tried again. The loop below finds no turn owed and waits.
    if (outcome === 'interrupted') say('[interrupted]');
    else modelAnswered = true;
    return null;
  } catch (error) {
    return { error };
  } finally {
    current = null;
    past.sync();
    broken({ journal, gen, past });
  }
}

/** Sleeps until a sensor emits or the agent is told to quit, or for `ms` when given. True when it was woken, false when the time ran out. */
function idle(ms?: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    // A delay longer than a timer holds would fire at once.
    const timer = ms === undefined ? undefined : setTimeout(() => resolve(false), Math.min(ms, TIMER_MAX_MS));
    wake = () => { clearTimeout(timer); resolve(true); };
    idleWake = wake;
  }).then((woken) => { wake = null; idleWake = null; return woken; });
}

/** How long after a memory could not be formed before the next try. The episode waits; nothing is lost by waiting. */
const REST_RETRY_MS = 15 * 60_000;
let restNotBefore = 0;

/**
 * A request of rest that is under way: a memory, a wider memory, a look ahead. It is begun only at
 * rest, but something arriving does not end it. The turn that answers what arrived runs beside it,
 * and what the request formed is journaled when no turn is running: a note that changed what a
 * turn is shown, in the middle of it, would cost the turn its provider's cache. A request thrown
 * away at the first message is paid for and comes to nothing, which is how most of them ended.
 */
let background: { done: Promise<boolean>; stop: AbortController } | null = null;
const stopBackground = (): void => { background?.stop.abort(); };
/** What a request beside a turn formed, waiting for the turn to end. */
const formed: Parameters<typeof appendEvent>[2][][] = [];
function journalFormed(): void {
  for (const bodies of formed.splice(0)) appendEvents(journal, gen, bodies);
}

/**
 * What the agent does at rest: it forms one memory, of the oldest episode that is over and has
 * none, or does the next thing of that kind (brain/sleep.ts). Returns false when there was nothing
 * to do, or no use in trying now; true also when something arrived while the request goes on.
 */
async function rest(): Promise<boolean> {
  if (background === null) {
    // An exam under way is of the memory as it is: nothing is written into it, or looked for to write, between two portions.
    if (sitting !== null) return false;
    if (Date.now() < restNotBefore) return false;
    const stop = new AbortController();
    const done = sleep({
      writer: formationWriter,
      skills: () => keptSkills(ctx),
      ownTokensDay,
      quotas: () => subagents.quotas(),
      journal, gen, specs: baseTools.map((t) => t.spec), budgetChars: budgetChoice.budgetChars, tailChars, logbookChars,
      // While a turn runs, the pulse file says what the turn is doing, not this.
      provider: (messages, specs, options) => provider(messages, specs, { ...options, mayPulse: () => !working }),
      system: () => composeSystem(prompt, soulDir, journal),
      signal: stop.signal,
      append: (bodies) => { if (working) formed.push(bodies); else appendEvents(journal, gen, bodies); },
      asked: past,
      species: () => { const s = speciesStanding(workspace, process.env.TENERAL_UPSTREAM); return s === null ? '' : standingText({ name: s.name, behind: s.behind }); },
      places: (words) => placesNow(Date.now(), words),
      own: () => { const ref = speciesRef(workspace, process.env.TENERAL_UPSTREAM); const own = ownChanges(workspace, process.env.TENERAL_UPSTREAM); return 'problem' in ref || own === null ? '' : ownText(ref.name, own); },
      // A kit taken from another place, before kits came only from the species and the agent itself, cannot be taken again: it is not told as behind.
      kits: async () => kitsText((await kitsBehind(kitsDir, { primal })).filter((k) => k.source === (process.env.TENERAL_KITS_REPOSITORY ?? KITS_REPOSITORY) || k.source === ownKitsOf(kitsDir))),
      files: () => looseCode(workspace, dirname(dirname(kitsDir)), kitsNow.loaded),
      ownTools: () => { const taken = readInstalled(kitsDir); return kitsNow.loaded.filter((k) => taken[k.name]?.source === ownKitsOf(kitsDir)).flatMap((k) => k.tools.map((t) => t.spec.name)); },
      room: () => roomOf([dirname(journal), workspace, tmpdir()], tmpdir()),
      leftovers: () => leftoversOf([dirname(dirname(journal)), workspace, tmpdir()], [...jobHistory(past.notes([JOB_KIND])).values()].filter((j) => j.state === 'running').map((j) => j.pgid)),
      standing: () => passagesOf(soulDir, kitsNow.loaded),
    }).then((slept) => {
      const said = { remembered: 'formed a memory', merged: 'made several memories into one', sorted: 'looked for lessons that say the same', reflected: 'looked over what it is doing', quarantined: 'no memory could be formed of one stretch; it stays in the journal as it happened' };
      if (slept === 'remembered' || slept === 'merged' || slept === 'sorted' || slept === 'reflected' || slept === 'quarantined') say(`[memory] ${said[slept]}`);
      return slept !== 'nothing';
    }, (err) => {
      if (stop.signal.aborted) return true;
      // Not a failed turn: nobody waits for this, so it is neither counted nor journaled, only tried again later.
      say(`[memory] could not form a memory now: ${err instanceof Error ? err.message : String(err)}`);
      restNotBefore = Date.now() + REST_RETRY_MS;
      return false;
    }).finally(() => {
      background = null;
      // The loop may be asleep with more to remember: let it look again.
      idleWake?.();
    });
    background = { done, stop };
  }
  const { done } = background;
  let arrived!: () => void;
  const woken = new Promise<true>((resolve) => { arrived = () => resolve(true); });
  wake = arrived;
  resting = true;
  try {
    return await Promise.race([done, woken]);
  } finally {
    wake = null;
    resting = false;
  }
}

// Everything above loaded and parsed: this generation can start.
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
process.on('exit', () => subagents.stopAll());
// Those that were running when the body last stopped go on, when they are this generation's and their copies are still there.
{
  const { resumed, closed } = subagents.recover();
  if (resumed.length > 0) say(`[subagent] going on after the restart: ${resumed.join(', ')}`);
  if (closed.length > 0) say(`[subagent] closed as cut off: ${closed.join(', ')}`);
}
/** When this body started: the clock counts from here until it has given a tick of its own. */
const startedAt = Date.now();
const heartbeatMs = heartbeatMinutes * 60_000;
/**
 * The conversation since the thing said before the last report to the owner, which is all `reportAsk` reads (brain/agenda.ts):
 * read once, and added to as the journal grows. Read again from its beginning when a later report moves it, or when a
 * conversation was taken back, which changes what stands.
 */
let reported = { from: -1, upTo: 0, events: [] as JournalEvent[] };
function sinceReport(): JournalEvent[] {
  const from = past.stands().report, upTo = past.count();
  if (reported.from !== from) reported = { from, upTo: from, events: [] };
  if (upTo > reported.upTo) {
    const more = past.standingFrom(reported.upTo, upTo);
    reported = more.some((e) => e.type === 'note' && e.kind === BACK_KIND) ? { from, upTo, events: past.standingFrom(from, upTo) } : { from, upTo, events: [...reported.events, ...more] };
  }
  return reported.events;
}
/** What a tick asks when it is time to tell the owner what the agent did on its own; '' when it is not. */
const report = (now: number, everyMs: number | undefined = reportHours * 3_600_000): string => reportAsk(sinceReport(), now, everyMs, past.known());
/** Where the agent is among people, and with its goals what its own time is for (brain/direction.ts). */
/** The most stimuli read for what people said last: a busy week of a channel is under this. */
const WORDS_READ = 3000;
const placesNow = (now: number, words = false): string => {
  const heard = past.notes([HEARD_KIND]);
  // Asked of the services something was heard on, not of everything that ever woke the agent.
  const services = [...new Set(heard.map((e) => (e.type === 'note' ? (e.data as { service?: unknown } | null)?.service : undefined)).filter((s): s is string => typeof s === 'string'))];
  const sources = services.flatMap((s) => [s, `agent:${s}`, `owner:${s}`]);
  return whereabouts(heard, now, words && sources.length > 0 ? past.chosen({ type: 'stimulus', sources, since: new Date(now - LATELY_MS).toISOString() }, true, WORDS_READ).reverse() : []);
};
const toward = (now: number): string => towardTick(goalsOf(past.notes([GOALS_KIND])), placesNow(now));
/** The agenda as a tick offers it (`agendaFor` in heart/coordinator.ts), a pulse asked for by hand and a glance read it: with a report asked for only as often as the owner set, and never when they set none. */
const agendaNow = (now: number): string => {
  const held = past.known();
  return offered(held, now, shownLately(past, held), report(now), toward(now));
};
/** When the next tick of the clock is due; undefined with no clock. */
function nextTickAt(): number | undefined {
  const s = past.stands();
  const ready = heartbeatMs > 0 && Date.parse(s.clock) < startedAt ? past.known() : undefined;
  return tickDueAt(s.idle, s.clock, startedAt, heartbeatMs, ready);
}
/** Whether a tick would put the same question to an agent that just answered it with nothing: nothing arrived, was overheard, became ready, is news or changed what it goes by. */
function sameQuestion(now: number): boolean {
  const asked = past.latest('stimulus');
  if (!silentSince(past.stands().idle, asked, past.latest('assistant'), now) || !nothingOffered(past.known(), now, report(now))) return false;
  const since = past.notes([HEARD_KIND, OVERHEARD_KIND, GOALS_KIND]).at(-1);
  return !(since !== undefined && since.ts > asked!.ts) && whoNow(past.notes([EPISODE_KIND, WHO_ASKED_KIND]), soulWritten(soulDir)) === null && !newsOfKind()?.text;
}
/** Whether time of its own may be given now. Heartbeat and /heart share the same pulse construction; only the owner command is manual. */
function mayTick(now: number): boolean {
  // Past what the owner allows a day for time of its own, there is no tick: whatever arrives is still answered.
  if (!clockMayTick(sinceSaid(), soulDir) || (ownTokensDay !== null && past.ownSpent(now - DAY_MS) >= ownTokensDay)) return false;
  // Time of its own is time at rest: no tick while the owner is in conversation, and fewer when the
  // last ones came to nothing. An agenda with nothing ready does not hold a tick back: that is when
  // an idea of its own has room, and an agent that is never asked has no moment to have one. Asked and
  // answered with nothing, it is asked again when something has changed, or a day later.
  const stands = past.stands();
  if (restInOf(stands.owner, now, restMs) !== 0 || !tickDueOf(stands.idle, stands.clock, now, heartbeatMs)) return false;
  if (loadSoul(soulDir).trim() !== '') {
    if (!sameQuestion(now)) return true;
    // Written down, so that it counts as the idle tick it would have been: for the pace of the clock and for the look ahead, also after a restart.
    appendEvent(journal, gen, { type: 'note', kind: TICK_HELD_KIND, data: {} });
    return false;
  }
  // A meeting left unfinished: the owner may have typed nothing yet, so their silence is counted from the last word said by either side,
  // and the agent is asked to go on alone a few times, not for ever.
  const lastWord = Math.max(...[past.latest('stimulus'), past.latest('assistant')].map((e) => Date.parse(e?.ts ?? '') || startedAt));
  return introTicks < INTRO_TICKS && now - lastWord >= restMs;
}
/** How many times a body asks an agent whose owner left the first meeting to write its soul and begin. */
const INTRO_TICKS = 3;
let introTicks = 0;
/** What a tick offers; what waits and is offered for a look is not offered again before a wait that doubles. */
function tickAgenda(now: number): Exclude<ReturnType<NonNullable<Parameters<typeof clockTick>[3]>>, string> {
  if (loadSoul(soulDir).trim() === '') { introTicks += 1; return { noted: [], text: 'Your introduction is unfinished and your owner is away. Write SOUL.md and OWNER.md from what you know, leaving unknown details open, and choose a first useful step. You can revise them together later.' }; }
  const text = agendaNow(now);
  const shown = shownToLook(followUps(past.known(), now));
  for (const item of [...shown.untimed, ...shown.waiting]) {
    if (item.work !== undefined) appendEvent(journal, gen, { type: 'note', kind: WORK_KIND, data: { intention: item.id, work: lookedAt(item.work, now) } });
  }
  // Who it is now, when it has lived enough since it last said (brain/self.ts). Asked in time of its own alone, where it can write.
  const who = whoNow(past.notes([EPISODE_KIND, WHO_ASKED_KIND]), soulWritten(soulDir));
  const news = newsOfKind();
  return {
    text: [text, ...(news?.text ? [news.text] : []), ...(who === null ? [] : [who.text])].join('\n\n'),
    noted: [...(news === null ? [] : [news.note]), ...(who === null ? [] : [{ type: 'note' as const, kind: WHO_ASKED_KIND, data: { lived: who.lived } }])],
  };
}
/** What happened among its kind since it was last told (body/kin.ts), from the species as `staleOffers` last heard it: nothing is asked of the network here. */
function newsOfKind(): ReturnType<typeof newsSince> {
  try {
    const species = speciesRef(workspace, process.env.TENERAL_UPSTREAM);
    return 'problem' in species ? null : newsSince(past.notes([KIN_NEWS_KIND]), workspace, species.ref, id, speciesAccount(workspace, species.remote?.name));
  } catch { return null; /* asked again at the next tick, from where it was: news is no reason to lose the time it would have come with */ }
}
/** The length of the journal when the store was last written out before a sleep. */
let tidiedAt = -1;
/** The memory's exam under way: gone on with a portion at a time, between looks whether anything arrived (`sitPortion`). */
let sitting: Sitting | null = null;
/** The store is written out at most this often while the body runs, and once more when it ends. */
const STORE_WRITE_MS = 5 * 60_000;
let storeWrittenAt = Date.now();
/** How often a job the agent left running is looked at, while there is one: its end sends no signal of its own. */
const JOB_LOOK_MS = 2000;
// When an ending of the agent's own work (a job, a subagent) was first seen and not yet told: see body/gather.ts.
let endingSince: number | undefined;
/**
 * The jobs and subagents that have ended, told as one wake, once nothing more of that work runs or the first of them
 * has waited GATHER_MS; null while there is nothing to tell or it is being gathered. While endings are gathered, no
 * other work of the agent's own is started either: it would be a turn of its own, with the endings right behind it.
 */
function endings(now: number): ReturnType<typeof together> {
  const jobs = past.states('job', { state: 'running', gen }).map((row) => row.event);
  const subs = past.states('subagent', { state: 'ended' }).map((row) => row.event);
  const { ended, running } = jobsNow(jobs, gen);
  if (ended === 0 && subs.length === 0) { endingSince = undefined; return null; }
  endingSince ??= now;
  const working = running > 0 || past.states('subagent', { state: 'running' }).length > 0 || past.states('subagent', { state: 'queued' }).length > 0;
  if (!gathered(endingSince, now, working)) return null;
  endingSince = undefined;
  // Read before they are told: telling closes their records.
  const since = [jobsSince(jobs, gen), subagentsSince(subs)].filter((t): t is number => t !== undefined);
  const told = together([endedJob(journal, gen, jobs), endedSubagent(journal, gen, subs)]);
  const ahead = told === null ? '' : aheadText(past.known(), since.length === 0 ? undefined : Math.min(...since), now);
  return told === null || ahead === '' ? told : { ...told, text: `${told.text}\n\n${ahead}` };
}
const heart = new Heart({
  // What the heart reads for itself, asked of the past.
  asks: { owed: () => turnOwed(past, journal), owner: () => past.stands().owner, known: () => past.known(), pulse: (now) => ({ source: 'clock', text: `${clockText(new Date(now))} ${agendaNow(now)}` }) },
  born: () => loadSoul(soulDir).trim() !== '',
  emit,
  overheard: () => GLANCE && (past.states('overheard', { state: 'waiting' }).length > 0 || past.states('overheard', { state: 'ignored' }).length > 0),
  glance: async () => {
    // Given up for whatever arrives and calls for a turn, as the settling below is: the owner's line does not wait for a
    // glance at other people's talk to come back. The talk waits, and is glanced at after that turn.
    const woken = new AbortController();
    wake = () => woken.abort();
    resting = true;
    try {
      // One that was begun beside the turn that has just ended is let finish: the same talk is not decided twice.
      if (glancing !== null) await Promise.race([glancing, new Promise<void>((resolve) => woken.signal.addEventListener('abort', () => resolve(), { once: true }))]);
      if (woken.signal.aborted) return;
      const decided = await glance({ ...glanceDeps(), signal: woken.signal });
      if (decided !== null) say(`[glance] overheard talk: ${decided}`);
    } finally { wake = null; resting = false; }
  },
  hold: async () => {
    const woken = new AbortController();
    wake = () => woken.abort();
    resting = true;
    try {
      const next = await think({ journal, gen, provider, who: soulHead, past, signal: woken.signal });
      if (next !== null) { say('[hold] a trouble is not over: the next step is given'); emit(next); }
    } finally { wake = null; resting = false; }
  },
  // An interruption by the owner holds this as it holds the agent's own work.
  held: () => { if (!HOLD || quitting || heldByInterrupt(sinceSaid())) return undefined; return dueIn(past, Date.now(), ownTokensDay); },
  settle: async () => {
    const woken = new AbortController();
    wake = () => woken.abort();
    resting = true;
    try {
      const events = sinceSaid();
      const settled = await settle({ journal, gen, provider, specs: baseTools.map(t => t.spec), budgetChars: budgetChoice.budgetChars, tailChars, logbookChars, system: () => composeSystem(prompt, soulDir, journal), signal: woken.signal, asked: past }, events);
      if (settled === 'reflected') say('[agenda] settled what the turn left');
      return settled;
    } finally { wake = null; resting = false; }
  },
  remember: rest,
  // What the agent waits for: a job it left running, then its own work that has come due. An owner's interruption holds both until something new arrives.
  arrived: () => {
    if (quitting) return null;
    const now = Date.now();
    // Each asks for what it reads: an interruption lies after the latest thing said, a job and a subagent are notes of their own, and work is what is known.
    const own = heldByInterrupt(sinceSaid()) ? null : stoppedJobsTold() ?? endings(now) ?? (endingSince !== undefined ? null : dueWorkOf(journal, gen, now, past.known()) ?? dueSchedule(journal, gen, now, past));
    // And the species, heard from now and then: an offer it has moved past is retired, and the agent told.
    const waiting = waitingEvents(past);
    return alongWith(own, waiting) ?? dueEvents(waiting, now) ?? staleOffers(now);
  },
  nextLook: () => {
    const now = Date.now(), held = heldByInterrupt(sinceSaid());
    const due = held ? undefined : workDueAtOf(past.known());
    // And what it set itself to do again and again: the next time one comes round.
    const round = held ? undefined : scheduleDueAt(now, past);
    const job = !held && past.states('job', { state: 'running', gen }).length > 0;
    // Endings being gathered are told when their time is up, whether or not anything else happens by then.
    const gathering = held || endingSince === undefined ? [] : [Math.max(0, endingSince + GATHER_MS - now)];
    // What kits told is no part of what an interruption holds: it is news, as any other that arrives.
    const news = waitingEvents(past)[0];
    return Math.min(offersLookAt - now, ...(news === undefined ? [] : [Math.max(0, news.at + GATHER_MS - now)]), ...(due === undefined ? [] : [due - now]), ...(round === undefined ? [] : [Math.max(0, round - now)]), ...(job ? [JOB_LOOK_MS] : []), ...gathering);
  },
  // The clock: time of the agent's own, offered at rest when a tick is due and there is something to offer.
  tick: () => {
    const now = Date.now();
    return clockTick(now, nextTickAt(), () => mayTick(now), () => tickAgenda(now));
  },
  nextTick: () => {
    const at = nextTickAt();
    return at === undefined ? undefined : at - Date.now();
  },
  backlog: () => past.counts().waiting,
  restMs,
  onError: error => {
    say(`[agenda] could not settle the turn now: ${error instanceof Error ? error.message : String(error)}`);
    restNotBefore = Date.now() + REST_RETRY_MS;
  },
});
// A journal with no stimulus yet means this individual was never born: the letter goes first.
const firstWords = birth(sinceSaid(), letter);
if (firstWords !== null) emit(firstWords);
const stops = sensors.map((start) => start(emit));
// A kit's sensor that throws as it starts is left out; the rest go on.
// A kit's sensor is handed nothing: what it tells, it tells through its core (body/kit-core.ts), under the kit's own source and never as anyone's word.
startKitSensors = (list) => list.flatMap((start) => { try { return [start()]; } catch (err) { console.error(`[teneral] a kit's sensor did not start: ${err instanceof Error ? err.message : String(err)}`); return []; } });
kitSensors = startKitSensors(kitsNow.loaded.flatMap((kit) => kit.sensors));
stops.push(() => { for (const stop of kitSensors.splice(0)) stop(); });
// The channels it has heard from before are ones it takes part in: each is seen to once at the start.
{
  const known = new Set<string>();
  for (const e of noted(HEARD_KIND)) {
    if (e.type !== 'note' || e.kind !== HEARD_KIND || typeof e.data !== 'object' || e.data === null || Array.isArray(e.data)) continue;
    const d = e.data as Partial<Heard>;
    if (typeof d.service === 'string' && typeof d.where === 'string' && d.how !== 'dm') known.add(`${d.service}\n${d.where}`);
  }
  for (const key of known) { const [service, channel] = key.split('\n'); hearIn(service!, channel!); }
}
// The journal grew: by a stimulus, which wakes by itself in `emit`, by the stem, or by a record
// nobody needs to answer. A request of the agent's own goes on unless a turn is now owed.
stops.push(watchJournal(journal, () => { if (!resting || quitting || words.length > 0 || turnOwed(past, journal)) wake?.(); }));

// Failed turns in a row, and how many of the latest kind. What each kind leads to is in brain/retry.ts.
// A body that ended in the middle of a trial left its guesses standing.
broken({ journal, gen, past });
let failures = 0;
let streak: { kind: FailureKind; count: number } = { kind: 'passing', count: 0 };
for (;;) {
  if (handoff !== null) leave(75);
  settleWords();
  // Also true right after a restart: an unfinished turn or a stem note is picked up here.
  while (!quitting && turnOwed(past, journal)) {
    // Also while a failed turn waits to be tried again: the owner taking back the very line that is owed must not wait out a provider's limit.
    if (words.length > 0) { settleWords(); continue; }
    if (retryAt !== null && Date.now() < retryAt) {
      // A failed turn is still owed but its next try is not due. Sleep past it without waking on
      // what nobody said: a clock tick or the agent's own work must not hammer a provider already
      // at its limit (see retryAt). Something said to the agent clears it in emit.
      const wait = retryAt - Date.now();
      say(`[retry] waiting ${describeDelay(wait)} for the provider's limit before the next try, or until something is said to it`);
      await idle(wait);
      // Anything can end the sleep. Recheck the deadline before calling the provider: only what
      // was said to the agent clears retryAt, and the scheduled time may not have arrived.
      continue;
    }
    const before = saidArrived;
    // The stimulus that woke this turn is already in the journal. Start after the last settled
    // reply/interruption, not at the current end, and include any late work answered by the turn.
    // As a place in the journal's file: what the turn did is read from there when it is over.
    const turnFrom = past.settled();
    working = true;
    const failed = await turn();
    working = false;
    journalFormed();
    settleWords();
    // TENERAL_REFLECT_AFTER_TURN=0 is for a test of something else: the turns it counts are then only the ones it caused.
    if (process.env.TENERAL_REFLECT_AFTER_TURN !== '0') heart.completed(readEventsFrom(journal, turnFrom));
    if (handoff !== null) {
      const last = past.latest('stimulus');
      // A terminal line read during the mutation turn is durable and must get its reply now.
      // Re-running mutate would be rejected as a repeated request, so keep the original handoff.
      // Once: a turn that does not settle it (calls that are all refused, a failure) is not tried again here, and the
      // next generation finds the line still owed. Tried again, it went on for as long as the model kept calling.
      if (answeredBeside || last?.type !== 'stimulus' || last.source !== 'terminal' || !turnOwed(past, journal)) leave(75);
      answeredBeside = true;
    }
    if (failed === null) {
      retryAt = null;
      failures = 0;
      streak.count = 0;
      if (modelAnswered) void tellOwner.well();
      continue;
    }
    const { error } = failed;
    // A provider that refused the turn must not be asked for anything else beside it.
    stopBackground();
    const kind = failureKind(error);
    failures += 1;
    streak = { kind, count: kind === streak.kind ? streak.count + 1 : 1 };
    // The stack when it is this code's own fault: it is what the next generation needs to mend it.
    say(`[turn failed] ${error instanceof Error ? (kind === 'own' ? error.stack ?? error.message : error.message) : String(error)}`);
    const next = verdict(kind, streak.count);
    if (next === 'exit') {
      // Not the provider: waiting mends nothing. As a crash the stem counts it, and rolls this generation back if it goes on.
      say(`[giving up] ${PATIENCE} turns in a row failed in this generation's own code; exiting so the stem can act`);
      leave(1);
    }
    // What was said while the turn ran is not answered by the record of its refusal: it gets a try of its own first, below.
    const spokenTo = saidArrived !== before;
    if (next === 'record' && !spokenTo && error instanceof ProviderError) {
      // The one failure that is journaled: as a reply, it ends the owed turn, and it is where the owner will read it.
      const note = refusalNote(error, kind);
      appendEvent(journal, gen, { type: 'assistant', text: note, toolCalls: [] });
      void tellOwner.stuck(whySilent(error));
      console.log(`\n${note}\n`);
      terminalPrompt.answered();
      failures = 0;
      streak.count = 0;
      continue;
    }
    const delay = retryDelayMs(failures, error instanceof ProviderError ? error.retryAfterMs : null);
    const note = {
      type: 'note' as const,
      kind: 'turn.failed',
      data: {
        kind, failures, message: (error instanceof Error ? error.message : String(error)).slice(0, 600),
        retryAt: spokenTo ? null : new Date(Date.now() + delay).toISOString(),
      },
    };
    // For the owner and the record: the turn is still owed, and the journal shows why nothing is
    // coming and when the next try is. Written before any await, so it cannot loop with the retry.
    appendEvent(journal, gen, note);
    // Tried again and again: whoever wrote from a chat sees nothing of that.
    if (failures >= PATIENCE) void tellOwner.stuck(whySilent(error));
    if (spokenTo) {
      // Something was said to the agent while the turn ran; that gets its try now, once.
      say(`[retry] ${failures} in a row; something was said to it meanwhile, trying again now`);
      continue;
    }
    retryAt = Date.now() + delay;
    say(`[retry] ${failures} in a row; trying again in ${describeDelay(delay)}, or when something is said to it`);
    await idle(delay);
  }
  if (quitting) break;
  // The heart chooses one bounded idle activity. A new pulse or reflection loops back so any
  // newly owed turn is answered before memory work or a long sleep.
  const beat = await heart.next();
  if (quitting) break;
  if (beat !== 'wait') continue;
  // Once for each time the journal has grown: a wake only to look whether a job has ended, or a time has come, has nothing new to tidy.
  if (past.count() !== tidiedAt) {
    // Before waiting: the memory sits its exam when enough has been remembered since the last one. No model is asked;
    // the result is journaled, for the owner to see and for a later change of the memory to be held against (immune/gates.ts).
    try {
      // Whether it is due is read in the notes of the memories and of the last exam; the exam itself reads the conversation, asked of the past for that once.
      if (sitting === null && due(noted(RESULT_KIND, EPISODE_KIND, MERGE_KIND))) {
        // The request as a turn would be sent it now: the exam also asks whether it leads to what the questions ask (`listed` in brain/exam.ts).
        const system = composeSystem(prompt, soulDir, journal);
        const view = { tailChars, ...(logbookChars === undefined ? {} : { logbookChars }) };
        const room = budgetChoice.budgetChars - JSON.stringify(baseTools.map((t) => t.spec)).length - system.toWellFormed().length;
        const frame = frameFrom(past, room, view);
        const told = swapped(frame.head, room, view);
        const text = assemble(frame, system, room + system.toWellFormed().length, undefined, view).map((m) => m.content ?? '').join('\n');
        sitting = sittingOf(past, past.standingFrom(0), { text, tailFrom: told === 0 ? 0 : frame.head.kept[told - 1]!.to });
      }
      if (sitting !== null) {
        const result = sitPortion(sitting);
        if (result === null) {
          // Not over: what came meanwhile is let in, and the round begins again, with whatever is owed or due before the next portion.
          await Bun.sleep(1);
          continue;
        }
        sitting = null;
        appendEvent(journal, gen, { type: 'note', kind: RESULT_KIND, data: { ...result, skills: skillUse(ctx) } });
      }
    } catch (err) {
      sitting = null;
      say(`[memory] the exam could not be sat: ${err instanceof Error ? err.message : String(err)}`);
    }
    // And what the store gained is written out, so that the next start finds it on disk. Not after every turn:
    // writing rewrites the whole day, a second of work on a long one, while what is not written is only laid
    // out again from the journal at the next start, which costs far less than writing it every time.
    try {
      past.sync();
      if (Date.now() - storeWrittenAt >= STORE_WRITE_MS) {
        past.persist();
        storeWrittenAt = Date.now();
      }
    } catch (err) {
      say(`[memory] the store could not be written: ${err instanceof Error ? err.message : String(err)}`);
    }
    // A prompt only where someone can type at it; a wake reuses the existing input place.
    if (process.stdin.isTTY) terminalPrompt.ready();
    tidiedAt = past.count();
  }
  // Until something arrives, until rest begins and there may be something of its own to do, or until what the agent waits for may have come.
  // While it waits, the database embeds what it has not yet (brain/vectors.ts): a portion, about a second of its work,
  // then a look whether anything arrived. Whoever speaks meanwhile is heard after the portion that was under way.
  const waitFor = heart.waitFor();
  const until = waitFor === undefined ? Number.POSITIVE_INFINITY : Date.now() + waitFor;
  let woken = false;
  // The model the vectors are made with, when the seed pins one and this agent has none: fetched beside these waits, by an
  // agent that was born (a smoke run and a first start fetch nothing), and tried again an hour after a failure (brain/model.ts).
  if (!modelBusy && Date.now() >= modelNext && existsSync(soulDir) && readdirSync(soulDir).some((name) => name.endsWith('.md'))) {
    modelNext = Number.POSITIVE_INFINITY;
    try {
      const pin = modelPin();
      const state = modelState(journal, pin);
      if (state === 'wanted' || state === 'own') {
        modelBusy = true;
        void bringModel(journal, pin, { signal: modelStop.signal, log: say })
          .catch((err) => { modelNext = Date.now() + MODEL_RETRY_MS; if (!modelStop.signal.aborted) say(`[memory] the model for vectors could not be fetched: ${err instanceof Error ? err.message : String(err)}`); })
          .finally(() => { modelBusy = false; });
      }
    } catch (err) {
      say(`[memory] the model for vectors could not be fetched: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    for (let covered = -1; !quitting && !woken && Date.now() < until;) {
      const now = past.embed(0);
      if (now === covered) break;   // nothing was left to embed
      covered = now;
      woken = await idle(Math.max(0, Math.min(EMBED_PAUSE_MS, until - Date.now())));
    }
  } catch (err) {
    say(`[memory] the documents could not be embedded: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!woken && !quitting && Date.now() < until) await idle(waitFor === undefined ? undefined : until - Date.now());
}

modelStop.abort();
stopBackground();
journalFormed();
for (const stop of stops) stop();
leave(0);
