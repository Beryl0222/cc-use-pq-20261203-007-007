# 货箱接续软分配算子

这套 TypeScript 算子用来试算到达批次和接续班次的分配，给出指定边际和代价下的货量估计、目标灵敏度及可回查制品。示例使用虚构批次，输出是连续货量估计。

## 运行

```sh
npm run build
npm start -- solve examples/transfer.json /tmp/transfer.json
npm start -- verify /tmp/transfer.json
npm start -- direction examples/transfer.json examples/direction.json /tmp/transfer-direction.json
npm start -- credential examples/bridge-small.json examples/bridge-request.json /tmp/bridge-small.json examples/bridge-tight-rules.json
npm run bridge
npm test
npm run acceptance
```

输入有 `left`、`right`、`arcs`、`features`、`coefficients`、`temperature` 及算例名称。两侧同名编号可用，连接编号在算例内唯一，连接两端组合不重复。只在清单的边上分配。每边代价等于基础代价与特征点积之和；最小化运输代价与熵代价之和，输出记为正值的势以温度缩放。两侧边际按各自相对误差一同核对；小于一单位的边际使用绝对误差。非零输入量最少万分之一单位。结果依稳定编号排序，方向向量也按连接编号的升序。

先通过二部流找能满足边际的可行支撑。结构零与边际为零分别报告。样本中可能有结构零上的较低代价，较低的代价仍无法挪用其他必要的货量。过大的代价差可能让实际正支撑在浮点结果中下溢，此状态保留边际诊断，无法提供有保证的梯度。

`rules` 可提供 `sweeps`、`tolerance`、`visits`、`checkEvery`。一次双侧扫描计四遍数值边访问，包括计算各侧对数和的最大值与指数累加。一项边量核对计一遍。结构预检、报告汇总和参数校对无需占用此数值预算；一般规模受输入上限约束。`checkpoint RUN OUTPUT` 导出断点，请把生成的文件作为下一次 `solve` 的第四个参数，同时提供新运行选项。断点只属于完全相同的边际、允许连接、代价和温度。

## 分析与核对

- `compare` 比较两个已验算的分配制品。连接编号相同但两端变化时单列。
- `audit` 查看分量边际、结构零、数值预算及方向资格。`range` 接受 `{"arcs":["ax"]}`，返回逐条边在可行域的各自上下界。
- `direction` 比较成本方向解析结果、有限差分与转置内积。接收 `costDirection` 及可选的 `seed`、`step`、`solve`、`linear`。
- `adjoint` 接收 `seed` 及可选的 `solve`、`linear`，返回连接及特征方向。被约束抵消的公共特征方向为零。
- `fit` 接收 `observations` 数组，每项含 `arc`、`value`、`weight`，可同时指定系数界限、正则、步长和求解次数。断点可以继续迭代。更改观测或者代价基线后重新拟合。
- `observations` 和 `identify` 接收 `probes`，每条有 `name`、`arcs`、`measured`、`variance`。读数可以缺省成 `null`。共同边的读数在偏差报告中单列，辨识以给定有效观测额外报告局部雅可比的秩。
- `price` 对照不带熵的最小运输代价，核对温度变化的边量响应。`trace` 接受 `low`、`high`、`points`。
- `closures` 接收若干带名称的断边组，分别从相同的未执行计划重新求解。`frontier` 批量比较参数；`select` 对每组结果应用调用方的上下界后保留互不压倒的候选。
- `batch` 在一次可控预算下顺次处理多个独立算例。用 `npm start -- help` 查看所有参数。

## 带误差凭据的受限求解

`credential PROBLEM REQUEST OUTPUT [RULES] [CHECKPOINT]`（别名 `restricted`、`certify`、`bounded`）在**同样的允许边与两侧边际**下暂缓部分连接的迭代，但对每个请求量交付本次运行重新计算的误差区间与接受结论。请求可含 `groups`（`左组:右组` 路线组键，缺省为全部）、`precision`（区间宽度精度，默认 1e-6，小于一单位的量按 `precision*max(1,规模)` 核对）、`maxRefine`、`decision`（证据不足时 `refine` 或 `hold`→`pending`）与可选 `gradient`（调价方向 `seed`、`tolerance`、`linear`）。规则仍用 `tolerance`、`sweeps`、`visits`、`checkEvery`；结构预检、组桥分析与区间汇总不占数值预算。

每条连接在制品 `facts` 中是且仅是一种事实：`structural-zero`（结构不允许走，`zero-margin`/`forced-zero`，区间恒为 0）、`fixed-channel`（由单度节点边际或组间割量唯一确定的补偿通道，货量由边际直接凭据，宽度为 0）、`solved`（残差自由度块在预算内收敛，区间为解值加数值余量）、`provisional`（已迭代但预算截止，只给未收敛快照与结构包络）、`deferred`（本次还未访问，只给 `[0, min(两侧货量)]` 等结构可行包络）。**“结构不允许走”与“本次还未算到”分开列示**，暂停计算不等于零货量。

组级多图上用 Tarjan 桥识别“两组之间唯一补偿通道”，并按删桥后的割量由两侧边际算出其强制货量；这类桥即使看似低量也强制进入 `channels`、路线组、总边际与目标值的精度判断，并从残差边际中扣除后只迭代剩余自由度子问题。`margins.total`、`margins.nodes`、`groups` 与 `objective`（运输代价与熵项分别按区间端点传播）都给出 `low/high/width/limit/accepted`，区间包含同一问题高精度全量解（`tests/credential.test.ts` 逐条核对）。总体 `state` 为 `certified`、`refine`（附签名 `checkpoint` 与 `nextPlan`，可把输出文件作为第五个参数续算，或用更大的 RULES）、`pending`（请求要求保留待定）或 `numeric`（下溢/非有限）。断点绑定 `inputHash`、`supportHash` 与请求摘要，摘要损坏或算例/请求改变一律拒绝；续算只恢复势与计数，**凭据区间每次重算，不沿用上次输入的估计**。

带 `gradient` 的请求在正向达到同一精度范围后，用凭据装配的分配向量走与 `adjoint` 相同的约束雅可比/CG 流程，交付 `gradient.state`（`accepted`/`refine`/`unavailable`）、`adjointStatus`、CG 残差、质量守恒残差与前向区间传播界 `envelopeBound`；前向未认证或下溢时梯度分别为 `refine`/`unavailable`，即前向与反向资格分别交付。

桥边对照算例：`examples/bridge-small.json` 中桥 `br`（`yard-west:line-east`）是唯一跨组通道但割量仅 0.02，残差周期对称，紧预算 `examples/bridge-tight-rules.json`（`visits:60`）下 20 次访问即认证、梯度接受；把同一 `br` 改为割量 1.5 的唯一承接边（`examples/bridge-unique.json`，残差周期改为不对称高对比）后，同一预算用满 60 次访问只完成 3 扫，路线组宽度退化为 4.6、目标宽度约 16，状态 `refine` 且梯度暂不交付；用 `examples/bridge-refined-rules.json` 凭断点续算（664 次访问、33 个追加扫描）后回到 `certified`，组宽约 1e-9、梯度 `accepted`，且凭据梯度与有限差分/全量解析梯度差小于 1e-13。运行 `npm run bridge` 复现全部 28 项核对并生成 `examples/bridge-comparison.json`（含区间包含核对与梯度差分交叉验证）。

核心入口也可通过 `artifact/run`、`support/prepare` 和 `numeric/adjoint` 独立调用，数值求解只依赖本地数据。
