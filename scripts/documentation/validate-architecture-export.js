/* Validate export structure and references only. Does not execute application tests. */
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'../../..');
const dir=path.join(root,'docs/architecture-verification');
const read=file=>JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
const traces=read('operation-traces.json');
const routineIds=new Set(traces.routines.map(r=>r.id));
const callIds=new Set(traces.callEdges.map(c=>c.id));
const operations=[...traces.operations,...traces.backgroundOperations];
const operationIds=new Set(operations.map(o=>o.id));
assert.equal(operationIds.size,operations.length,'operation IDs must be unique');
assert.equal(routineIds.size,traces.routines.length,'routine IDs must be unique');
assert.equal(callIds.size,traces.callEdges.length,'call IDs must be unique');
for(const c of traces.callEdges){
 if(c.routineId)assert(routineIds.has(c.routineId),c.id);
 if(c.target)assert(routineIds.has(c.target),c.id);
 for(const id of c.execution.callbackRoutineIds)assert(routineIds.has(id),c.id);
 assert(fs.existsSync(path.join(root,c.source.file)),c.source.file);
 assert(c.source.line>0,c.id);
}
for(const o of operations)for(const id of o.reachableRoutineIds)assert(routineIds.has(id),o.id);
const db=read('database-effects.json');
const effectIds=new Set(db.effects.map(e=>e.id));
for(const e of db.effects)assert(callIds.has(e.callId),e.id);
for(const o of db.operationEffects){assert(operationIds.has(o.operationId));for(const id of o.effectIds)assert(effectIds.has(id),id);}
const async=read('async-event-graph.json');
for(const site of async.sites){assert(callIds.has(site.callId));for(const id of site.callbackRoutineIds)assert(routineIds.has(id));}
const states=read('state-machines.json');
assert(states.declaredTransitionMaps.some(m=>m.name==='SHIPMENT_TRANSITIONS'));
assert(states.declaredTransitionMaps.some(m=>m.name==='VALID_TRANSITIONS'));
assert(states.declaredTransitionSets.some(m=>m.name==='allowedTransitions'&&m.allowedPairs.length>0));
for(const map of states.declaredTransitionMaps)for(const id of map.operationIds)assert(operationIds.has(id));
const screens=read('screen-api-map.json');
for(const action of screens.apiActions)for(const id of action.operationIds)assert(operationIds.has(id));
const tests=read('test-coverage.json');
assert.equal(tests.executedTests.length,0);
assert.equal(tests.coverageMatrix.length,traces.operations.length);
for(const row of tests.coverageMatrix)assert(operationIds.has(row.operationId));
const unresolved=read('unresolved.json');
assert.equal(unresolved.inventoryComparison.current.exportedOperations,traces.operations.length);
const summary=read('summary.json');
for(const f of summary.snapshot){
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f.file))).digest('hex'),f.sha256,`${f.file}: snapshot drift`);
}
const required=['operation-traces','state-machines','database-effects','async-event-graph','integrations','screen-api-map','runtime-topology','test-coverage','unresolved','summary'];
const manifests=[];
for(const basename of required){
 const file=basename+'.json',buffer=fs.readFileSync(path.join(dir,file));
 // Known credential formats only; identifiers and config references are permitted.
 const text=buffer.toString('utf8');
 assert(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:rzp_live_|sk_live_|AKIA)[A-Za-z0-9]{12,}|\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}|(?:postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s"/]+:[^\s"/]+@/.test(text),`${file}: possible credential pattern`);
 const data=basename==='operation-traces'?traces:JSON.parse(text);
 assert.equal(data.metadata.applicationExecution,false);
 assert.equal(data.metadata.migrationsExecuted,false);
 assert.equal(data.metadata.providersInvoked,false);
 assert.equal(data.metadata.testsExecuted,false);
 manifests.push({file,bytes:buffer.length,sha256:crypto.createHash('sha256').update(buffer).digest('hex')});
}
const result={validatedAt:new Date().toISOString(),result:'passed',validationScope:'Export JSON structure, ID references, source snapshot hashes, route totals, state map presence and common credential patterns only; not application behavior or an exhaustive secret audit',applicationTestsExecuted:0,deploymentChecksExecuted:0,operations:traces.operations.length,backgroundRegistrations:traces.backgroundOperations.length,files:manifests};
fs.writeFileSync(path.join(dir,'validation.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({result:result.result,files:manifests.length,operations:result.operations,backgroundRegistrations:result.backgroundRegistrations,applicationTestsExecuted:0}));
