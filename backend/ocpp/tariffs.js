'use strict';
const {pool}=require('../db/pool');
const homes=require('../db/homes');
const bad=message=>Object.assign(new Error(message),{status:400});
function normalize(b) {
 if(!b||!['flat','timeOfUse'].includes(b.type)) throw bad('Choose flat or timeOfUse tariff');
 const rate=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=100;
 if(!rate(b.flatRate))throw bad('Rate must be 0 to 100 RM/kWh');
 if(b.type==='flat')return {type:'flat',flatRate:b.flatRate};
 if(!rate(b.offPeakRate)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.offPeakStart)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.offPeakEnd)||b.offPeakStart===b.offPeakEnd)throw bad('Enter a valid off-peak rate and distinct start/end times');
 return {type:b.type,flatRate:b.flatRate,offPeakRate:b.offPeakRate,offPeakStart:b.offPeakStart,offPeakEnd:b.offPeakEnd};
}
function rateAt(s,timezone,at) {
 if(s.type!=='timeOfUse')return s.flatRate;
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(at));
 const time=parts.find(p=>p.type==='hour').value+':'+parts.find(p=>p.type==='minute').value;
 const off=s.offPeakStart<s.offPeakEnd?time>=s.offPeakStart&&time<s.offPeakEnd:time>=s.offPeakStart||time<s.offPeakEnd;
 return off?s.offPeakRate:s.flatRate;
}
// Energy between samples is estimated uniformly across the reporting interval.
function intervalCost(settings,timezone,kwh,from,to) {
 if(!(kwh>=0)||!Number.isFinite(kwh))throw bad('Invalid energy');
 const a=+new Date(from),b=+new Date(to);
 if(!Number.isFinite(a)||!Number.isFinite(b)||b<a)throw bad('Invalid meter interval');
 if(b===a||settings.type==='flat')return kwh*rateAt(settings,timezone,b);
 if(b-a>7*86400000)throw bad('Meter interval exceeds seven days');
 let total=0;
 for(let cursor=a;cursor<b;) {
  const end=Math.min(b,(Math.floor(cursor/60000)+1)*60000);
  total+=(end-cursor)/(b-a)*kwh*rateAt(settings,timezone,cursor);cursor=end;
 }
 return total;
}
async function get(homeId) {
 const row=(await pool.query('SELECT settings FROM home_tariffs WHERE home_id=$1',[homeId])).rows[0];
 return row?.settings||{type:'flat',flatRate:(await homes.get(homeId))?.tariffPerKwh||0};
}
async function capture(session) {
 const home=await homes.get(session.homeId);
 await pool.query('INSERT INTO session_tariffs(session_id,settings,timezone,last_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[session.id,await get(home.id),home.timezone,session.startedAt]);
}
async function cost(session,kwh,at) {
 const c=await pool.connect();
 try {
  await c.query('BEGIN');
  const row=(await c.query('SELECT * FROM session_tariffs WHERE session_id=$1 FOR UPDATE',[session.id])).rows[0];
  if(!row){await c.query('ROLLBACK');return null;}
  if(kwh<Number(row.last_kwh)||+new Date(at)<+new Date(row.last_at)||+new Date(at)>Date.now()+5000){await c.query('ROLLBACK');return Number(row.amount);}
  const amount=Number(row.amount)+intervalCost(row.settings,row.timezone,kwh-Number(row.last_kwh),row.last_at,at);
  await c.query('UPDATE session_tariffs SET last_kwh=$2,last_at=$3,amount=$4 WHERE session_id=$1',[session.id,kwh,at,amount]);
  await c.query('UPDATE sessions SET amount=$2 WHERE id=$1',[session.id,+amount.toFixed(4)]);
  await c.query('COMMIT');return +amount.toFixed(2);
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
module.exports={normalize,rateAt,intervalCost,get,capture,cost};
