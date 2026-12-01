'use strict';
const {pool}=require('../db/pool');
const P=require('./profiles');
const S=require('./schedules');
const {applyLimit}=require('./limits');
const {isDeepStrictEqual}=require('node:util');

async function applyPlan({hub,home,user,charger,profile,enabled=true}) {
  const problem=P.carProfileProblem(profile,charger);
  if(problem) throw Object.assign(new Error(problem),{status:400});
  if(charger.connectionState!=='connected') throw Object.assign(new Error('Charger is offline; no settings were sent'),{status:409});
  const effective=enabled?profile:{...profile,schedule:{type:'always'}};
  let payload;
  try {payload=P.carProfilePayload(effective,home.timezone);} catch(e) {throw Object.assign(e,{status:400});}
  const c=await pool.connect();
  let locked=false;
  try {
    locked=(await c.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked',[`plan:${charger.id}`])).rows[0].locked;
    if(!locked) throw Object.assign(new Error('Another charging-plan operation is in progress'),{status:409});
    await c.query(`INSERT INTO charger_plans(charger_id,profile_id,snapshot,enabled,status,requested_by,payload)
      VALUES($1,$2,$3,$4,'pending',$5,$6) ON CONFLICT(charger_id) DO UPDATE SET
      profile_id=EXCLUDED.profile_id,snapshot=EXCLUDED.snapshot,enabled=EXCLUDED.enabled,
      status='pending',running=NULL,requested_at=now(),confirmed_at=NULL,requested_by=EXCLUDED.requested_by,payload=EXCLUDED.payload`,
      [charger.id,profile.id,profile,enabled,user.username,payload]);
    try {
      const result=await applyLimit(hub,charger.id,payload,{requestedBy:user.username});
      await c.query(`UPDATE charger_plans SET status=$2,running=$3,confirmed_at=CASE WHEN $2='accepted' THEN now() ELSE NULL END WHERE charger_id=$1`,
        [charger.id,result.status==='Accepted'?'accepted':'rejected',result.running]);
      await require('../db/homeownerNotifications').recordPlan(home.id,charger.id,c).catch(e=>console.error('homeowner inbox:',e.message));
      return {reply:{status:result.status},running:result.running};
    } catch(e) {
      await c.query("UPDATE charger_plans SET status='unknown' WHERE charger_id=$1",[charger.id]);
      throw e;
    }
  } finally {
    if(locked) await c.query('SELECT pg_advisory_unlock(hashtext($1))',[`plan:${charger.id}`]).catch(()=>{});
    c.release();
  }
}
async function planState(home,charger) {
  const row=(await pool.query('SELECT * FROM charger_plans WHERE charger_id=$1',[charger.id])).rows[0];
  // Only display an active window when it matches the accepted saved profile.
  const saved=(await pool.query("SELECT payload FROM saved_profiles WHERE charger_id=$1 AND purpose='TxDefaultProfile'",[charger.id])).rows[0];
  if(!row) return {chargerId:charger.id,status:saved?'unmanaged':'none',
    name:saved?'Existing charger settings':null,next:null};
  let status=row.status;
  if(status==='pending'&&Date.now()-new Date(row.requested_at).getTime()>120000) status='unknown';
  if(status==='accepted'&&!saved) status='unknown';
  if(status==='accepted'&&saved) {
    const expected=row.payload;
    const actual=saved.payload.csChargingProfiles;
    const want=expected.csChargingProfiles;
    if(!isDeepStrictEqual(actual,want)) status='superseded';
  }
  return {chargerId:charger.id,profileId:row.profile_id,name:row.snapshot.name,enabled:row.enabled,
    status,running:row.running,requestedAt:row.requested_at,confirmedAt:row.confirmed_at,
    next:status==='accepted'&&charger.connectionState==='connected'
      ?S.nextWindow(row.enabled?row.snapshot.schedule:{type:'always'},home.timezone):null};
}
async function beginBoot(chargerId) {
  await pool.query("UPDATE charger_plans SET status='unknown' WHERE charger_id=$1 AND status='accepted'",[chargerId]);
}
async function observeRestore(chargerId,command,status,response) {
  if(command.requestedBy!=='boot-restore'||command.action!=='SetChargingProfile'||command.payload?.csChargingProfiles?.chargingProfilePurpose!=='TxDefaultProfile') return;
  const observed=status==='accepted'?(response?.status==='Accepted'?'accepted':'rejected'):'unknown';
  await pool.query(`UPDATE charger_plans SET status=$3,confirmed_at=CASE WHEN $3='accepted' THEN now() ELSE confirmed_at END
    WHERE charger_id=$1 AND payload=$2::jsonb AND status<>'pending'`,[chargerId,command.payload,observed]);
}
module.exports={applyPlan,planState,beginBoot,observeRestore};
