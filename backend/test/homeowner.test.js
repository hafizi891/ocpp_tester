'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const P=require('../ocpp/profiles');
const S=require('../ocpp/schedules');
const {startServer,until}=require('./helpers');
const {SimCharger}=require('../tools/sim-charger');

test('installed per-phase ceiling cannot be bypassed with one-phase profiles',()=>{
  const charger={maxKw:22,phases:3};
  assert.ok(P.carProfileProblem({maxKw:22,phases:1},charger));
  assert.equal(P.carProfileProblem({maxKw:7.13,phases:1},charger),null);
  assert.ok(P.carProfileProblem({maxKw:3,phases:3},{maxKw:7.4,phases:1}));
  assert.ok(P.carProfileProblem({maxKw:7,phases:1},{maxKw:null,phases:1}));
});
test('weekly overnight windows wrap Sunday into Monday and remain zero outside',()=>{
  const s=S.normalizeSchedule({type:'weekly',days:[7],start:'22:00',end:'06:00'});
  assert.deepEqual(S.weeklyPeriods(s,{limit:8,numberPhases:1}),[
    {startPeriod:0,limit:8,numberPhases:1},{startPeriod:21600,limit:0},
    {startPeriod:597600,limit:8,numberPhases:1}]);
  const next=S.nextWindow(s,'Asia/Kuala_Lumpur',new Date('2026-11-08T15:00:00Z'));
  assert.equal(next.active,true);assert.equal(next.end,'2026-11-08T22:00:00.000Z');
  assert.equal(S.nextWindow(s,'Asia/Kuala_Lumpur',new Date('2026-11-09T01:00:00Z')).start,'2026-11-15T14:00:00.000Z');
});
test('bad times/days and ambiguous one-off dates are rejected',()=>{
  for(const schedule of [{type:'daily',start:'25:00',end:'06:00'}, {type:'weekly',days:[],start:'22:00',end:'06:00'},
    {type:'weekly',days:[8],start:'22:00',end:'06:00'}, {type:'once',from:'2026-11-09T12:00',to:'2026-11-09T13:00'}]) assert.throws(()=>S.normalizeSchedule(schedule));
  assert.throws(()=>S.stableOffset('Europe/London',new Date('2026-11-09T00:00Z')),/daylight/);
});
test('once payload has zero-power gates before and after the window',()=>{
  const payload=P.carProfilePayload({phases:1,maxKw:1.84,schedule:{type:'once',from:'2026-12-01T00:00:00Z',to:'2026-12-01T01:00:00Z'}},'Asia/Kuala_Lumpur');
  const p=payload.csChargingProfiles;assert.equal(p.validTo,undefined);
  const periods=p.chargingSchedule.chargingSchedulePeriod;
  assert.equal(periods[0].limit,0);assert.equal(periods[1].limit,8);assert.equal(periods[2].limit,0);
});

test('homeowner routes enforce scope, plan acceptance, switching and inbox ownership',async t=>{
  const srv=await startServer();t.after(()=>srv.stop());
  const admin=await srv.login('boss','boss-password-123');
  const home=(await srv.api('POST','/api/homes',{name:'Fixture home',timezone:'Asia/Kuala_Lumpur'},admin)).data;
  const other=(await srv.api('POST','/api/homes',{name:'Other home'},admin)).data;
  const registered=await srv.api('POST','/api/chargers',{id:'FIXTURE',name:'Fixture charger',homeId:home.id,maxKw:7.4,phases:1},admin);
  assert.equal(registered.status,201,JSON.stringify(registered.data));
  const sim=new SimCharger({url:srv.ocppUrl,id:'FIXTURE',password:registered.data.password});
  await sim.connect();t.after(()=>sim.close());
  const created=await srv.api('POST','/api/homes/'+home.id+'/car-profiles',{name:'Weekdays',phases:1,maxKw:1.84,schedule:{type:'weekly',days:[1,3,5],start:'22:00',end:'06:00'}},admin);
  assert.equal(created.status,201,JSON.stringify(created.data));
  const id=created.data.id;
  const apply=await srv.api('POST',`/api/homes/${home.id}/car-profiles/${id}/apply`,{chargerId:'FIXTURE'},admin);
  assert.equal(apply.status,200,JSON.stringify(apply.data));assert.equal(apply.data.reply.status,'Accepted');
  const state=await srv.api('GET',`/api/homes/${home.id}/charging-plans`,undefined,admin);
  assert.equal(state.data[0].status,'accepted');assert.equal(state.data[0].profileId,id);assert.ok(state.data[0].next);
  await sim.close();await sim.connect();
  await until(async()=> (await srv.api('GET',`/api/homes/${home.id}/charging-plans`,undefined,admin)).data[0].status==='accepted');
  sim.answers.SetChargingProfile=()=>({status:'Rejected'});
  await sim.close();await sim.connect();
  await until(async()=> (await srv.api('GET',`/api/homes/${home.id}/charging-plans`,undefined,admin)).data[0].status==='rejected');
  sim.answers.SetChargingProfile=()=>({status:'Accepted'});
  await srv.api('POST',`/api/homes/${home.id}/car-profiles/${id}/apply`,{chargerId:'FIXTURE'},admin);
  const off=await srv.api('POST',`/api/homes/${home.id}/charging-plans/FIXTURE/enabled`,{enabled:false},admin);
  assert.equal(off.status,200,JSON.stringify(off.data));
  assert.equal((await srv.api('GET',`/api/homes/${home.id}/charging-plans`,undefined,admin)).data[0].enabled,false);
  sim.answers.SetChargingProfile=()=>({status:'Rejected'});
  const refused=await srv.api('POST',`/api/homes/${home.id}/charging-plans/FIXTURE/enabled`,{enabled:true},admin);
  assert.equal(refused.data.reply.status,'Rejected');
  const refusedState=(await srv.api('GET',`/api/homes/${home.id}/charging-plans`,undefined,admin)).data[0];
  assert.equal(refusedState.status,'rejected');assert.equal(refusedState.next,null);
  sim.answers.SetChargingProfile=()=>({status:'Accepted'});
  await srv.api('POST',`/api/homes/${home.id}/car-profiles/${id}/apply`,{chargerId:'FIXTURE'},admin);
  const wrong=await srv.api('POST',`/api/sites/${home.code}/commands`,{cmd:'cpms.car_profile_save',profile:{name:'Unsafe',phases:3,maxKw:22}},admin);
  assert.equal(wrong.data.ok,true);
  const list=await srv.api('POST',`/api/sites/${home.code}/commands`,{cmd:'cpms.car_profiles'},admin);
  const bad=list.data.data.profiles.find(p=>p.name==='Unsafe');
  const badApply=await srv.api('POST',`/api/sites/${home.code}/commands`,{cmd:'cpms.car_profile_apply',id:bad.id,charge_point:'FIXTURE'},admin);
  assert.equal(badApply.data.ok,false);assert.match(badApply.data.msg,/installed/);
  const tooHigh=await srv.api('PUT',`/api/homes/${home.id}/car-profiles/${id}`,{name:'Too high',phases:1,maxKw:22,schedule:{type:'always'}},admin);
  assert.equal(tooHigh.status,200);
  assert.equal((await srv.api('POST',`/api/homes/${home.id}/car-profiles/${id}/apply`,{chargerId:'FIXTURE'},admin)).status,400);
  const ownerCreated=await srv.api('POST','/api/users',{username:'fixture-owner',password:'fixture-password',role:'driver',homes:[home.id],idTag:'FIXTURE-CARD'},admin);
  assert.equal(ownerCreated.status,201,JSON.stringify(ownerCreated.data));
  const owner=await srv.login('fixture-owner','fixture-password');
  const emptySessions=await srv.api('GET',`/api/sessions?homeId=${home.id}`,undefined,owner);
  assert.equal(emptySessions.status,200);assert.deepEqual(emptySessions.data,[]);
  const emptyStats=await srv.api('GET',`/api/homes/${home.id}/stats`,undefined,owner);
  assert.equal(emptyStats.status,200);assert.equal(emptyStats.data.totalKwhToday,0);
  const emptyEnergy=await srv.api('GET',`/api/homes/${home.id}/energy?days=30`,undefined,owner);
  assert.equal(emptyEnergy.status,200);assert.deepEqual(emptyEnergy.data.days,[]);
  assert.equal((await srv.api('GET',`/api/homes/${other.id}/notifications`,undefined,owner)).status,404);
  assert.equal((await srv.api('GET',`/api/homes/${other.id}/charging-plans`,undefined,owner)).status,404);
  const inbox=await srv.api('GET',`/api/homes/${home.id}/notifications`,undefined,owner);
  assert.equal(inbox.status,200);assert.ok(inbox.data.length);
  const note=inbox.data[0];
  assert.equal((await srv.api('POST',`/api/homes/${home.id}/notifications/${note.id}/read`,{},owner)).status,200);
  assert.equal((await srv.api('POST',`/api/homes/${home.id}/notifications/${note.id}/read`,{},admin)).status,404);
  assert.equal((await srv.api('PUT','/api/me/notification-preferences',{charging:false,fault:true,plan:true},owner)).status,200);
  assert.equal((await srv.api('GET','/api/me/notification-preferences',undefined,owner)).data.charging,false);
});
