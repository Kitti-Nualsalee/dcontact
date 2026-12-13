/**
 * #1184 U4 (ADR-041): pages an Agent reads during the shift, shown by both the Console and the Workspace
 * from one source. Each page takes its API client from the host; the API checks every permission itself.
 */
export { AgentHistory, type AgentHistoryProps } from './history/agent-history.js';
export * from './model.js';
export {
  ChannelBadge,
  ChannelFilter,
  ChatResultPanel,
  ChatTranscriptPanel,
  channelOf,
  useChannelLabel,
} from './history/chat-history.js';
export { useTranscript, type TranscriptState } from './history/use-transcript.js';
export { CasesPage, type CasesPageProps } from './cases/cases-page.js';
export { CaseDetailView } from './cases/case-detail.js';
export {
  CasesNavigationProvider,
  queryCasesLocation,
  queryCasesNavigation,
  useCasesNavigation,
  type CasesLink,
  type CasesLocation,
  type CasesNavigation,
} from './cases/navigation.js';
export { MyQuality, type MyQualityProps } from './quality/my-quality.js';
export { EvaluationForm } from './quality/evaluation-form.js';
export { ScoreSummary } from './quality/score-summary.js';
export { EditorSkeleton, ListSkeleton } from './quality/skeleton.js';
export { TranscriptCard } from './quality/transcript-card.js';
export { TeamEvaluations, type TeamEvaluationsProps } from './quality/team-evaluations.js';
export { TeamRecordings, type TeamRecordingsProps } from './recordings/team-recordings.js';
export { TeamHistory, type TeamHistoryProps } from './team-history/team-history.js';
