import { test, expect } from 'bun:test';
import { prDigest } from '../../body/pr-digest';
const time = '2026-01-02T00:00:00Z';
const comment = { id:'c', author:{login:'example'}, createdAt:time, updatedAt:time, url:'https://example.org/c', body:'ok', shortened:false };
const review = {...comment, id:'r', submittedAt:time, state:'COMMENTED'};
const thread = {id:'t',isResolved:false,isOutdated:false,comments:[{...comment,path:'example.ts'}]};
const base = {repo:'demo/project',pr:1,head:'a'.repeat(40),state:'OPEN',mergedAt:null,decision:null,ci:'SUCCESS',
  checks:[{__typename:'CheckRun',name:'test',status:'COMPLETED',conclusion:'SUCCESS'}],
  reviews:[review],threads:[thread],comments:[comment],incomplete:[],status:'read'};
const digest = (v:unknown) => prDigest(v,base.repo,base.pr);
test('PR fingerprint includes edits and discussion state',()=>{
  const first=digest(base);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(digest(JSON.parse(JSON.stringify(base)))).toBe(first);
  for(const diff of [{comments:[]},{comments:[{...comment,body:'edited'}]},{reviews:[{...review,state:'CHANGES_REQUESTED'}]},
    {threads:[{...thread,isResolved:true}]},{decision:'APPROVED'},{head:'b'.repeat(40)}]) {
    const next=digest({...base,...diff}); expect(next).toBeDefined(); expect(next).not.toBe(first);
  }
});
test('no quiet baseline for uncertain, truncated or failed observations',()=>{
  for(const key of Object.keys(base)) expect(digest({...base,[key]:undefined})).toBeUndefined();
  for(const diff of [{repo:'other/project'},{pr:2},{status:'partial'},{incomplete:['comments']},{ci:'FAILURE'},{checks:[]},
    {checks:[{...base.checks[0],conclusion:'FAILURE'}]},{state:'CLOSED'},{reviews:[{...review,state:'UNKNOWN'}]},{reviews:[{...review,shortened:true}]},
    {comments:[{...comment,body:'x'.repeat(601)}]},{threads:[{...thread,comments:[{...thread.comments[0],shortened:true}]}]},
    {comments:[null]},{extra:'x'.repeat(16000)}]) expect(digest({...base,...diff})).toBeUndefined();
});
