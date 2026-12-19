import test from 'node:test';
import assert from 'node:assert/strict';
import { getUSGS, getUSACE } from '../lib/sources.js';
import live from '../api/live.js';

const now = new Date('2026-12-19T18:05:00Z');
const hour = 3600000;
function point(time,value,extra={}) {
  return {properties:{monitoring_location_id:'USGS-03189600',parameter_code:'00065',
    unit_of_measure:'ft',statistic_id:'00011',time,value,...extra}};
}
function reply(body) { return Response.json(body); }

test('sort USGS timestamps; reject wrong site, wrong unit, missing, sentinel, future and old rows',async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.match(url,/\/v1\/collections\/continuous\/items/);
    assert.ok(url.endsWith('2026-12-18T18:05:00.000Z/2026-12-19T18:05:00.000Z'));
    return reply({features:[
      point('2026-12-19T17:45:00Z','10.01'),point('2026-12-19T17:30:00Z','0'),
      ...[null,'','Ice','-999999'].map(v=>point('2026-12-19T18:00:00Z',v)),
      point('2026-12-19T18:00:00Z',110,{unit_of_measure:'m'}),
      point('2026-12-19T18:00:00Z',110,{monitoring_location_id:'USGS-99999999'}),
      point('2026-12-19T19:00:00Z',150),point('2026-12-16T18:00:00Z',120)
    ]});
  });
  const {data}=await getUSGS(now);
  assert.deepEqual(data['03189600']['00065'].map(p=>p.value),[0,10.01]);
  assert.equal(data['99999999'],undefined);
});

test('a failed, empty or truncated continuous feed uses legacy IV without mixing observations',async t=>{
  for (const primary of [null,{features:[]},{features:[point(now,70)],links:[{rel:'next'}]}]) {
    const stub=t.mock.method(globalThis,'fetch',async url=>{
      if(url.includes('api.waterdata')) {
        if(!primary) throw new Error('timeout');
        return reply(primary);
      }
      return reply({value:{timeSeries:[{sourceInfo:{siteCode:[{value:'03192000'}]},
        variable:{variableCode:[{value:'00060'}],unit:{unitCode:'ft3/s'},noDataValue:-999999},
        values:[{value:[{dateTime:now,value:'2830'},{dateTime:now,value:-999999}]}]}]}});
    });
    const result=await getUSGS(now);
    assert.match(result.url,/waterservices/);
    assert.equal(result.data['03192000']['00060'][0].value,2830);
    assert.equal(result.data['03189600'],undefined);
    stub.mock.restore();
  }
});

test('only measured, time-stamped discharge from the exact outflow series can drive release status',async t=>{
  const stub=t.mock.method(globalThis,'fetch',async url=>{
    const key=new URL(url).searchParams.get('name');
    if(key.includes('.Elev.')) throw new Error('offline');
    return reply({key,unit:'cfs',values:[
      ['2026-12-19T17:45:00Z',key.startsWith('Summersville-Outflow.')?1888.5:3000],
      ['2026-12-19T17:00:00Z',4000],['2026-12-19T18:00:00Z',null],['2026-12-19T19:00:00Z',5000]
    ]});
  });
  const result=await getUSACE(now);
  assert.equal(result.outflowCfs,1888.5);
  assert.equal(result.outflowObservedAt,'2026-12-19T17:45:00.000Z');
  assert.equal(result.inflowCfs,3000);
  assert.equal(result.lakeElevationFt,null);
  stub.mock.mockImplementation(async()=>reply({key:'Summersville-Lake.Flow.Inst.15Minutes.0.OBS',unit:'cfs',values:[[now,3500]]}));
  assert.equal((await getUSACE(now)).outflowCfs,null);
});

test('a stale release-shaped rise and partial gauge history cannot confirm a pulse or a 24 hour change',async t=>{
  const reference = new Date('2026-09-12T18:00:00Z');
  t.mock.timers.enable({apis:['Date'],now:reference.getTime()});
  t.mock.method(globalThis,'fetch',async url=>{
    if(!url.includes('api.waterdata')) throw new Error('offline');
    return reply({features:[10,10,10,10,10.6,10.7,10.9,11].map((v,i)=>
      point(new Date(reference.getTime()-4*hour+i*900000),v))});
  });
  let data;
  await live({},{setHeader(){},status(){return this;},json(d){data=d;}});
  assert.equal(data.release.scheduled,true);
  assert.ok(data.release.onset.onset);
  assert.equal(data.release.confirmed,false);
  assert.equal(data.river.effectiveUpperCfs,null);
  assert.equal(data.changes.tailwater24hFt,null);
  assert.deepEqual(data.wave,[]);
});

test('a fresh outflow without a usable tributary is upper flow only; no alert feed is unknown',async t=>{
  t.mock.timers.enable({apis:['Date'],now:now.getTime()});
  t.mock.method(globalThis,'fetch',async url=>{
    if(url.includes('Summersville-Outflow.Flow')) {
      return reply({key:new URL(url).searchParams.get('name'),unit:'cfs',values:[['2026-12-19T17:45:00Z',1888.5]]});
    }
    if(url.includes('weather.gov/points')) return reply({properties:{}});
    throw new Error('offline');
  });
  let data;
  await live({},{setHeader(){},status(){return this;},json(d){data=d;}});
  assert.equal(data.river.effectiveUpperCfs,1888.5);
  assert.equal(data.river.effectivePostMeadowCfs,null);
  assert.equal(data.conditions.activeWarnings,null);
  assert.equal(data.release.confirmed,false);
  assert.deepEqual(data.wave,[]);
});
