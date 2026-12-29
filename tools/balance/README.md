# 战斗与经济数值复核

以下命令在项目根目录运行。不连接服务器，不加载真实账号，不写存档。伤害表、弹药与防护算法由靶场、房间和评估共用。

```sh
node tools/balance/audit.mjs
node tools/balance/routes.mjs
node tools/balance/routes.mjs --safes
node tools/balance/opening.mjs
node --test test/balanceAudit.test.js test/raidProtection.test.js
```

## 复核一把枪

```js
import { simulate, matrix } from './tools/balance/combat.mjs'

const fight = { gear: { weapon: 1 }, distance: 10, pattern: 'body', grade: 2, vest: 4, helmet: 1, life: 100 }
console.table(simulate({ ...fight, trace: true }).history)
console.table(matrix(fight).map(row => row.map(cell => cell.count)))
```

- 单个场景可以分别设置头盔和防弹衣。矩阵按同级头盔和防弹衣重算，三行从一级弹到三级弹，七列从无防具到六级套装。手枪用 `gear: {sidearm: 1}`，主枪可带兼容的配件字段。
- `body`、`head`、`limb` 固定命中同一部位。`opening` 仅第一发命中头，之后命中躯干。`mixed` 按躯干、躯干、四肢、躯干、头循环。模型用游戏当前命中区域名称，实际碰撞体未细分手臂和腿部。
- `count` 表示累计击倒发数，假设每发完全命中同一目标且弹级不变。`first` 为首发生命损失。`time` 为按射速从第一次到致命一次的理论毫秒数。超出单匣容量返回 null，不代入换弹、切换弹级、瞄准、网络、散布、治疗或命中间隔中的走位。不计永久内衬。全表每种武器等权。
- `same12`、`same23`、`same13` 记录指定两级弹击倒发数相同的组合数，分母为 `cases`。只计有甲的六档。`armorTies` 只比较一到六级间相邻档，分母为 `armorPairs`。`jumps` 为三级弹比一级弹至少少两发的组合数。`worse` 检查升级方向是否倒置。
- `economy` 用新档系统报价，`pair` 是头盔加防弹衣，`plusAmmo` 加一盒指定弹，`fromEmpty` 加裸 M4A1，不重复计算赠枪。维修比较使用前 50 期的首件系统报价，不含玩家挂单。寄售按实际手续费计算。
- `supply` 固定种子生成整图。各入口按平面距离选最近五个地面普通容器，空箱计入，排除机密箱与保险箱。各字段计至少出现一次的地图次数。gun 包括主枪与手枪，fit 是与初始枪同规格的弹，upgrade 为同规格二三级弹。守卫按实际生成逻辑抽取，按生成数等权，未按交战次数加权。守卫与箱子分开计数。
- `duel` 按竞技场实际开局配装列出双方的同级弹药和胸部击倒发数。
- `routes.mjs` 按距离顺序模拟新档收取 1、3、5、8 个普通箱里的物资。使用真实背包格、扫描耗时和逐个收取顺序。没有计入行走、交火、途中使用和玩家争抢。撤离时物资进仓。reached 是该批样本同时满足随身估值与搜箱数要求的各档比例。meanAward 是这些样本全部成功撤离时的平均带出奖金，不含合约、击败与货运。
- `--safes` 用离入口最近的两个保险箱替换第 4、5 个普通箱。取点不看掉落，空箱照算，假定成功完成校准。只比较物资和奖金，不含校准、寻找楼层和转场耗时。它衡量冒险能带来多少额外收益。
- `breakEven` 估算在不同投入下，重复走同一条路线需要多少撤离率才能收支平衡。每局消耗一盒二级弹，成功时将搜到的物资按回收价卖出，失利时重新购入一把裸 M4A1 和同档头盔、防弹衣。用初期系统报价，忽略安全箱、其他奖金、维修、其他耗材和价格波动，假定掉落与撤离成功率独立。计算式为（重置装备价 + 弹盒价）÷（重置装备价 + 平均物资估值 + 平均带出奖）。这是压力测试，不代表玩家的真实胜率或收益。
- `opening.mjs` 使用完整地图、服务器碰撞数据和真实房间指令，从各入口步行、逐箱搜索至满足首份合约，再按建议路线撤离核账。默认种子为 61214，可传入其他整数。记录首次到箱时间、合约达标时间、离场时间和到账金额。无巡逻、交火、网络等待、奔跑与真实玩家停顿，耗时只代表这一套脚本的路线。

防护参数见 [raidBalance.js](../../src/content/raidBalance.js)，分区伤害和耐久结算见 [protection.js](../../src/simulation/protection.js)。逐发比较覆盖混合命中、残甲、不同弹级和射程，单独断言临时护甲与实物耐久的守恒关系。
