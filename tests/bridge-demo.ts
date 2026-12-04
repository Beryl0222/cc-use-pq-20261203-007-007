
import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {canonical} from '../src/artifact/canonical.js';
import {readProblem, readRules, type Problem, type SolveRules} from '../src/domain/problem.js';
import {credentialSolve, type CredentialReport} from '../src/analysis/credential.js';
import {solve} from '../src/artifact/run.js';
import {checkDirection} from '../src/analysis/check-direction.js';

/*
 * 桥边对照演示（对应任务要求的算例核对）：
 *   bridge-small.json   —— 组间桥 br 是 yard-west -> line-east 的唯一补偿通道，
 *                         割量仅 0.02，影响很小；残差周期对称，一次扫描即收敛。
 *   bridge-unique.json  —— 同一编号 br 改为唯一承接边：割量 1.5，且残差周期
 *                         边际不对称、代价对比强，同样的 60 次访问预算只能做 3 扫。
 * 本脚本在同一请求与同一紧预算下运行两次，再用签名断点加大预算续算 B，
 * 核对工作预算、质量界与反向（梯度）资格的变化，并用高精度全量解与有限差分复核凭据。
 */

const here=fileURLToPath(new URL('.',import.meta.url));
const examples=join(here,'..','..','examples');
const readJson=async (name:string)=>JSON.parse(await readFile(join(examples,name),'utf8')) as unknown;

const loadProblem=async (name:string):Promise<Problem>=>readProblem(await readJson(name));
const rulesOf=async (name:string):Promise<SolveRules>=>readRules(await readJson(name));

interface Check {id:string; pass:boolean; detail:string}
const checks:Check[]=[];
const check=(id:string,pass:boolean,detail:string)=>{ checks.push({id,pass,detail}); if(!pass) console.error('FAIL',id,detail); };

function summary(r:CredentialReport) {
  const br=r.channels.find(c=>c.id==='br')!;
  const west=r.groups.find(g=>g.id==='group:yard-west:line-west')!;
  const east=r.groups.find(g=>g.id==='group:yard-west:line-east')!;
  return {
    state:r.state, forward:r.forward.state, precision:r.precision,
    visitsUsed:r.work.visitsUsed, visitsLimit:r.work.visitsLimit,
    sweepsUsed:r.work.sweepsUsed, budgetExhausted:r.work.budgetExhausted,
    edgeCounts:r.work.edgeCounts, blocks:r.work.blocks.map(b=>({key:b.key,state:b.state,sweeps:b.sweeps,visits:b.visits,residual:b.residual})),
    bridge:{id:br.id,basis:br.basis,bridge:br.bridge,forced:br.forced,impactShare:br.impactShare,
      intervalWidth:br.high-br.low},
    westGroup:{estimate:west.estimate,low:west.low,high:west.high,width:west.width,limit:west.limit,accepted:west.accepted},
    eastBridgeGroup:{estimate:east.estimate,width:east.width,limit:east.limit,accepted:east.accepted},
    totalMarginWidth:r.margins.total.width, totalAccepted:r.margins.total.accepted,
    objective:{estimate:r.objective.estimate,low:r.objective.low,high:r.objective.high,width:r.objective.width,limit:r.objective.limit,accepted:r.objective.accepted},
    gradient:r.gradient?{state:r.gradient.state,adjointStatus:r.gradient.adjointStatus,
      residual:r.gradient.residual,massResidual:r.gradient.massResidual,envelopeBound:r.gradient.envelopeBound,
      values:r.gradient.values}:null,
    checkpointResumed:r.basis.checkpointResumed,
  };
}

function containment(tag:string,p:Problem,r:CredentialReport,refValues:Float64Array,refObjective:number) {
  const noise=1e-9;
  const byId=new Map(r.facts.map(f=>[f.id,f]));
  let maxArcViolation=0;
  for (const arc of p.arcs) {
    const f=byId.get(arc.id)!;
    const i=p.arcs.indexOf(arc);
    const x=refValues[i];
    const violation=Math.max(0,f.interval.low-noise-x,x-(f.interval.high+noise));
    maxArcViolation=Math.max(maxArcViolation,violation);
  }
  check(tag+':arc-intervals-contain-reference',maxArcViolation<=1e-8,
    '最大越界 '+maxArcViolation.toExponential(3)+'（容差 1e-9 舍入）');
  for (const g of r.groups) {
    const key=g.id.slice('group:'.length);
    const [lg,rg]=key.split(':');
    let refSum=0;
    p.arcs.forEach((arc,i)=>{
      const from=p.left.find(n=>n.id===arc.from)!;
      const to=p.right.find(n=>n.id===arc.to)!;
      if (from.group===lg && to.group===rg) refSum+=refValues[i];
    });
    const violation=Math.max(0,g.low-1e-8-refSum,refSum-(g.high+1e-8));
    check(tag+':group-'+key+'-contains-reference',violation<=1e-7,
      '参考组量 '+refSum.toFixed(8)+' 凭据 ['+g.low.toExponential(3)+','+g.high.toExponential(3)+'] 越界 '+violation.toExponential(2));
  }
  const oViolation=Math.max(0,r.objective.low-1e-7-refObjective,refObjective-(r.objective.high+1e-7));
  check(tag+':objective-interval-contains-reference',oViolation<=1e-6,
    '参考目标 '+refObjective.toFixed(8)+' 凭据 ['+r.objective.low.toExponential(3)+','+r.objective.high.toExponential(3)+'] 越界 '+oViolation.toExponential(2));
}

const pSmall=await loadProblem('bridge-small.json');
const pUnique=await loadProblem('bridge-unique.json');
const request=await readJson('bridge-request.json') as {
  groups:string[]; precision:number; maxRefine:number; decision:string;
  gradient:{seed:number[]; tolerance:number; linear:unknown};
};
const tightRules=await rulesOf('bridge-tight-rules.json');
const refinedRules=await rulesOf('bridge-refined-rules.json');

const aOutcome=credentialSolve(pSmall,request,tightRules);
const bOutcome=credentialSolve(pUnique,request,tightRules);
const bRefinedOutcome=credentialSolve(pUnique,request,refinedRules,
  bOutcome.state==='infeasible'?undefined:bOutcome.checkpoint);
if (aOutcome.state==='infeasible'||bOutcome.state==='infeasible'||bRefinedOutcome.state==='infeasible') {
  throw new Error('桥边算例不应不可行');
}
const aTight=aOutcome;
const bTight=bOutcome;
const bRefined=bRefinedOutcome;

// Independent high-accuracy full solves as ground truth.
const refRules=readRules({tolerance:1e-12,sweeps:4000,checkEvery:5});
const refSmall=solve(pSmall,refRules);
const refUnique=solve(pUnique,readRules({tolerance:1e-12,sweeps:500,checkEvery:1}));
if (refSmall.state!=='feasible'||refUnique.state!=='feasible') throw new Error('参考求解不可行');
const rs=refSmall.output; const ru=refUnique.output;
if (!rs.values||!ru.values||!rs.objectives||!ru.objectives) throw new Error('参考求解缺少数值');

containment('small-tight',pSmall,aTight,rs.values,rs.objectives.regularized);
containment('unique-tight',pUnique,bTight,ru.values,ru.objectives.regularized);
containment('unique-refined',pUnique,bRefined,ru.values,ru.objectives.regularized);

// Gradient cross-check against the existing finite-difference direction machinery.
const seed=request.gradient.seed;
const dirSmall=checkDirection(pSmall,{costDirection:seed,seed,step:2e-4,
  solve:{tolerance:1e-11,sweeps:4000,checkEvery:5},linear:{tolerance:1e-9}});
const dirUnique=checkDirection(pUnique,{costDirection:seed,seed,step:2e-4,
  solve:{tolerance:1e-11,sweeps:500,checkEvery:1},linear:{tolerance:1e-9}});
interface DirectionShape {status:string; error?:number; direction?:number[]}
const dA=dirSmall as DirectionShape;
const dB=dirUnique as DirectionShape;
const diffVectors=(a:number[]|null,b:number[]|undefined):number=>{
  if (!a||!b||a.length!==b.length) return Infinity;
  return Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
};
const gradDiffA=diffVectors(aTight.gradient?.values??null,dA.direction);
const gradDiffB=diffVectors(bRefined.gradient?.values??null,dB.direction);
check('small-gradient-matches-finite-difference',dA.status==='computed'&&(dA.error??Infinity)<1e-5&&gradDiffA<1e-7,
  'direction状态='+dA.status+' 差分误差='+(dA.error??'?')+' 凭据梯度差='+gradDiffA.toExponential(3));
check('unique-refined-gradient-matches-finite-difference',dB.status==='computed'&&(dB.error??Infinity)<1e-5&&gradDiffB<1e-7,
  'direction状态='+dB.status+' 差分误差='+(dB.error??'?')+' 凭据梯度差='+gradDiffB.toExponential(3));

// ---- Required before/after verification of the three dimensions ----
check('A-tight-certified',aTight.state==='certified'&&aTight.forward.state==='certified',
  'state='+aTight.state+' visits='+aTight.work.visitsUsed);
check('B-tight-refine-under-same-budget',bTight.state==='refine'&&bTight.work.visitsUsed===60&&bTight.work.budgetExhausted,
  'state='+bTight.state+' visits='+bTight.work.visitsUsed+'/'+bTight.work.visitsLimit);
check('B-refined-certified-via-checkpoint',bRefined.state==='certified'&&bRefined.basis.checkpointResumed===true,
  'state='+bRefined.state+' resumed='+bRefined.basis.checkpointResumed+' visits='+bRefined.work.visitsUsed);

// 工作预算变化：小影响桥只需 20 次访问完成残差周期；唯一承接边在同一 60 次限额内只完成 3 扫。
check('budget-small-cheap',aTight.work.visitsUsed===20&&aTight.work.edgeCounts.solved===4,
  'A visits='+aTight.work.visitsUsed+' solved='+aTight.work.edgeCounts.solved);
check('budget-unique-consumes-cap',bTight.work.visitsUsed> aTight.work.visitsUsed && bTight.work.edgeCounts.provisional===4,
  'B visits='+bTight.work.visitsUsed+' provisional='+bTight.work.edgeCounts.provisional);
check('budget-refine-spends-more',bRefined.work.visitsUsed>bTight.work.visitsUsed&&bRefined.work.visitsUsed<=refinedRules.visits,
  'B-refined visits='+bRefined.work.visitsUsed+' limit='+refinedRules.visits);

// 质量界变化：桥组宽度始终为 0（割量凭据），但其强制量 0.02 -> 1.5；
// 相邻残差路线组宽度 A 紧（~1e-9），B 紧预算退化为结构包络 4.6，精化后重新收紧。
const aWest=aTight.groups.find(g=>g.id==='group:yard-west:line-west')!;
const bWestT=bTight.groups.find(g=>g.id==='group:yard-west:line-west')!;
const bWestR=bRefined.groups.find(g=>g.id==='group:yard-west:line-west')!;
const aBr=aTight.channels.find(c=>c.id==='br')!;
const bBr=bTight.channels.find(c=>c.id==='br')!;
check('bridge-forced-scale-change',aBr.forced!==null&&bBr.forced!==null&&
  Math.abs(aBr.forced-0.02)<1e-12&&Math.abs(bBr.forced-1.5)<1e-12&&aBr.bridge&&bBr.bridge,
  'br forced A='+aBr.forced+' B='+bBr.forced);
check('bounds-small-tight',aWest.accepted&&aWest.width<1e-7&&aTight.objective.accepted,
  'A westWidth='+aWest.width.toExponential(2)+' objWidth='+aTight.objective.width.toExponential(2));
check('bounds-unique-wide-then-tight',!bWestT.accepted&&bWestT.width>1&&bWestR.accepted&&bWestR.width<1e-7,
  'B tight westWidth='+bWestT.width.toExponential(2)+' -> refined '+bWestR.width.toExponential(2));
check('bridge-group-exact-in-both',aTight.groups.find(g=>g.id==='group:yard-west:line-east')!.width===0&&
  bTight.groups.find(g=>g.id==='group:yard-west:line-east')!.width===0,
  '桥所在路线组由割量直接凭据，宽度为 0；其货量必须计入组与目标');

// 反向资格变化：A 与 B 精化后梯度在同一精度下 accepted；B 紧预算时前向未达标，梯度不交付可接受结论。
check('reverse-small-accepted',aTight.gradient?.state==='accepted'&&aTight.gradient.adjointStatus==='checked'&&
  (aTight.gradient.residual??1)<1e-7,'A gradient='+aTight.gradient?.state+' residual='+aTight.gradient?.residual);
check('reverse-unique-withheld-tight',bTight.gradient?.state==='refine'&&bTight.gradient.adjointStatus==='not-run',
  'B-tight gradient='+bTight.gradient?.state+'/'+bTight.gradient?.adjointStatus);
check('reverse-unique-accepted-refined',bRefined.gradient?.state==='accepted'&&bRefined.gradient.adjointStatus==='checked'&&
  (bRefined.gradient.residual??1)<1e-7,'B-refined gradient='+bRefined.gradient?.state+' residual='+bRefined.gradient?.residual);

// 事实分类：结构零与本次未算到是不同事实（本算例无结构零；在单元测试中另覆盖 forced 算例）。
check('fact-taxonomy-present',aTight.facts.every(f=>['structural-zero','fixed-channel','solved'].includes(f.fact))&&
  bTight.facts.some(f=>f.fact==='provisional')&&!bTight.facts.some(f=>f.fact==='deferred'),
  'A facts='+[...new Set(aTight.facts.map(f=>f.fact))].join('|')+' B-tight facts='+[...new Set(bTight.facts.map(f=>f.fact))].join('|'));

const comparison={
  schema:1,kind:'bridge-comparison',
  note:'同一请求与紧预算下，组间桥 br 从低量补偿通道改为唯一承接边的对照核对',
  request:{groups:request.groups,precision:request.precision,
    gradientSeed:seed,gradientTolerance:request.gradient.tolerance},
  tightRules,refinedRules,
  references:{
    small:{state:refSmall.output.status,sweeps:refSmall.output.checkpoint.sweeps,residual:rs.margins?.relative??null,
      objective:rs.objectives?.regularized??null,flows:Object.fromEntries(pSmall.arcs.map((a,i)=>[a.id,rs.values![i]]))},
    unique:{state:refUnique.output.status,sweeps:refUnique.output.checkpoint.sweeps,residual:ru.margins?.relative??null,
      objective:ru.objectives?.regularized??null,flows:Object.fromEntries(pUnique.arcs.map((a,i)=>[a.id,ru.values![i]]))},
  },
  scenarios:{smallTight:summary(aTight),uniqueTight:summary(bTight),uniqueRefined:summary(bRefined)},
  gradientCrossCheck:{
    small:{directionStatus:dA.status,finiteDifferenceError:dA.error??null,
      credentialVsAnalyticMaxDiff:Number.isFinite(gradDiffA)?gradDiffA:null},
    uniqueRefined:{directionStatus:dB.status,finiteDifferenceError:dB.error??null,
      credentialVsAnalyticMaxDiff:Number.isFinite(gradDiffB)?gradDiffB:null},
  },
  checks,
  passed:checks.every(c=>c.pass),
};
await writeFile(join(examples,'bridge-comparison.json'),canonical(comparison)+'\n','utf8');

console.log(canonical({
  'A-small(tight)':{state:aTight.state,visits:aTight.work.visitsUsed,westWidth:aWest.width,objectiveWidth:aTight.objective.width,gradient:aTight.gradient?.state},
  'B-unique(tight)':{state:bTight.state,visits:bTight.work.visitsUsed,westWidth:bWestT.width,objectiveWidth:bTight.objective.width,gradient:bTight.gradient?.state},
  'B-unique(refined)':{state:bRefined.state,visits:bRefined.work.visitsUsed,westWidth:bWestR.width,objectiveWidth:bRefined.objective.width,gradient:bRefined.gradient?.state},
  checksPassed:checks.filter(c=>c.pass).length,checksTotal:checks.length,
  artifact:'examples/bridge-comparison.json',
}));
if (!comparison.passed) { console.error('桥边对照存在未通过核对'); process.exitCode=1; }
