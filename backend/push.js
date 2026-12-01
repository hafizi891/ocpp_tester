'use strict';
const fs=require('node:fs');
const crypto=require('node:crypto');
const {pool}=require('./db/pool');

class PushDelivery {
 constructor({log=console.error,fetchImpl=fetch,credentials}={}) {
  this.log=log;this.fetch=fetchImpl;this.busy=null;
  this.credentials=credentials;
  const file=process.env.FIREBASE_SERVICE_ACCOUNT_FILE;
  if(!credentials&&file) {
   try{this.credentials=JSON.parse(fs.readFileSync(file,'utf8'));}
   catch(_){log('Push unavailable: could not load Firebase service account file');}
  }
  const c=this.credentials;
  this.configured=Boolean(c&&/^[a-z0-9-]+$/.test(c.project_id)&&c.client_email&&c.private_key);
 }
 async accessToken(){
  if(this.cached&&this.expires>Date.now()+60000)return this.cached;
  const c=this.credentials,now=Math.floor(Date.now()/1000);
  const b=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned=b({alg:'RS256',typ:'JWT'})+'.'+b({iss:c.client_email,scope:'https://www.googleapis.com/auth/firebase.messaging',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
  const assertion=unsigned+'.'+crypto.sign('RSA-SHA256',Buffer.from(unsigned),c.private_key).toString('base64url');
  const r=await this.fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}),signal:AbortSignal.timeout(10000)});
  const data=await r.json();if(!r.ok||!data.access_token)throw new Error('Firebase authentication failed');
  this.cached=data.access_token;this.expires=Date.now()+Number(data.expires_in||3600)*1000;return this.cached;
 }
 async send(token,note){
  const r=await this.fetch(`https://fcm.googleapis.com/v1/projects/${this.credentials.project_id}/messages:send`,{
   method:'POST',headers:{Authorization:`Bearer ${await this.accessToken()}`,'Content-Type':'application/json'},
   body:JSON.stringify({message:{
    token,
    notification:{title:'SolGrid charging update',body:note.message},
    data:{homeId:String(note.home_id),category:note.category},
    android:{priority:'high',ttl:'900s'},
    apns:{headers:{'apns-expiration':String(Math.floor(Date.now()/1000)+900)},payload:{aps:{sound:'default'}}}
   }}),signal:AbortSignal.timeout(10000)});
  const data=await r.json();
  if(!r.ok){const e=new Error('Push delivery failed');e.unregistered=data.error?.details?.some(d=>d.errorCode==='UNREGISTERED');if(r.status===401)this.expires=0;throw e;}
 }
 start(){this.timer=setInterval(()=>this.tick(),5000);this.timer.unref();return this;}
 tick(){if(!this.configured||this.busy)return this.busy;this.busy=this.scan().catch(e=>this.log(`push: ${e.message}`)).finally(()=>this.busy=null);return this.busy;}
 async scan(){
  const c=await pool.connect();let locked=false;
  try{
   locked=(await c.query("SELECT pg_try_advisory_lock(hashtext('push-delivery')) AS locked")).rows[0].locked;if(!locked)return;
   await c.query(`INSERT INTO push_deliveries(notification_id,token)
    SELECT n.id,d.token FROM homeowner_notifications n JOIN push_devices d ON d.username=n.username
    JOIN user_homes h ON h.username=n.username AND h.home_id=n.home_id
    WHERE n.created_at>now()-interval '15 minutes' AND n.created_at>=d.updated_at ON CONFLICT DO NOTHING`);
   const rows=(await c.query(`SELECT p.*,n.message,n.home_id,n.category FROM push_deliveries p
    JOIN homeowner_notifications n ON n.id=p.notification_id JOIN push_devices d ON d.token=p.token AND d.username=n.username
    JOIN user_homes h ON h.username=n.username AND h.home_id=n.home_id
    LEFT JOIN homeowner_notification_preferences f ON f.username=n.username
    WHERE p.delivered_at IS NULL AND p.attempts<5 AND p.next_attempt<=now() AND n.created_at>now()-interval '15 minutes'
    AND CASE n.category WHEN 'charging' THEN COALESCE(f.charging,true) WHEN 'fault' THEN COALESCE(f.fault,true) ELSE COALESCE(f.plan,true) END
    ORDER BY n.id LIMIT 20`)).rows;
   for(const row of rows){
    try{await this.send(row.token,row);await c.query('UPDATE push_deliveries SET delivered_at=now(),attempts=attempts+1 WHERE notification_id=$1 AND token=$2',[row.notification_id,row.token]);}
    catch(e){if(e.unregistered)await c.query('DELETE FROM push_devices WHERE token=$1',[row.token]);else await c.query("UPDATE push_deliveries SET attempts=attempts+1,next_attempt=now()+make_interval(secs=>30*power(2,attempts)::integer) WHERE notification_id=$1 AND token=$2",[row.notification_id,row.token]);}
   }
  }finally{if(locked)await c.query("SELECT pg_advisory_unlock(hashtext('push-delivery'))").catch(()=>{});c.release();}
 }
 async close(){clearInterval(this.timer);await this.busy;}
}
module.exports={PushDelivery};
