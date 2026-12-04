const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),vm=require('vm'),path=require('path');
const source=fs.readFileSync(path.join(__dirname,'../src/modules/admin/services/ca-analytics.service.js'),'utf8');
for(const type of ['refunds','platform-revenue','seller-payable','tcs-tds','gst'])test(`${type} selects order number without dropping orphan rows or changing scope`,async()=>{
 const calls=[];
 const builder=new Proxy({}, {get(target,method){
  if(method==='then')return(resolve)=>resolve([{id:'row',order_id:'order',order_number:'ORD-1001'}]);
  if(method==='first')return async()=>({total:1});
  return(...args)=>{calls.push([method,...args]);return builder;};
 }});
 const knex=()=>builder;knex.raw=(sql)=>sql;
 const sandbox={module:{exports:{}},require(name){if(name.includes('postgres-client'))return {knex};return {};}};
 vm.runInNewContext(source,sandbox);
 const {CaAnalyticsService}=sandbox.module.exports;
 const svc=Object.assign(Object.create(CaAnalyticsService.prototype),{normalizeQuery:()=>({limit:20,offset:0,sellerId:'seller',organizationId:'store'}),enrichIdentities:async(rows)=>rows,applyCommissionScope:(b,f)=>{b.where('sc.seller_id',f.sellerId).where('sc.organization_id',f.organizationId);},applySearch:(b,f,columns)=>calls.push(['search',...columns])});
 const result=await svc.getRegister(type);
 assert.ok(calls.some(c=>c[0]==='leftJoin'&&c[1]==='orders as o'));
 assert.ok(calls.some(c=>c[0]==='select'&&c.includes('o.order_number')));
 assert.ok(calls.some(c=>c[0]==='search'&&c.includes('o.order_number')));
 assert.ok(calls.some(c=>c[0]==='where'&&String(c[1]).endsWith('seller_id')&&c[2]==='seller'));
 assert.ok(calls.some(c=>c[0]==='where'&&String(c[1]).endsWith('organization_id')&&c[2]==='store'));
 assert.equal(result.rows[0].order_number,'ORD-1001');assert.equal(result.count,1);
});
