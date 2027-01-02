import type { TeamTemplateItem, WorkflowItem } from '../../../lib/api';
import {
  FUZZ_LONG_CJK_TITLE,
  FUZZ_LONG_SUBTITLE,
  FUZZ_UNBROKEN_MODEL_TOKEN,
  fuzzList,
} from '../fuzz';
import {
  readyTeamTemplates,
  readyWorkflows,
  stressTeamTemplates,
  stressWorkflows,
} from './workflowFixtureData';

export const libraryReadyTeams: TeamTemplateItem[] = readyTeamTemplates;

export const libraryStressTeams: TeamTemplateItem[] = [
  ...stressTeamTemplates.map((tpl, tIdx) => ({
    ...tpl,
    roles: tpl.roles.map((r, rIdx) =>
      tIdx === 0 && rIdx === 0
        ? {
            ...r,
            model: FUZZ_UNBROKEN_MODEL_TOKEN,
            fallbacks: [
              ...(r.fallbacks ?? []),
              {
                harness: 'claude' as const,
                channelId: 'ch_or_prod',
                model: FUZZ_UNBROKEN_MODEL_TOKEN,
                effort: 'high' as const,
              },
            ],
          }
        : r,
    ),
  })),
  ...fuzzList(
    ({ index, isHighEntropy }) => ({
      id: `team-lib-fuzz-${index + 1}`,
      slug: `team-lib-fuzz-${index + 1}`,
      name: isHighEntropy
        ? `${FUZZ_LONG_CJK_TITLE.slice(0, 26)}团队 #${index + 1}`
        : `专项交付 5 角色团队 #${index + 1}`,
      description: FUZZ_LONG_SUBTITLE,
      isDefault: false,
      createdAt: `2026-12-${String(Math.max(1, 28 - index)).padStart(2, '0')}T07:00:00Z`,
      updatedAt: `2026-12-${String(Math.max(1, 28 - index)).padStart(2, '0')}T08:00:00Z`,
      roles: readyTeamTemplates[0]!.roles.map((r, rIdx) => ({
        ...r,
        model: isHighEntropy && rIdx === 2 ? FUZZ_UNBROKEN_MODEL_TOKEN : r.model,
      })),
    }),
    21,
  ),
];

export const libraryReadyWorkflows: WorkflowItem[] = readyWorkflows;

export const libraryStressWorkflows: WorkflowItem[] = stressWorkflows.map((wf, idx) => ({
  ...wf,
  isBuiltin: idx < 3,
  description: idx % 2 === 0 ? FUZZ_LONG_SUBTITLE : wf.description,
}));
