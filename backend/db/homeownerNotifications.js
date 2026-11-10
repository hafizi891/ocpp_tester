'use strict';
const {pool}=require('./pool');

async function recordSession(session) {
  const ended=session.status!=='charging';
  await pool.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message,created_at)
    SELECT $1,u.username,$2,'charging',$3,$4 FROM users u JOIN user_homes h ON h.username=u.username
    LEFT JOIN homeowner_notification_preferences p ON p.username=u.username
    WHERE h.home_id=$1 AND u.role='driver' AND u.id_tag=$5 AND COALESCE(p.charging,true)
    ON CONFLICT(username,home_id,fingerprint) DO NOTHING`,
    [session.homeId,`session:${session.id}:${session.status}`,ended?'Your charging session ended.':'Your charging session started.',session.stoppedAt||session.startedAt,session.idTag]);
}
async function recordPlan(homeId,chargerId,db=pool) {
  await db.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message,created_at)
    SELECT $1,u.username,'plan:'||c.charger_id||':'||c.requested_at,'plan','Charging plan '||c.status||': '||(c.snapshot->>'name'),COALESCE(c.confirmed_at,c.requested_at)
    FROM charger_plans c JOIN user_homes h ON h.home_id=$1 JOIN users u ON u.username=h.username
    LEFT JOIN homeowner_notification_preferences p ON p.username=u.username
    WHERE c.charger_id=$2 AND u.role='driver' AND COALESCE(p.plan,true)
    ON CONFLICT(username,home_id,fingerprint) DO NOTHING`,[homeId,chargerId]);
}
async function recordFaults() {
  await pool.query(`INSERT INTO homeowner_notifications(home_id,username,fingerprint,category,message,created_at)
    SELECT a.home_id,u.username,'fault:'||a.id,'fault','Your charger needs attention: '||a.message,a.first_seen
    FROM operations_alerts a JOIN user_homes h ON h.home_id=a.home_id JOIN users u ON u.username=h.username
    LEFT JOIN homeowner_notification_preferences p ON p.username=u.username
    WHERE a.charger_id IS NOT NULL AND a.first_seen>now()-interval '30 days' AND u.role='driver' AND COALESCE(p.fault,true)
    ON CONFLICT(username,home_id,fingerprint) DO NOTHING`);
  await pool.query("DELETE FROM homeowner_notifications WHERE created_at<now()-interval '30 days'");
}
function attach(hub,log) {
  const pending=new Set();
  const listener=session=>{
    const task=recordSession(session).catch(e=>log(`homeowner inbox: ${e.message}`));
    pending.add(task);task.finally(()=>pending.delete(task));
  };
  hub.on('session',listener);
  return {close:async()=>{hub.off('session',listener);await Promise.allSettled([...pending]);}};
}
module.exports={attach,recordPlan,recordFaults};
