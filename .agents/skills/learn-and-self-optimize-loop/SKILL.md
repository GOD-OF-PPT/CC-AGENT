---
name: learn-and-self-optimize-loop
description: Use when running sequential self-optimization rounds and reporting evidence-backed improvements.
---

# CC-AGENT 闭环学习与顺序自优化监控

1. 先读取待提炼 episodes、已有记忆和上一轮 checkpoint，按 REVISE/MERGE/SKIP 去重。
2. 顺序执行每一轮自优化。每轮固定记录输入信号、根因判断、写入或跳过的记忆、验证结果和剩余风险。
3. 连续两轮出现同一类竞态或局部微修补时，停止继续堆叠补丁，向上展开到流程、状态机、并发边界、资源归属和验收证据，寻找系统性缺口。
4. 轮间比较覆盖范围、失败率、重复项和未决项，确认是否收敛。不得用重复运行次数代替有效证据。
5. 结束时只汇报已落库的规则/技能、每轮验证证据、实际优化点和仍未解决的边界。