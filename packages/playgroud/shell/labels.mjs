// The example shell's English label catalog. Keys are the derived keys the
// client view model emits; the renderer falls back to the key itself for any
// entry a catalog does not declare. A host replaces this object to localize.

export const LABELS = Object.freeze({
  'view.agent.run.title': 'Run',
  'view.agent.run.body': 'Run details',
  'view.agent.plan.title': 'Plan',
  'view.agent.plan.body': 'Plan structure',
  'view.agent.lineage.title': 'Lineage',
  'view.agent.lineage.body': 'Generation lineage',
  'view.agent.diagnostics.title': 'Diagnostics',
  'view.agent.diagnostics.body': 'Diagnostics',
  'view.skill.wiki.title': 'Skill wiki',
  'view.skill.wiki.body': 'Skill wiki',
  'view.skill.candidate.title': 'Skill candidate',
  'view.skill.candidate.body': 'Skill candidate',
  'view.actions': 'Actions',
  'view.redaction': 'Redacted fields',
  'plan.do.label': 'Do',
  'plan.call.label': 'Call',
  'plan.run.label': 'Run',
  'plan.listen.label': 'Listen',
  'plan.try.label': 'Try',
  'action.run.label': 'Run',
  'action.export.label': 'Export',
  'panel.tablist': 'Views',
  'panel.agent.plan.label': 'Plan',
  'panel.agent.run.label': 'Run',
  'panel.agent.lineage.label': 'Lineage',
  'panel.agent.diagnostics.label': 'Diagnostics',
  'panel.skill.wiki.label': 'Skill wiki',
  'panel.skill.candidate.label': 'Skill candidate',
});
