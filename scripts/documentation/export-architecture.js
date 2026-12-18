/* Static evidence export: no application imports, DB connections, migrations or providers. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const parser = require(path.resolve(__dirname, '../../../Admin/node_modules/@babel/parser'));
const root = path.resolve(__dirname, '../../..');
const out = path.join(root, 'docs/architecture-verification');
const relative = p => path.relative(root, p).replaceAll('\\', '/');
const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 20);
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const loc = (file, n) => ({ file, line: n.loc.start.line, endLine: n.loc.end.line });
function files(dir) {
 if (!fs.existsSync(dir)) return [];
 return fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => ['node_modules','.git','dist','build','uploads','.aws','.codex','.agents','logs'].includes(e.name) ? [] : e.isDirectory() ? files(path.join(dir,e.name)) : [path.join(dir,e.name)]);
}
function walk(n, fn, ancestors=[]) {
 if (!n || typeof n !== 'object') return;
 if (n.type) fn(n, ancestors);
 for (const [k,v] of Object.entries(n)) {
  if (['loc','tokens','comments','extra'].includes(k)) continue;
  if (Array.isArray(v)) v.forEach(x => x?.type && walk(x,fn,[...ancestors,n]));
  else if (v?.type) walk(v,fn,[...ancestors,n]);
 }
}
const isFn = n => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ClassMethod|ObjectMethod|ClassPrivateMethod)$/.test(n.type);
const prop = n => n?.name ?? n?.value ?? null;
const callable = n => n?.type === 'CallExpression' || n?.type === 'OptionalCallExpression' || n?.type === 'NewExpression';
const member = n => n && /^(MemberExpression|OptionalMemberExpression)$/.test(n.type);
function symbol(n) {
 if (!n) return '';
 if (n.type==='Identifier') return n.name;
 if(n.type==='ThisExpression') return 'this';
 if(member(n)) return `${symbol(n.object)}.${prop(n.property) || '[dynamic]'}`;
 if(callable(n)) return `${symbol(n.callee)}()`;
 if(n.type==='AwaitExpression') return symbol(n.argument);
 return n.type;
}
const inventory = JSON.parse(read('docs/requirements/source-inventory.json'));
const previousSpec = JSON.parse(read('backend/docs/swagger/openapi.json'));
const previousCoverage = JSON.parse(read('backend/docs/swagger/coverage.json'));
// Existing documentation loader replaces route/controller/service execution with markers.
// Expose its recorder in memory without changing the existing generator file.
const generatorPath = path.join(root, 'backend/scripts/swagger/generate.js');
const loader = new Module(generatorPath, module);
loader.filename = generatorPath;
loader.paths = Module._nodeModulePaths(path.dirname(generatorPath));
loader._compile(fs.readFileSync(generatorPath,'utf8')+'\nmodule.exports.recordedRoutes = () => routes;\n', generatorPath);
const {spec,report} = loader.exports.build();
const registrations = loader.exports.recordedRoutes();
const safeStrings = new Set(['exponential','fixed','dead_letter','GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','BEGIN','COMMIT','ROLLBACK','active','inactive','pending','approved','rejected','failed','success','error','admin','seller','customer','super-admin']);
for (const t of inventory.sql.tables) safeStrings.add(t.name);
for (const m of inventory.mongo) { safeStrings.add(m.name); safeStrings.add(m.collection); for (const f of m.fields) for(const v of f.enum || []) if(typeof v==='string') safeStrings.add(v); }
for(const p of Object.keys(spec.paths)) safeStrings.add(p);
const sources=[];
const parseErrors=[];
for (const prefix of ['backend/src','backend/scripts','backend/test','backend/tests','customer/src','customer/scripts','Admin/src','influencer/src']) {
 for(const abs of files(path.join(root,prefix)).filter(f=>/\.(js|jsx|mjs|cjs|ts|tsx)$/.test(f))) {
  const file=relative(abs), text=fs.readFileSync(abs,'utf8');
  try { sources.push({file,text,ast:parser.parse(text,{sourceType:'unambiguous',plugins:['jsx',...( /\.tsx?$/.test(file) ? ['typescript'] : [])],errorRecovery:false}),imports:new Map(),vars:new Map(),routines:[]}); }
  catch(e) { parseErrors.push({file,line:e.loc?.line,reason:e.reasonCode || 'parse_error'}); }
 }
}
const byFile = new Map(sources.map(s=>[s.file,s]));
function resolveFile(file, request) {
 if (!request.startsWith('.')) return null;
 const base=path.posix.normalize(path.posix.join(path.posix.dirname(file),request));
 return [base,base+'.js',base+'.jsx',base+'.ts',base+'.tsx',base+'/index.js'].find(f=>byFile.has(f)) || null;
}
const nodeInfo = new WeakMap(), routines=[], classes=new Map(), constants=[], branches=[], calls=[], effects=[], events=[], responseSites=[], stateSites=[];
function expression(s,n) {
 if(!n) return null;
 let text=s.text.slice(n.start,n.end);
 const replacements=[];
 walk(n, x=>{
  if(x.type==='StringLiteral' || (x.type==='Literal'&&typeof x.value==='string')) replacements.push({start:x.start,end:x.end,value:JSON.stringify(safeStrings.has(x.value) ? x.value : '<string>')});
  if(x.type==='TemplateElement') replacements.push({start:x.start,end:x.end,value:'<template>'});
  if(x.type==='NumericLiteral'&&Math.abs(x.value)>=1000000000)replacements.push({start:x.start,end:x.end,value:'0 /* large numeric literal redacted */'});
  if(x.type==='RegExpLiteral') replacements.push({start:x.start,end:x.end,value:'/<pattern>/'});
 });
 for(const r of replacements.sort((a,b)=>b.start-a.start)) text=text.slice(0,r.start-n.start)+r.value+text.slice(r.end-n.start);
 return text.slice(0,1600);
}
function shape(s,n) {
 if(!n) return null;
 if(n.type==='ObjectExpression') return n.properties.map(p=>p.type==='SpreadElement'?{spread:expression(s,p.argument)}:{key:prop(p.key),value:expression(s,p.value)});
 return expression(s,n);
}
for(const s of sources) {
 walk(s.ast,(n,a)=>{
  if(n.type==='ImportDeclaration') for(const p of n.specifiers) s.imports.set(p.local.name,{file:resolveFile(s.file,n.source.value),name:p.imported?.name || (p.type==='ImportDefaultSpecifier'?'default':'*'),request:n.source.value});
  if(n.type==='VariableDeclarator') {
   if(n.id.type==='Identifier') s.vars.set(n.id.name,n.init);
   if(n.init?.type==='CallExpression'&&symbol(n.init.callee)==='require'&&n.init.arguments[0]?.type==='StringLiteral') {
    const request=n.init.arguments[0].value,target=resolveFile(s.file,request);
    if(n.id.type==='ObjectPattern') for(const p of n.id.properties) if(p.value?.name) s.imports.set(p.value.name,{file:target,name:prop(p.key),request});
    else if(n.id.name) s.imports.set(n.id.name,{file:target,name:'*',request});
    // Keep namespace require aliases too (the ObjectPattern branch has its own loop).
    if(n.id.type==='Identifier') s.imports.set(n.id.name,{file:target,name:'*',request});
   }
   if(n.id.type==='Identifier' && /(?:STATUSES|STATUS|STATE|TRANSITIONS|TRANSITION|FLOWS|_EVENTS|_TYPE|_MODE|ROLES|ACTIONS)$/.test(n.id.name) && ['ObjectExpression','ArrayExpression'].includes(n.init?.type)) {
    const values=[];
    walk(n.init,x=>{if(x.type==='StringLiteral'&&/^[a-zA-Z][a-zA-Z0-9_.:-]{0,100}$/.test(x.value)){values.push(x.value);safeStrings.add(x.value);}});
    constants.push({id:'constant:'+hash(s.file+':'+n.id.name),name:n.id.name,values:[...new Set(values)],source:loc(s.file,n),node:n.init,sourceObject:s});
   }
  }
  if(isFn(n)) {
   const parent=a.at(-1), cls=[...a].reverse().find(x=>x.type==='ClassDeclaration'||x.type==='ClassExpression');
   let name=n.id?.name || (parent?.type==='VariableDeclarator' ? prop(parent.id) : ['ClassProperty','ObjectProperty'].includes(parent?.type) ? prop(parent.key) : n.key ? prop(n.key) : `callback@${n.loc.start.line}:${n.loc.start.column}`);
   const className=cls?.id?.name;
   const ownerClass=className && (n.type==='ClassMethod'||parent?.type==='ClassProperty') ? className : null;
   const r={id:'routine:'+hash(`${s.file}:${ownerClass||''}:${name}:${n.loc.start.line}:${n.loc.start.column}`),name,className:ownerClass,source:loc(s.file,n),async:!!n.async,parameters:n.params?.map(p=>expression(s,p)) || [],callIds:[],branchIds:[],responseIds:[],effectIds:[],node:n,s};
   routines.push(r);s.routines.push(r);nodeInfo.set(n,r);
   if(ownerClass){if(!classes.has(ownerClass))classes.set(ownerClass,[]);classes.get(ownerClass).push(r);}
  }
 });
}
// Queue, event and job labels are structural identifiers, never payload data.
for(const s of sources)walk(s.ast,n=>{
 if(!callable(n))return;
 const callee=symbol(n.callee),method=callee.split('.').at(-1);
 if(['makeEvent','subscribe','createWorker','runPeriodicJob','on','once'].includes(method)||method==='add'&&/queue/i.test(callee)){
  const v=n.arguments[0]?.value;if(typeof v==='string'&&/^[a-zA-Z][a-zA-Z0-9_.:-]{0,100}$/.test(v))safeStrings.add(v);
 }
});
function owner(a) { for(let i=a.length-1;i>=0;i--) if(nodeInfo.has(a[i]))return nodeInfo.get(a[i]); return null; }
function context(s,a) {
 return a.filter(n=>['IfStatement','ConditionalExpression','LogicalExpression','SwitchCase','CatchClause','ForStatement','ForOfStatement','WhileStatement','TryStatement'].includes(n.type)).map(n=>({kind:n.type,source:loc(s.file,n),condition:expression(s,n.test || n.left || n.param),case:n.type==='SwitchCase'?expression(s,n.test):undefined}));
}
function findSymbolRoutine(s,name) {return s?.routines.find(r=>r.name===name&&!r.className);}
function binding(s,name,className) {
 if(className) {
  const methods=classes.get(className)||[];
  const ctor=methods.find(r=>r.name==='constructor'&&r.s===s);
  if(ctor) {
   let bound=null;
   walk(ctor.node,(n)=>{ if(n.type==='AssignmentExpression'&&symbol(n.left)===`this.${name}`)bound=n.right; });
   if(bound?.type==='Identifier') {
    const identifier=bound.name;
    walk(ctor.node.params,(n)=>{if(n.type==='AssignmentPattern'&&n.left.name===identifier)bound=n.right;});
    // walk() accepts AST nodes, not an array.
    for(const p of ctor.node.params)walk(p,n=>{if(n.type==='AssignmentPattern'&&n.left.name===identifier)bound=n.right;});
   }
   if(bound?.type==='NewExpression')return {className:symbol(bound.callee),evidence:'constructor_default_or_assignment'};
  }
 }
 const init=s.vars.get(name);
 if(init?.type==='NewExpression')return {className:symbol(init.callee),evidence:'new_expression'};
 const imp=s.imports.get(name);
 if(imp){const imported=imp.file&&byFile.get(imp.file)?.vars.get(imp.name);if(imported?.type==='NewExpression')return {className:symbol(imported.callee),evidence:'imported_singleton_default'};return {...imp,evidence:'import'};}
 return null;
}
function resolveCall(s,n,r) {
 const callee=n.callee;
 const deref=dereference(s,callee);const objectFunction=nodeInfo.get(deref.n);if(objectFunction)return {target:objectFunction.id,resolution:'static_object_or_import_binding',dispatchCaveat:'Lexical identifier inference; runtime reassignment and overrides unverified'};
 if(callee.type==='Identifier') {
  const local=findSymbolRoutine(s,callee.name); if(local)return {target:local.id,resolution:'local_function'};
  const imp=s.imports.get(callee.name);
  if(imp?.file){const t=findSymbolRoutine(byFile.get(imp.file),imp.name);if(t)return {target:t.id,resolution:'imported_function'};}
 }
 if(member(callee)) {
  const method=prop(callee.property),receiver=callee.object;
  if(receiver.type==='ThisExpression'&&r?.className) {const target=classes.get(r.className)?.find(x=>x.s===s&&x.name===method);if(target)return {target:target.id,resolution:'same_class'};}
  let b;
  if(member(receiver)&&receiver.object.type==='ThisExpression')b=binding(s,prop(receiver.property),r?.className);
  if(receiver.type==='Identifier')b=binding(s,receiver.name);
  if(receiver.type==='NewExpression')b={className:symbol(receiver.callee),evidence:'inline_new'};
  if(b?.className) {
   let targets=(classes.get(b.className)||[]).filter(x=>x.name===method);
   const imp=s.imports.get(b.className);if(imp?.file)targets=targets.filter(x=>x.s.file===imp.file);
   if(targets.length===1)return {target:targets[0].id,resolution:b.evidence,dispatchCaveat:'Default binding; injected overrides are unresolved'};
  }
  const imp=receiver.type==='Identifier'&&s.imports.get(receiver.name);
  if(imp?.file){const t=findSymbolRoutine(byFile.get(imp.file),method);if(t)return {target:t.id,resolution:'namespace_import'};}
 }
 return {target:null,resolution:'unresolved_dispatch'};
}
const sqlNames=new Set(inventory.sql.tables.map(t=>t.name));
const mongoBySource=new Map();
for(const m of inventory.mongo){if(!mongoBySource.has(m.source))mongoBySource.set(m.source,[]);mongoBySource.get(m.source).push(m);}
function mongoEntity(s,receiver) {
 let rootName=receiver; while(member(rootName)||callable(rootName))rootName=member(rootName)?rootName.object:rootName.callee;
 if(rootName?.type!=='Identifier')return null;
 const imp=s.imports.get(rootName.name);
 const models=imp?.file&&mongoBySource.get(imp.file);
 if(!models)return null;
 const base=(imp.name||rootName.name).replace(/Model$/,'');
 const match=models.find(m=>m.name===base||m.name===imp.name)|| (models.length===1?models[0]:null);
 return match?{store:'mongodb',entity:match.collection,model:match.name,resolution:'model_import'}:null;
}
function sqlEntity(n) {
 const chain=[];let cur=n;
 while(cur) {
  if(callable(cur)){chain.push(cur);cur=cur.callee;}
  else if(member(cur))cur=cur.object;else break;
 }
 for(const x of chain){const name=x.arguments?.[0]?.value;if(typeof name==='string'&&sqlNames.has(name))return {store:'postgresql',entity:name,resolution:'literal_table_in_query_chain'};}
 return null;
}
const readMethods=new Set(['find','findOne','findById','findAll','findAndCountAll','count','countDocuments','aggregate','select','first','pluck','distinct','exists']);
const writeMethods=new Set(['insert','insertMany','create','bulkCreate','update','updateOne','updateMany','findOneAndUpdate','findByIdAndUpdate','upsert','save','bulkWrite','increment','decrement','replaceOne']);
const deleteMethods=new Set(['delete','del','deleteOne','deleteMany','destroy','findOneAndDelete','findByIdAndDelete']);
const transactionMethods=new Set(['transaction','beginTransaction','commit','rollback','forUpdate','forShare','skipLocked','noWait','session','startSession','withTransaction','advisoryLock']);
for(const s of sources) walk(s.ast,(n,a)=>{
 const r=owner(a);const ctx=context(s,a);
 if(['IfStatement','ConditionalExpression','SwitchCase','ThrowStatement','CatchClause'].includes(n.type)) {
  const b={id:'branch:'+hash(s.file+':'+n.start+':'+n.end+':'+n.type),routineId:r?.id||null,kind:n.type,condition:expression(s,n.test||n.param),error:n.type==='ThrowStatement'?shape(s,n.argument):undefined,context:ctx,source:loc(s.file,n)};
  branches.push(b);r?.branchIds.push(b.id);
 }
 if(n.type==='AssignmentExpression'&&/(?:status|state|stage)$/i.test(symbol(n.left)))stateSites.push({routineId:r?.id||null,target:expression(s,n.left),value:expression(s,n.right),context:ctx,source:loc(s.file,n),kind:'assignment'});
 if(n.type==='ObjectProperty'&&/^(status|state|stage|expectedStatuses|allowedStatuses|fromStatus|toStatus)$/.test(String(prop(n.key))))stateSites.push({routineId:r?.id||null,target:prop(n.key),value:expression(s,n.value),context:ctx,source:loc(s.file,n),kind:'object_property_candidate'});
 if(!callable(n))return;
 const callee=symbol(n.callee),method=member(n.callee)?prop(n.callee.property):callee;
 const resolution=resolveCall(s,n,r);
 const callbackRoutineIds=n.arguments.flatMap(x=>{if(isFn(x))return [nodeInfo.get(x)?.id].filter(Boolean);if(x.type==='Identifier'){const target=resolveCall(s,{callee:x},r);return target.target?[target.target]:[];}return [];});
 const c={id:'call:'+hash(s.file+':'+n.start+':'+n.end+':'+n.type),routineId:r?.id||null,callee,...resolution,arguments:n.arguments.map(x=>shape(s,x)),source:loc(s.file,n),context:ctx,
  execution:{awaited:a.at(-1)?.type==='AwaitExpression',promiseCombinator:a.some(x=>callable(x)&&/^Promise\.(all|allSettled|race|any)$/.test(symbol(x.callee)))?symbol([...a].reverse().find(x=>callable(x)&&/^Promise\./.test(symbol(x.callee))).callee):null,callbackRoutineIds,lexicalPosition:n.start,orderGuarantee:'Lexical order only; nested argument calls execute before outer invocation; callbacks may run later'}};
 calls.push(c);r?.callIds.push(c.id);
 const entity=sqlEntity(n)|| (member(n.callee)&&mongoEntity(s,n.callee.object));
 let effect=readMethods.has(method)?'read':writeMethods.has(method)?'write':deleteMethods.has(method)?'delete':null;
 if(entity&&effect || transactionMethods.has(method) || /with.*Lock|lock.*For|advisory|withTransientDatabaseRetry/i.test(callee)) {
  const queryChain=[];let chainNode=n;while(chainNode){if(callable(chainNode)){queryChain.push({callee:symbol(chainNode.callee),arguments:chainNode.arguments.map(x=>shape(s,x)),source:loc(s.file,chainNode)});chainNode=chainNode.callee;}else if(member(chainNode))chainNode=chainNode.object;else break;}
  const e={id:'effect:'+hash(c.id),queryChain,callId:c.id,routineId:r?.id||null,source:c.source,entity:entity||null,operation:effect||'transaction_or_lock',method,arguments:c.arguments,context:ctx,
   transactionContext:'Same-routine transaction/lock evidence is linked below; propagation across injected helpers is unverified'};
  effects.push(e);r?.effectIds.push(e.id);
 }
 if(['query','raw'].includes(method)) {
  const sql=n.arguments[0]?.type==='StringLiteral'?n.arguments[0].value:n.arguments[0]?.type==='TemplateLiteral'?n.arguments[0].quasis.map(x=>x.value.raw).join('${dynamic}'):null;
  if(sql&&/\b(SELECT|UPDATE|INSERT|DELETE|BEGIN|COMMIT|ROLLBACK|LOCK|FOR UPDATE)\b/i.test(sql)) {
   const tables=[...sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+"?([a-z_][a-z0-9_]*)/gi)].map(x=>x[1]).filter(x=>sqlNames.has(x));
   const e={id:'effect:raw:'+hash(c.id),callId:c.id,routineId:r?.id||null,source:c.source,entity:tables.length?{store:'postgresql',entities:[...new Set(tables)],resolution:'sql_text_table_token'}:null,
    operation:/^\s*SELECT/i.test(sql)?'read':/^\s*DELETE/i.test(sql)?'delete':/^\s*(INSERT|UPDATE)/i.test(sql)?'write':'sql_or_transaction',
    queryShape:sql.replace(/'(?:''|[^'])*'/g,"'<literal>'").replace(/\b\d{4,}\b/g,'<number>').slice(0,1600),context:ctx};
   effects.push(e);r?.effectIds.push(e.id);
  }
 }
 if(['status','json','send','sendFile','download','redirect','end'].includes(method)&&/\bres\b|response/.test(callee)) {
  const response={id:'response:'+hash(c.id),callId:c.id,routineId:r?.id||null,source:c.source,method,status:method==='status'&&n.arguments[0]?.type==='NumericLiteral'?n.arguments[0].value:null,payloadShape:shape(s,n.arguments[0]),context:ctx};responseSites.push(response);r?.responseIds.push(response.id);
 }
 if(['makeEvent','publish','subscribe','emit','emitToUser','emitToOrder','emitToSeller','on','once','add','createWorker','runPeriodicJob','setInterval','setTimeout'].includes(method)||/createWorker|runPeriodicJob|withCronRun/.test(callee)) {
  events.push({id:'async:'+hash(c.id),callId:c.id,routineId:r?.id||null,source:c.source,callee,kind:method==='subscribe'?'event_consumer':method==='createWorker'?'worker':method==='runPeriodicJob'?'scheduled_job':['setInterval','setTimeout'].includes(method)?'timer':method==='on'?'listener':method==='add'?'queue_add_candidate':method==='makeEvent'?'event_envelope':/emit|publish/.test(method)?'producer_candidate':'async_candidate',topic:expression(s,n.arguments[0]),payloadShape:shape(s,n.arguments[1]),options:n.arguments.slice(2).map(x=>shape(s,x)),callbackRoutineIds,context:ctx,commitRelationship:'Unverified; inspect linked routine lexical transaction and await evidence'});
 }
});
const routineMap=new Map(routines.map(r=>[r.id,r]));
const callMap=new Map(calls.map(c=>[c.id,c]));
function closure(entries) {
 const found=new Set(),todo=[...entries];
 while(todo.length){const id=todo.pop();if(!id||found.has(id))continue;found.add(id);const r=routineMap.get(id);if(!r)continue;for(const cid of r.callIds){const c=callMap.get(cid);if(c.target)todo.push(c.target);for(const cb of c.execution.callbackRoutineIds)todo.push(cb);}}
 return [...found].sort();
}
function sourceRoutine(file,name,line) {
 const s=byFile.get(file);if(!s)return null;
 return s.routines.find(r=>(name===`${r.className}.${r.name}`||name===r.name)&&(!line||r.source.line===line))||s.routines.find(r=>r.source.line===line);
}
const operationId=(method,p)=>'http:'+hash(`${method.toUpperCase()} ${p}`);
const operations=[];
for(const [routePath,methods] of Object.entries(spec.paths))for(const [method,op]of Object.entries(methods)) {
 if(!['get','post','put','patch','delete','head','options','all'].includes(method))continue;
 const details=[op,...(op['x-additional-registrations']||[])];
 const entries=[];
 const handlerEvidence=[];
 for(const d of details)for(const h of d['x-handlers']||[]) {
  const def=spec['x-handlers'][h.$ref.split('/').at(-1)];if(!def)continue;
  const file='backend/'+def.source;
  const found=sourceRoutine(file,def.name,def.line);
  if(found)entries.push(found.id);
  handlerEvidence.push({name:def.name,source:{file,line:def.line||null},routineId:found?.id||null,resolution:found?'source_routine_matched':'inline_or_dynamic_handler_unresolved'});
 }
 if(!entries.length)for(const source of sources.filter(s=>s.file==='backend/src/app/create-app.js'))walk(source.ast,n=>{if(callable(n)&&symbol(n.callee)===`app.${method}`&&n.arguments[0]?.value===routePath){for(const callback of n.arguments.filter(isFn)){const found=nodeInfo.get(callback);if(found){entries.push(found.id);handlerEvidence.push({name:found.name,source:found.source,routineId:found.id,resolution:'direct_app_callback'});}}}});
 const regs=registrations.map((route,index)=>({route,index})).filter(({route})=>route.method===method&&route.url.replace(/:([A-Za-z0-9_]+)/g,'{$1}')===routePath).map(({route,index})=>{
  const routeFile=relative(route.file),localSource=byFile.get(routeFile);let registrationSource=null,localPath=null;
  if(localSource)walk(localSource.ast,(n)=>{if(callable(n)&&member(n.callee)&&prop(n.callee.property)===method&&n.arguments[0]?.type==='StringLiteral'){
   const candidate=n.arguments[0].value;if(route.url.endsWith(candidate)||route.url.endsWith(candidate.replace(/\/$/,''))){registrationSource=loc(routeFile,n);localPath=candidate;}
  }});
  return {registrationOrder:index,source:registrationSource||{file:routeFile,line:null},localPath,mountPrefix:localPath&&route.url.endsWith(localPath)?route.url.slice(0,-localPath.length):null,fullPath:route.url,
   middlewareOrder:route.handlers.map((h,order)=>({order,kind:h?.doc?.kind||'unresolved_middleware',name:h?.doc?.kind==='handler'?h.doc.value.name:h?.doc?.kind==='validation'?'route_validation':h?.doc?.kind||h?.name||'anonymous',arguments:['allowPermissions','allowRoles','allowActions','allowPlatformModule','auth','optionalAuth'].includes(h?.doc?.kind)?h.doc.value:undefined})),
   orderingLimit:'Order within the existing route recorder; direct app registrations, global middleware, environment branches and path-scoped use middleware need source review'};
 });
 const reachable=closure(entries);
 const linkedCalls=reachable.flatMap(id=>routineMap.get(id)?.callIds||[]);
 const unresolvedCalls=linkedCalls.filter(id=>!callMap.get(id)?.target);
 operations.push({id:operationId(method,routePath),openapiOperationId:op.operationId,method:method.toUpperCase(),path:routePath,registrations:regs,
  registrationKind:regs.length?'route_recorder':'documentation_supplement_requires_source_review',handlerEvidence,entryRoutineIds:[...new Set(entries)],reachableRoutineIds:reachable,
  callGraph:{routineIds:reachable,edgeIds:linkedCalls},authentication:op.security||[],accessChecks:op['x-access-checks']||[],routePermission:op['x-route-permission']||null,
  request:{parameters:op.parameters||[],requestBody:op.requestBody||null,validation:op['x-validation']||[]},
  branchIds:reachable.flatMap(id=>routineMap.get(id)?.branchIds||[]),responseIds:reachable.flatMap(id=>routineMap.get(id)?.responseIds||[]),
  documentedResponses:op.responses,contractEvidence:'OpenAPI responses may include generic middleware contracts; concrete response sites are separately linked',
  ownershipEvidenceRoutineIds:reachable.filter(id=>routineMap.get(id)?.callIds.some(cid=>/owner|authoriz|permission|organization|sellerScope|assert.*Access|access.*check/i.test(callMap.get(cid).callee))),
  unresolvedCallIds:unresolvedCalls,traceCompleteness:'partial_static_evidence',unresolvedReasons:['Dynamic dispatch, dependency overrides, runtime query chains and exceptions are not fully proven','Global middleware and runtime mount conditions require review',...(!entries.length?['No handler entry routine resolved']:[])]});
}
const background=[];
for(const e of events.filter(e=>['worker','scheduled_job','event_consumer','listener','timer'].includes(e.kind))) {
 const entry=e.callbackRoutineIds;
 background.push({id:`${e.kind}:`+hash(e.source.file+':'+e.callee+':'+e.topic+':'+e.source.line),kind:e.kind,source:e.source,registrationAsyncId:e.id,topic:e.topic,entryRoutineIds:entry,reachableRoutineIds:closure(entry),traceCompleteness:'partial_static_evidence'});
}
function stripRoutine(r){const {node,s,...value}=r;return value;}
const effectById=new Map(effects.map(e=>[e.id,e]));
const effectLinks=[...operations,...background].map(op=>({operationId:op.id,routineIds:op.reachableRoutineIds,effectIds:op.reachableRoutineIds.flatMap(id=>routineMap.get(id)?.effectIds||[]),contextCompleteness:'partial; query-builder alias flow and cross-routine transaction propagation unresolved'}));
const baselineOps=new Map(Object.entries(previousSpec.paths).flatMap(([p,v])=>Object.entries(v).filter(([m])=>/^(get|post|put|patch|delete|head|options|all)$/.test(m)).map(([m,o])=>[`${m.toUpperCase()} ${p}`,o])));
const currentOps=new Map(operations.map(op=>[`${op.method} ${op.path}`,op]));
const diff={added:[...currentOps.keys()].filter(k=>!baselineOps.has(k)),removed:[...baselineOps.keys()].filter(k=>!currentOps.has(k)),changed:[]};
for(const [p,methods]of Object.entries(spec.paths))for(const [m,op]of Object.entries(methods)) {
 const key=`${m.toUpperCase()} ${p}`,prior=baselineOps.get(key);if(prior&&JSON.stringify(prior)!==JSON.stringify(op))diff.changed.push({operationId:operationId(m,p),methodPath:key,comparison:'OpenAPI declaration changed'});
}
const frontend=sources.filter(s=>/^(customer|Admin|influencer)\//.test(s.file));
const screenActions=[];
function dereference(s,n,depth=0) {
 if(!n||depth>15)return {s,n};
 if(n.type==='Identifier') {
  if(s.vars.has(n.name))return dereference(s,s.vars.get(n.name),depth+1);
  const imp=s.imports.get(n.name),target=imp?.file&&byFile.get(imp.file);
  if(target){const init=target.vars.get(imp.name);if(init)return dereference(target,init,depth+1);}
 }
 if(member(n)){
  const obj=dereference(s,n.object,depth+1);
  if(obj.n?.type==='ObjectExpression'){
   const p=obj.n.properties.find(p=>prop(p.key)===prop(n.property));
   if(p)return dereference(obj.s,p.value,depth+1);
  }
 }
 if(callable(n)&&symbol(n.callee)==='Object.freeze')return dereference(s,n.arguments[0],depth+1);
 return {s,n};
}
function endpointPaths(s,n,depth=0) {
 if(!n||depth>20)return [];
 const resolved=dereference(s,n);if(resolved.n!==n||resolved.s!==s)return endpointPaths(resolved.s,resolved.n,depth+1);
 if(n.type==='StringLiteral')return [n.value];
 if(n.type==='TemplateLiteral'){
  let results=[''];
  n.quasis.forEach((q,i)=>{results=results.map(x=>x+q.value.cooked);if(i<n.expressions.length){const next=endpointPaths(s,n.expressions[i],depth+1);results=results.flatMap(x=>(next.length?next:['{dynamic}']).map(v=>x+v));}});
  return results.slice(0,8);
 }
 if(n.type==='BinaryExpression'&&n.operator==='+'){
  const left=endpointPaths(s,n.left,depth+1),right=endpointPaths(s,n.right,depth+1);
  return left.flatMap(a=>(right.length?right:['{dynamic}']).map(b=>a+b)).slice(0,8);
 }
 if(n.type==='ConditionalExpression')return [...endpointPaths(s,n.consequent,depth+1),...endpointPaths(s,n.alternate,depth+1)];
 if(isFn(n)){
  if(n.body.type!=='BlockStatement')return endpointPaths(s,n.body,depth+1);
  const values=[];walk(n.body,x=>{if(x.type==='ReturnStatement')values.push(...endpointPaths(s,x.argument,depth+1));});return values.slice(0,8);
 }
 if(callable(n)){
  if(/byPanel(Fn)?$/.test(symbol(n.callee)))return n.arguments.flatMap(x=>endpointPaths(s,x,depth+1));
  const fn=dereference(s,n.callee);if(isFn(fn.n))return endpointPaths(fn.s,fn.n,depth+1);
 }
 return [];
}
for(const s of frontend)walk(s.ast,(n,a)=>{
 if(!callable(n))return;
 const callee=symbol(n.callee),method=member(n.callee)?String(prop(n.callee.property)).toLowerCase():'';
 let url=null,httpMethod=null,urlNode=null;
 const thunk=/createApiThunk/.test(callee);
 const recognized=thunk||['get','post','put','patch','delete','request','fetch','apiRequest'].includes(method)||/\b(fetch|apiRequest)$/.test(callee);
 if(!recognized)return;
 if(thunk){urlNode=n.arguments[1];httpMethod=n.arguments[2]?.value?.toUpperCase()||'GET';}
 else {
  urlNode=n.arguments[0];httpMethod=['get','post','put','patch','delete'].includes(method)?method.toUpperCase():'GET';
  const obj=n.arguments.find(x=>x.type==='ObjectExpression');
  if(obj){for(const p of obj.properties){if(prop(p.key)==='url')urlNode=p.value;if(prop(p.key)==='method'&&p.value.type==='StringLiteral')httpMethod=p.value.value.toUpperCase();}}
 }
 const paths=[...new Set(endpointPaths(s,urlNode).filter(x=>x.startsWith('/')))];
 const apiLike=thunk||/api|axios|fetch|request/i.test(callee);
 if(!paths.length){if(apiLike)screenActions.push({id:'screen-api:'+hash(s.file+':'+n.start+':'+n.end+':'+n.type),client:s.file.split('/')[0],file:s.file,source:loc(s.file,n),actionRoutineId:owner(a)?.id||null,callee,method:httpMethod,path:null,pathExpression:expression(s,urlNode),operationIds:[],mappingConfidence:'unresolved_endpoint'});return;}
 for(const url of paths){
 const normalized=url.replace(/\$\{[^}]+\}/g,'{dynamic}').split('?')[0];
 const matches=operations.filter(op=>op.method===httpMethod&&[op.path,op.path.replace(/^\/api\/v1/,'')].some(p=>{
  const pattern='^'+p.split('/').map(x=>x.startsWith('{')?'[^/]+':x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('/')+'/?$';return new RegExp(pattern).test(normalized);
 }));
 const r=owner(a);
 screenActions.push({id:'screen-api:'+hash(s.file+':'+n.start+':'+url),client:s.file.split('/')[0],file:s.file,source:loc(s.file,n),actionRoutineId:r?.id||null,callee,method:httpMethod,path:normalized,operationIds:matches.map(op=>op.id),mappingConfidence:normalized.includes('{dynamic}')?'path_template_candidate':'literal_path_match',actorContext:'Client namespace only; actual actor and ownership enforced by linked operation middleware',realtimeAndBackgroundEffects:'See linked operation async and database evidence; not proven by screen presence'});
 }
});
// Link pages/components to local API wrapper calls through the same static graph.
const pageMap=frontend.filter(s=>/\/(pages|screens)\//i.test(s.file)&&/\.(jsx|tsx|js|ts)$/.test(s.file)).map(s=>{
 const reachable=closure(s.routines.map(r=>r.id));
 const reachSet=new Set(reachable);
 const actions=screenActions.filter(a=>a.file===s.file||reachSet.has(a.actionRoutineId));
 return {file:s.file,client:s.file.split('/')[0],routineIds:s.routines.map(r=>r.id),reachableRoutineIds:reachable,apiActionIds:actions.map(a=>a.id),operationIds:[...new Set(actions.flatMap(a=>a.operationIds))],completeness:'partial_static; hooks, Redux dispatch, aliased exports and dynamic imports may not resolve'};
});
const tests=sources.filter(s=>/\.(test|spec)\.[cm]?[jt]sx?$|\/test[^/]*\/|\/scripts\/test-/.test(s.file));
const testCases=[];
for(const s of tests)walk(s.ast,(n,a)=>{
 if(!callable(n)||!/(^|\.)(test|it|describe)(\.|$)|assert\./.test(symbol(n.callee)))return;
 const title=n.arguments[0]?.type==='StringLiteral'?n.arguments[0].value:null;
 const referencedPaths=[];walk(n,x=>{if(x.type==='StringLiteral'&&x.value.startsWith('/')&&!x.value.includes(' '))referencedPaths.push(x.value);});
 const linked=operations.filter(op=>referencedPaths.some(p=>[op.path,op.path.replace(/^\/api\/v1/,'')].some(v=>v===p)));
 testCases.push({id:'test:'+hash(s.file+':'+n.start+':'+n.end+':'+n.type),source:loc(s.file,n),frameworkCall:symbol(n.callee),title:title&&/test|it|describe/.test(symbol(n.callee))&&title.length<220&&!/[A-Za-z0-9_-]{35,}|[\w.+-]+@[\w.-]+|\d{8,}/.test(title)?title:null,operationIds:linked.map(op=>op.id),linkBasis:linked.length?'literal_path_equality; HTTP method not established':'unresolved',execution:'not_run_for_this_export',caseCategories:['negative','concurren','duplicate','retry','recover','rollback','timeout','permission','stock'].filter(k=>title?.toLowerCase().includes(k))});
});
const constantsExport=constants.filter(c=>/^backend\/src\//.test(c.source.file)).map(({node,sourceObject,...c})=>c);
const lifecycle=constants.filter(c=>/^backend\/src\//.test(c.source.file)&&/STATUS|STATE|TRANSITION/.test(c.name)).map(c=>{
 const modulePrefix=c.source.file.includes('/modules/')?c.source.file.split('/').slice(0,4).join('/')+'/':null;
 const sites=stateSites.filter(x=>x.source.file.startsWith(modulePrefix||'backend/src/')&&c.values.some(v=>x.value?.includes(JSON.stringify(v)))||x.value?.includes(c.name+'.'));
 return {id:'lifecycle:'+hash(c.id),declarationId:c.id,name:c.name,states:c.values,source:c.source,evidenceSites:sites,allowedTransitions:null,terminalStates:null,invalidTransitions:null,actorsAndGuards:'Use linked routine operation ownership, branch and call evidence',completeness:'Enum and state-write evidence only; state assignment is not proof of an allowed transition. Guard extraction is not a verified exhaustive state machine.'};
});
const declaredTransitionMaps=[];
function adjacency(n) {
 if(n?.type!=='ObjectExpression')return null;
 const result={};
 for(const p of n.properties){
  if(!p.key||p.value?.type!=='ArrayExpression'||!p.value.elements.every(x=>x?.type==='StringLiteral'))return null;
  result[prop(p.key)]=p.value.elements.map(x=>x.value);
 }
 return Object.keys(result).length?result:null;
}
for(const c of constants.filter(c=>/TRANSITION|^FLOWS$/.test(c.name))) {
 const maps=[];
 const direct=adjacency(c.node);if(direct)maps.push({name:c.name,map:direct,node:c.node});
 if(c.name==='FLOWS')for(const p of c.node.properties||[]){const map=adjacency(p.value);if(map)maps.push({name:prop(p.key),map,node:p.value});}
 for(const item of maps){
  const users=routines.filter(r=>r.source.file.startsWith('backend/src/')&&r.s.text.slice(r.node.start,r.node.end).includes(c.name));
  declaredTransitionMaps.push({id:'transition-map:'+hash(c.id+':'+item.name),name:item.name,source:loc(c.source.file,item.node),allowedTransitions:item.map,
   terminalStates:Object.entries(item.map).filter(([,next])=>next.length===0).map(([state])=>state),terminalScope:'Explicit empty arrays in this declaration only; absent state keys are not inferred terminal',
   usageRoutineIds:users.map(r=>r.id),guardBranchIds:users.flatMap(r=>r.branchIds),effectIds:users.flatMap(r=>r.effectIds),
   operationIds:operations.filter(op=>users.some(r=>op.reachableRoutineIds.includes(r.id))).map(op=>op.id),
   invalidTransitionPolicy:'Review referenced guard branches and thrown errors; same-state or bypass behavior may exist',execution:'declaration_only',completeness:'Explicit adjacency map; service usage and additional guards may differ'});
 }
}
const declaredTransitionSets=[];
for(const source of sources.filter(s=>s.file.startsWith('backend/src/')))walk(source.ast,(n,a)=>{
 if(n.type!=='VariableDeclarator'||! /transition/i.test(n.id?.name||'')||n.init?.type!=='NewExpression'||symbol(n.init.callee)!=='Set'||n.init.arguments[0]?.type!=='ArrayExpression')return;
 const values=n.init.arguments[0].elements.flatMap(x=>endpointPaths(source,x));
 const pairs=values.filter(v=>v.includes('->')).map(v=>{const [from,to]=v.split('->');return {from,to};});
 const r=owner(a);
 declaredTransitionSets.push({id:'transition-set:'+hash(source.file+':'+n.start),name:n.id.name,source:loc(source.file,n),routineId:r?.id||null,allowedPairs:pairs,unresolvedElementCount:n.init.arguments[0].elements.length-pairs.length,guardBranchIds:r?.branchIds||[],effectIds:r?.effectIds||[],terminalStates:null,completeness:'Literal/template Set declaration; additional guards, bypasses and same-state rules remain in linked routine evidence'});
});
// Keep competing return/payment vocabularies visible rather than merging them.
const schemaLifecycleEnums=inventory.mongo.flatMap(m=>m.fields.filter(f=>/(status|state|stage)/i.test(f.path)&&f.enum?.length).map(f=>({aggregateModel:m.name,collection:m.collection,field:f.path,states:f.enum,source:{file:m.source,line:null},allowedTransitions:null,terminalStates:null,evidence:'Mongoose enum declaration reused from existing source inventory'})));
const stateConflicts=[{aggregate:'return',evidence:declaredTransitionMaps.filter(m=>m.name==='return'||m.name==='VALID_TRANSITIONS').map(m=>m.id),detail:'Shared FLOWS.return and ReturnService VALID_TRANSITIONS contain different lifecycles. Do not merge or assume all writers use either guard.'},
 {aggregate:'payment',detail:'Shared FLOWS.payment vocabulary differs from PAYMENT_STATUS and payment provider/repository state writes; reconcile each actual mutation path.'}];
const providers=[
 ['razorpay',/razorpay|razorpayx/i],['manual_payment',/payments\/providers\/manual/i],['firebase',/firebase|mobile-push/i],['google_auth',/social-auth/i],['cloudinary',/cloudinary|cloudinary-storage/i],['smtp_email',/mailer|notification-email-delivery|notification-mail/i],['sms_otp',/\/msg\/|sms\.provider|sms\.service/i],['whatsapp_apitxt',/whatsapp.*(provider|service)|apitxt/i],['elasticsearch',/elastic|search.*repository/i]
].map(([name,re])=>{
 const providerRoutines=routines.filter(r=>/^backend\/src\//.test(r.source.file)&&re.test(r.source.file));
 const ids=new Set(providerRoutines.map(r=>r.id));
 const sites=calls.filter(c=>ids.has(c.routineId));
 return {name,evidenceFiles:[...new Set(providerRoutines.map(r=>r.source.file))],routineIds:[...ids],operationCallIds:sites.filter(c=>/create|fetch|request|send|post|get|verify|capture|refund|transfer|payout|upload|delete|timeout|retry|reconcil|signature|hmac/i.test(c.callee)).map(c=>c.id),callbackOperationIds:operations.filter(op=>new RegExp(name.split('_')[0]+'|webhook|callback','i').test(op.path)).map(op=>op.id),callbackLinkConfidence:'Path keyword candidates only; verify actual provider routing',timeoutRetryAndFailureEvidence:sites.filter(c=>/retry|timeout|reconcil|verify|signature|hmac/i.test(c.callee)).map(c=>c.id),configuredCredentials:'excluded',runtimeEnabled:null,completeness:'Static provider files and call evidence; provider account configuration and observed outcomes unverified'};
});
const deploymentFiles=files(root).filter(f=>!relative(f).startsWith('docs/')&&/(?:Dockerfile[^/]*|docker-compose\.ya?ml|ecosystem\.config\.js|vercel\.json|nginx\.conf|\.github\/workflows\/[^/]+\.ya?ml)$/.test(relative(f)));
const deployment=deploymentFiles.map(abs=>{
 const file=relative(abs),text=fs.readFileSync(abs,'utf8');
 const lines=text.split('\n');
 return {file,sha256:crypto.createHash('sha256').update(text).digest('hex'),declarationEvidence:lines.flatMap((line,i)=>{
  // Only safe directive names and explicitly non-secret deployment values.
  const match=line.match(/^\s*(FROM|EXPOSE|HEALTHCHECK|USER|WORKDIR|image|target|instances|exec_mode|max_memory_restart|restart_delay|exp_backoff_restart_delay|listen|server_name|proxy_pass|ssl_certificate|replicas|restart|depends_on|volumes|ports|healthcheck|services|app|mongo|postgres|redis|elasticsearch|mailhog)\b\s*:?\s*(.*)$/i);
  if(!match)return [];
  let value=match[2].trim();
  if(/(password|secret|token|key|authorization|\/\/[^/]*@|[A-Z0-9_]*(?:URL|URI)[A-Z0-9_]*)/i.test(value))value='<redacted_or_environment_reference>';
  return [{line:i+1,directive:match[1],value:value.slice(0,300)}];
 }),deploymentConfirmed:false};
});
const environmentReferences=[];
for(const s of sources.filter(s=>s.file.startsWith('backend/src/')))walk(s.ast,(n)=>{
 if(member(n)&&symbol(n.object)==='process.env')environmentReferences.push({name:prop(n.property),source:loc(s.file,n),effectiveValue:null});
});
const policyDeclarations=[];
for(const source of sources.filter(s=>s.file.startsWith('backend/src/')))walk(source.ast,(n,a)=>{
 if(n.type==='ObjectProperty'&&/^(attempts|backoff|delay|timeout|timeoutMs|concurrency|limiter|removeOnComplete|removeOnFail|jobId|maxRetriesPerRequest|connectTimeout|isolationLevel)$/.test(String(prop(n.key))))policyDeclarations.push({source:loc(source.file,n),routineId:owner(a)?.id||null,key:prop(n.key),value:shape(source,n.value)});
 if(n.type==='AssignmentExpression'&&/timeout|isolationLevel/i.test(symbol(n.left)))policyDeclarations.push({source:loc(source.file,n),routineId:owner(a)?.id||null,key:symbol(n.left),value:expression(source,n.right)});
});
const reviewedAsyncPolicies=[{name:'bullmq_defaults',source:{file:'backend/src/shared/queues/queue-factory.js',line:9,endLine:17},attempts:3,backoff:{type:'exponential',delayMs:60000},removeOnComplete:1000,removeOnFail:1000,qualification:'Source defaults; per-job options may override; Redis deployment unverified'},
{name:'outbox_failure',source:{file:'backend/src/infrastructure/postgres/outbox.repository.js',line:60,endLine:70},deadLetterAtAttempt:10,delayFormula:'min(300000, 1000 * 2 ** min(attempts, 8))',failureStatuses:['failed','dead_letter'],qualification:'Source declaration; actual retry, delivery and replay outcomes not executed'},
{name:'cron_locking',source:{file:'backend/src/infrastructure/cron/register-cron.js',line:20,endLine:96},localOverlapGuard:true,postgresAdvisoryLock:'pg_try_advisory_lock(hashtext(job_name)); dedicated connection; unlock in finally',runLedger:'cron_job_runs',qualification:'Source behavior; process and deployment flags unverified'}];
const topologyRoutines=routines.filter(r=>/create-app|server\.js|register-workers|register-cron|redis-client|postgres-client|mongo-client|socket-server|metrics|public-monitor|outbox-processor/.test(r.source.file));
const globalMiddleware=[];
for(const s of sources.filter(s=>s.file==='backend/src/app/create-app.js'||s.file==='backend/src/api/register-routes.js'))walk(s.ast,(n,a)=>{
 if(callable(n)&&/^(app\.(use|get|post|put|patch|delete)|registerRoutes|registerSwagger|registerPublicMonitor)$/.test(symbol(n.callee)))globalMiddleware.push({source:loc(s.file,n),callee:symbol(n.callee),arguments:n.arguments.map(x=>shape(s,x)),context:context(s,a),order:'lexical source order; runtime conditional mounts unresolved'});
});
const modules=fs.readdirSync(path.join(root,'backend/src/modules'),{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name).sort();
const diagramFiles=files(path.join(root,'docs')).filter(f=>/\.mmd$/.test(f)).map(relative);
const matrix=operations.map(op=>{
 const moduleName=op.handlerEvidence.map(h=>h.source.file.match(/backend\/src\/modules\/([^/]+)/)?.[1]).find(Boolean);
 const diagrams=diagramFiles.filter(f=>moduleName&&path.basename(f).includes(moduleName));
 return {operationId:op.id,method:op.method,path:op.path,implementationEvidence:{entryRoutineIds:op.entryRoutineIds,reachableRoutineCount:op.reachableRoutineIds.length,traceCompleteness:op.traceCompleteness},diagram:{files:diagrams,mapping:'Filename keyword candidate only; no verified operation-level diagram coverage'},acceptanceTests:testCases.filter(t=>t.operationIds.includes(op.id)).map(t=>t.id),testLinkStatus:'Static literal-path links only; no tests executed',executionEvidence:null};
});
const warnings=[
 {id:'U-static',kind:'methodology',detail:'All traces are partial static evidence. Matching a default constructor, source identifier, table token or path does not prove runtime execution, full data flow, effect order, ownership enforcement or correctness.'},
 {id:'U-middleware',kind:'route_order',detail:'Recorder order is not the complete Express runtime stack. Direct app routes and global middleware are recorded separately. Environment-dependent mounts, scoped use middleware, inline stubs and wrappers require review.'},
 {id:'U-lifecycle',kind:'state_machines',detail:'Explicit transition maps and Set declarations are exported separately from enum/state-write candidates. Competing shared/service definitions are flagged. Invalid-transition policy, bypass paths and end-to-end guard enforcement still require review.'},
 {id:'U-persistence',kind:'database_effects',detail:'Effects are syntactic model import/query-chain/SQL-token matches. Aliased transaction clients, query-builder variable flow, ORM model import aliases, trigger behavior and cross-routine transactions can be missed. Empty effectIds means no effect resolved, not no persistence.'},
 {id:'U-async',kind:'async',detail:'Callback registration does not prove dispatch or timing relative to commit. Queue retry, dead-letter and replay policies require reconciliation with linked implementation; absence of a match is not proof a feature is absent.'},
 {id:'U-deployed',kind:'deployment',detail:'No deployed configuration, network, TLS, provider accounts, process counts, backups, restoration, autoscaling or alerts were inspected or confirmed.'},
 {id:'U-tests',kind:'tests',detail:'Tests were inventoried but not executed. Test-operation links use literal path equality and may be ambiguous by HTTP method. Missing links mean acceptance coverage is unverified, not that no test exists.'},
 {id:'U-inventory',kind:'inventory_freshness',detail:'Existing database source inventory reused without running migration replay. Its source hashes are compared below; stale schema sources require refresh/review separately.'},
 {id:'U-screens',kind:'frontend',detail:'Includes customer, Admin and influencer source scope. Dynamic routes, hooks, Redux dispatch, reexports, generated clients and external screens can prevent complete screen-to-API mapping.'}
];
const inventoryDrift=inventory.files.filter(f=>/^(backend\/src|backend\/sequelize\/migrations|backend\/sql)\//.test(f.path)).flatMap(f=>{
 const abs=path.join(root,f.path);return !fs.existsSync(abs)?[{file:f.path,status:'removed_since_inventory'}]:crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')!==f.sha256?[{file:f.path,status:'changed_since_inventory'}]:[];
});
const metadata={formatVersion:'1.0',generatedAt:new Date().toISOString(),evidenceClass:'source_declarations_and_static_analysis',applicationExecution:false,migrationsExecuted:false,providersInvoked:false,businessDataRead:false,testsExecuted:false,deploymentConfirmed:false,scope:{modules,clients:['customer','Admin','influencer']},redaction:'No raw source snippets, environment files, credential configuration values, account records or test payload values. Most expression string/template literals replaced with placeholders; known schema enum/table names retained.',referenceGuide:'IDs resolve in operation-traces.json routine/call/branch/response registries or the named companion files. Source line numbers refer to this source snapshot.'};
fs.mkdirSync(out,{recursive:true});
function write(file,data){fs.writeFileSync(path.join(out,file),JSON.stringify({metadata,...data},null,2)+'\n');}
write('operation-traces.json',{operations,backgroundOperations:background,globalMiddleware,routines:routines.map(stripRoutine),callEdges:calls,branches,responseSites,requestSchemas:JSON.parse(JSON.stringify(spec.components.schemas,(key,value)=>['default','example','examples','x-joi'].includes(key)?undefined:value)),registeredRouteReport:report});
write('state-machines.json',{lifecycleDeclarations:lifecycle,schemaLifecycleEnums,declaredTransitionMaps,declaredTransitionSets,stateConflicts,constants:constantsExport,stateWriteAndGuardCandidates:stateSites,limitations:['allowedTransitions, terminalStates and invalidTransitions are null where not proven; object fields may be query filters or payloads rather than mutations']});
write('database-effects.json',{operationEffects:effectLinks,effects,indexesAndConstraints:{postgresql:inventory.sql.tables.map(t=>({table:t.name,indexes:t.indexes,constraints:t.constraints,fields:Object.values(t.fields).map(f=>({name:f.name,type:f.type,nullable:f.nullable,primaryKey:f.primaryKey,unique:f.unique,references:f.references,source:f.source}))})),mongodb:inventory.mongo.map(m=>({model:m.name,collection:m.collection,source:m.source,indexes:m.indexes,referenceFields:m.fields.filter(f=>f.ref||/(?:Id|_id)$/.test(f.path)).map(f=>({path:f.path,type:f.type,ref:f.ref||null}))}))},crossStoreKeyRegister:JSON.parse(read('docs/database-erd/schema-manifest.json')).relationships.filter(r=>r.from.startsWith('PG_')!==r.to.startsWith('PG_')),lockingAndTransactionCallIds:calls.filter(c=>transactionMethods.has(c.callee.split('.').at(-1))||/advisory|with.*Lock|isolation|reconcil|recover/i.test(c.callee)).map(c=>c.id),schemaInventoryDrift:inventoryDrift});
write('async-event-graph.json',{reviewedAsyncPolicies,policyDeclarations,eventDeclarations:constantsExport.filter(c=>/EVENT/.test(c.name)),sites:events,backgroundOperationIds:background.map(b=>b.id),outboxRoutineIds:routines.filter(r=>/outbox|event-publisher|event-bus|register-domain-handlers|register-realtime|\/queue|register-workers|register-cron/.test(r.source.file)).map(r=>r.id),retryIdempotencyRecoveryCallIds:calls.filter(c=>/retry|backoff|idempoten|dedup|deadletter|deadLetter|replay|reconcil|recover|markFailed|markPublished|pullPending/i.test(c.callee)).map(c=>c.id),completeness:'partial_static_evidence'});
write('integrations.json',{providers,policyDeclarations,callbackOperations:operations.filter(op=>/webhook|callback/.test(op.path)).map(op=>({operationId:op.id,path:op.path,method:op.method,reachableRoutineIds:op.reachableRoutineIds})),verificationCallIds:calls.filter(c=>/verify|timingSafeEqual|createHmac|signature|reconcil/i.test(c.callee)).map(c=>c.id),unclassifiedExternalImports:sources.filter(s=>s.file.startsWith('backend/src/')).flatMap(s=>[...s.imports.values()].filter(i=>i.request&&!i.request.startsWith('.')).map(i=>({file:s.file,package:i.request}))).filter((x,i,a)=>a.findIndex(y=>y.file===x.file&&y.package===x.package)===i)});
write('screen-api-map.json',{screens:pageMap,apiActions:screenActions,realtimeSites:events.filter(e=>/^(customer|Admin|influencer)\//.test(e.source.file)),unmappedActionIds:screenActions.filter(a=>!a.operationIds.length).map(a=>a.id)});
write('runtime-topology.json',{deploymentDeclarations:deployment,runtimeRoutineIds:topologyRoutines.map(r=>r.id),runtimeFlagReferences:environmentReferences,healthOperationIds:operations.filter(op=>/health|\/live$|\/ready$|ops-live/.test(op.path)).map(op=>op.id),confirmedDeployedConfiguration:[],unverifiedDeploymentFacts:['ingress/TLS termination','effective runtime roles and flags','actual process/replica counts','network/firewall boundaries','database owners and versions in deployment','backups and recovery tests','autoscaling policy','effective alert routing and monitoring retention']});
write('test-coverage.json',{testFiles:tests.map(s=>({file:s.file,execution:'not_run_for_this_export'})),testCases,coverageMatrix:matrix,operationsWithoutVerifiedAcceptanceTests:matrix.filter(m=>!m.acceptanceTests.length).map(m=>m.operationId),executedTests:[],existingPackageTestScripts:['backend/package.json','customer/package.json','Admin/package.json','influencer/package.json'].filter(f=>fs.existsSync(path.join(root,f))).map(f=>({file:f,scripts:Object.fromEntries(Object.entries(JSON.parse(read(f)).scripts||{}).filter(([k])=>/test|check|qa/.test(k)))}))});
write('unresolved.json',{issues:warnings,parseErrors,unresolvedCalls:calls.filter(c=>!c.target).map(c=>({callId:c.id,routineId:c.routineId,source:c.source,callee:c.callee,reason:'Static target not resolved; may be native, framework, persistence, injected, dynamic or external'})),incompleteOperationIds:operations.map(op=>op.id),incompleteBackgroundOperationIds:background.map(op=>op.id),unmappedScreenActionIds:screenActions.filter(a=>!a.operationIds.length).map(a=>a.id),unverifiedAcceptanceOperationIds:matrix.filter(m=>!m.acceptanceTests.length).map(m=>m.operationId),inventoryComparison:{previous:{registrations:previousCoverage.registrations,documentedOperations:previousCoverage.documentedOperations},current:{registrations:report.registrations,documentedOperations:report.documentedOperations,exportedOperations:operations.length},...diff,registrationCountDelta:report.registrations-previousCoverage.registrations,documentedOperationCountDelta:report.documentedOperations-previousCoverage.documentedOperations,schemaSourceDrift:inventoryDrift,unmountedRouteFiles:report.unmountedRouteFiles,duplicateRegistrations:report.collisions}});
const totals={modules:modules.length,httpOperations:operations.length,recordedRouteRegistrations:report.registrations,backgroundRegistrations:background.length,sourceFilesParsed:sources.length,parseErrors:parseErrors.length,routines:routines.length,callEdges:calls.length,resolvedCallEdges:calls.filter(c=>c.target).length,unresolvedCallEdges:calls.filter(c=>!c.target).length,databaseEffectSites:effects.length,asyncSites:events.length,lifecycleDeclarations:lifecycle.length,explicitTransitionMaps:declaredTransitionMaps.length,explicitTransitionSets:declaredTransitionSets.length,frontendApiActions:screenActions.length,screenFiles:pageMap.length,testFiles:tests.length,testCases:testCases.length,executedTests:0,confirmedDeploymentFacts:0,completeOperationTraces:0,partiallyTracedOperationsWithEntries:operations.filter(op=>op.entryRoutineIds.length).length,addedOperations:diff.added.length,removedOperations:diff.removed.length,changedOperations:diff.changed.length,schemaInventoryDrift:inventoryDrift.length};
write('summary.json',{totals,coverageMatrixFile:'test-coverage.json',unresolvedFile:'unresolved.json',snapshot:sources.map(s=>({file:s.file,sha256:crypto.createHash('sha256').update(s.text).digest('hex')}))});
fs.writeFileSync(path.join(out,'README.md'),`# Architecture verification export\n\nThis export describes checked-out source declarations and conservative static analysis. It does not certify runtime behavior. No application code was edited, no migration was run, no provider was invoked and no database/account data was read.\n\n## Totals\n\n${Object.entries(totals).map(([k,v])=>`- ${k}: ${v}`).join('\n')}\n\n## Files\n\n${['operation-traces','state-machines','database-effects','async-event-graph','integrations','screen-api-map','runtime-topology','test-coverage','unresolved','summary'].map(n=>`- [${n}.json](${n}.json)`).join('\n')}\n\nOperation traces hold shared routine, call, branch and response registries. Companion files link these IDs rather than duplicating their source evidence. IDs are deterministic for unchanged declarations; routine and call-site IDs can change when their source location changes. HTTP operation IDs depend only on method and normalized path.\n\n## Coverage and evidence limits\n\nAll HTTP operations and detected background registrations have a trace record, but none is labelled completely traced. Native calls, injected dependencies, query aliases, runtime routing and higher-order functions need manual verification. A missing persistence/test link does not prove there is no effect/test. Each unresolved call is recorded explicitly.\n\nLifecycle files include explicit transition maps/Sets, enums, guarded write/filter candidates and source locations; unknown transitions and terminal states remain null. Shared and service-specific return/payment lifecycle differences are flagged. Event producers and consumers are call-site evidence, not proof that messages were delivered. Commit ordering and cross-store atomicity must be reviewed against linked transaction routines.\n\nThe coverage matrix in test-coverage.json maps operation IDs to implementation, candidate existing diagrams and static test links. No new diagrams were generated. Diagram filename matches and literal test-path matches are candidates, not verified acceptance coverage. No tests or deployment checks were executed.\n\nSource strings and templates are redacted in expressions except known schema/enum identifiers. Secrets, environment values, account records and raw code snippets are excluded. Existing schema inventory was reused without replaying migrations; source-hash differences are recorded in unresolved.json.\n\nRegenerate from backend/:\n\n\x60\x60\x60sh\nnode scripts/documentation/export-architecture.js\n\x60\x60\x60\n`);
console.log(JSON.stringify(totals,null,2));
