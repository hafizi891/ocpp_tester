'use strict';
const express=require('express');
const {pool}=require('../db/pool');
const homes=require('../db/homes');
const {planState,applyPlan}=require('../ocpp/planService');
const {assertHome,requirePerson,requirePermission}=require('../auth/access');
const {wrap,intParam,httpError}=require('./util');

module.exports=({hub})=>{
  const r=express.Router();
  r.use(['/homes/:homeId/charging-plans','/homes/:homeId/notifications','/me/notification-preferences'],requirePerson);
  async function homeFor(req) {
    const id=intParam(req.params.homeId,'home id');assertHome(req.user,id);
    const home=await homes.get(id);if(!home) throw httpError(404,'home not found');return home;
  }
  r.get('/homes/:homeId/charging-plans',requirePermission('profiles.view'),wrap(async(req,res)=>{
    const home=await homeFor(req);
    res.json(await Promise.all(hub.list([home.id]).map(c=>planState(home,c))));
  }));
  r.post('/homes/:homeId/charging-plans/:chargerId/enabled',requirePermission('profiles.apply'),wrap(async(req,res)=>{
    const home=await homeFor(req), charger=hub.list([home.id]).find(c=>c.id===req.params.chargerId);
    if(!charger) throw httpError(404,'charger not found');
    if(typeof req.body?.enabled!=='boolean') throw httpError(400,'enabled must be boolean');
    const previous=(await pool.query('SELECT * FROM charger_plans WHERE charger_id=$1',[charger.id])).rows[0];
    if(!previous) throw httpError(404,'Apply a saved plan first');
    const result=await applyPlan({hub,home,user:req.user,charger,profile:{...previous.snapshot,id:previous.profile_id},enabled:req.body.enabled});
    res.json(result);
  }));
  r.get('/me/notification-preferences',wrap(async(req,res)=>{
    const row=(await pool.query('SELECT charging,fault,plan FROM homeowner_notification_preferences WHERE username=$1',[req.user.username])).rows[0];
    res.json(row||{charging:true,fault:true,plan:true});
  }));
  r.put('/me/notification-preferences',wrap(async(req,res)=>{
    const b=req.body||{};
    if(['charging','fault','plan'].some(k=>typeof b[k]!=='boolean')) throw httpError(400,'charging, fault and plan must be boolean');
    const row=(await pool.query(`INSERT INTO homeowner_notification_preferences(username,charging,fault,plan) VALUES($1,$2,$3,$4)
      ON CONFLICT(username) DO UPDATE SET charging=$2,fault=$3,plan=$4 RETURNING charging,fault,plan`,[req.user.username,b.charging,b.fault,b.plan])).rows[0];res.json(row);
  }));
  r.get('/homes/:homeId/notifications',wrap(async(req,res)=>{
    const home=await homeFor(req), username=req.user.username;
    // Reconcile missed events as well as live ones. Unique fingerprints preserve read state.
    const prefs=(await pool.query('SELECT * FROM homeowner_notification_preferences WHERE username=$1',[username])).rows[0]||{charging:true,fault:true,plan:true};
    if(prefs.charging&&req.user.idTag) await pool.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message,created_at)
      SELECT home_id,$2,'session:'||id||':'||status,'charging',CASE WHEN status='charging' THEN 'Your charging session started.' ELSE 'Your charging session ended.' END,
      COALESCE(stopped_at,started_at) FROM sessions WHERE home_id=$1 AND id_tag=$3 AND started_at>now()-interval '30 days'
      ON CONFLICT(username,home_id,fingerprint) DO NOTHING`,[home.id,username,req.user.idTag]);
    if(prefs.fault) await pool.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message,created_at)
      SELECT home_id,$2,'fault:'||id,'fault','Your charger needs attention: '||message,first_seen FROM operations_alerts
      WHERE home_id=$1 AND charger_id IS NOT NULL AND first_seen>now()-interval '30 days'
      ON CONFLICT(username,home_id,fingerprint) DO NOTHING`,[home.id,username]);
    if(prefs.plan) await pool.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message,created_at)
      SELECT $1,$2,'plan:'||charger_id||':'||requested_at,'plan','Charging plan '||status||': '||(snapshot->>'name'),COALESCE(confirmed_at,requested_at)
      FROM charger_plans WHERE charger_id=ANY($3::text[]) AND status<>'pending'
      ON CONFLICT(username,home_id,fingerprint) DO NOTHING`,[home.id,username,hub.list([home.id]).map(c=>c.id)]);
    res.json((await pool.query(`SELECT id,category,message,created_at AS "createdAt",read_at AS "readAt" FROM homeowner_notifications
      WHERE home_id=$1 AND username=$2 AND created_at>now()-interval '30 days' ORDER BY created_at DESC,id DESC LIMIT 100`,[home.id,username])).rows);
  }));
  r.post('/homes/:homeId/notifications/:id/read',wrap(async(req,res)=>{
    const home=await homeFor(req);
    const row=(await pool.query(`UPDATE homeowner_notifications SET read_at=COALESCE(read_at,now())
      WHERE id=$1 AND home_id=$2 AND username=$3 RETURNING id`,[intParam(req.params.id,'notification id'),home.id,req.user.username])).rows[0];
    if(!row) throw httpError(404,'notification not found');res.json({ok:true});
  }));
  return r;
};
