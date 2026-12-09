import {expect,test} from 'bun:test';
import {chat,type ChatMessage,type ChatWords} from '../../body/chat';
import {recordStimulus} from '../../body/sensors';
import {conversationOf} from '../../brain/remembered';
import {readEvents} from '../../brain/journal';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const words:ChatWords={title:'Parley',name:'parley',source:'agent:parley',ownerSource:'owner:parley',kinds:{direct:'whisper',channel:'room',mention:'call',edit:'edit'},reply:'chat_reply',channels:'rooms'};
test('standalone addressed turns preserve their adapter conversation independently of message wording',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'chat-origin-'));const journal=join(dir,'journal.jsonl');
 try{const c=chat({words,ownName:()=>'',emit:s=>recordStimulus(journal,'test',s)});
 for(const [i,place] of ['room/topic-a','room/topic-b','room/topic-a'].entries()){
 const m:ChatMessage={id:i+1,place,kind:'channel',sender:{id:'17',name:'Speaker'},own:false,bot:false,owner:false,mentioned:true,text:'Continue.',line:'Continue.'};await c.take(m);
 }
 const ambient:ChatMessage={id:4,place:'room/other',kind:'channel',own:false,bot:false,owner:false,mentioned:false,text:'Other thread',line:'Other thread'};
 await c.take(ambient);await c.take({...ambient,id:5,mentioned:true,place:'room/topic-a',line:'Continue.'});
 const events=readEvents(journal).filter(e=>e.type==='stimulus');expect(events).toHaveLength(4);
 expect(conversationOf([events[0]!,events[3]!])).toEqual({});
 expect(conversationOf(events.slice(0,2))).toEqual({});
 expect(conversationOf([events[0]!,events[2]!])).toEqual({conversation:{service:'parley',place:'room/topic-a'}});
 expect(events[3]!.text).toContain('Other thread');expect(events[3]!.conversation).toBeUndefined();
 expect(events.slice(0,3).map(e=>e.conversation)).toEqual(['room/topic-a','room/topic-b','room/topic-a'].map(place=>({service:'parley',place})));
 }finally{rmSync(dir,{recursive:true,force:true})}
});

import {GAP_MS} from '../../brain/episodes';
import {sleep} from '../../brain/sleep';
import {openStore} from '../../brain/store';
import {storePast,projections} from '../../brain/past';
import {library,ray} from '../brain/rayforce';
import {requestFrom} from '../../brain/frame';
import {OUTDATED_KIND} from '../../brain/links';
import {writeFileSync} from 'node:fs';

for(const shared of [false,true])for(const same of [true,false])test.skipIf(!library)(`writer replacement: shared wording ${shared}, same conversation ${same}`,async()=>{
 const dir=mkdtempSync(join(tmpdir(),'writer-origin-'));const journal=join(dir,'journal.jsonl');
 try{const c=chat({words,ownName:()=>'',emit:s=>recordStimulus(journal,'test',s)});
 const turns=[['topic-a','Inspect spreadsheet headers.'],['topic-b','Water orchid seedlings.'],[same?'topic-a':'topic-c','Drop the audit of column names; tally entries instead.'],[same?'topic-a':'topic-c','Continue.']];
 for(const [i,[place,line]] of turns.entries())await c.take({id:i+1,place:place!,kind:'channel',own:false,bot:false,owner:true,mentioned:true,text:line!,line:line!});
 // Only advance time on these disposable ingress records so each exchange is a distinct episode.
 writeFileSync(journal,readEvents(journal).flatMap((e,i)=>{const t=Date.UTC(2025,0,1)+i*(GAP_MS+2000);return [JSON.stringify({...e,ts:new Date(t).toISOString()}),JSON.stringify({v:1,type:'assistant',id:`reply-${i}`,gen:'test',ts:new Date(t+1000).toISOString(),text:'Acknowledged.',toolCalls:[]})]}).join('\n')+'\n');
 const asked=storePast(journal,ray(),openStore(ray(),journal,undefined,projections()),false);try{
 const prompts:string[]=[];const summaries=['Inspect spreadsheet headers. Verify spelling across worksheets.','Water orchid seedlings. Moisten their bark tomorrow morning.','Changed the plan. The updated instruction supersedes the earlier one.'];
 for(const [i,summary] of summaries.entries()){expect(await sleep({asked,journal,gen:'test',budgetChars:200000,specs:[],system:()=> 'SYS',provider:async(messages)=>{const prompt=String(messages.at(-1)?.content);prompts.push(prompt);const mark=i===2?prompt.match(/^(M\w+) .*: Inspect spreadsheet headers\./m)?.[1]:null;return {text:`Title: Notebook ${i}\nOutcome: open\n\n${summary}${shared?' This was left unfinished at the end of the exchange.':''}${mark?'\n\nOutdated:\n- '+mark+' Stop checking the old headers. => Count the rows instead.':''}`,toolCalls:[]}}})).toBe('remembered');asked.sync()}
 expect(asked.by).toBe('store');expect(prompts).toHaveLength(3);const offer=prompts[2]!.split('These earlier memories')[1]??'';
 const es=readEvents(journal);const links=es.filter(e=>e.type==='note'&&e.kind===OUTDATED_KIND);const rendered=JSON.stringify(requestFrom(asked,es,'SYS',200000,undefined,{tailChars:0,logbookChars:40000}));expect(rendered).toContain('from event');expect(rendered).toContain('Continue.');
 expect(offer.includes('Inspect spreadsheet headers.')).toBe(same);
 expect(offer).not.toContain('Water orchid seedlings.');
 expect(links.length).toBe(same?1:0);expect(rendered.includes('What holds instead: Count the rows instead.')).toBe(links.length===1);
 }finally{asked.close()}}finally{rmSync(dir,{recursive:true,force:true})}
});
