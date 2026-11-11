'use strict';
const {pool}=require('../db/pool');
const homes=require('../db/homes');
const users=require('../db/users');
const sessions=require('../db/sessions');
const {can}=require('../auth/permissions');
const {canSeeHome}=require('../auth/access');
const {COMMANDS}=require('../sites/commands');
const bad=(message,status=400)=>Object.assign(new Error(message),{status});
const ACTIVE=['scheduled','starting','charging','stopping'];
function timing(body,charger,now=new Date()) {
 const target=body.targetKwh,kw=body.expectedKw;
 if(typeof target!=='number'||!Number.isFinite(target)||target<=0||target>300)throw bad('Energy target must be greater than 0 and at most 300 kWh');
 if(typeof kw!=='number'||!Number.isFinite(kw)||kw<0.5||kw>Number(charger.maxKw)||!Number(charger.maxKw))throw bad('Expected power must be 0.5 kW up to the installed charger rating');
 let end=new Date(+now+24*3600000),start=now;
 if(body.readyBy!=null) {
  if(typeof body.readyBy!=='string'||!/(Z|[+-]\d\d:\d\d)$/.test(body.readyBy))throw bad('Departure needs a timezone');
  end=new Date(body.readyBy);
  if(!Number.isFinite(+end)||+end<=+now||+end>+now+7*86400000)throw bad('Departure must be within the next seven days');
  const duration=Math.ceil(target/kw*1.15*3600000);
  if(+end-duration<+now)throw bad('Not enough time at the expected power, including a 15% time allowance');
  start=new Date(+end-duration);
 }
 return {start,end,target,kw};
}
async function create({hub,home,user,charger,body}) {
 if(!user.idTag)throw bad('Add your charging card first');
 if(charger.connectionState!=='connected')throw bad('Charger must be online when saving a goal',409);
 const when=timing(body,charger);
 const active=hub.activeSessions(charger.id);
 if(active.length&&(body.readyBy||active.some(s=>s.idTag!==user.idTag)||active.length>1))throw bad('Charger already has a session; finish it before scheduling',409);
 const session=active[0];
 try {
  return (await pool.query(`INSERT INTO charging_goals(home_id,charger_id,username,id_tag,target_kwh,expected_kw,start_at,ready_by,session_id,baseline_kwh,status)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,[home.id,charger.id,user.username,user.idTag,when.target,when.kw,when.start,when.end,session?.id||null,session?.energyKwh||0,session?'charging':'scheduled'])).rows[0];
 }catch(e){if(e.code==='23505')throw bad('This charger already has an active goal',409);throw e;}
}
class ChargingGoals {
 constructor({hub,log=console.error}){this.hub=hub;this.log=log;this.busy=null;this.listener=()=>this.tick();}
 start(){this.hub.on('session',this.listener);this.timer=setInterval(()=>this.tick(),2000);this.timer.unref();this.tick();return this;}
 tick(){if(this.busy)return this.busy;this.busy=this.scan().catch(e=>this.log(`charging goals: ${e.message}`)).finally(()=>{this.busy=null;});return this.busy;}
 async scan(){
  const rows=(await pool.query('SELECT id FROM charging_goals WHERE status=ANY($1) ORDER BY start_at LIMIT 100',[ACTIVE])).rows;
  for(const row of rows)await this.step(row.id).catch(e=>this.log(`charging goal ${row.id}: ${e.message}`));
 }
 async step(id){
  const c=await pool.connect();let locked=false;
  try {
   locked=(await c.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked',[`goal:${id}`])).rows[0].locked;if(!locked)return;
   const g=(await c.query('SELECT * FROM charging_goals WHERE id=$1',[id])).rows[0];
   if(!g||!ACTIVE.includes(g.status))return;
   const save=async(status,message)=>{
    await c.query('UPDATE charging_goals SET status=$2,message=$3,updated_at=now() WHERE id=$1',[id,status,message]);
    if(!ACTIVE.includes(status))await c.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message)
      VALUES($1,$2,$3,'charging',$4) ON CONFLICT DO NOTHING`,[g.home_id,g.username,`goal:${id}:${status}`,message]);
   };
   const charger=this.hub.get(g.charger_id),now=Date.now();
   let session=g.session_id?await sessions.get(g.session_id):null;
   if(!session&&g.status==='starting') {
    session=this.hub.activeSessions(g.charger_id).find(s=>s.idTag===g.id_tag&&+new Date(s.startedAt)>=+new Date(g.last_attempt)-30000);
    if(session)await c.query('UPDATE charging_goals SET session_id=$2,status=$3 WHERE id=$1',[id,session.id,'charging']);
   }
   if(session){
    if(session.chargerId!==g.charger_id||session.idTag!==g.id_tag)throw new Error('Goal/session identity mismatch');
    const delivered=Math.max(Number(g.delivered_kwh),Number(session.energyKwh)-Number(g.baseline_kwh),0);
    await c.query('UPDATE charging_goals SET delivered_kwh=$2,updated_at=now() WHERE id=$1',[id,delivered]);
    if(session.status!=='charging')return save(delivered>=Number(g.target_kwh)?'completed':'failed',delivered>=Number(g.target_kwh)?'Your charging energy target was reached.':'Your session ended before reaching the energy target.');
    if(delivered<Number(g.target_kwh)&&now<+new Date(g.ready_by)&&g.status!=='stopping')return;
    await save('stopping',charger?.connectionState==='connected'?'Waiting for the charger to confirm Stop.':'Energy target or deadline reached. Charger offline; Stop will retry when connected.');
    if(charger?.connectionState!=='connected'||g.status==='stopping'&&g.last_attempt&&now-+new Date(g.last_attempt)<30000)return;
    await c.query('UPDATE charging_goals SET last_attempt=now() WHERE id=$1',[id]);
    try {
     const {reply}=await this.hub.request(g.charger_id,'RemoteStopTransaction',{transactionId:session.transactionId},{requestedBy:g.username});
     if(reply.status!=='Accepted')await save('stopping','Charger refused Stop. Retrying; check your vehicle.');
    }catch(e){await save('stopping','Stop is not confirmed. Retrying; check your vehicle.');}
    return;
   }
   if(now>=+new Date(g.ready_by))return save('expired','Charging goal expired without a confirmed session.');
   if(g.status==='starting')return; // A timeout must never cause a duplicate remote start.
   if(now<+new Date(g.start_at))return;
   const user=await users.get(g.username),home=await homes.get(g.home_id);
   if(!user||user.idTag!==g.id_tag||!canSeeHome(user,g.home_id)||!can(user,'charge.own'))return save('cancelled','Charging goal cancelled because account access or charging card changed.');
   if(!charger||charger.connectionState!=='connected')return save('scheduled','Waiting for the charger to reconnect before departure.');
   if(this.hub.activeSessions(g.charger_id).length)return save('scheduled','Charger is in use. Waiting before departure.');
   // Persist intent before sending. After a crash, reconcile the session instead of starting twice.
   await c.query("UPDATE charging_goals SET status='starting',last_attempt=now(),message='Waiting for the vehicle to begin charging.',updated_at=now() WHERE id=$1",[id]);
   try {
    await COMMANDS['driver.start'].fn({hub:this.hub,home,user},{charge_point:g.charger_id,connector:1});
   }catch(e){await save('starting','Start was not confirmed. Check the charger; the goal will watch for your session until its deadline.');}
  }finally{if(locked)await c.query('SELECT pg_advisory_unlock(hashtext($1))',[`goal:${id}`]).catch(()=>{});c.release();}
 }
 async close(){clearInterval(this.timer);this.hub.off('session',this.listener);await this.busy;}
}
module.exports={ChargingGoals,create,timing,ACTIVE};
