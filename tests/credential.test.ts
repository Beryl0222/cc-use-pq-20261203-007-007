
import {strict as assert} from 'node:assert';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readProblem,readRules} from '../src/domain/problem.js';
import {credentialSolve,type CredentialReport,CredentialOutcome} from '../src/analysis/credential.js';
import {solve} from '../src/artifact/run.js';
import {canonical} from '../src/artifact/canonical.js';
import {close,example,forced} from './support.js';

const examplePath=(name:string)=>fileURLToPath(new URL('../../examples/'+name,import.meta.url));
const readExample=(name:string)=>readProblem(JSON.parse(readFileSync(examplePath(name),'utf8')));
const readExampleJson=(name:string)=>JSON.parse(readFileSync(examplePath(name),'utf8')) as Record<string,unknown>;

function asReport(value:CredentialOutcome):CredentialReport {
  assert.notEqual(value.state,'infeasible');
  return value as CredentialReport;
}

test('对称算例的凭据区间包含高精度参考，梯度在同一精度下接受且与解析响应一致', () => {
  const p=example();
  const request={
    groups:['yard-east:line-north','yard-east:line-south','yard-west:line-north','yard-west:line-south'],
    precision:1e-7,maxRefine:0,
    gradient:{seed:[1,0,0,1],tolerance:1e-7},
  };
  const rules=readRules({tolerance:1e-11,sweeps:20,visits:2000,checkEvery:1});
  const r=asReport(credentialSolve(p,request,rules));
  assert.equal(r.state,'certified');
  assert.equal(r.forward.state,'certified');
  assert.equal(r.work.edgeCounts.fixedChannel,0);
  assert.equal(r.work.edgeCounts.solved,4);
  assert.ok(r.groups.every(g=>g.accepted));
  assert.ok(r.margins.total.accepted);
  assert.ok(r.objective.accepted);
  assert.equal(r.gradient?.state,'accepted');
  assert.equal(r.gradient?.adjointStatus,'checked');
  assert.ok((r.gradient?.residual??1)<1e-7);

  const ref=solve(p,readRules({tolerance:1e-12,sweeps:2000,checkEvery:1}));
  if (ref.state!=='feasible'||!ref.output.values) throw new Error('参考求解不可行');
  const q=1/(1+Math.exp(-2));
  close(r.gradient!.values![0],-q*(1-q),1e-8);
  close(r.gradient!.values![3],-q*(1-q),1e-8);
  for (const f of r.facts) {
    const i=p.arcs.findIndex(e=>e.id===f.id);
    const x=ref.output.values![i];
    assert.ok(x>=f.interval.low-1e-9 && x<=f.interval.high+1e-9,
      f.id+' 参考 '+x+' 不在凭据区间 ['+f.interval.low+','+f.interval.high+']');
  }
  // 同输入两次运行的凭据制品完全确定。
  const again=asReport(credentialSolve(p,request,rules));
  assert.equal(canonical(again),canonical(r));
});

test('低量组间桥改为唯一承接边后，预算、质量界与反向资格按预期变化', () => {
  const request=readExampleJson('bridge-request.json');
  const tight=readRules(readExampleJson('bridge-tight-rules.json'));
  const refined=readRules(readExampleJson('bridge-refined-rules.json'));
  const small=readExample('bridge-small.json');
  const unique=readExample('bridge-unique.json');

  const smallReport=asReport(credentialSolve(small,request,tight));
  const tightReport=asReport(credentialSolve(unique,request,tight));
  assert.equal(smallReport.state,'certified');
  assert.equal(smallReport.work.visitsUsed,20);
  assert.equal(smallReport.work.edgeCounts.solved,4);
  assert.equal(smallReport.gradient?.state,'accepted');

  assert.equal(tightReport.state,'refine');
  assert.equal(tightReport.work.visitsUsed,60);
  assert.equal(tightReport.work.budgetExhausted,true);
  assert.equal(tightReport.work.edgeCounts.provisional,4);
  assert.equal(tightReport.gradient?.state,'refine');
  assert.equal(tightReport.gradient?.adjointStatus,'not-run');

  const brA=smallReport.channels.find(c=>c.id==='br')!;
  const brB=tightReport.channels.find(c=>c.id==='br')!;
  assert.equal(brA.bridge,true); assert.equal(brB.bridge,true);
  close(brA.forced!,0.02,1e-12);
  close(brB.forced!,1.5,1e-12);
  assert.equal(brA.high-brA.low,0);
  assert.equal(brB.high-brB.low,0);

  const westTight=tightReport.groups.find(g=>g.id==='group:yard-west:line-west')!;
  assert.equal(westTight.accepted,false);
  assert.ok(westTight.width>1);
  const eastBridge=tightReport.groups.find(g=>g.id==='group:yard-west:line-east')!;
  assert.equal(eastBridge.width,0);
  close(eastBridge.estimate!,1.5,1e-12);

  const refinedReport=asReport(credentialSolve(unique,request,refined,tightReport.checkpoint));
  assert.equal(refinedReport.state,'certified');
  assert.equal(refinedReport.basis.checkpointResumed,true);
  assert.equal(refinedReport.gradient?.state,'accepted');
  assert.equal(refinedReport.gradient?.adjointStatus,'checked');
  const westRefined=refinedReport.groups.find(g=>g.id==='group:yard-west:line-west')!;
  assert.equal(westRefined.accepted,true);
  assert.ok(westRefined.width<1e-7);
  close(westRefined.estimate!,2.5,1e-8);
});

test('结构零与本次未算到是不同事实；证据不足可保留待定，也可凭断点精化到认证', () => {
  const p=forced();
  const request={groups:['yard-west:line-north'],precision:1e-6,maxRefine:0,decision:'hold'};
  const starved=readRules({tolerance:1e-10,sweeps:5,visits:0,checkEvery:1});
  const held=asReport(credentialSolve(p,request,starved));
  assert.equal(held.state,'pending');
  const az=held.facts.find(f=>f.id==='az')!;
  assert.equal(az.fact,'structural-zero');
  assert.equal(az.reason,'forced-zero');
  assert.deepEqual(az.interval,{low:0,high:0});
  const bx=held.facts.find(f=>f.id==='bx')!;
  assert.equal(bx.fact,'deferred');
  assert.match(bx.reason,/未访问/);
  const cz=held.facts.find(f=>f.id==='cz')!;
  assert.equal(cz.fact,'fixed-channel');
  close(cz.interval.high,1,1e-12);
  const group=held.groups.find(g=>g.id==='group:yard-west:line-north')!;
  assert.equal(group.accepted,false);
  assert.ok(group.high>=2); // cz 固定 1 + bx 结构包络上界 1

  const generous=readRules({tolerance:1e-11,sweeps:100,visits:70_000_000,checkEvery:1});
  const refined=asReport(credentialSolve(p,request,generous,held.checkpoint));
  assert.equal(refined.state,'certified');
  const azAfter=refined.facts.find(f=>f.id==='az')!;
  assert.equal(azAfter.fact,'structural-zero');
  assert.equal(azAfter.estimate,0);
  const groupAfter=refined.groups.find(g=>g.id==='group:yard-west:line-north')!;
  assert.equal(groupAfter.accepted,true);
  close(groupAfter.estimate!,1+(1-1/(1+Math.exp(-2))),1e-6);
});

test('断点只属于相同算例、支撑与请求；旧输入估计不能作为本次凭据', () => {
  const request=readExampleJson('bridge-request.json');
  const tight=readRules(readExampleJson('bridge-tight-rules.json'));
  const small=readExample('bridge-small.json');
  const unique=readExample('bridge-unique.json');
  const report=asReport(credentialSolve(small,request,tight));
  assert.throws(()=>credentialSolve(unique,request,tight,report.checkpoint),/前件不同/);
  assert.throws(()=>credentialSolve(small,{...request,precision:1e-3},tight,report.checkpoint),/前件不同/);
  const tampered=structuredClone(report.checkpoint!);
  tampered.digest='0'.repeat(64);
  assert.throws(()=>credentialSolve(small,request,tight,tampered),/内容已改变/);
  const bad=structuredClone(report.checkpoint!);
  const blockKey=Object.keys(bad.blocks)[0];
  bad.blocks[blockKey].balance!.left[0]+=1;
  assert.throws(()=>credentialSolve(small,request,tight,bad),/检查点内容|摘要错误|内容已改变/);
});

test('极端代价导致下溢时前向状态为 numeric，梯度资格明确不可交付', () => {
  const p=example();
  p.temperature=.05;
  p.arcs[1].base=500;
  p.arcs[2].base=500;
  const request={
    groups:['yard-east:line-north','yard-east:line-south','yard-west:line-north','yard-west:line-south'],
    precision:1e-6,
    gradient:{seed:[1,0,0,1],tolerance:1e-6},
  };
  const r=asReport(credentialSolve(p,request,readRules({tolerance:1e-11,sweeps:200,checkEvery:5})));
  assert.equal(r.state,'numeric');
  assert.equal(r.forward.state,'numeric');
  assert.equal(r.gradient?.state,'unavailable');
  assert.equal(r.gradient?.adjointStatus,'unavailable');
});

test('请求字段校验拒绝未知路线组、错误方向长度和非法精度', () => {
  const p=example();
  assert.throws(()=>credentialSolve(p,{groups:['nope:group'],precision:1e-6},readRules()),/不存在的路线组/);
  assert.throws(()=>credentialSolve(p,{precision:1e-6,gradient:{seed:[1,0]}},readRules()),/条目数/);
  assert.throws(()=>credentialSolve(p,{precision:5},readRules()),/凭据精度/);
  assert.throws(()=>credentialSolve(p,{decision:'maybe'},readRules()),/处置取值无效/);
});

test('credential 命令与 restricted 别名经 CLI 产出可保存制品，断点续算可走文件', async () => {
  const executable=fileURLToPath(new URL('../src/main.js',import.meta.url));
  const root=await mkdtemp(join(tmpdir(),'rail-cred-'));
  const reqPath=examplePath('bridge-request.json');
  const tightPath=examplePath('bridge-tight-rules.json');
  const refinedPath=examplePath('bridge-refined-rules.json');
  const smallPath=examplePath('bridge-small.json');
  const uniquePath=examplePath('bridge-unique.json');
  const outA=join(root,'a.json');
  const outB=join(root,'b.json');
  const outC=join(root,'c.json');
  try {
    const invoke=(args:string[])=>spawnSync(process.execPath,[executable,...args],{encoding:'utf8',timeout:30000});
    const ra=invoke(['credential',smallPath,reqPath,outA,tightPath]);
    assert.equal(ra.status,0,ra.stderr||ra.stdout);
    assert.equal(JSON.parse(ra.stdout).state,'certified');
    const rb=invoke(['restricted',uniquePath,reqPath,outB,tightPath]);
    assert.equal(rb.status,0,rb.stderr||rb.stdout);
    assert.equal(JSON.parse(rb.stdout).state,'refine');
    const rc=invoke(['credential',uniquePath,reqPath,outC,refinedPath,outB]);
    assert.equal(rc.status,0,rc.stderr||rc.stdout);
    assert.equal(JSON.parse(rc.stdout).state,'certified');
    const saved=JSON.parse(readFileSync(outC,'utf8')) as CredentialReport;
    assert.equal(saved.kind,'credential');
    assert.equal(saved.state,'certified');
    assert.equal(saved.gradient?.state,'accepted');
    // 输出路径不能覆盖输入请求。
    const clash=invoke(['credential',smallPath,reqPath,reqPath,tightPath]);
    assert.equal(clash.status,1);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
