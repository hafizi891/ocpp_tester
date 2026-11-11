'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {timing}=require('../ocpp/goals');
const T=require('../ocpp/tariffs');
const {PushDelivery}=require('../push');
const {startServer,until}=require('./helpers');
const {SimCharger}=require('../tools/sim-charger');
const {Client}=require('pg');

test('ready-by chooses a buffered latest start and rejects impossible or unsafe inputs',()=>{
 const now=new Date('2026-11-09T00:00Z'),charger={maxKw:7.4};
 const r=timing({targetKwh:10,expectedKw:5,readyBy:'2026-11-09T04:00:00Z'},charger,now);
 assert.equal(r.start.toISOString(),'2026-11-09T01:42:00.000Z');
 for(const body of [{targetKwh:10,expectedKw:5,readyBy:'2026-11-09T01:00:00Z'},
  {targetKwh:0,expectedKw:5},{targetKwh:5,expectedKw:8},{targetKwh:5,expectedKw:NaN},
  {targetKwh:5,expectedKw:5,readyBy:'2026-11-09T04:00'}]) assert.throws(()=>timing(body,charger,now));
});
test('tariffs handle overnight boundaries in home timezone with interval-weighted energy',()=>{
 const settings=T.normalize({type:'timeOfUse',flatRate:0.6,offPeakRate:0.3,offPeakStart:'22:00',offPeakEnd:'06:00'});
 assert.equal(T.rateAt(settings,'Asia/Kuala_Lumpur','2026-11-09T14:00Z'),0.3);
 assert.equal(T.rateAt(settings,'Asia/Kuala_Lumpur','2026-11-09T22:00Z'),0.6);
 assert.ok(Math.abs(T.intervalCost(settings,'Asia/Kuala_Lumpur',2,'2026-11-09T13:30Z','2026-11-09T14:30Z')-0.9)<1e-8);
 assert.throws(()=>T.normalize({...settings,offPeakEnd:'22:00'}));
 assert.throws(()=>T.normalize({type:'flat',flatRate:'0.5'}));
});
test('push signs OAuth assertion and sends a real HTTP v1 notification through mocked transport',async()=>{
 const {privateKey}=require('crypto').generateKeyPairSync('rsa',{modulusLength:2048});
 let sent,oauth=0;
 const push=new PushDelivery({credentials:{project_id:'solgrid-test',client_email:'test@solgrid-test.iam.gserviceaccount.com',private_key:privateKey.export({type:'pkcs8',format:'pem'})},fetchImpl:async(url,options)=>{
  if(url.includes('oauth2')){oauth++;assert.ok(options.body.get('assertion').split('.').length===3);return {ok:true,json:async()=>({access_token:'mock-oauth',expires_in:3600})};}
  assert.equal(options.headers.Authorization,'Bearer mock-oauth');sent=JSON.parse(options.body);return {ok:true,json:async()=>({name:'mock-message'})};
 }});
 assert.equal(push.configured,true);
 await push.send('mock-device',{message:'Target reached',home_id:1,category:'charging'});
 await push.send('mock-device',{message:'Session ended',home_id:1,category:'charging'});
 assert.equal(oauth,1);assert.equal(sent.message.data.homeId,'1');assert.equal(sent.message.notification.body,'Session ended');
});
test('energy goal uses actual session meter, waits for StopTransaction, isolates owners and freezes tariff',async t=>{
 const srv=await startServer();t.after(()=>srv.stop());
 const admin=await srv.login('boss','boss-password-123');
 const home=(await srv.api('POST','/api/homes',{name:'Goal test'},admin)).data;
 const other=(await srv.api('POST','/api/homes',{name:'Other'},admin)).data;
 const reg=(await srv.api('POST','/api/chargers',{id:'GOAL-TEST',homeId:home.id,maxKw:7.4,phases:1},admin)).data;
 const sim=new SimCharger({url:srv.ocppUrl,id:'GOAL-TEST',password:reg.password});await sim.connect();t.after(()=>sim.close());
 await srv.api('POST','/api/users',{username:'goal-owner',password:'owner-password-123',role:'driver',homes:[home.id],idTag:'GOAL-CARD'},admin);
 const owner=await srv.login('goal-owner','owner-password-123');
 assert.equal((await srv.api('POST','/api/me/card',{idTag:'GOAL-CARD'},owner)).status,200);
 assert.equal((await srv.api('GET',`/api/homes/${other.id}/charging-goals`,undefined,owner)).status,404);
 const path=`/api/homes/${home.id}`;
 assert.equal((await srv.api('PUT',path+'/tariff',{type:'flat',flatRate:0.5},owner)).status,200);
 const created=await srv.api('POST',path+'/charging-goals',{chargerId:'GOAL-TEST',targetKwh:1,expectedKw:7},owner);
 assert.equal(created.status,201,JSON.stringify(created.data));
 assert.equal((await srv.api('POST',path+'/charging-goals',{chargerId:'GOAL-TEST',targetKwh:2,expectedKw:7},owner)).status,409);
 await sim.waitFor('RemoteStartTransaction',7000);
 await sim.startSession('GOAL-CARD');
 assert.ok(sim.transactionId);
 await sim.call('MeterValues',{connectorId:1,transactionId:sim.transactionId+100,meterValue:[{timestamp:new Date().toISOString(),sampledValue:[{measurand:'Energy.Active.Import.Register',unit:'Wh',value:'999999'}]}]});
 await sim.call('MeterValues',{connectorId:1,transactionId:sim.transactionId,meterValue:[{timestamp:'2020-01-01T00:00:00Z',sampledValue:[{measurand:'Energy.Active.Import.Register',unit:'Wh',value:'999999'}]}]});
 assert.equal((await srv.api('GET',`/api/sessions?homeId=${home.id}`,undefined,owner)).data[0].energyKwh,0);
 assert.equal((await srv.api('PUT',path+'/tariff',{type:'flat',flatRate:1},owner)).status,200);
 await sim.meter(1100);
 const stopped=await sim.waitFor('RemoteStopTransaction',7000);assert.equal(stopped.transactionId,sim.transactionId);
 let list=(await srv.api('GET',path+'/charging-goals',undefined,owner)).data;
 assert.equal(list[0].status,'stopping');
 await sim.stopSession('Remote');
 await until(async()=>{list=(await srv.api('GET',path+'/charging-goals',undefined,owner)).data;return list[0].status==='completed';});
 const history=(await srv.api('GET',`/api/sessions?homeId=${home.id}`,undefined,owner)).data;
 assert.equal(history[0].amount,0.55);
 assert.deepEqual((await srv.api('GET',path+'/charging-goals',undefined,admin)).data,[]);
 // A future ready-by goal persists, cancels without issuing Start, and has no card leakage.
 const future=await srv.api('POST',path+'/charging-goals',{chargerId:'GOAL-TEST',targetKwh:1,expectedKw:7,readyBy:new Date(Date.now()+3600000).toISOString()},owner);
 assert.equal(future.status,201);
 assert.equal((await srv.api('POST',path+`/charging-goals/${future.data.id}/cancel`,{},admin)).status,404);
 assert.equal((await srv.api('POST',path+`/charging-goals/${future.data.id}/cancel`,{},owner)).data.status,'cancelled');
 assert.equal((await srv.api('GET','/api/me/push-status',undefined,owner)).data.configured,false);
 const device='test-device-token-1234567890';
 assert.equal((await srv.api('PUT','/api/me/push-devices',{token:device,platform:'android'},owner)).status,200);
 assert.equal((await srv.api('DELETE','/api/me/push-devices',{token:device},owner)).status,200);
 const db=new Client({connectionString:srv.dbUrl});await db.connect();
 assert.equal((await db.query('SELECT count(*)::int AS n FROM push_devices')).rows[0].n,0);
 await db.end();
});
