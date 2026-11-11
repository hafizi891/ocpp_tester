'use strict';
const express=require('express');
const {pool}=require('../db/pool');
const homes=require('../db/homes');
const tariffs=require('../ocpp/tariffs');
const goals=require('../ocpp/goals');
const {assertHome,requirePerson,requirePermission}=require('../auth/access');
const {wrap,intParam,httpError}=require('./util');
module.exports=({hub,push})=>{
 const r=express.Router();
 // Scope person-only checks to these routes, leaving existing API-key routes intact.
 r.use(['/homes/:homeId/charging-goals','/homes/:homeId/tariff','/me/push-devices','/me/push-status'],requirePerson);
 async function homeFor(req){const id=intParam(req.params.homeId,'home id');assertHome(req.user,id);const h=await homes.get(id);if(!h)throw httpError(404,'home not found');return h;}
 const publicGoal=g=>({id:g.id,chargerId:g.charger_id,targetKwh:Number(g.target_kwh),expectedKw:Number(g.expected_kw),startAt:g.start_at,readyBy:g.ready_by,status:g.status,deliveredKwh:Number(g.delivered_kwh),message:g.message});
 r.get('/homes/:homeId/charging-goals',requirePermission('charge.own'),wrap(async(req,res)=>{
  const home=await homeFor(req);
  res.json((await pool.query('SELECT * FROM charging_goals WHERE home_id=$1 AND username=$2 ORDER BY created_at DESC LIMIT 30',[home.id,req.user.username])).rows.map(publicGoal));
 }));
 r.post('/homes/:homeId/charging-goals',requirePermission('charge.own'),wrap(async(req,res)=>{
  const home=await homeFor(req),charger=hub.list([home.id]).find(c=>c.id===req.body?.chargerId);
  if(!charger)throw httpError(404,'charger not found');
  const g=await goals.create({hub,home,user:req.user,charger,body:req.body});
  res.status(201).json(publicGoal(g));
 }));
 r.post('/homes/:homeId/charging-goals/:id/cancel',requirePermission('charge.own'),wrap(async(req,res)=>{
  const home=await homeFor(req),id=intParam(req.params.id,'goal id'),c=await pool.connect();let locked=false;
  try{
   locked=(await c.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked',[`goal:${id}`])).rows[0].locked;
   if(!locked)throw httpError(409,'A charger command is in progress. Refresh and try again.');
   const row=(await c.query("UPDATE charging_goals SET status='cancelled',message='Goal cancelled. Any active session continues until you stop it.',updated_at=now() WHERE id=$1 AND home_id=$2 AND username=$3 AND status=ANY($4) RETURNING *",[id,home.id,req.user.username,goals.ACTIVE])).rows[0];
   if(!row)throw httpError(404,'active goal not found');res.json(publicGoal(row));
  }finally{if(locked)await c.query('SELECT pg_advisory_unlock(hashtext($1))',[`goal:${id}`]);c.release();}
 }));
 r.get('/homes/:homeId/tariff',wrap(async(req,res)=>{const home=await homeFor(req);res.json({settings:await tariffs.get(home.id),timezone:home.timezone,currency:'MYR'});}));
 r.put('/homes/:homeId/tariff',requirePermission('charge.own'),wrap(async(req,res)=>{
  const home=await homeFor(req),settings=tariffs.normalize(req.body);
  await pool.query('INSERT INTO home_tariffs(home_id,settings) VALUES($1,$2) ON CONFLICT(home_id) DO UPDATE SET settings=$2,updated_at=now()',[home.id,settings]);
  res.json({settings,timezone:home.timezone,currency:'MYR'});
 }));
 r.get('/me/push-status',wrap(async(req,res)=>res.json({configured:push?.configured===true})));
 r.put('/me/push-devices',wrap(async(req,res)=>{
  const {token,platform}=req.body||{};
  if(typeof token!=='string'||token.length<20||token.length>4096||!/^[A-Za-z0-9_:\-]+$/.test(token)||!['android','ios'].includes(platform))throw httpError(400,'Invalid push device');
  await pool.query('INSERT INTO push_devices(token,username,platform) VALUES($1,$2,$3) ON CONFLICT(token) DO UPDATE SET username=$2,platform=$3,updated_at=now()',[token,req.user.username,platform]);res.json({ok:true});
 }));
 r.delete('/me/push-devices',wrap(async(req,res)=>{await pool.query('DELETE FROM push_devices WHERE token=$1 AND username=$2',[req.body?.token||'',req.user.username]);res.json({ok:true});}));
 return r;
};
