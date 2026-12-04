
import {digest, hashField} from '../artifact/canonical.js';
import type {Problem, SolveRules} from '../domain/problem.js';
import {compareId, distinct, integer, list, maximum, need, quantity as readQuantity, record, sum, vector} from '../domain/validate.js';
import {prepare, type Kernel} from '../support/prepare.js';
import {balance, type Checkpoint} from '../numeric/balance.js';
import {featureAdjoint, linearRules} from '../numeric/adjoint.js';
import type {Stop} from '../support/active.js';

/*
 * 带误差凭据的受限求解（credential）。
 *
 * 与全量双边扫描不同，这里先做不占数值预算的结构核对，把活跃边分成不同事实：
 *   1. structural-zero：结构不允许走（零边际或被二部流支撑判为 forced-zero），恒为 0；
 *   2. fixed-channel：由节点单度或组间割量唯一确定的补偿通道，货量可由边际直接凭据；
 *   3. flexible：进入残差自由度子问题、按访问预算实际迭代的连接，
 *      收敛则给出带数值余量的紧区间，预算不足则保留结构可行包络并标记本次未算到。
 * 每条请求量（总边际、指定路线组、目标值）都给出包含真实最优值的区间、宽度、
 * 精度限值与是否接受；证据不足时返回 refine 与签名断点，可在完全相同的前件上续算，
 * 或按请求保留 pending。所有凭据都在本次运行重新计算，断点只恢复势与工作计数。
 */

export type CredentialState = 'certified' | 'refine' | 'pending' | 'numeric';

export interface GradientRequest {
  seed: number[];
  tolerance: number;
  linear: unknown;
}

export interface CredentialRequest {
  groups: string[];
  precision: number;
  maxRefine: number;
  decision: 'refine' | 'hold';
  gradient: GradientRequest | null;
  requestHash: string;
}

type FactKind = 'structural-zero' | 'fixed-channel' | 'solved' | 'provisional' | 'deferred';

interface Channel {
  original: number;
  active: number;
  id: string;
  groupKey: string;
  fromGroup: string;
  toGroup: string;
  bridge: boolean;
  basis: string;
  forced: number | null;
  low: number;
  high: number;
}

type BlockState = 'solved' | 'provisional' | 'deferred' | 'numeric';

interface BlockRun {
  key: string;
  arcs: number[];
  arcCount: number;
  state: BlockState;
  sweepsDelta: number;
  visits: number;
  residual: number | null;
  resumed: boolean;
  checkpoint: Checkpoint | null;
  output: ReturnType<typeof balance> | null;
  values: Float64Array | null;
  mapping: {active:number; original:number; subIndex:number}[];
  reduced: boolean;
}

export interface QuantityCert {
  id: string;
  kind: 'total-margin' | 'node-margin' | 'route-group' | 'objective';
  label: string;
  estimate: number | null;
  low: number;
  high: number;
  width: number;
  scale: number;
  limit: number;
  accepted: boolean;
}

export interface EvidenceRow {
  id: string;
  pass: boolean | null;
  observed: number | null;
  limit: number | null;
  note?: string;
}

export interface GradientReport {
  state: 'accepted' | 'refine' | 'unavailable';
  tolerance: number;
  adjointStatus: 'checked' | 'unavailable' | 'not-run';
  reason: string | null;
  residual: number | null;
  massResidual: number | null;
  iterations: number;
  visits: number;
  envelopeBound: number;
  values: number[] | null;
  features: number[] | null;
  checks: EvidenceRow[];
}

export interface CredentialCheckpoint {
  schema: 1;
  kind: 'credential';
  inputHash: string;
  supportHash: string;
  requestHash: string;
  usedVisits: number;
  blocks: Record<string, {balance: Checkpoint | null}>;
  digest: string;
}

export interface CredentialReport {
  schema: 1;
  kind: 'credential';
  name: string;
  inputHash: string;
  supportHash: string;
  requestHash: string;
  state: CredentialState;
  precision: number;
  basis: {recomputed: true; checkpointResumed: boolean};
  work: {
    visitsLimit: number;
    visitsUsed: number;
    sweepsLimitPerRound: number;
    refineRounds: number;
    sweepsUsed: number;
    structuralVisits: 0;
    edgeCounts: {arcs:number; active:number; structuralZero:number; fixedChannel:number; flexible:number; solved:number; provisional:number; deferred:number};
    budgetExhausted: boolean;
    blocks: {key:string; arcs:number; state:string; sweeps:number; visits:number; residual:number|null; resumed:boolean; reduced:boolean}[];
    nextPlan: {action:'continue'|'resolve'; key:string; arcs:string[]; state:string; sweepsUsed:number; visitsPerSweep:number; note:string}[];
  };
  channels: {
    id:string; groupKey:string; fromGroup:string; toGroup:string; bridge:boolean;
    unique:boolean; basis:string; forced:number|null; low:number; high:number;
    impactShare:number|null;
  }[];
  facts: {
    id:string; from:string; to:string; groupKey:string; cost:number;
    fact: FactKind; reason:string; bridge:boolean;
    envelope:{low:number; high:number; basis:string};
    estimate:number|null; interval:{low:number; high:number};
  }[];
  margins: {
    total: QuantityCert;
    nodes: (QuantityCert & {side:'left'|'right'; nodeId:string})[];
  };
  groups: QuantityCert[];
  objective: QuantityCert & {transport:QuantityCert; entropy:QuantityCert};
  forward: {state:CredentialState; residual:number|null; note:string};
  gradient: GradientReport | null;
  evidence: EvidenceRow[];
  checkpoint: CredentialCheckpoint | null;
}

export type CredentialOutcome = CredentialReport | {state:'infeasible'; inputHash:string; stop:Stop};

const GROUP_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}:[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/u;

function readGroupKey(value:unknown):string {
  need(typeof value==='string' && GROUP_KEY.test(value), '路线组编号须为 左组:右组 形式');
  return value;
}

export function readCredentialRequest(problem:Problem, raw:unknown):CredentialRequest {
  const d = record(raw,[],['groups','precision','maxRefine','decision','gradient'],'受限凭据请求');
  const leftGroup=new Map(problem.left.map(node=>[node.id,node.group]));
  const rightGroup=new Map(problem.right.map(node=>[node.id,node.group]));
  const groupKeys = new Set(problem.arcs.map(arc =>
    leftGroup.get(arc.from)!+':'+rightGroup.get(arc.to)!));
  const requested = d.groups===undefined
    ? [...groupKeys].sort(compareId)
    : distinct(list(d.groups,1,200,'关心路线组',readGroupKey),v=>v,'路线组');
  need(requested.every(k=>groupKeys.has(k)),'请求包含算例中不存在的路线组');
  const precision = readQuantity(d.precision ?? 1e-6,1e-12,1e-2,'凭据精度');
  const maxRefine = integer(d.maxRefine ?? 1,0,4,'精化轮数');
  const decision = d.decision===undefined ? 'refine' : (() => {
    need(d.decision==='refine'||d.decision==='hold','证据不足处置取值无效');
    return d.decision as 'refine'|'hold';
  })();
  let gradient:GradientRequest|null = null;
  if (d.gradient!==undefined) {
    const g = record(d.gradient,['seed'],['tolerance','linear'],'调价梯度请求');
    gradient = {
      seed: vector(g.seed,problem.arcs.length,-1e6,1e6,'梯度方向'),
      tolerance: readQuantity(g.tolerance ?? precision,1e-12,1e-2,'梯度精度'),
      linear: g.linear ?? {},
    };
  }
  const body = {groups:[...requested].sort(compareId),precision,maxRefine,decision,
    gradient: gradient?{seed:gradient.seed,tolerance:gradient.tolerance,linear:gradient.linear}:null};
  return {...body, requestHash:digest(body)};
}

function entropyContribution(x:number,temperature:number):number {
  if (!(x>0)) return 0;
  return temperature*x*(Math.log(x)-1);
}

function entropyBand(low:number,high:number,temperature:number):[number,number] {
  const h=(x:number)=>x>0?x*(Math.log(x)-1):0;
  const minimum = h(Math.min(Math.max(1,low),high));
  const maximumValue = Math.max(low>0?h(low):0,h(high));
  return [temperature*minimum,temperature*maximumValue];
}

interface GroupGraph {
  vertices: string[];
  index: Map<string,number>;
  adjacency: {v:number; edge:number}[][];
}

function buildGroupGraph(kernel:Kernel):GroupGraph {
  const {problem}=kernel;
  const leftGroup=new Map(problem.left.map(node=>[node.id,node.group]));
  const rightGroup=new Map(problem.right.map(node=>[node.id,node.group]));
  const vertices:string[]=[];
  const index=new Map<string,number>();
  const vertex=(key:string)=>{
    let i=index.get(key);
    if (i===undefined) { i=vertices.length; index.set(key,i); vertices.push(key); }
    return i;
  };
  for (const node of problem.left) vertex('L:'+node.group);
  for (const node of problem.right) vertex('R:'+node.group);
  const adjacency:GroupGraph['adjacency']=Array.from({length:vertices.length},()=>[]);
  kernel.support.active.forEach((route,edge)=>{
    const arc=problem.arcs[route.original];
    const u=vertex('L:'+leftGroup.get(arc.from)!);
    const v=vertex('R:'+rightGroup.get(arc.to)!);
    adjacency[u].push({v,edge});
    adjacency[v].push({v:u,edge});
  });
  return {vertices,index,adjacency};
}

function bridgeEdges(graph:GroupGraph):Set<number> {
  const seen=new Int32Array(graph.vertices.length).fill(-1);
  const low=new Int32Array(graph.vertices.length);
  const bridges=new Set<number>();
  let timer=0;
  const dfs=(u:number,parentEdge:number)=>{
    seen[u]=low[u]=timer++;
    for (const link of graph.adjacency[u]) {
      if (link.edge===parentEdge) continue;
      if (seen[link.v]>=0) low[u]=Math.min(low[u],seen[link.v]);
      else {
        dfs(link.v,link.edge);
        low[u]=Math.min(low[u],low[link.v]);
        if (low[link.v]>seen[u]) bridges.add(link.edge);
      }
    }
  };
  for (let u=0;u<graph.vertices.length;u++) if (seen[u]<0) dfs(u,-1);
  return bridges;
}

function componentAfterRemoval(graph:GroupGraph,removedEdge:number,start:number):Set<number> {
  const reached=new Set<number>([start]);
  const queue=[start];
  while (queue.length) {
    const u=queue.shift()!;
    for (const link of graph.adjacency[u]) {
      if (link.edge===removedEdge || reached.has(link.v)) continue;
      reached.add(link.v); queue.push(link.v);
    }
  }
  return reached;
}

function buildChannels(kernel:Kernel,graph:GroupGraph,bridges:Set<number>):Map<number,Channel> {
  const {problem,support}=kernel;
  const epsilon=Math.max(1e-12,Number.EPSILON*support.total*8);
  const channels=new Map<number,Channel>();
  support.active.forEach((route,active)=>{
    const arc=problem.arcs[route.original];
    const fromGroup=problem.left[route.from].group;
    const toGroup=problem.right[route.to].group;
    const groupKey=fromGroup+':'+toGroup;
    const isBridge=bridges.has(active);
    let forced:number|null=null;
    let basis='margin-cap';
    if (support.rows[route.from].length===1) {
      forced=support.left[route.from]; basis='single-left-margin';
    }
    if (support.columns[route.to].length===1) {
      const rightMass=support.right[route.to];
      if (forced===null || Math.abs(forced-rightMass)<=epsilon) { forced=rightMass; basis='single-right-margin'; }
    }
    if (isBridge) {
      const lu=graph.index.get('L:'+fromGroup)!;
      const lv=graph.index.get('R:'+toGroup)!;
      const side=componentAfterRemoval(graph,active,lu);
      if (!side.has(lv)) {
        let leftMass=0; let rightMass=0;
        problem.left.forEach((node,i)=>{ if (side.has(graph.index.get('L:'+node.group)!)) leftMass+=support.left[i]; });
        problem.right.forEach((node,i)=>{ if (side.has(graph.index.get('R:'+node.group)!)) rightMass+=support.right[i]; });
        const cut=leftMass-rightMass;
        if (Math.abs(cut)<=epsilon || cut>0) { forced=Math.max(0,cut); basis='group-cut'; }
      }
    }
    const cap=Math.min(support.left[route.from],support.right[route.to]);
    if (forced===null) {
      channels.set(active,{original:route.original,active,id:arc.id,groupKey,fromGroup,toGroup,
        bridge:isBridge,basis,forced:null,low:0,high:cap});
    } else {
      channels.set(active,{original:route.original,active,id:arc.id,groupKey,fromGroup,toGroup,
        bridge:isBridge,basis,forced,low:forced,high:forced});
    }
  });
  return channels;
}

interface ResidualBlockSpec {
  key:string;
  activeIndices:number[];
  subProblem:Problem;
  kernel:Kernel;
  mapping:{active:number; original:number; subIndex:number}[];
  reduced:boolean;
  focus:boolean;
}

function buildResidualBlocks(kernel:Kernel,channels:Map<number,Channel>,focusKeys:Set<string>):ResidualBlockSpec[] {
  const {problem,support}=kernel;
  const fixedLeft=new Float64Array(support.left.length);
  const fixedRight=new Float64Array(support.right.length);
  for (const channel of channels.values()) {
    if (channel.forced===null) continue;
    const route=support.active[channel.active];
    fixedLeft[route.from]+=channel.forced;
    fixedRight[route.to]+=channel.forced;
  }
  const flexibleFlag=support.active.map((_,ai)=>channels.get(ai)!.forced===null);
  const n=support.left.length;
  const slotCount=n+support.right.length;
  const adjacency:number[][]=Array.from({length:slotCount},()=>[]);
  const flexibleArcs:number[]=[];
  support.active.forEach((route,ai)=>{
    if (!flexibleFlag[ai]) return;
    flexibleArcs.push(ai);
    const u=route.from, v=n+route.to;
    adjacency[u].push(v); adjacency[v].push(u);
  });
  const claimed=new Uint8Array(support.active.length);
  const specs:ResidualBlockSpec[]=[];
  for (const start of flexibleArcs) {
    if (claimed[start]) continue;
    const componentSlots=new Set<number>();
    const queue=[support.active[start].from];
    componentSlots.add(queue[0]);
    while (queue.length) {
      const u=queue.shift()!;
      for (const v of adjacency[u]) if (!componentSlots.has(v)) { componentSlots.add(v); queue.push(v); }
    }
    const activeIndices=flexibleArcs.filter(ai=>{
      const r=support.active[ai];
      return componentSlots.has(r.from) && componentSlots.has(n+r.to);
    });
    for (const ai of activeIndices) claimed[ai]=1;
    const leftNodes=[...new Set(activeIndices.map(ai=>support.active[ai].from))].sort((a,b)=>
      compareId(problem.left[a].id,problem.left[b].id));
    const rightNodes=[...new Set(activeIndices.map(ai=>support.active[ai].to))].sort((a,b)=>
      compareId(problem.right[a].id,problem.right[b].id));
    const subLeft=leftNodes.map(i=>({
      id:problem.left[i].id,group:problem.left[i].group,
      mass:Math.max(0,support.left[i]-fixedLeft[i]),
    }));
    const subRight=rightNodes.map(j=>({
      id:problem.right[j].id,group:problem.right[j].group,
      mass:Math.max(0,support.right[j]-fixedRight[j]),
    }));
    const subArcs=activeIndices.map(ai=>problem.arcs[support.active[ai].original])
      .sort((a,b)=>compareId(a.id,b.id));
    const key='residual:'+subArcs.map(a=>a.id).join('+');
    const subProblem:Problem={
      name:problem.name+':'+key.slice(0,48),
      left:subLeft,right:subRight,arcs:subArcs,
      features:problem.features,coefficients:problem.coefficients,temperature:problem.temperature,
    };
    const prepared=prepare(subProblem);
    let kernel2:Kernel; let reduced=true; let solvedArcs=activeIndices;
    if (prepared.state==='feasible' && prepared.kernel.support.active.length===subArcs.length) {
      kernel2=prepared.kernel;
    } else {
      reduced=false;
      const comp=support.components.find(c=>c.arcs.includes(start));
      need(comp,'残差分量缺少结构块');
      const fbLeft=[...comp.left].sort((a,b)=>compareId(problem.left[a].id,problem.left[b].id))
        .map(i=>({id:problem.left[i].id,group:problem.left[i].group,mass:support.left[i]}));
      const fbRight=[...comp.right].sort((a,b)=>compareId(problem.right[a].id,problem.right[b].id))
        .map(j=>({id:problem.right[j].id,group:problem.right[j].group,mass:support.right[j]}));
      const fbArcs=comp.arcs.map(ai=>problem.arcs[support.active[ai].original])
        .sort((a,b)=>compareId(a.id,b.id));
      const fbProblem:Problem={name:problem.name+':fallback',left:fbLeft,right:fbRight,arcs:fbArcs,
        features:problem.features,coefficients:problem.coefficients,temperature:problem.temperature};
      const fbPrepared=prepare(fbProblem);
      need(fbPrepared.state==='feasible','受限残差块无法重建可行支撑');
      kernel2=fbPrepared.kernel;
      solvedArcs=[...comp.arcs];
    }
    const subIndex=new Map(kernel2.problem.arcs.map((a,i)=>[a.id,i]));
    const mapping=solvedArcs.map(ai=>{
      const orig=support.active[ai].original;
      return {active:ai,original:orig,subIndex:subIndex.get(problem.arcs[orig].id)!};
    });
    const focus=mapping.some(m=>{
      const route=support.active[m.active];
      return focusKeys.has(problem.left[route.from].group+':'+problem.right[route.to].group);
    });
    specs.push({key,activeIndices:solvedArcs,subProblem:kernel2.problem,kernel:kernel2,mapping,reduced,focus});
  }
  specs.sort((a,b)=>Number(b.focus)-Number(a.focus) || a.mapping.length-b.mapping.length || compareId(a.key,b.key));
  return specs;
}

function snapshotMargins(kernel:Kernel,values:Float64Array) {
  const {support}=kernel;
  const left=new Float64Array(support.left.length);
  const right=new Float64Array(support.right.length);
  let underflow=0;
  for (const route of support.active) {
    const v=values[route.original];
    if (!Number.isFinite(v)) return null;
    if (v===0) underflow++;
    left[route.from]+=v;
    right[route.to]+=v;
  }
  let absolute=0; let relative=0;
  for (const [actual,expected] of [[left,support.left],[right,support.right]] as const) {
    for (let i=0;i<expected.length;i++) {
      const delta=Math.abs(actual[i]-expected[i]);
      absolute=Math.max(absolute,delta);
      relative=Math.max(relative,delta/Math.max(1,expected[i]));
    }
  }
  return {left,right,absolute,relative,total:sum(left),underflow};
}

interface Verdict {
  original:number;
  id:string;
  groupKey:string;
  cost:number;
  fact:FactKind;
  reason:string;
  bridge:boolean;
  envLow:number; envHigh:number; basis:string;
  est:number|null;
  low:number; high:number;
}

function makeCert(id:string,kind:QuantityCert['kind'],label:string,
  lows:number[],highs:number[],estimates:(number|null)[],precision:number,scale:number):QuantityCert {
  const low=sum(lows); const high=sum(highs);
  const estimate=sum(estimates.map((v,i)=>v??(lows[i]+highs[i])/2));
  const width=Math.max(0,high-low);
  const safeScale=Math.max(1,scale);
  const limit=precision*safeScale;
  return {id,kind,label,estimate,low,high,width,scale:safeScale,limit,accepted:width<=limit};
}

export function credentialSolve(problem:Problem,rawRequest:unknown,rules:SolveRules,checkpointRaw?:unknown):CredentialOutcome {
  const request=readCredentialRequest(problem,rawRequest);
  const prepared=prepare(problem);
  if (prepared.state==='infeasible') return prepared;
  const kernel=prepared.kernel;
  const {support}=kernel;

  // Resume only against an identical problem, support and request scope.
  let cpRaw:unknown=checkpointRaw;
  if (cpRaw && typeof cpRaw==='object' && !Array.isArray(cpRaw) &&
      'checkpoint' in cpRaw && (cpRaw as CredentialReport).checkpoint) {
    cpRaw=(cpRaw as CredentialReport).checkpoint;
  }
  let resumed=false;
  let storedBlocks:Record<string,{balance:Checkpoint|null}>|null=null;
  if (cpRaw!==undefined) {
    const cp=record(cpRaw,['schema','kind','inputHash','supportHash','requestHash','blocks','digest'],['usedVisits'],'受限凭据断点');
    need(cp.schema===1 && cp.kind==='credential','受限凭据断点版本无效');
    const {digest:stamp,...body}=cp as Record<string,unknown>;
    need(digest(body)===hashField(stamp,'受限凭据断点'),'受限凭据断点内容已改变');
    need(cp.inputHash===kernel.inputHash && cp.supportHash===kernel.supportHash,
      '受限凭据续算前件不同：算例或可行支撑已改变');
    need(cp.requestHash===request.requestHash,'受限凭据续算前件不同：关心范围或精度已改变');
    storedBlocks=cp.blocks as Record<string,{balance:Checkpoint|null}>;
    resumed=true;
  }

  const leftGroupById=new Map(problem.left.map(node=>[node.id,node.group]));
  const rightGroupById=new Map(problem.right.map(node=>[node.id,node.group]));
  const groupKeyOf=(original:number)=>{
    const arc=problem.arcs[original];
    return leftGroupById.get(arc.from)!+':'+rightGroupById.get(arc.to)!;
  };
  const originalToActive=new Map<number,number>();
  support.active.forEach((route,active)=>originalToActive.set(route.original,active));
  const graph=buildGroupGraph(kernel);
  const bridges=bridgeEdges(graph);
  const channels=buildChannels(kernel,graph,bridges);
  const focusKeys=new Set(request.groups);
  const specs=buildResidualBlocks(kernel,channels,focusKeys);

  const budget={remaining:rules.visits};
  const blockRuns:BlockRun[]=[];
  let sweepsUsed=0;
  for (const spec of specs) {
    const stored=storedBlocks?.[spec.key]?.balance ?? undefined;
    let checkpoint:Checkpoint|undefined=stored;
    let output:ReturnType<typeof balance>|null=null;
    let visits=0; let sweepsDelta=0;
    const totalRounds=1+request.maxRefine;
    for (let round=0;round<totalRounds;round++) {
      if (budget.remaining < spec.mapping.length) break;
      const before=checkpoint?.sweeps ?? 0;
      const runRules:SolveRules={...rules,visits:budget.remaining};
      output=balance(spec.kernel,runRules,checkpoint);
      budget.remaining-=output.visits;
      visits+=output.visits;
      const delta=output.checkpoint.sweeps-before;
      sweepsDelta+=delta; sweepsUsed+=delta;
      checkpoint=output.checkpoint;
      if (output.status==='converged' || output.status==='numeric') break;
    }
    let state:BlockState='deferred';
    let residual:number|null=null;
    if (output) {
      residual=output.margins?.relative ?? null;
      if (output.status==='numeric' || (output.margins && output.margins.underflow>0)) state='numeric';
      else if (output.status==='converged' && output.values && output.margins) state='solved';
      else if (output.values) state='provisional';
    }
    blockRuns.push({key:spec.key,arcs:spec.mapping.map(m=>m.original),arcCount:spec.mapping.length,
      state,sweepsDelta,visits,residual,resumed:resumed&&stored!==undefined,checkpoint:checkpoint??null,
      output,values:output?.values??null,mapping:spec.mapping,reduced:spec.reduced});
  }

  const runByActive=new Map<number,BlockRun>();
  for (const run of blockRuns) for (const m of run.mapping) runByActive.set(m.active,run);
  const excluded=new Map(support.excluded.map(e=>[e.id,e.cause]));

  const verdicts:Verdict[]=problem.arcs.map((arc,original)=>{
    const groupKey=groupKeyOf(original);
    const cost=kernel.cost[original];
    const exCause=excluded.get(arc.id);
    if (exCause!==undefined) {
      return {original,id:arc.id,groupKey,cost,fact:'structural-zero',reason:exCause,bridge:false,
        envLow:0,envHigh:0,basis:'structural-zero',est:0,low:0,high:0};
    }
    const active=originalToActive.get(original);
    if (active===undefined) {
      return {original,id:arc.id,groupKey,cost,fact:'structural-zero' as FactKind,
        reason:exCause??'not-active',bridge:false,envLow:0,envHigh:0,basis:'structural-zero',est:0,low:0,high:0};
    }
    const channel=channels.get(active)!;
    const run=runByActive.get(active);
    const base={original,id:arc.id,groupKey,cost,bridge:channel.bridge,
      envLow:channel.low,envHigh:channel.high,basis:channel.basis};
    if (channel.forced!==null) {
      return {...base,fact:'fixed-channel' as FactKind,reason:channel.basis,est:channel.forced,
        low:channel.forced,high:channel.forced};
    }
    if (!run || run.state==='deferred' || !run.values) {
      return {...base,fact:'deferred' as FactKind,reason:'本次运行未访问该连接',est:null,
        low:channel.low,high:channel.high};
    }
    const mapping=run.mapping.find(m=>m.active===active)!;
    const v=run.values[mapping.subIndex];
    if (run.state==='solved') {
      const rAbs=run.output?.margins?.absolute ?? 0;
      const gap=run.output?.objectives?Math.abs(run.output.objectives.gap):0;
      const delta=Math.max(16*rAbs, 8*gap/Math.max(1,run.arcCount),
        1e-10*Math.max(1,Math.abs(v)), 64*Number.EPSILON*Math.max(1,Math.abs(v)));
      return {...base,fact:'solved' as FactKind,
        reason:run.reduced?'残差自由度块已收敛':'原支撑块已收敛',
        est:v,low:Math.max(0,v-delta),high:v+delta};
    }
    return {...base,fact:'provisional' as FactKind,
      reason:run.state==='numeric'?'数值下溢或非有限':'预算截止，仅有未收敛快照',
      est:Number.isFinite(v)?v:null,low:channel.low,high:channel.high};
  });

  // ---- aggregate certificates ----
  const byGroup=new Map<string,Verdict[]>();
  for (const v of verdicts) {
    const list=byGroup.get(v.groupKey)??[]; list.push(v); byGroup.set(v.groupKey,list);
  }
  const groupCerts:QuantityCert[]=request.groups.map(key=>{
    const list=byGroup.get(key)??[];
    return makeCert('group:'+key,'route-group',key,
      list.map(v=>v.low),list.map(v=>v.high),list.map(v=>v.est),request.precision,
      sum(list.map(v=>v.high)));
  });

  const verdictByOriginal=new Map(verdicts.map(v=>[v.original,v]));
  const nodeCerts:CredentialReport['margins']['nodes']=[];
  for (const side of ['left','right'] as const) {
    const count=side==='left'?support.left.length:support.right.length;
    const targets=side==='left'?support.left:support.right;
    const incidence=side==='left'?support.rows:support.columns;
    for (let i=0;i<count;i++) {
      const incident=incidence[i].map(ai=>verdictByOriginal.get(support.active[ai].original)!);
      const node=problem[side][i];
      nodeCerts.push({
        ...makeCert('margin:'+side+':'+node.id,'node-margin',node.id,
          incident.map(v=>v.low),incident.map(v=>v.high),incident.map(v=>v.est),
          request.precision,targets[i]),
        side,nodeId:node.id,
      });
    }
  }
  const totalCert=makeCert('margin:total','total-margin','两侧总边际',
    verdicts.map(v=>v.low),verdicts.map(v=>v.high),verdicts.map(v=>v.est),
    request.precision,support.total);

  const transportLows:number[]=[]; const transportHighs:number[]=[];
  const entropyLows:number[]=[]; const entropyHighs:number[]=[];
  const pointTransport:number[]=[]; const pointEntropy:number[]=[];
  for (const v of verdicts) {
    const c=v.cost;
    transportLows.push(c>=0?c*v.low:c*v.high);
    transportHighs.push(c>=0?c*v.high:c*v.low);
    const [el,eh]=entropyBand(v.low,v.high,problem.temperature);
    entropyLows.push(el); entropyHighs.push(eh);
    const p=v.est ?? (v.low+v.high)/2;
    pointTransport.push(c*p);
    pointEntropy.push(entropyContribution(p,problem.temperature));
  }
  const transportCert=makeCert('objective:transport','objective','运输代价',
    transportLows,transportHighs,pointTransport,request.precision,
    Math.max(1,Math.abs(sum(pointTransport))));
  const entropyCert=makeCert('objective:entropy','objective','熵代价项',
    entropyLows,entropyHighs,pointEntropy,request.precision,
    Math.max(1,Math.abs(sum(pointEntropy))));
  const regLow=sum(transportLows)+sum(entropyLows);
  const regHigh=sum(transportHighs)+sum(entropyHighs);
  const regEstimate=sum(pointTransport)+sum(pointEntropy);
  const regWidth=Math.max(0,regHigh-regLow);
  const objectiveCert:QuantityCert={
    id:'objective:regularized',kind:'objective',label:'正则化目标值',
    estimate:regEstimate,low:regLow,high:regHigh,width:regWidth,
    scale:Math.max(1,Math.abs(regEstimate)),
    limit:request.precision*Math.max(1,Math.abs(regEstimate)),
    accepted:regWidth<=request.precision*Math.max(1,Math.abs(regEstimate)),
  };

  const numericBlock=blockRuns.some(r=>r.state==='numeric');
  const forwardAccepted=totalCert.accepted && groupCerts.every(g=>g.accepted) && objectiveCert.accepted;
  let state:CredentialState;
  let forwardNote:string;
  if (numericBlock) { state='numeric'; forwardNote='存在下溢或非有限数值，无法发出有保证的凭据'; }
  else if (forwardAccepted) { state='certified'; forwardNote='总边际、指定路线组与目标值区间均在精度内'; }
  else {
    state=request.decision==='hold'?'pending':'refine';
    const waiting=[...groupCerts.filter(g=>!g.accepted).map(g=>g.id),
      ...(totalCert.accepted?[]:['margin:total']),...(objectiveCert.accepted?[]:['objective:regularized'])];
    forwardNote='证据宽度超过精度：'+waiting.join('、')+'；可续算精化或保留待定';
  }
  const forward={state, residual:maximum(blockRuns.map(r=>r.residual??0)), note:forwardNote};

  // ---- optional price-adjustment gradient under the same precision range ----
  let gradientReport:GradientReport|null=null;
  if (request.gradient) {
    const g=request.gradient;
    if (state!=='certified') {
      if (state==='numeric') {
        gradientReport={state:'unavailable',tolerance:g.tolerance,adjointStatus:'unavailable',
          reason:'活跃边下溢或数值非有限，保留边际诊断，无法提供有保证的梯度',
          residual:null,massResidual:null,iterations:0,visits:0,envelopeBound:0,
          values:null,features:null,checks:[]};
      } else {
        gradientReport={state:'refine',tolerance:g.tolerance,adjointStatus:'not-run',
          reason:'前向凭据未达到同一精度范围（'+state+'），梯度不交付可接受结论',
          residual:null,massResidual:null,iterations:0,visits:0,envelopeBound:0,
          values:null,features:null,checks:[]};
      }
    } else {
      const assembled=new Float64Array(problem.arcs.length);
      for (const v of verdicts) if (v.est!==null) assembled[v.original]=v.est;
      const margins=snapshotMargins(kernel,assembled);
      let adj:ReturnType<typeof featureAdjoint>|null=null;
      let failure:string|null=null;
      try {
        need(margins,'凭据分配含非有限值');
        adj=featureAdjoint(kernel,{status:'converged',values:assembled,margins},g.seed,linearRules(g.linear));
      } catch (error) {
        failure=error instanceof Error?error.message:String(error);
      }
      const widths=verdicts.map(v=>v.high-v.low);
      const envelopeBound=sum(g.seed.map((s,i)=>Math.abs(s)*widths[i]/problem.temperature));
      const maxEdgeRhs=maximum(support.active.map(a=>Math.abs(assembled[a.original]*g.seed[a.original])));
      const rhsLimit=g.tolerance*Math.max(1,2*maxEdgeRhs);
      const gradValues=adj?.values?Array.from(adj.values):null;
      const gradScale=Math.max(1,maximum((gradValues??[]).map(v=>Math.abs(v))));
      const residual=adj?.residual??null;
      const massResidual=adj?.massResidual??null;
      const checks:EvidenceRow[]=[
        {id:'adjoint-residual',pass:adj?.status==='checked'&&residual!==null&&residual<=rhsLimit,
          observed:residual,limit:rhsLimit,note:'CG 最大残差对同一精度范围'},
        {id:'gradient-envelope',pass:envelopeBound<=g.tolerance*gradScale,
          observed:envelopeBound,limit:g.tolerance*gradScale,
          note:'前向区间宽度按方向权重传播的保守界'},
        {id:'gradient-mass',pass:adj?.status==='checked'&&(massResidual??0)<=Math.max(1e-10,g.tolerance*1e-2),
          observed:massResidual,limit:Math.max(1e-10,g.tolerance*1e-2)},
      ];
      const accepted=adj?.status==='checked' && checks.every(c=>c.pass===true);
      gradientReport={
        state:accepted?'accepted':(adj?.status==='checked'?'refine':'unavailable'),
        tolerance:g.tolerance,
        adjointStatus:adj?.status==='checked'?'checked':'unavailable',
        reason:failure??adj?.reason??(accepted?null:'梯度数值或精度核对未通过'),
        residual,massResidual,iterations:adj?.iterations??0,visits:adj?.visits??0,
        envelopeBound,values:gradValues,features:adj?.features??null,checks,
      };
    }
  }

  // ---- global evidence rows ----
  const evidence:EvidenceRow[]=[
    {id:'structural-facts',pass:true,observed:support.excluded.length+channels.size,
      limit:problem.arcs.length,note:'结构零与活动通道分别列示'},
    {id:'bridge-inclusion',pass:[...bridges].every(ai=>channels.get(ai)?.forced!==null),
      observed:bridges.size,limit:bridges.size,note:'组间唯一补偿通道全部纳入本次精度判断'},
    {id:'margin-total-band',pass:totalCert.accepted,observed:totalCert.width,limit:totalCert.limit},
    ...groupCerts.map(c=>({id:'group-band:'+c.id,pass:c.accepted,observed:c.width,limit:c.limit})),
    {id:'objective-band',pass:objectiveCert.accepted,observed:objectiveCert.width,limit:objectiveCert.limit},
    {id:'work-budget',pass:rules.visits-budget.remaining<=rules.visits,
      observed:rules.visits-budget.remaining,limit:rules.visits},
    {id:'fresh-basis',pass:true,observed:null,limit:null,
      note:resumed?'断点仅恢复势；区间与凭据本次重算':'凭据全部来自本次输入计算'},
  ];
  if (gradientReport) for (const c of gradientReport.checks) {
    evidence.push(c.note===undefined
      ? {id:'gradient:'+c.id,pass:c.pass,observed:c.observed,limit:c.limit}
      : {id:'gradient:'+c.id,pass:c.pass,observed:c.observed,limit:c.limit,note:c.note});
  }

  const nextPlan:CredentialReport['work']['nextPlan']=blockRuns.filter(r=>r.state!=='solved').map(r=>({
    action:r.checkpoint?'continue':'resolve',key:r.key,
    arcs:r.arcs.map(i=>problem.arcs[i].id),state:r.state,
    sweepsUsed:r.sweepsDelta,visitsPerSweep:5*r.arcCount,
    note:r.state==='numeric'?'数值下溢，需放宽代价差或温度后重算':'提高访问限额或增加扫描后凭断点续算',
  }));

  const edgeCounts={
    arcs:problem.arcs.length,active:support.active.length,
    structuralZero:support.excluded.length,
    fixedChannel:[...channels.values()].filter(c=>c.forced!==null).length,
    flexible:specs.reduce((n,b)=>n+b.mapping.length,0),
    solved:blockRuns.filter(r=>r.state==='solved').reduce((n,r)=>n+r.arcCount,0),
    provisional:blockRuns.filter(r=>r.state==='provisional').reduce((n,r)=>n+r.arcCount,0),
    deferred:blockRuns.filter(r=>r.state==='deferred').reduce((n,r)=>n+r.arcCount,0),
  };

  const checkpointBody={
    schema:1 as const,kind:'credential' as const,
    inputHash:kernel.inputHash,supportHash:kernel.supportHash,requestHash:request.requestHash,
    usedVisits:rules.visits-budget.remaining,
    blocks:Object.fromEntries(blockRuns.map(r=>[r.key,{balance:r.checkpoint!}])),
  };
  const checkpoint:CredentialCheckpoint={...checkpointBody,digest:digest(checkpointBody)};

  const report:CredentialReport={
    schema:1,kind:'credential',name:problem.name,
    inputHash:kernel.inputHash,supportHash:kernel.supportHash,requestHash:request.requestHash,
    state,precision:request.precision,
    basis:{recomputed:true,checkpointResumed:resumed},
    work:{
      visitsLimit:rules.visits,visitsUsed:rules.visits-budget.remaining,
      sweepsLimitPerRound:rules.sweeps,refineRounds:request.maxRefine,sweepsUsed,
      structuralVisits:0,edgeCounts,budgetExhausted:budget.remaining<=0,
      blocks:blockRuns.map(r=>({key:r.key,arcs:r.arcCount,state:r.state,sweeps:r.sweepsDelta,
        visits:r.visits,residual:r.residual,resumed:r.resumed,reduced:r.reduced})),
      nextPlan,
    },
    channels:[...channels.values()].sort((a,b)=>compareId(a.id,b.id)).map(c=>({
      id:c.id,groupKey:c.groupKey,fromGroup:c.fromGroup,toGroup:c.toGroup,bridge:c.bridge,
      unique:c.bridge||c.basis!=='margin-cap',basis:c.basis,forced:c.forced,low:c.low,high:c.high,
      impactShare:c.forced===null?null:c.forced/support.total,
    })),
    facts:verdicts.map(v=>({
      id:v.id,from:problem.arcs[v.original].from,to:problem.arcs[v.original].to,
      groupKey:v.groupKey,cost:v.cost,fact:v.fact,reason:v.reason,bridge:v.bridge,
      envelope:{low:v.envLow,high:v.envHigh,basis:v.basis},
      estimate:v.est,interval:{low:v.low,high:v.high},
    })),
    margins:{total:totalCert,nodes:nodeCerts},
    groups:groupCerts,
    objective:Object.assign(objectiveCert,{transport:transportCert,entropy:entropyCert}),
    forward,gradient:gradientReport,evidence,checkpoint,
  };
  return report;
}

// 入口别名：受限凭据求解与凭据求解是同一套带误差界的暂缓计算流程。
export const restrictedSolve = credentialSolve;
export const certifiedSolve = credentialSolve;
