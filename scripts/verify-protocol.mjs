#!/usr/bin/env node
/** Real HTTP/PostgreSQL conformance test. Use an EMPTY disposable database only. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import postgres from 'postgres';

const app = process.env.JOB_SEEKER_TEST_URL ?? 'http://127.0.0.1:3047';
const owner = process.env.JOB_SEEKER_TEST_OWNER_TOKEN;
const worker = process.env.JOB_SEEKER_TEST_WORKER_TOKEN;
const workerId = process.env.JOB_SEEKER_TEST_WORKER_ID;
const executor = process.env.JOB_SEEKER_TEST_EXECUTOR ?? 'codex';
if (process.env.JOB_SEEKER_DISPOSABLE_DATABASE !== 'true') throw Error('Set JOB_SEEKER_DISPOSABLE_DATABASE=true only for a new disposable test database');
if (!['localhost','127.0.0.1','[::1]'].includes(new URL(app).hostname)) throw Error('The test application must run on loopback');
if (!owner || !worker || !workerId || !process.env.DATABASE_URL) throw Error('Database and test credentials must be supplied through environment variables');
if (!['codex','api','hermes'].includes(executor)) throw Error('Unsupported test executor');
const db = postgres(process.env.DATABASE_URL,{max:2,prepare:false});
const checks=[];
const check=(condition,name)=>{assert.ok(condition,name);checks.push({name,status:'passed'})};
let rpcId=0;
async function http(path,token,body) {
 const response=await fetch(`${app}${path}`,{method:body===undefined?'GET':'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(60000)});
 const text=await response.text();let data;
 try {data=JSON.parse(text)}catch{const event=text.split('\n').find(line=>line.startsWith('data: '));data=event?JSON.parse(event.slice(6)):{};}
 return {status:response.status,data};
}
async function rpc(method,params,token=owner,path='/api/mcp') {
 return http(path,token,{jsonrpc:'2.0',id:++rpcId,method,params});
}
async function mcp(name,args,token=owner,path='/api/mcp') {
 const response=await rpc('tools/call',{name,arguments:args},token,path);
 if(response.status!==200 || response.data.error || response.data.result?.isError)return {error:true,status:response.status};
 return JSON.parse(response.data.result.content[0].text);
}
const claim=(kinds=['question'])=>http('/api/worker/tasks/claim',worker,{kinds});
const operation=(id,name,grant,body={})=>http(`/api/worker/tasks/${id}/${name}`,worker,{claim_token:grant,...body});
try {
 const [counts]=await db`select (select count(*) from jobs)::int jobs,(select count(*) from requests)::int requests,(select count(*) from agent_tasks)::int tasks`;
 check(counts.jobs===0&&counts.requests===0&&counts.tasks===0,'empty disposable dataset');
 // Prove HTTP and SQL point at the same database before any business mutation.
 const challenge=randomUUID();
 await db`insert into agent_tasks(id,kind,executor,status,dedupe_key,claimed_by) values(${challenge},'question',${executor},'running',${'verification:'+challenge},${workerId})`;
 try{const r=await http(`/api/worker/tasks/${challenge}`,worker);check(r.status===200&&r.data.task?.id===challenge,'application/database identity challenge')}
 finally{await db`delete from agent_tasks where id=${challenge}`}
 check((await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'job-seeker-conformance',version:'1'}})).data.result?.serverInfo,'owner MCP initialize');
 const list=await rpc('tools/list',{});check(Array.isArray(list.data.result?.tools)&&list.data.result.tools.length>0,'owner MCP tool discovery');
 check((await rpc('tools/list',{},'invalid')).status===401,'invalid owner bearer rejected');
 check((await http('/api/worker/tasks/claim','invalid',{})).status===401,'invalid worker bearer rejected');
 check((await http('/api/worker/tasks/claim',owner,{})).status===401,'owner credential cannot claim');
 check((await rpc('tools/list',{},worker)).status===401,'worker credential cannot use owner MCP');
 const marker=randomUUID();
 const [request]=await db`insert into requests(text,purpose,payload) values('Explain the synthetic verification job search.','question','{}') returning id`;
 const [workspace]=await db`select candidate_id from workspaces where id='owner'`;
 const [task]=await db`insert into agent_tasks(kind,executor,request_id,dedupe_key,payload) values('question',${executor},${request.id},${'verification:'+marker},${JSON.stringify({candidateId:workspace.candidate_id})}::jsonb) returning id`;
 const [a,b]=await Promise.all([claim(),claim()]);
 check([a,b].filter(x=>x.data.task?.id===task.id).length===1,'concurrent claims yield one owner');
 let grant=a.data.task?a.data:b.data;
 const identity={task_id:task.id,attempt:grant.task.attemptCount};
 check(!('claimTokenHash' in grant.task),'claim does not expose stored token hash');
 const context=await mcp('get_task_context',identity,grant.claim_token,'/api/worker/mcp');
 check(!context.error,'task capability can read own context');
 check((await mcp('get_task_context',{...identity,task_id:randomUUID()},grant.claim_token,'/api/worker/mcp')).error,'task capability cannot read another task');
 check((await operation(task.id,'progress',grant.claim_token,{checkpoint:{cursor:1}})).status===200,'durable progress saved');
 await db`update agent_tasks set lease_expires_at=now()-interval '1 second' where id=${task.id}`;
 check((await operation(task.id,'renew',grant.claim_token)).status===409,'expired lease cannot renew');
 const old=grant;
 grant=(await claim()).data;
 check(grant.task?.id===task.id&&grant.task.attemptCount>old.task.attemptCount,'expired attempt recovered with higher attempt');
 check(grant.task.checkpoint.cursor===1,'recovered attempt retains durable progress');
 check((await operation(task.id,'complete',old.claim_token,{result:{summary:'Stale attempt'}})).status===409,'replaced capability cannot complete');
 const result={summary:'Protocol verification answer: your synthetic task completed once.'};
 check((await operation(task.id,'complete',grant.claim_token,{result})).status===200,'task completion saved');
 check((await operation(task.id,'complete',grant.claim_token,{result})).data.replayed===true,'identical completion replays safely');
 check((await operation(task.id,'complete',grant.claim_token,{result:{summary:'Conflicting answer'}})).status===409,'conflicting completion rejected');
 const [answer]=await db`select status,response_md from requests where id=${request.id}`;
 check(answer.status==='answered'&&answer.response_md.includes(result.summary),'answer saved to linked user request');
 const [second]=await db`insert into agent_tasks(kind,executor,dedupe_key,payload) values('question',${executor},${'verification:'+randomUUID()},${JSON.stringify({candidateId:workspace.candidate_id})}::jsonb) returning id`;
 grant=(await claim()).data;
 check(!(await mcp('cancel_agent_task',{task_id:second.id})).error,'owner can cancel task');
 check((await operation(second.id,'complete',grant.claim_token,{result})).status===409,'cancellation fences late completion');
 check(!(await mcp('retry_agent_task',{task_id:second.id})).error,'owner can explicitly retry');
 const retried=(await claim()).data;
 check(retried.task.attemptCount>grant.task.attemptCount,'human retry keeps attempts monotonic');
 check((await operation(second.id,'fail',retried.claim_token,{error:'Synthetic login needed',waiting_for_user:true})).status===200,'waiting-for-user state saved');
 check((await claim()).data.task===null,'waiting-for-user does not auto retry');
 const newTask=async()=>(await db`insert into agent_tasks(kind,executor,dedupe_key,payload) values('question',${executor},${'verification:'+randomUUID()},${JSON.stringify({candidateId:workspace.candidate_id})}::jsonb) returning id`)[0];
 const held=await newTask();
 let heldGrant=(await claim()).data;
 check(heldGrant.task?.id===held.id,'next queued task claimed');
 check((await operation(held.id,'fail',heldGrant.claim_token,{error:'Synthetic usage limit',retryable:false,pause_worker:'usage_limit'})).status===400,'worker pause requires waiting-for-user');
 check((await operation(held.id,'fail',heldGrant.claim_token,{error:'Synthetic usage limit',waiting_for_user:true,pause_worker:'usage_limit'})).status===200,'usage limit holds the task and pauses the worker');
 const [{status:heldStatus}]=await db`select status from agent_tasks where id=${held.id}`;
 check(heldStatus==='waiting_for_user','held task waits for the owner while the worker is paused');
 const waiting=await newTask();
 const paused=await claim();
 check(paused.data.task===null&&paused.data.worker_paused?.reason==='usage_limit','paused worker receives no task and learns why');
 const [{status:waitingStatus}]=await db`select status from agent_tasks where id=${waiting.id}`;
 check(waitingStatus==='queued','queued work stays queued while the worker is paused');
 check((await mcp('list_paused_workers',{})).workers?.some(item=>item.workerId===workerId),'owner can see the paused worker');
 check(!(await mcp('resume_agent_worker',{worker_id:workerId})).error,'owner can resume the worker');
 check((await mcp('resume_agent_worker',{worker_id:workerId})).error,'resuming twice is refused');
 const resumed=(await claim()).data;
 check(resumed.task?.id===waiting.id&&!resumed.worker_paused,'resumed worker continues with queued work');
 check((await operation(waiting.id,'complete',resumed.claim_token,{result:{summary:'Synthetic answer after resume'}})).status===200,'queued task completes after resume');
 const [{status:heldAfterResume}]=await db`select status from agent_tasks where id=${held.id}`;
 check(heldAfterResume==='waiting_for_user','resume leaves the held task waiting for the owner');
 check(!(await mcp('retry_agent_task',{task_id:held.id})).error,'owner can retry the held task');
 heldGrant=(await claim()).data;
 check(heldGrant.task?.id===held.id,'held task runs again after retry');
 const heldResult={result:{summary:'Synthetic answer after retry'}};
 check((await operation(held.id,'complete',heldGrant.claim_token,heldResult)).status===200,'held task completes after retry');
 check((await operation(held.id,'complete',heldGrant.claim_token,heldResult)).data.replayed===true,'held completion replays safely');
 const [{completions}]=await db`select count(*)::int completions from activity_log where type='agent_task_succeeded' and payload->>'task_id'=${held.id}`;
 const [{status:heldFinal,attempt_count:heldAttempts}]=await db`select status,attempt_count from agent_tasks where id=${held.id}`;
 check(completions===1&&heldFinal==='succeeded'&&heldAttempts===2&&(await claim()).data.task===null,'held task records one completion, on its second attempt');
 // A pause request that waits on the task row until the lease has expired
 // must neither hold the task nor pause the worker.
 const raced=await newTask();
 const racedGrant=(await claim()).data;
 check(racedGrant.task?.id===raced.id,'contention task claimed');
 let lateHold,waiterSeen=false;
 await db.begin(async tx=>{
  const [{pid:holder}]=await tx`select pg_backend_pid() pid`;
  await tx`select id from agent_tasks where id=${raced.id} for update`;
  lateHold=operation(raced.id,'fail',racedGrant.claim_token,{error:'Synthetic usage limit',waiting_for_user:true,pause_worker:'usage_limit'});
  // Wait until a backend is blocked by this transaction: only the app's pause
  // request touches the row, and it has read its clock by then.
  for(const deadline=Date.now()+10_000;!waiterSeen&&Date.now()<deadline;){
   const [{waiters}]=await db`select count(*)::int waiters from pg_stat_activity where datname=current_database() and ${holder}::int=any(pg_blocking_pids(pid))`;
   waiterSeen=waiters>0;
   if(!waiterSeen) await new Promise(resolve=>setTimeout(resolve,50));
  }
  // The lease ends after that clock reading but before the row is released.
  await tx`update agent_tasks set lease_expires_at=clock_timestamp()+interval '1 second' where id=${raced.id}`;
  await new Promise(resolve=>setTimeout(resolve,1_500));
 });
 const lateResult=await lateHold;
 check(waiterSeen,'pause request waited on the locked task row');
 const [{pauses}]=await db`select count(*)::int pauses from agent_worker_pauses where worker_id=${workerId}`;
 const [{status:racedStatus}]=await db`select status from agent_tasks where id=${raced.id}`;
 check(lateResult.status!==200&&pauses===0&&racedStatus==='running','lease that expires during the lock wait cannot hold the task or pause the worker');
 await db`update agent_tasks set status='cancelled',claimed_by=null,claim_token_hash=null,lease_expires_at=null,completed_at=now() where id=${raced.id}`;
 // Search review (DEV-127): the task writes only questions and a proposal.
 const reviewMcp=(name,args,grant)=>mcp(name,{task_id:grant.task.id,attempt:grant.task.attemptCount,...args},grant.claim_token,'/api/worker/mcp');
 const [review]=await db`insert into search_reviews(status) values('questions_pending') returning id`;
 const reviewTask=async(phase)=>(await db`insert into agent_tasks(kind,executor,dedupe_key,payload) values('search_review',${executor},${`search-review:${review.id}:${phase}`},${JSON.stringify({candidateId:workspace.candidate_id,reviewId:review.id,phase})}::jsonb) returning id`)[0];
 const askTask=await reviewTask('questions');
 check((await http('/api/worker/tasks/claim',worker,{})).data.task===null,'claim without kinds never receives a search review');
 const ask=(await claim(['search_review'])).data;
 check(ask.task?.id===askTask.id,'search review task claimed by kind');
 check((await operation(askTask.id,'complete',ask.claim_token,{result:{summary:'No questions saved'}})).status===409,'search review cannot complete before its questions are saved');
 const questions=[1,2,3].map(n=>({id:`q${n}`,text:`Synthetic review question ${n}?`,choice:n===1?'many':'one',options:['First option','Second option']}));
 check((await reviewMcp('submit_search_review_questions',{questions:questions.slice(0,2)},ask)).error,'too few review questions rejected');
 const wrongPhase=await rpc('tools/call',{name:'submit_search_review_proposal',arguments:{task_id:ask.task.id,attempt:ask.task.attemptCount,settings_fingerprint:'0'.repeat(64),changes:[]}},ask.claim_token,'/api/worker/mcp');
 check(wrongPhase.data.result?.isError===true&&/This task asks questions/.test(JSON.stringify(wrongPhase.data.result.content)),'questions phase cannot write a proposal, refused by the phase check');
 const [{status:afterWrongPhase,changes:wrongPhaseChanges}]=await db`select status,changes from search_reviews where id=${review.id}`;
 check(afterWrongPhase==='questions_pending'&&wrongPhaseChanges===null,'a refused proposal leaves the review waiting for questions');
 check((await reviewMcp('submit_search_review_questions',{questions},ask)).question_count===3,'review questions saved through task capability');
 check((await operation(askTask.id,'complete',ask.claim_token,{result:{summary:'Saved 3 questions.'}})).status===200,'search review questions task completes');
 check((await operation(askTask.id,'complete',ask.claim_token,{result:{summary:'Saved 3 questions.'}})).data.replayed===true,'identical review completion replays safely');
 check((await operation(askTask.id,'complete',ask.claim_token,{result:{summary:'A different summary'}})).status===409,'changed review completion replay rejected');
 await db`insert into search_settings(id) values('owner') on conflict do nothing`;
 const [settingsBefore]=await db`select minimum_fit_score,updated_at from search_settings where id='owner'`;
 // A proposal equal to the stored value is dropped as unchanged, so propose a score the settings do not already hold.
 const proposedScore=settingsBefore.minimum_fit_score===75?70:75;
 await db`update search_reviews set status='proposal_pending',answers=${JSON.stringify({answers:[{questionId:'q1',selected:['First option'],note:''}],anythingElse:''})}::jsonb where id=${review.id}`;
 const draftTask=await reviewTask('proposal');
 const draft=(await claim(['search_review'])).data;
 check(draft.task?.id===draftTask.id,'search review proposal task claimed');
 const draftContext=await reviewMcp('get_task_context',{},draft);
 const fingerprint=draftContext.request?.settingsFingerprint;
 check(/^[a-f0-9]{64}$/.test(fingerprint??'')&&draftContext.request?.answers?.answers?.length===1,'proposal context carries the answers and a settings fingerprint');
 check((await reviewMcp('submit_search_review_proposal',{settings_fingerprint:'0'.repeat(64),changes:[{field:'minimumFitScore',value:proposedScore,reason:'Synthetic reason.'}]},draft)).error,'proposal drafted from older settings is refused');
 check((await reviewMcp('submit_search_review_proposal',{settings_fingerprint:fingerprint,changes:[{field:'remoteCountries',value:['Not a code'],reason:'Synthetic invalid change.'}]},draft)).error,'invalid proposed value rejected by the settings rules');
 const saved=await reviewMcp('submit_search_review_proposal',{settings_fingerprint:fingerprint,changes:[{field:'minimumFitScore',value:proposedScore,reason:'Synthetic reason.'}]},draft);
 check(saved.change_count===1,'review proposal saved through task capability');
 const [settingsAfter]=await db`select minimum_fit_score,updated_at from search_settings where id='owner'`;
 const [stored]=await db`select status,based_on_hash,changes from search_reviews where id=${review.id}`;
 check(stored.status==='proposal'&&/^[a-f0-9]{64}$/.test(stored.based_on_hash)&&stored.changes[0].proposed===proposedScore&&settingsAfter.minimum_fit_score===settingsBefore.minimum_fit_score&&String(settingsAfter.updated_at)===String(settingsBefore.updated_at),'proposal records its basis and leaves settings unchanged');
 await db`update agent_tasks set lease_expires_at=now()-interval '1 second' where id=${draftTask.id}`;
 const recovered=(await claim(['search_review'])).data;
 const recoveredContext=await reviewMcp('get_task_context',{},recovered);
 check(recovered.task?.id===draftTask.id&&recoveredContext.request?.outputSaved===true,'attempt recovered after its proposal was saved is told to complete');
 check(JSON.stringify(Object.keys(draftContext).filter(key=>['settings','effectivePolicy','cvs','strategy','learning','relatedJobs'].includes(key)).sort())===JSON.stringify(['cvs','effectivePolicy','learning','relatedJobs','settings','strategy'])
  &&!['settings','effectivePolicy','policyHash','cvs','strategy','learning','relatedJobs','snapshot'].some(key=>key in recoveredContext)&&!('answers' in recoveredContext.request)&&!('ownerNote' in recoveredContext.request),'recovered attempt gets no settings, CVs, strategy, feedback, answers or note again');
 check((await operation(draftTask.id,'progress',recovered.claim_token,{external_ref:'synthetic private answer text',message:'synthetic private answer text'})).status===200,'review progress accepted');
 const [{external_ref:reviewRef,checkpoint:reviewCheckpoint}]=await db`select external_ref,checkpoint from agent_tasks where id=${draftTask.id}`;
 check(reviewRef===null&&!JSON.stringify(reviewCheckpoint).includes('private answer'),'review progress keeps no worker-supplied text');
 check((await operation(draftTask.id,'complete',recovered.claim_token,{result:{summary:'Synthetic summary that repeats private answer text.'}})).status===200,'search review proposal task completes');
 const [{result:storedResult}]=await db`select result from agent_tasks where id=${draftTask.id}`;
 const [{leaks}]=await db`select count(*)::int leaks from activity_log where payload::text like ${'%private answer text%'}`;
 check(storedResult.summary==='Saved 1 proposed search setting change.'&&leaks===0,'review task keeps a server-written summary instead of model text');
 const job=await mcp('upsert_job',{company:'Synthetic Example Studio',title:'Synthetic verification engineer',url:`https://example.com/jobs/${marker}`,location:'Example City',source:'manual',description_md:'Synthetic conformance fixture; not a real vacancy.'});
 check(Boolean(job.job_id),'owner MCP allowed write');
 const duplicate=await mcp('upsert_job',{company:'Synthetic Example Studio',title:'Synthetic verification engineer',url:`https://example.com/jobs/${marker}`,location:'Example City',source:'manual'});
 check(duplicate.job_id===job.job_id,'owner write is idempotent for same job');
 const [{total}]=await db`select count(*)::int total from jobs`;
 check(total===1,'repeated write produced exactly one job');
 // CV tailoring: the proposal is fenced to the attempt, quotes the CV exactly, and leaves the CV variant untouched.
 const cvText='# Synthetic Person\n\n## Profile\n\nSynthetic programme lead for verification only.';
 const [cv]=await db`insert into cv_variants(slug,name,content_md) values(${'verification-'+marker},'Synthetic CV',${cvText}) returning id,version`;
 const [tailorRequest]=await db`insert into requests(text,job_id,purpose,payload) values('Tailor my CV for the synthetic role',${job.job_id},'cv_tailoring','{}') returning id`;
 const [tailorTask]=await db`insert into agent_tasks(kind,executor,request_id,dedupe_key,payload) values('cv_tailor',${executor},${tailorRequest.id},${'verification:'+randomUUID()},${JSON.stringify({candidateId:workspace.candidate_id,jobId:job.job_id,cvVariantId:cv.id})}::jsonb) returning id`;
 check((await claim()).data.task===null,'a question-only worker never receives CV tailoring');
 const firstGrant=(await http('/api/worker/tasks/claim',worker,{kinds:['cv_tailor']})).data;
 check(firstGrant.task?.id===tailorTask.id,'CV tailoring task claimed by kind');
 const tailorContext=await mcp('get_task_context',{task_id:tailorTask.id,attempt:firstGrant.task.attemptCount},firstGrant.claim_token,'/api/worker/mcp');
 check(!tailorContext.error&&JSON.stringify(tailorContext).includes('Synthetic programme lead'),'tailoring context carries the CV to change');
 const skipped=await operation(tailorTask.id,'complete',firstGrant.claim_token,{result:{summary:'Skipped the save'}});
 check(skipped.status===200&&skipped.data.task?.status==='queued','finishing without a saved proposal counts as a failed attempt and is retried');
 const tailorGrant=(await http('/api/worker/tasks/claim',worker,{kinds:['cv_tailor']})).data;
 check(tailorGrant.task?.id===tailorTask.id&&tailorGrant.task.attemptCount===2,'the retried tailoring attempt is claimed again');
 const tailorIdentity={task_id:tailorTask.id,attempt:tailorGrant.task.attemptCount};
 check((await mcp('save_cv_tailoring',{task_id:tailorTask.id,attempt:firstGrant.task.attemptCount,summary_md:'',changes:[],reason:'stale'},firstGrant.claim_token,'/api/worker/mcp')).error,'the earlier attempt cannot save a proposal');
 const tailorChange={id:'c1',section:'Profile',current:'Synthetic programme lead',proposed:'Synthetic portfolio lead',rationale:'Verification.'};
 check((await mcp('save_cv_tailoring',{...tailorIdentity,summary_md:'',changes:[{...tailorChange,current:'Wording that is not in the CV'}]},tailorGrant.claim_token,'/api/worker/mcp')).error,'a change quoting missing wording is refused');
 check((await mcp('save_cv_tailoring',{...tailorIdentity,summary_md:'',changes:[]},tailorGrant.claim_token,'/api/worker/mcp')).error,'no changes without a reason is refused');
 check((await mcp('save_cv_tailoring',{...tailorIdentity,summary_md:'Synthetic proposal.',changes:[tailorChange]},tailorGrant.claim_token,'/api/worker/mcp')).outcome==='saved','proposal saved for the running attempt');
 check((await mcp('save_cv_tailoring',{...tailorIdentity,summary_md:'Synthetic proposal.',changes:[tailorChange]},tailorGrant.claim_token,'/api/worker/mcp')).outcome==='already_saved','identical proposal save replays safely');
 const secondSave=await mcp('save_cv_tailoring',{...tailorIdentity,summary_md:'Another proposal.',changes:[],reason:'different'},tailorGrant.claim_token,'/api/worker/mcp');
 check(secondSave.outcome==='already_saved'&&Boolean(secondSave.note),'a second, different result keeps the first and says so');
 const [{status:publishedStatus}]=await db`select status from requests where id=${tailorRequest.id}`;
 check(publishedStatus==='answered','the request is answered as soon as the proposal is saved');
 // The worker stops after saving: the next attempt completes from the saved result.
 await db`update agent_tasks set lease_expires_at=now()-interval '1 second' where id=${tailorTask.id}`;
 const recoveredGrant=(await http('/api/worker/tasks/claim',worker,{kinds:['cv_tailor']})).data;
 check(recoveredGrant.task?.id===tailorTask.id,'the attempt after a lost worker is claimed');
 const [{status:afterReclaim}]=await db`select status from requests where id=${tailorRequest.id}`;
 check(afterReclaim==='answered','a saved result stays answered while the task runs again');
 check((await mcp('save_cv_tailoring',{task_id:tailorTask.id,attempt:recoveredGrant.task.attemptCount,summary_md:'Regenerated.',changes:[],reason:'regenerated'},recoveredGrant.claim_token,'/api/worker/mcp')).outcome==='already_saved','the next attempt is told the result is already saved');
 check((await operation(tailorTask.id,'complete',recoveredGrant.claim_token,{result:{summary:'Saved'}})).status===200,'tailoring completes after its save');
 const [tailored]=await db`select t.status,t.base_content_md,r.status request_status,r.payload->>'outcome' outcome,v.content_md,v.version from cv_tailorings t join requests r on r.id=t.request_id join cv_variants v on v.id=t.cv_variant_id where t.request_id=${tailorRequest.id}`;
 check(tailored?.status==='proposed'&&tailored.base_content_md===cvText&&tailored.request_status==='answered'&&tailored.outcome==='proposed','proposal, CV copy and request outcome recorded together');
 check(tailored.content_md===cvText&&tailored.version===cv.version,'the CV variant itself is unchanged');
 // Watchlist sites: the app reads full lists before the model starts; the model reports other sites and decisions.
 // One address does not resolve, the guards refuse a loopback address without handing it to the model,
 // and the reserved example.com page has no job board, so the assistant reads it (one outbound HTTPS request).
 const [unreachable]=await db`insert into watchlist_items(label,url,kind,cadence) values('Synthetic unreachable careers',${`https://careers-${marker}.invalid/jobs`},'company','daily') returning id`;
 const [loopback]=await db`insert into watchlist_items(label,url,kind,cadence) values('Synthetic loopback careers',${`https://127.0.0.1/careers/${marker}`},'company','daily') returning id`;
 const [assistantSite]=await db`insert into watchlist_items(label,url,kind,cadence) values('Synthetic assistant careers',${`https://www.example.com/careers-${marker}`},'company','daily') returning id`;
 await db`update agent_execution_settings set search_executor=${executor},search_sources='{watchlist}'`;
 const queued=await mcp('request_search',{});
 check(typeof queued.task?.id==='string','the owner request queues a search');
 // A new search is held until the saved-posting re-check ends (at most a minute), so poll as a worker does.
 // Only an accepted claim whose task is exactly null means "still held"; any other answer ends the wait and is judged below.
 let searchGrant={task:null};
 for(const until=Date.now()+70_000;searchGrant.task===null&&Date.now()<until;){
  const claimed=await http('/api/worker/tasks/claim',worker,{kinds:['search']});
  assert.equal(claimed.status,200,'claiming the held search is accepted');
  assert.ok(claimed.data&&'task' in claimed.data,'a claim answers with a task or none');
  searchGrant=claimed.data;
  if(searchGrant.task===null)await new Promise(resolve=>setTimeout(resolve,250));
 }
 check(searchGrant.task?.id===queued.task?.id&&searchGrant.task.payload.watchlist.dueSiteIds.length===3,'a search freezes its due Watchlist sites');
 check(!JSON.stringify(searchGrant).includes('127.0.0.1')&&!JSON.stringify(searchGrant).includes('example.com'),'the claimed task carries site IDs, not addresses');
 const prepared=await operation(searchGrant.task.id,'watchlist',searchGrant.claim_token);
 check(prepared.status===200&&prepared.data.failed===2&&prepared.data.assistant_sites===1&&prepared.data.remaining===0,'the worker step records unresolvable and unsafe addresses and hands the other site to the assistant');
 const [{error:loopbackError}]=await db`select error from watchlist_checks where task_id=${searchGrant.task.id} and watchlist_item_id=${loopback.id}`;
 check(loopbackError==='The address cannot be read safely','a guard-refused address is recorded, never given to the model');
 check((await operation(searchGrant.task.id,'watchlist',old.claim_token)).status===403,'another attempt cannot run the Watchlist step');
 const searchIdentity={task_id:searchGrant.task.id,attempt:searchGrant.task.attemptCount};
 const searchContext=await mcp('get_task_context',searchIdentity,searchGrant.claim_token,'/api/worker/mcp');
 check(searchContext.watchlist?.sites_to_read?.[0]?.site_id===assistantSite.id&&searchContext.watchlist.prepared===true,'task context names the site for the assistant to read');
 check(!JSON.stringify(searchContext).includes('127.0.0.1'),'a guard-refused address appears nowhere in the model\'s context');
 const reported=await mcp('record_watchlist_site',{...searchIdentity,site_id:assistantSite.id,outcome:'checked',note:'Synthetic page with three roles.',roles:[{title:'Synthetic Design Lead',url:'https://careers.example/jobs/1?utm_source=x'},{title:'Synthetic Analyst'},{title:'Synthetic verification engineer',url:`https://example.com/jobs/${marker}`}]},searchGrant.claim_token,'/api/worker/mcp');
 check(reported.outcome==='recorded'&&reported.new_roles?.length===2,'the assistant report records each role it saw, and a role already saved is linked to its job');
 check((await mcp('record_watchlist_site',{...searchIdentity,site_id:assistantSite.id,outcome:'failed',reason:'Later'},searchGrant.claim_token,'/api/worker/mcp')).outcome==='already_recorded','a second report for the same site keeps the first');
 check((await mcp('record_watchlist_site',{...searchIdentity,site_id:unreachable.id,outcome:'checked',roles:[]},searchGrant.claim_token,'/api/worker/mcp')).error,'the assistant cannot report a site it was not asked to read');
 const decided=await mcp('record_watchlist_decisions',{...searchIdentity,decisions:[{role_id:reported.new_roles[0].role_id,decision:'not_fit',reason:'Synthetic'},{role_id:reported.new_roles[1].role_id,decision:'saved'}]},searchGrant.claim_token,'/api/worker/mcp');
 check(decided.recorded===1&&decided.problems?.length===1,'a saved decision needs the job that save_job returned');
 const savedDecision=await mcp('record_watchlist_decisions',{...searchIdentity,decisions:[{role_id:reported.new_roles[1].role_id,decision:'saved',job_id:job.job_id},{role_id:reported.new_roles[0].role_id,decision:'saved',job_id:job.job_id}]},searchGrant.claim_token,'/api/worker/mcp');
 check(savedDecision.recorded===0&&savedDecision.already_decided===1&&savedDecision.problems?.length===1,'a saved decision cannot borrow a job this search did not save, and a decided role keeps its first decision');
 check((await operation(searchGrant.task.id,'complete',searchGrant.claim_token,{result:{summary:'Synthetic Watchlist search.'}})).status===200,'the Watchlist search completes');
 const [{result:searchResult}]=await db`select result from agent_tasks where id=${searchGrant.task.id}`;
 const coverage=searchResult.watchlist_coverage;
 check(coverage?.due===3&&coverage.read_by_assistant===1&&coverage.failed===2&&coverage.not_fit===1&&coverage.saved===1&&coverage.still_to_look_at===1,'the app derives the search\'s Watchlist coverage');
 // The web search plan: the worker starts it and reports the live searches it saw, the assistant records what each
 // one returned, and a pair counts only when both name the same search. The search words here are synthetic; nothing is searched.
 const place={city:'London',country:'GB',radiusKm:40};
 await db`update search_settings set target_roles='{Synthetic Conductor,Synthetic Archivist}',locations=${db.json([place])},work_modes='{hybrid}',remote=${db.json({enabled:false,countries:[],includeWorldwide:false,includeUnspecified:false})} where id='owner'`;
 await db`update agent_execution_settings set search_sources='{public}'`;
 const webTask=(await mcp('request_search',{})).task;
 check(typeof webTask?.id==='string','the owner request queues a public web search');
 const claimSearch=async()=>{
  let claimed={task:null};
  for(const until=Date.now()+70_000;claimed.task===null&&Date.now()<until;){
   const response=await http('/api/worker/tasks/claim',worker,{kinds:['search']});
   assert.equal(response.status,200,'claiming the public web search is accepted');
   claimed=response.data;
   if(claimed.task===null)await new Promise(resolve=>setTimeout(resolve,250));
  }
  assert.equal(claimed.task?.id,webTask.id,'the public web search is claimed');
  return claimed;
 };
 const webGrant=await claimSearch();
 const webMcp=(name,args,grant)=>mcp(name,{task_id:webTask.id,attempt:grant.task.attemptCount,...args},grant.claim_token,'/api/worker/mcp');
 const report=(grant,web_search)=>operation(webTask.id,'web-search',grant.claim_token,{web_search});
 const unplanned=await webMcp('get_task_context',{},webGrant);
 check(!unplanned.error&&!('web_search' in unplanned),'a worker that starts no web search plan gets the context it always got');
 check((await report(webGrant,{event:'progress'})).status===409,'live searches cannot be reported before the plan is started');
 const limits={event:'start',time_limit_seconds:1200,max_searches:12,max_postings:50};
 const started=await report(webGrant,limits);
 check(started.status===200&&started.data.state==='planned'&&started.data.searches===2&&started.data.searches_left===12,'the plan pairs each role with each place');
 check((await report(old,limits)).status===403,'another attempt cannot start or report on the plan');
 const plannedContext=await webMcp('get_task_context',{},webGrant),webPlan=plannedContext.web_search;
 check(started.data.plan===1&&plannedContext.webSearchPlan===1&&started.data.watchlist_waits===false,'the worker and the assistant read the same plan number, and the worker learns that no Watchlist work waits');
 check(webPlan?.searches?.length===2&&webPlan.searches_left===12&&webPlan.vacancies_per_search===5,'task context lists the searches to run');
 const [pairA,pairB]=webPlan.searches;
 const unseen=await webMcp('record_web_search',{search_id:pairA.search_id,query:'Synthetic conductor jobs London',outcome:'no_results'},webGrant);
 check(unseen.outcome==='recorded'&&unseen.confirmed===false&&Boolean(unseen.note),'a recorded search the worker has not seen is not confirmed');
 const proof={event:'progress',searches:[{n:1,query:'synthetic conductor jobs, London',plan:started.data.plan}]};
 check((await report(webGrant,{event:'progress',searches:[{n:9,query:'synthetic'}]})).status===400,'a live search must say which plan it began under');
 check((await report(webGrant,proof)).data.searches_left===11&&(await report(webGrant,proof)).data.searches_left===11,'a repeated worker report counts a live search once');
 check((await webMcp('record_web_search',{search_id:pairA.search_id,query:'Synthetic conductor jobs London',outcome:'no_results'},webGrant)).confirmed===true,'the same record is confirmed once the worker has reported the search');
 check((await webMcp('record_web_search',{search_id:pairB.search_id,query:'Synthetic conductor jobs London',outcome:'no_results'},webGrant)).confirmed===false,'one live search cannot stand for two pairs');
 check((await webMcp('record_web_search',{search_id:pairB.search_id,query:'Synthetic archivist jobs London',outcome:'results',vacancies:[{link:`https://example.com/jobs/${marker}-web`,company:'Synthetic Example Studio',title:'Synthetic archivist',decision:'saved',job_id:job.job_id}]},webGrant)).error,'a saved vacancy cannot borrow a job this search did not save');
 // The worker is lost: the next attempt keeps what is proven and has only the rest to do.
 await db`update agent_tasks set lease_expires_at=now()-interval '1 second' where id=${webTask.id}`;
 const webRetry=await claimSearch();
 check((await report(webGrant,proof)).status===403,'a replaced attempt cannot report live searches');
 const resumedPlan=await report(webRetry,limits);
 const retryPlan=(await webMcp('get_task_context',{},webRetry)).web_search;
 check(resumedPlan.data.searches_left===11&&retryPlan?.searches?.length===1&&retryPlan.searches[0].search_id===pairB.search_id,'a retry shares the searches already used and repeats no proven pair');
 const asked=await report(webRetry,{...limits,time_limit_seconds:59,max_searches:1});
 check(JSON.stringify(asked.data)===JSON.stringify(resumedPlan.data),'a start sent twice keeps the limits of the first');
 await db`update agent_tasks set lease_expires_at=now()-interval '1 second' where id=${webTask.id}`;
 const webLast=await claimSearch();
 const spent=await report(webLast,{...limits,time_limit_seconds:59});
 const spentPlan=(await webMcp('get_task_context',{},webLast)).web_search;
 check(spent.data.stop==='time_limit'&&spentPlan.stop==='time_limit'&&spentPlan.searches.length===0&&spentPlan.waiting_for_the_next_search===1,'no search is handed out once a limit is used up');
 check((await report(webLast,{event:'stop',stopped:'time_limit'})).status===200,'the worker records the limit that ended the web part');
 check((await report(webLast,{event:'stop'})).data.words_known===true,'the app says whether it knows the words of every search it was told of');
 // Searches named only here would come after the answer was cleaned, so only the counts are read.
 const terminal={result:{summary:'Searched for “Synthetic Conductor jobs London” and passed over https://example.com/jobs/other.',web_search_coverage:{complete:true}},web_search:{event:'stop',total_searches:1,searches:[{n:7,query:'synthetic conductor',plan:1}]}};
 check((await operation(webTask.id,'complete',webLast.claim_token,terminal)).status===200&&(await operation(webTask.id,'complete',webLast.claim_token,terminal)).status===200,'the web search completes, and its completion can be repeated');
 const [{result:webResult}]=await db`select result from agent_tasks where id=${webTask.id}`;
 check(webResult.summary==='Searched for … and passed over.','the answer is kept without the words that were searched and without links');
 const webCoverage=webResult.web_search_coverage;
 check(webCoverage?.planned===2&&webCoverage.checked===1&&webCoverage.live_searches===2&&webCoverage.complete===false&&webCoverage.reason==='time_limit','the app derives the web search coverage and ignores the worker\'s own');
 const [keptReport]=await db`select r.report,r::text run,(select string_agg(p::text,' ') from web_search_pairs p where p.task_id=r.task_id) pairs from web_search_runs r where r.task_id=${webTask.id}`;
 check(keptReport.report.pairs.map(pair=>pair.state).sort().join()==='checked,unconfirmed'&&!/jobs,? london/i.test(keptReport.run+keptReport.pairs),'the finished report is kept without the words that were searched');
 // LinkedIn: a search with no other source is cancelled at its claim while LinkedIn cannot be read. No worker
 // receives it, and the task keeps why and which sources it asked for, so Activity can say so and a retry starts from them.
 await db`update agent_execution_settings set search_sources='{linkedin}'`;
 for(const reason of ['not_connected','signed_out']){
  if(reason==='signed_out')await db`insert into linkedin_connection(id,status,account_name,signed_out_at) values('owner','signed_out','Synthetic Account',now()) on conflict(id) do update set status='signed_out',account_name='Synthetic Account',signed_out_at=now()`;
  const linkedinOnly=await mcp('request_search',{});
  assert.equal(typeof linkedinOnly.task?.id,'string',`a LinkedIn-only search is queued while ${reason}`);
  let cancelled={status:'queued'};
  for(const until=Date.now()+70_000;cancelled.status==='queued'&&Date.now()<until;){
   const claimed=await http('/api/worker/tasks/claim',worker,{kinds:['search']});
   assert.equal(claimed.status,200,'claiming with no readable source is accepted');
   assert.equal(claimed.data?.task,null,'a LinkedIn-only search is not handed to a worker while LinkedIn cannot be read');
   [cancelled]=await db`select status,payload,last_error from agent_tasks where id=${linkedinOnly.task.id}`;
   if(cancelled.status==='queued')await new Promise(resolve=>setTimeout(resolve,250));
  }
  check(cancelled.status==='cancelled'&&cancelled.payload.linkedinSkipped===reason&&JSON.stringify(cancelled.payload.requestedSources)==='["linkedin"]'&&JSON.stringify(cancelled.payload.sources)==='["linkedin"]'&&cancelled.last_error?.startsWith('Skipped: LinkedIn'),`a LinkedIn-only search claimed while ${reason} is cancelled and keeps why and what it asked for`);
  if(reason==='signed_out'){
   // An owner Retry queues it again without the old reason; the next claim decides afresh from what it asked for.
   const retried=await mcp('retry_agent_task',{task_id:linkedinOnly.task.id});
   const [requeued]=await db`select status,payload from agent_tasks where id=${linkedinOnly.task.id}`;
   check(retried.task?.id===linkedinOnly.task.id&&requeued.status==='queued'&&!('linkedinSkipped' in requeued.payload)&&JSON.stringify(requeued.payload.requestedSources)==='["linkedin"]','an owner Retry queues the search again without the old LinkedIn reason');
   let again={status:'queued'};
   for(const until=Date.now()+70_000;again.status==='queued'&&Date.now()<until;){
    const claimed=await http('/api/worker/tasks/claim',worker,{kinds:['search']});
    assert.equal(claimed.status,200,'claiming after the retry is accepted');
    assert.equal(claimed.data?.task,null,'the retried search is still not handed to a worker while signed out');
    [again]=await db`select status,payload from agent_tasks where id=${linkedinOnly.task.id}`;
    if(again.status==='queued')await new Promise(resolve=>setTimeout(resolve,250));
   }
   check(again.status==='cancelled'&&again.payload.linkedinSkipped==='signed_out','the retried search is cancelled again with the current reason while still signed out');
  }
 }
 console.log(JSON.stringify({schema:'job-seeker.protocol-verification',at:new Date().toISOString(),status:'passed',checks},null,2));
} catch(error) {
 console.error(JSON.stringify({status:'failed',checks,error:error instanceof assert.AssertionError?error.message:'Verification operation failed; inspect private server logs.'},null,2));
 process.exitCode=1;
} finally {await db.end()}
