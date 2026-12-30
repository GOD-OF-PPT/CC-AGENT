/**
 * Universal High-Entropy Production Fuzz Kit for Visual Craft Fixtures (`visual-craft` S1/S5).
 *
 * Prevents "toy-data blindness" (where 2-3 short mock rows look clean in fixtures.html
 * but collapse in production under 25+ items, 45-char CJK titles, unbroken tokens,
 * raw CLI diagnostics, and multi-block Markdown payloads).
 *
 * Every multi-item or multi-column FixtureModule MUST register at least one `stress` state
 * (`stress: true` / `id: 'stress-*'`) built with these high-entropy payloads.
 */

export const FUZZ_LONG_CJK_TITLE =
  '跨主机工作树远端基线五态无损对齐、配额池自动轮转回退与窄屏双视口零溢出一致性守卫';

export const FUZZ_LONG_SUBTITLE =
  '前端根据实时宿主机在线能力、项目路径归属与模型订阅配额池状态联动禁用非法组合并给出原因，后端在创建和执行前重复校验并返回可恢复错误回执。';

export const FUZZ_DEEP_FILE_PATH =
  'apps/web/src/features/automations/selfopt/components/CrossHostTargetValidationPanel.tsx';

export const FUZZ_UNBROKEN_MODEL_TOKEN =
  'antigravity/claude-opus-4-6-thinking-20261230::channel_prod_asia_northeast_primary_01';

export const FUZZ_DIVERGENCE_LABEL =
  '本地与 origin 分叉（领先 30 / 落后 48 · 已自动转为人工预览确认）';

export const FUZZ_RAW_CLI_DIAGNOSTIC =
  '验证器执行基础设施异常 (command_error:pnpm --filter @cc-agent/cloud exec vitest run test/codex-interactive-questions.test.ts test/mcp-cross-subscription-dispatch.test.ts test/zombie-takeover-reconcile.test.ts), 存在超出方案白名单 allowedFiles 的改动：cc-ckpt-4054179854/index（已零丢弃保留完整工作树待复验）';

export const FUZZ_RAW_ENUM_VERDICTS = [
  'NEEDS_OPTIMIZATION',
  'bug_boundary:MEGA_11',
  'TOUCHED_57_FILES',
  'INFRA_ERROR',
  'HEALTHY_NOOP',
  'REWORK_LIMIT',
] as const;

export const FUZZ_MARKDOWN_DOCUMENT = `# Cross-Host Project Target Validation
- Treat "save or run this project/session on another host" as a constrained workflow, not explanatory copy.
- Validate target host online status, project ownership, and path reachability on both client and server.

\`\`\`ts
export function assertValidHostProjectTarget(host: HostNode, project: ManagedProject) {
  if (!host.online || project.hostId !== host.id) {
    throw new RecoverableTargetError('HOST_PROJECT_MISMATCH');
  }
}
\`\`\``;

export interface FuzzItemMeta {
  index: number;
  /** True for items that carry maximum-length titles & unbroken identifiers */
  isHighEntropy: boolean;
  /** True for items carrying failure / recoverable-error / raw CLI diagnostic payloads */
  hasDiagnosticError: boolean;
  /** 0..3 cycle useful for varying status (e.g. active / pending / settled / error) */
  variant: 0 | 1 | 2 | 3;
}

/**
 * Generates `count` (default 24) high-entropy items so unpaginated long lists (>20),
 * narrow side-rail vertical explosions, cross-column badge bleeds, and per-row primary CTA walls
 * are deterministically exposed during `visual:capture`.
 */
export function fuzzList<T>(
  buildItem: (meta: FuzzItemMeta) => T,
  count = 24,
): T[] {
  return Array.from({ length: count }, (_, index) =>
    buildItem({
      index,
      isHighEntropy: index < 4 || index % 3 === 0,
      hasDiagnosticError: index === 0 || index === 4,
      variant: (index % 4) as 0 | 1 | 2 | 3,
    }),
  );
}
