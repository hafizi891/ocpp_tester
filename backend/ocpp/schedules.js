'use strict';

const DAY = 86400;
function normalizeSchedule(value = { type: 'always' }) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('schedule must be an object');
  if (value.type === 'always') return { type: 'always' };
  if (['daily', 'weekly'].includes(value.type)) {
    const valid = x => typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!valid(value.start) || !valid(value.end) || value.start === value.end) throw new Error('Choose valid, different start and end times (HH:MM)');
    if (value.type === 'daily') return { type: 'daily', start: value.start, end: value.end };
    if (!Array.isArray(value.days) || !value.days.length || value.days.some(d => !Number.isInteger(d) || d < 1 || d > 7)) throw new Error('Choose weekdays from 1 (Monday) to 7 (Sunday)');
    return { type: 'weekly', start: value.start, end: value.end, days: [...new Set(value.days)].sort((a,b) => a-b) };
  }
  if (value.type === 'once') {
    const offset = /(?:Z|[+-]\d{2}:\d{2})$/;
    const from = Date.parse(value.from), to = Date.parse(value.to);
    if (typeof value.from !== 'string' || typeof value.to !== 'string' || !offset.test(value.from) || !offset.test(value.to) || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('One-time window needs ordered dates with explicit time-zone offsets');
    return { type: 'once', from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  }
  throw new Error('schedule type must be always, daily, weekly or once');
}

function localParts(timeZone, now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year:'numeric', month:'2-digit', day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit' }).formatToParts(now).map(x=>[x.type,x.value]));
  const civil = Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
  return { civil, offset: civil - Math.floor(now.getTime()/1000)*1000 };
}
function stableOffset(timeZone, now = new Date()) {
  const offset = localParts(timeZone,now).offset;
  for (let month=0; month<13; month++) {
    const probe = new Date(now); probe.setUTCMonth(probe.getUTCMonth()+month);
    if (localParts(timeZone,probe).offset !== offset) throw new Error('Weekday schedules require a time zone without daylight-saving changes');
  }
  return offset;
}
const seconds = hhmm => { const [h,m]=hhmm.split(':').map(Number); return h*3600+m*60; };

function weeklyPeriods(schedule, on) {
  const size=7*DAY, start=seconds(schedule.start), end=seconds(schedule.end), windows=[];
  for (const day of schedule.days) {
    const a=(day-1)*DAY+start, b=(day-1)*DAY+end+(end<start?DAY:0);
    if (b>size) { windows.push([a,size],[0,b-size]); } else windows.push([a,b]);
  }
  const boundaries=[...new Set([0,...windows.flat()])].filter(x=>x<size).sort((a,b)=>a-b);
  let previous;
  return boundaries.flatMap(at=>{
    const active=windows.some(([a,b])=>at>=a&&at<b);
    if (active===previous) return [];
    previous=active;
    return [{ startPeriod:at, ...(active?on:{limit:0}) }];
  });
}

function nextWindow(raw, timeZone, now = new Date()) {
  const s=normalizeSchedule(raw), stamp=now.getTime();
  if (s.type==='always') return { active:true, start:null, end:null };
  if (s.type==='once') {
    if (Date.parse(s.to)<=stamp) return { active:false, expired:true, start:null,end:null };
    return { active:stamp>=Date.parse(s.from),start:s.from,end:s.to };
  }
  if (s.type==='weekly') stableOffset(timeZone,now);
  const {civil,offset}=localParts(timeZone,now);
  const midnight=Math.floor(civil/(DAY*1000))*DAY*1000;
  for (let n=-1;n<8;n++) {
    const date=new Date(midnight+n*DAY*1000), weekday=date.getUTCDay()||7;
    if (s.type==='weekly'&&!s.days.includes(weekday)) continue;
    const start=date.getTime()+seconds(s.start)*1000-offset;
    const end=date.getTime()+seconds(s.end)*1000-offset+(s.end<s.start?DAY*1000:0);
    if (end>stamp) return { active:start<=stamp,start:new Date(start).toISOString(),end:new Date(end).toISOString() };
  }
  return { active:false,start:null,end:null };
}
module.exports={normalizeSchedule,localParts,stableOffset,weeklyPeriods,nextWindow};
